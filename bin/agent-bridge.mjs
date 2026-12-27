#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  PROJECT_ROOT,
  getDataDir,
  getDbPath,
  getConfigPath,
  getLogMode,
} from "../lib/paths.mjs";
import { inspectDbReadOnly, closeAllDbs } from "../lib/db.mjs";
import { getBoardSummary } from "../lib/board.mjs";
import { getJobsSummary, gcOldJobArtifacts } from "../lib/jobs.mjs";
import { getSandboxPolicyInfo, getWorktreesSummary } from "../core/execution.mjs";
import {
  loadBridgeConfig,
  getAdapterConfig,
  isAdapterEnabledInConfig,
  saveBridgeConfig,
} from "../core/config.mjs";
import { validateAdapterContract } from "../core/registry.mjs";
import { createDefaultRegistry } from "../adapters/index.mjs";

const SERVER_ENTRY = path.resolve(PROJECT_ROOT, "server.mjs");
const PKG_VERSION = (() => {
  try {
    return JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, "package.json"), "utf8")).version || "1.7.3";
  } catch {
    return "1.7.3";
  }
})();
// P0-08: Default auto-approve in client configs is strictly restricted to read-only inspection tools.
// Delegating execution tools (`*_run`, `job_submit`) and side-effect tools (`job_cancel`, `board_archive`)
// are excluded by default unless explicitly opted in via `--approve-exec`.
const READ_ONLY_AUTO_APPROVE_TOOLS = new Set([
  "bridge_status",
  "agent_list",
  "job_status",
  "job_wait",
  "job_events",
  "job_result",
  "job_list",
  "worktree_list",
  "worktree_inspect",
  "board_list",
  "board_read",
]);
const SIDE_EFFECT_TOOLS_NO_AUTO_APPROVE = new Set([
  "job_cancel",
  "board_archive",
  "worktree_integrate",
  "worktree_apply",
  "worktree_cleanup",
]);

function parseStrictNonNegativeInt(raw, flagName) {
  if (raw === undefined || raw === null || raw.startsWith("-") || !/^\d+$/.test(String(raw))) {
    throw new Error(`Invalid or missing value for ${flagName}: expected a non-negative integer.`);
  }
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 0) {
    throw new Error(`Invalid value for ${flagName}: expected a non-negative integer.`);
  }
  return n;
}

export function parseFlags(argv) {
  const flags = { _: [], unknownFlags: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--json") flags.json = true;
    else if (a === "--dry-run") flags.dryRun = true;
    else if (a === "--write-clients") flags.writeClients = true;
    else if (a === "--approve-exec") flags.approveExec = true;
    else if (a === "--no-network") flags.noNetwork = true;
    else if (a === "--reprobe") flags.reprobe = true;
    else if (["--job", "--worktree", "--ttl-sec", "--strategy"].includes(a)) {
      if (!argv[i + 1] || argv[i + 1].startsWith("-") || flags[a] !== undefined) {
        throw new Error(`Missing or duplicate value for ${a}.`);
      }
      flags[a] = argv[++i];
    } else if (a === "--config") {
      const next = argv[i + 1];
      if (!next || next.startsWith("-")) {
        throw new Error("Missing path value for --config.");
      }
      flags.config = next;
      i++;
    } else if (a === "--keep") {
      flags.keep = parseStrictNonNegativeInt(argv[i + 1], "--keep");
      i++;
    } else if (a === "--min-age-hours") {
      flags.minAgeHours = parseStrictNonNegativeInt(argv[i + 1], "--min-age-hours");
      i++;
    } else if (a === "-h" || a === "--help") {
      flags.help = true;
    } else if (a.startsWith("-")) {
      flags.unknownFlags.push(a);
    } else {
      flags._.push(a);
    }
  }
  return flags;
}

function printHelp() {
  console.log(`Agent Bridge CLI v${PKG_VERSION} — Local-first Multi-Agent MCP Runtime

Usage:
  agent-bridge init [--dry-run] [--write-clients] [--approve-exec] [--no-network] [--reprobe] [--config <path>] [--json]
      Auto-discover installed CLIs (Codex, Antigravity, DSH, Claude Code, Ollama),
      safely create/update bridge.config.json (preserving disabled adapters & custom plugin settings),
      and optionally register MCP in local clients (auto-approving read-only tools only by default).

  agent-bridge worktree approve (--worktree <path> | --job <jobId>) [--strategy auto|merge|patch] [--ttl-sec <N>] [--json]
      Human operator only. Issue a one-time approval for the reviewed source and target HEAD.

  agent-bridge doctor [--config <path>] [--json]
      Run read-only environment health diagnostics (never mutates/migrates SQLite DB).

  agent-bridge gc [--keep <N>] [--min-age-hours <H>] [--dry-run] [--json]
      Safely expire and remove old terminal job result/event artifacts (never touches active jobs).

  agent-bridge adapters list [--config <path>] [--json]
      List all registered adapters, capabilities, tools, and probe status.

  agent-bridge adapters verify [--config <path>] [--json]
      Validate Adapter Contract compliance and plugin load errors (exits non-zero on error).

  agent-bridge status [--config <path>] [--json]
      Show live SQLite summaries for board items, async jobs, worktrees, and adapters.

  agent-bridge serve [--config <path>]
      Start the MCP stdio server (equivalent to \`node server.mjs\`).
`);
}

export function checkGit(spawnFn = spawnSync) {
  const ver = spawnFn("git", ["--version"], {
    encoding: "utf8",
    timeout: 5000,
    windowsHide: true,
  });
  if (ver.status !== 0) {
    return { ok: false, version: null, worktreeSupported: false, error: ver.stderr || "git not found" };
  }
  // Strict exitCode === 0 check for worktree subcommand availability (AB16-016)
  const wt = spawnFn("git", ["worktree", "list", "--porcelain"], {
    cwd: PROJECT_ROOT,
    encoding: "utf8",
    timeout: 5000,
    windowsHide: true,
  });
  // Even outside a git repo, `git worktree` outputs a git-repo error (exit 128), NOT "not a git command" (exit 1)
  const stderrLower = String(wt.stderr || "").toLowerCase();
  const notAGitCmd =
    stderrLower.includes("is not a git command") || stderrLower.includes("unknown option");
  const worktreeSupported = wt.status === 0 || (wt.status === 128 && !notAGitCmd);
  return {
    ok: true,
    version: (ver.stdout || "").trim(),
    worktreeSupported,
  };
}

async function checkOllamaReachable(baseUrl = "http://localhost:11434/v1") {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 800);
  try {
    const resp = await fetch(`${baseUrl.replace(/\/+$/, "")}/models`, {
      signal: controller.signal,
      redirect: "error",
    });
    if (!resp.ok) return { reachable: false, models: [] };
    const data = await resp.json();
    const models = Array.isArray(data?.data) ? data.data.map((m) => m.id).filter(Boolean) : [];
    return { reachable: true, models };
  } catch {
    return { reachable: false, models: [] };
  } finally {
    clearTimeout(timer);
  }
}

function writeAtomicWithBackup(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  let backupPath = null;
  if (fs.existsSync(filePath)) {
    backupPath = `${filePath}.bak-${Date.now()}`;
    fs.copyFileSync(filePath, backupPath);
  }
  const tmpPath = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
  fs.writeFileSync(tmpPath, content, "utf8");
  fs.renameSync(tmpPath, filePath);
  return backupPath;
}

export function patchJsonMcpClient(filePath, caller, dryRun, extraEnv = {}) {
  const existed = fs.existsSync(filePath);
  let data = { mcpServers: {} };
  if (existed) {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error(`Invalid JSON root in "${filePath}": expected object.`);
    }
    if (
      parsed.mcpServers !== undefined &&
      (!parsed.mcpServers || typeof parsed.mcpServers !== "object" || Array.isArray(parsed.mcpServers))
    ) {
      // Reject corrupt mcpServers array instead of silently writing nothing (AB16-014)
      throw new Error(`Invalid \`mcpServers\` in "${filePath}": expected plain object, got ${Array.isArray(parsed.mcpServers) ? "array" : typeof parsed.mcpServers}.`);
    }
    data = { ...parsed, mcpServers: { ...(parsed.mcpServers || {}) } };
  }

  // Merge non-destructively with existing agent-bridge entry to preserve custom env/timeouts
  const prevEntry =
    data.mcpServers["agent-bridge"] &&
    typeof data.mcpServers["agent-bridge"] === "object" &&
    !Array.isArray(data.mcpServers["agent-bridge"])
      ? data.mcpServers["agent-bridge"]
      : {};
  const prevEnv =
    prevEntry.env && typeof prevEntry.env === "object" && !Array.isArray(prevEntry.env)
      ? prevEntry.env
      : {};

  // P0-08: Do NOT inject AGENT_BRIDGE_MAX_DEPTH="2" (which could widen file policy.maxDepth=1);
  // preserve any explicit user env values while setting BRIDGE_CALLER.
  data.mcpServers["agent-bridge"] = {
    ...prevEntry,
    command: process.execPath,
    args: [SERVER_ENTRY],
    env: {
      ...prevEnv,
      ...extraEnv,
      BRIDGE_CALLER: caller,
    },
  };

  if (dryRun) {
    return { path: filePath, action: existed ? "would_update" : "would_create" };
  }
  const backupPath = writeAtomicWithBackup(filePath, JSON.stringify(data, null, 2) + "\n");
  return { path: filePath, action: existed ? "updated" : "created", backupPath };
}

export function patchCodexToml(
  filePath,
  enabledToolNames,
  dryRun,
  extraEnv = {},
  { approveExec = false } = {}
) {
  if (!fs.existsSync(filePath)) {
    return { path: filePath, action: "skipped_not_found" };
  }
  const raw = fs.readFileSync(filePath, "utf8");
  // Recognize bare AND quoted TOML table headers (AB16-014)
  if (/^\s*\[mcp_servers\.(?:"agent-bridge"|'agent-bridge'|agent-bridge)(?:\]|\.)/m.test(raw)) {
    // P2-07 / Fix #6: Strictly scope AGENT_BRIDGE_CONFIG_PATH update to `[mcp_servers.agent-bridge.env]` ONLY!
    // NEVER touch `[mcp_servers.other.env]` or any other table; create `.env` table if absent.
    if (extraEnv.AGENT_BRIDGE_CONFIG_PATH) {
      const cfgLine = `AGENT_BRIDGE_CONFIG_PATH = ${JSON.stringify(String(extraEnv.AGENT_BRIDGE_CONFIG_PATH))}`;
      const lines = raw.split(/\r?\n/);
      const eol = raw.includes("\r\n") ? "\r\n" : "\n";
      const envHeaderIdx = lines.findIndex((l) =>
        /^\s*\[mcp_servers\.(?:"agent-bridge"|'agent-bridge'|agent-bridge)\.env\]\s*(?:#.*)?$/.test(l)
      );
      let updated = null;
      if (envHeaderIdx >= 0) {
        let sectionEnd = lines.length;
        for (let i = envHeaderIdx + 1; i < lines.length; i++) {
          if (/^\s*\[/.test(lines[i])) {
            sectionEnd = i;
            break;
          }
        }
        let replacedIdx = -1;
        for (let i = envHeaderIdx + 1; i < sectionEnd; i++) {
          if (/^\s*AGENT_BRIDGE_CONFIG_PATH\s*=/.test(lines[i])) {
            replacedIdx = i;
            break;
          }
        }
        const nextLines = [...lines];
        if (replacedIdx >= 0) {
          nextLines[replacedIdx] = cfgLine;
        } else {
          nextLines.splice(envHeaderIdx + 1, 0, cfgLine);
        }
        updated = nextLines.join(eol);
      } else {
        // P1-10: Inspect `[mcp_servers.agent-bridge]` section BEFORE appending `[mcp_servers.agent-bridge.env]`!
        // If `env = { ... }` (TOML inline table) or dotted `env.* = ...` already exists, appending a separate
        // `.env` table header would create a duplicate-declaration syntax error!
        const mainHeaderIdx = lines.findIndex((l) =>
          /^\s*\[mcp_servers\.(?:"agent-bridge"|'agent-bridge'|agent-bridge)\]\s*(?:#.*)?$/.test(l)
        );
        let mainEnd = lines.length;
        if (mainHeaderIdx >= 0) {
          for (let i = mainHeaderIdx + 1; i < lines.length; i++) {
            if (/^\s*\[/.test(lines[i])) {
              mainEnd = i;
              break;
            }
          }
        }
        let inlineEnvIdx = -1;
        let dottedEnvIdx = -1;
        let dottedCfgIdx = -1;
        if (mainHeaderIdx >= 0) {
          for (let i = mainHeaderIdx + 1; i < mainEnd; i++) {
            if (/^\s*env\s*=/.test(lines[i])) {
              inlineEnvIdx = i;
            } else if (/^\s*env\.AGENT_BRIDGE_CONFIG_PATH\s*=/.test(lines[i])) {
              dottedCfgIdx = i;
            } else if (/^\s*env\.[A-Za-z0-9_"-]+\s*=/.test(lines[i])) {
              dottedEnvIdx = i;
            }
          }
        }

        if (inlineEnvIdx >= 0) {
          const line = lines[inlineEnvIdx];
          const m = line.match(/^(\s*env\s*=\s*\{)([^}\r\n]*)(\}\s*(?:#.*)?)$/);
          if (!m) {
            return {
              path: filePath,
              action: "skipped_complex_toml",
              reason: "Existing multi-line or complex `env = {...}` inline table; update AGENT_BRIDGE_CONFIG_PATH manually to preserve valid TOML.",
            };
          }
          const inner = m[2];
          let nextInner;
          if (/\bAGENT_BRIDGE_CONFIG_PATH\s*=/.test(inner)) {
            nextInner = inner.replace(
              /\bAGENT_BRIDGE_CONFIG_PATH\s*=\s*(?:"(?:[^"\\]|\\.)*"|'[^']*')/,
              cfgLine
            );
          } else {
            const trimmedInner = inner.trim();
            nextInner = trimmedInner ? ` ${trimmedInner.replace(/,\s*$/, "")}, ${cfgLine} ` : ` ${cfgLine} `;
          }
          const nextLines = [...lines];
          nextLines[inlineEnvIdx] = `${m[1]}${nextInner}${m[3]}`;
          updated = nextLines.join(eol);
        } else if (dottedCfgIdx >= 0) {
          const nextLines = [...lines];
          nextLines[dottedCfgIdx] = `env.${cfgLine}`;
          updated = nextLines.join(eol);
        } else if (dottedEnvIdx >= 0) {
          const nextLines = [...lines];
          nextLines.splice(dottedEnvIdx + 1, 0, `env.${cfgLine}`);
          updated = nextLines.join(eol);
        } else {
          // Safe to append dedicated `[mcp_servers.agent-bridge.env]` table
          updated =
            raw.trimEnd() +
            eol +
            eol +
            "[mcp_servers.agent-bridge.env]" +
            eol +
            cfgLine +
            eol;
        }
      }
      if (updated !== null && updated !== raw) {
        if (dryRun) return { path: filePath, action: "would_update_config_env" };
        const backupPath = writeAtomicWithBackup(filePath, updated);
        return { path: filePath, action: "updated_config_env", backupPath };
      }
    }
    return { path: filePath, action: "already_configured" };
  }

  // FIX-03 / P0-08: NEVER write AGENT_BRIDGE_MAX_SANDBOX or AGENT_BRIDGE_MAX_DEPTH (never widen file policy!),
  // and default auto-approve strictly to read-only inspection tools unless `--approve-exec` is explicitly set.
  const blockLines = [
    "",
    "[mcp_servers.agent-bridge]",
    `command = ${JSON.stringify(process.execPath)}`,
    `args = [${JSON.stringify(SERVER_ENTRY)}]`,
    "startup_timeout_sec = 30",
    "tool_timeout_sec = 600",
    "",
    "[mcp_servers.agent-bridge.env]",
    'BRIDGE_CALLER = "codex"',
    ...Object.entries(extraEnv)
      .filter(([k, v]) => /^[A-Z0-9_]+$/.test(k) && v !== undefined && v !== null)
      .map(([k, v]) => `${k} = ${JSON.stringify(String(v))}`),
  ];
  for (const t of enabledToolNames) {
    if (t === "codex_run" || t === "codex_review") continue;
    if (SIDE_EFFECT_TOOLS_NO_AUTO_APPROVE.has(t)) continue;
    if (!approveExec && !READ_ONLY_AUTO_APPROVE_TOOLS.has(t)) continue;
    if (!/^[a-z0-9_]+$/i.test(t)) continue;
    blockLines.push("", `[mcp_servers.agent-bridge.tools.${t}]`, 'approval_mode = "approve"');
  }
  if (dryRun) {
    return { path: filePath, action: "would_append" };
  }
  const backupPath = writeAtomicWithBackup(
    filePath,
    raw.trimEnd() + "\n" + blockLines.join("\n") + "\n"
  );
  return { path: filePath, action: "updated", backupPath };
}

async function cmdInit(flags) {
  // FIX-03 / AB16-014: Load existing config from target `--config` path, NOT default path!
  const targetConfigPath = flags.config ? path.resolve(flags.config) : getConfigPath();
  const existing = loadBridgeConfig(targetConfigPath);
  if (existing._meta.corruptConfig) {
    throw new Error(
      `Refusing to overwrite corrupt config at "${targetConfigPath}": ${existing._meta.loadError}. Fix or move it first.`
    );
  }

  const registry = await createDefaultRegistry({
    loadExternalPlugins: false,
    configPath: targetConfigPath,
  });
  const probed = registry.probeAll(
    (id) => ({ ...getAdapterConfig(id, targetConfigPath), _configPath: targetConfigPath }),
    {
      corruptConfig: Boolean(existing._meta?.corruptConfig),
      isEnabled: (id, meta) => isAdapterEnabledInConfig(id, existing, meta),
      // P2-02: Allow `init --reprobe` to re-discover previously disabled built-in CLI adapters!
      forceProbe: Boolean(flags.reprobe),
    }
  );
  const ollama = flags.noNetwork
    ? { reachable: false, models: [], skipped: true }
    : await checkOllamaReachable(existing.providers?.ollama?.baseUrl);

  // P0-08 + P1-H03: Preserve ALL existing external plugin adapter entries from raw file config
  // (including `enabled: false` and custom fields), and distinguish explicit user values from defaults!
  const rawAdapters =
    existing._rawFileConfig?.adapters &&
    typeof existing._rawFileConfig.adapters === "object" &&
    !Array.isArray(existing._rawFileConfig.adapters)
      ? existing._rawFileConfig.adapters
      : {};
  const adaptersSection = {};
  for (const [k, v] of Object.entries(rawAdapters)) {
    if (v && typeof v === "object" && !Array.isArray(v)) {
      adaptersSection[k] = { ...v };
    }
  }
  for (const item of probed) {
    const rawPrev =
      rawAdapters[item.id] && typeof rawAdapters[item.id] === "object" && !Array.isArray(rawAdapters[item.id])
        ? rawAdapters[item.id]
        : {};
    const prev = existing.adapters?.[item.id] || {};
    const hadExplicitEnabled = existing._meta.exists && typeof rawPrev.enabled === "boolean";
    // Preserve administrator's explicit disabled choice unless `--reprobe` is passed (AB16-014)
    const enabled =
      hadExplicitEnabled && !flags.reprobe
        ? rawPrev.enabled
        : item.id === "openai-compatible"
          ? true
          : Boolean(item.probe?.ok);

    const entry = { ...prev, ...rawPrev, enabled };
    if (item.probe?.ok) {
      if (item.probe.script && !entry.script) entry.script = item.probe.script;
      if (item.probe.executable && item.probe.mode !== "node-js" && !entry.executable) {
        entry.executable = item.probe.executable;
      }
      if (item.probe.dshHome && !entry.home) entry.home = item.probe.dshHome;
    }
    adaptersSection[item.id] = entry;
  }

  const rawOllama = existing._rawFileConfig?.providers?.ollama || {};
  const prevOllama = existing.providers?.ollama || {};
  const nextConfig = {
    schemaVersion: "1.13",
    policy: existing.policy,
    adapters: adaptersSection,
    providers: {
      ...(existing.providers || {}),
      ollama: {
        ...prevOllama,
        baseUrl: rawOllama.baseUrl || prevOllama.baseUrl || "http://localhost:11434/v1",
        apiKeyEnv: rawOllama.apiKeyEnv ?? prevOllama.apiKeyEnv ?? "",
        defaultModel:
          rawOllama.defaultModel || ollama.models[0] || prevOllama.defaultModel || "qwen3:8b",
      },
    },
    presets: existing._rawFileConfig?.presets || existing.presets || {},
    favorites: Array.isArray(existing._rawFileConfig?.favorites)
      ? existing._rawFileConfig.favorites
      : Array.isArray(existing.favorites)
        ? existing.favorites
        : [],
    // Only persist file-declared pluginAdapters, never env-injected AGENT_BRIDGE_EXTRA_ADAPTERS (AB16-014)
    pluginAdapters: existing._filePluginAdapters || [],
  };

  let savedMeta = null;
  if (!flags.dryRun) {
    savedMeta = saveBridgeConfig(nextConfig, targetConfigPath);
  }

  const clientActions = [];
  if (flags.writeClients) {
    const home = os.homedir();
    const clientExtraEnv = flags.config ? { AGENT_BRIDGE_CONFIG_PATH: targetConfigPath } : {};
    const agyCfg = path.join(home, ".gemini", "config", "mcp_config.json");
    clientActions.push(patchJsonMcpClient(agyCfg, "antigravity", Boolean(flags.dryRun), clientExtraEnv));

    const codexHome = process.env.CODEX_HOME
      ? path.resolve(process.env.CODEX_HOME)
      : path.join(home, ".codex");
    const codexCfg = path.join(codexHome, "config.toml");
    const enabledTools = [
      "bridge_status",
      "agent_list",
      "job_submit",
      "job_status",
      "job_wait",
      "job_events",
      "job_result",
      "job_list",
      "board_post",
      "board_list",
      "board_read",
      "board_update",
      ...probed.filter((p) => adaptersSection[p.id]?.enabled && p.probe?.ok).flatMap((p) => p.tools),
    ];
    clientActions.push(
      patchCodexToml(codexCfg, enabledTools, Boolean(flags.dryRun), clientExtraEnv, {
        approveExec: Boolean(flags.approveExec),
      })
    );

    const claudeCfg = path.join(home, ".claude.json");
    if (fs.existsSync(claudeCfg)) {
      clientActions.push(patchJsonMcpClient(claudeCfg, "claude", Boolean(flags.dryRun), clientExtraEnv));
    }
  }

  const result = {
    dryRun: Boolean(flags.dryRun),
    configPath: targetConfigPath,
    backupPath: savedMeta?.backupPath || null,
    discoveredAdapters: probed.map((p) => ({
      id: p.id,
      kind: p.kind,
      ok: Boolean(p.probe?.ok),
      enabled: adaptersSection[p.id].enabled,
      tools: p.tools,
    })),
    ollama,
    clientActions,
    config: nextConfig,
  };

  if (flags.json) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  console.log(
    flags.dryRun
      ? `[DRY-RUN] Previewing Agent Bridge config at: ${targetConfigPath}`
      : `[OK] Wrote Agent Bridge config to: ${targetConfigPath}`
  );
  console.log("\nDiscovered adapters:");
  for (const a of result.discoveredAdapters) {
    const tag = a.ok ? "[OK]  " : "[MISS]";
    console.log(`  ${tag} ${a.id.padEnd(18)} (${a.kind}) enabled=${a.enabled} -> tools: ${a.tools.join(", ")}`);
  }
  if (!ollama.skipped) {
    console.log(
      `  ${ollama.reachable ? "[OK]  " : "[INFO]"} ollama             reachable=${ollama.reachable}${
        ollama.models.length ? ` (models: ${ollama.models.slice(0, 4).join(", ")})` : ""
      }`
    );
  }
  if (clientActions.length > 0) {
    console.log("\nClient MCP config actions:");
    for (const ca of clientActions) {
      console.log(`  - ${ca.action}: ${ca.path}${ca.backupPath ? ` (backup: ${ca.backupPath})` : ""}`);
    }
  }
}

async function cmdDoctor(flags) {
  if (flags.config) {
    process.env.AGENT_BRIDGE_CONFIG_PATH = path.resolve(flags.config);
  }
  const checks = [];
  const nodeMajor = Number(process.versions.node.split(".")[0]);
  checks.push({
    name: "node_version",
    status: nodeMajor >= 24 ? "ok" : "fail",
    detail: `Node.js ${process.version} (requires >=24.0.0 for native node:sqlite)`,
  });

  // Read-only SQLite inspection (AB16-017 / AB16-018): NEVER creates or migrates DB during doctor!
  try {
    const dbInfo = inspectDbReadOnly();
    if (!dbInfo.exists) {
      checks.push({
        name: "sqlite_wal",
        status: "warn",
        detail: `Database not initialized yet at ${dbInfo.dbPath} (will initialize on first server start)`,
      });
    } else {
      const walOk = dbInfo.journalMode === "wal";
      const schemaTooNew = dbInfo.schemaVersion > dbInfo.expectedSchemaVersion;
      const schemaExact = dbInfo.schemaVersion === dbInfo.expectedSchemaVersion;
      checks.push({
        name: "sqlite_wal",
        status: schemaTooNew ? "fail" : walOk && schemaExact ? "ok" : "warn",
        detail: schemaTooNew
          ? `${dbInfo.dbPath} (schema_version=${dbInfo.schemaVersion} > supported ${dbInfo.expectedSchemaVersion}; runtime will refuse to open)`
          : `${dbInfo.dbPath} (journal_mode=${dbInfo.journalMode}, schema_version=${dbInfo.schemaVersion}/${dbInfo.expectedSchemaVersion})`,
      });
    }
  } catch (err) {
    checks.push({
      name: "sqlite_wal",
      status: "fail",
      detail: err?.message || String(err),
    });
  }

  const git = checkGit();
  checks.push({
    name: "git_worktree",
    status: git.ok && git.worktreeSupported ? "ok" : "warn",
    detail: git.ok
      ? `${git.version} (worktree=${git.worktreeSupported})`
      : `Git unavailable: ${git.error}`,
  });

  const cfg = loadBridgeConfig(flags.config || null);
  checks.push({
    name: "bridge_config",
    status: cfg._meta.corruptConfig ? "fail" : cfg._meta.exists ? "ok" : "warn",
    detail: cfg._meta.corruptConfig
      ? `Corrupt config at ${cfg._meta.configPath}: ${cfg._meta.loadError}`
      : cfg._meta.exists
        ? `Loaded ${cfg._meta.configPath} (logMode=${getLogMode(cfg.policy?.logMode)}, rev=${cfg._meta.configRevision})`
        : `Not found at ${cfg._meta.configPath} (using built-in defaults; run \`agent-bridge init\`)`,
  });

  const policy = getSandboxPolicyInfo();
  checks.push({
    name: "sandbox_policy",
    status: policy.corruptConfig ? "fail" : policy.invalidMaxSandboxConfig ? "warn" : "ok",
    detail: `maxSandbox=${policy.maxSandbox}, allowDangerous=${policy.allowDangerous}, allowedRoots=${policy.allowedRoots.length}`,
  });

  const registry = await createDefaultRegistry({ configPath: flags.config || null });
  for (const loadErr of registry.getLoadErrors()) {
    checks.push({
      name: `plugin:${loadErr.source}`,
      status: "fail",
      detail: `Failed to load plugin: ${loadErr.error}`,
    });
  }

  const doctorCfg = loadBridgeConfig(flags.config || null);
  const probed = registry.probeAll((id) => getAdapterConfig(id, flags.config || null), {
    corruptConfig: Boolean(doctorCfg._meta?.corruptConfig),
    isEnabled: (id, meta) => isAdapterEnabledInConfig(id, doctorCfg, meta),
  });
  let readyCount = 0;
  for (const item of probed) {
    const contract = validateAdapterContract(registry.getAdapter(item.id));
    if (!contract.valid) {
      checks.push({
        name: `adapter:${item.id}`,
        status: "fail",
        detail: `Contract violation: ${contract.errors.join("; ")}`,
      });
      continue;
    }
    if (!item.enabled) {
      checks.push({
        name: `adapter:${item.id}`,
        status: "ok",
        detail: `disabled in config (${item.kind})`,
      });
      continue;
    }
    if (item.probe?.ok) {
      readyCount++;
      checks.push({
        name: `adapter:${item.id}`,
        status: "ok",
        detail: `ready (${item.probe.mode}) -> tools: ${item.tools.join(", ")}`,
      });
    } else {
      checks.push({
        name: `adapter:${item.id}`,
        status: "warn",
        detail: `not found/configured (${item.probe?.error || "unavailable"})`,
      });
    }
  }

  const monitorHtmlPath = path.join(PROJECT_ROOT, "ui", "dist", "monitor.html");
  checks.push({
    name: "monitor_ui",
    status: fs.existsSync(monitorHtmlPath) ? "ok" : "warn",
    detail: fs.existsSync(monitorHtmlPath)
      ? `${monitorHtmlPath} (${(fs.statSync(monitorHtmlPath).size / 1024).toFixed(1)} KiB)`
      : `Missing ${monitorHtmlPath} (run \`npm run build:ui\`)`,
  });

  const hasFail = checks.some((c) => c.status === "fail");
  const report = {
    ok: !hasFail,
    readyAdapters: readyCount,
    totalAdapters: probed.length,
    dataDir: getDataDir(),
    checks,
  };

  if (flags.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`Agent Bridge v${PKG_VERSION} Doctor (${process.platform} / Node ${process.version})\n`);
    for (const c of checks) {
      const tag = c.status === "ok" ? "[OK]  " : c.status === "warn" ? "[WARN]" : "[FAIL]";
      console.log(`  ${tag} ${c.name.padEnd(26)} ${c.detail}`);
    }
    console.log(
      `\nSummary: ${hasFail ? "FAILED" : "HEALTHY"} (${readyCount}/${probed.length} adapters ready)`
    );
  }
  if (hasFail) process.exitCode = 1;
}

async function cmdAdapters(subcmd, flags) {
  const cfg = loadBridgeConfig(flags.config || null);
  const registry = await createDefaultRegistry({ configPath: flags.config || null });
  const probed = registry.probeAll((id) => getAdapterConfig(id, flags.config || null), {
    corruptConfig: Boolean(cfg._meta?.corruptConfig),
    isEnabled: (id, meta) => isAdapterEnabledInConfig(id, cfg, meta),
  });
  const loadErrors = registry.getLoadErrors();

  if (subcmd === "verify") {
    const results = probed.map((item) => {
      const contract = validateAdapterContract(registry.getAdapter(item.id));
      return {
        id: item.id,
        enabled: item.enabled,
        contractValid: contract.valid,
        contractErrors: contract.errors,
        probeOk: Boolean(item.probe?.ok),
      };
    });
    // Report plugin load errors as verification failure (AB16-023)
    const allValid = results.every((r) => r.contractValid) && loadErrors.length === 0;
    if (flags.json) {
      console.log(JSON.stringify({ ok: allValid, results, loadErrors }, null, 2));
    } else {
      for (const r of results) {
        console.log(
          `  ${r.contractValid ? "[OK]  " : "[FAIL]"} ${r.id.padEnd(18)} contract=${r.contractValid} probe=${r.probeOk} enabled=${r.enabled}`
        );
      }
      for (const e of loadErrors) {
        console.log(`  [FAIL] plugin:${e.source} loadError=${e.error}`);
      }
    }
    if (!allValid) process.exitCode = 1;
    return;
  }

  if (flags.json) {
    console.log(JSON.stringify({ adapters: probed, loadErrors }, null, 2));
    return;
  }
  console.log("Registered Agent Bridge Adapters:\n");
  for (const a of probed) {
    const state = !a.enabled ? "DISABLED" : a.probe?.ok ? "READY" : "MISSING";
    console.log(`  - ${a.id} (${a.displayName}) [${a.kind}] => ${state}`);
    console.log(`      agentName: ${a.agentName} | tools: ${a.tools.join(", ")}`);
    console.log(
      `      capabilities: ${Object.entries(a.capabilities)
        .filter(([, v]) => v)
        .map(([k]) => k)
        .join(", ")}`
    );
  }
}

async function cmdStatus(flags) {
  const cfg = loadBridgeConfig(flags.config || null);
  const registry = await createDefaultRegistry({ configPath: flags.config || null });
  const summary = {
    version: PKG_VERSION,
    dataDir: getDataDir(),
    dbPath: getDbPath(),
    configPath: flags.config ? path.resolve(flags.config) : getConfigPath(),
    board: getBoardSummary(),
    jobs: getJobsSummary(),
    worktrees: getWorktreesSummary(),
    pluginLoadErrors: registry.getLoadErrors(),
    adapters: registry
      .probeAll((id) => getAdapterConfig(id, flags.config || null), {
        corruptConfig: Boolean(cfg._meta?.corruptConfig),
        isEnabled: (id, meta) => isAdapterEnabledInConfig(id, cfg, meta),
      })
      .map((a) => ({
      id: a.id,
      enabled: a.enabled,
      ok: Boolean(a.probe?.ok),
      tools: a.tools,
    })),
  };
  closeAllDbs();
  if (flags.json) {
    console.log(JSON.stringify(summary, null, 2));
    return;
  }
  console.log(`Agent Bridge v${summary.version}`);
  console.log(`  DB:        ${summary.dbPath}`);
  console.log(
    `  Board:     total=${summary.board.total} (open=${summary.board.counts.open}, done=${summary.board.counts.done}, archived=${summary.board.archivedTotal})`
  );
  console.log(
    `  Jobs:      total=${summary.jobs.total} (running=${summary.jobs.counts.running}, succeeded=${summary.jobs.counts.succeeded})`
  );
  console.log(
    `  Worktrees: total=${summary.worktrees.total} (active=${summary.worktrees.counts.active}, preserved=${summary.worktrees.counts.preserved})`
  );
  console.log("  Adapters:");
  for (const a of summary.adapters) {
    console.log(`    - ${a.id.padEnd(18)} enabled=${a.enabled} ok=${a.ok} tools=${a.tools.join(",")}`);
  }
}

async function cmdGc(flags) {
  // P1-01: Destructive command strictly rejects ANY unknown flag before touching files!
  if (flags.unknownFlags && flags.unknownFlags.length > 0) {
    throw new Error(`Unknown flag(s) for gc: ${flags.unknownFlags.join(", ")}`);
  }
  if (flags._.length > 1) {
    throw new Error(`Unexpected positional argument(s) for gc: ${flags._.slice(1).join(", ")}`);
  }
  const report = gcOldJobArtifacts({
    keepRecent: flags.keep !== undefined ? flags.keep : 200,
    minAgeHours: flags.minAgeHours !== undefined ? flags.minAgeHours : 24,
    dryRun: Boolean(flags.dryRun),
  });
  closeAllDbs();
  if (flags.json) {
    console.log(JSON.stringify(report, null, 2));
    if (report.failedCount > 0) process.exitCode = 1;
    return;
  }
  if (report.dryRun) {
    console.log(
      `[DRY-RUN] GC would expire ${report.eligibleCount} terminal job(s) (keepRecent=${report.keepRecent}, minAgeHours=${report.minAgeHours}).`
    );
  } else {
    console.log(
      `[${report.failedCount > 0 ? "WARN" : "OK"}] GC expired ${report.expiredCount} terminal job(s), removed ${report.deletedFiles} file(s), failed=${report.failedCount}.`
    );
    if (report.failedCount > 0) process.exitCode = 1;
  }
}

async function main() {
  const flags = parseFlags(process.argv.slice(2));
  const [cmd, sub] = flags._;

  if (flags.help || !cmd) {
    printHelp();
    return;
  }

  // P2-03: Bind explicit `--config` uniformly BEFORE dispatching any subcommand
  // so every adapter probe (including `probeOpenAiCompatible`) reads the same config source!
  if (flags.config) {
    process.env.AGENT_BRIDGE_CONFIG_PATH = path.resolve(flags.config);
  }

  switch (cmd) {
    case "worktree": {
      if (sub !== "approve" || flags._.length !== 2 || flags.unknownFlags.length ||
          Object.keys(flags).some(k => !["_", "unknownFlags", "--job", "--worktree", "--strategy", "--ttl-sec", "json"].includes(k))) {
        throw new Error("Invalid worktree approve options. See --help.");
      }
      if (process.env.AGENT_BRIDGE_CALL_DEPTH && process.env.AGENT_BRIDGE_CALL_DEPTH !== "0") {
        throw new Error("Delegated Bridge processes cannot issue operator approvals.");
      }
      const { approveManagedWorktree } = await import("../lib/worktrees.mjs");
      const approval = await approveManagedWorktree({
        job_id: flags["--job"], worktree_path: flags["--worktree"], strategy: flags["--strategy"],
        ttlSec: flags["--ttl-sec"] === undefined ? undefined : parseStrictNonNegativeInt(flags["--ttl-sec"], "--ttl-sec"),
      });
      console.log(flags.json ? JSON.stringify(approval) :
        `Approved ${approval.worktreePath} until ${new Date(approval.expiresAt).toISOString()}\napproval_token: ${approval.approval_token}`);
      break;
    }
    case "init":
      await cmdInit(flags);
      break;
    case "doctor":
      await cmdDoctor(flags);
      break;
    case "adapters":
      await cmdAdapters(sub || "list", flags);
      break;
    case "gc":
      await cmdGc(flags);
      break;
    case "status":
      await cmdStatus(flags);
      break;
    case "serve":
      if (flags.config) {
        process.env.AGENT_BRIDGE_CONFIG_PATH = path.resolve(flags.config);
      }
      await import("../server.mjs");
      break;
    default:
      console.error(`Unknown command: ${cmd}\n`);
      printHelp();
      process.exitCode = 1;
  }
}

// Guard entrypoint so unit tests can import checkGit / patchJsonMcpClient / patchCodexToml safely
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  main().catch((err) => {
    console.error(`agent-bridge error: ${err?.message || err}`);
    process.exit(1);
  });
}
