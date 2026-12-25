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
import { loadBridgeConfig, getAdapterConfig, saveBridgeConfig } from "../core/config.mjs";
import { validateAdapterContract } from "../core/registry.mjs";
import { createDefaultRegistry } from "../adapters/index.mjs";

const SERVER_ENTRY = path.resolve(PROJECT_ROOT, "server.mjs");
const SIDE_EFFECT_TOOLS_NO_AUTO_APPROVE = new Set(["job_cancel", "board_archive"]);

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
    else if (a === "--no-network") flags.noNetwork = true;
    else if (a === "--reprobe") flags.reprobe = true;
    else if (a === "--config") {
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
  console.log(`Agent Bridge CLI v1.7.2 — Local-first Multi-Agent MCP Runtime

Usage:
  agent-bridge init [--dry-run] [--write-clients] [--no-network] [--reprobe] [--config <path>] [--json]
      Auto-discover installed CLIs (Codex, Antigravity, DSH, Claude Code, Ollama),
      safely create/update bridge.config.json (preserving disabled adapters & custom settings),
      and optionally register MCP in local clients without widening sandbox policies.

  agent-bridge doctor [--json]
      Run read-only environment health diagnostics (never mutates/migrates SQLite DB).

  agent-bridge adapters list [--json]
      List all registered adapters, capabilities, tools, and probe status.

  agent-bridge adapters verify [--json]
      Validate Adapter Contract compliance and plugin load errors (exits non-zero on error).

  agent-bridge status [--json]
      Show live SQLite summaries for board items, async jobs, worktrees, and adapters.

  agent-bridge serve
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

  data.mcpServers["agent-bridge"] = {
    ...prevEntry,
    command: process.execPath,
    args: [SERVER_ENTRY],
    env: {
      AGENT_BRIDGE_MAX_DEPTH: "2",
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

export function patchCodexToml(filePath, enabledToolNames, dryRun, extraEnv = {}) {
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
      let updated;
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
        // Existing [mcp_servers.agent-bridge] without `.env` table -> append dedicated `.env` section!
        updated =
          raw.trimEnd() +
          eol +
          eol +
          "[mcp_servers.agent-bridge.env]" +
          eol +
          cfgLine +
          eol;
      }
      if (updated !== raw) {
        if (dryRun) return { path: filePath, action: "would_update_config_env" };
        const backupPath = writeAtomicWithBackup(filePath, updated);
        return { path: filePath, action: "updated_config_env", backupPath };
      }
    }
    return { path: filePath, action: "already_configured" };
  }

  // FIX-03: NEVER write AGENT_BRIDGE_MAX_SANDBOX="workspace-write" (never widen file policy!),
  // and exclude side-effect tools (job_cancel, board_archive) from default auto-approve.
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
    'AGENT_BRIDGE_MAX_DEPTH = "2"',
    ...Object.entries(extraEnv)
      .filter(([k, v]) => /^[A-Z0-9_]+$/.test(k) && v !== undefined && v !== null)
      .map(([k, v]) => `${k} = ${JSON.stringify(String(v))}`),
  ];
  for (const t of enabledToolNames) {
    if (t === "codex_run" || t === "codex_review") continue;
    if (SIDE_EFFECT_TOOLS_NO_AUTO_APPROVE.has(t)) continue;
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
  const probed = registry.probeAll((id) => getAdapterConfig(id, targetConfigPath));
  const ollama = flags.noNetwork
    ? { reachable: false, models: [], skipped: true }
    : await checkOllamaReachable(existing.providers?.ollama?.baseUrl);

  const adaptersSection = {};
  for (const item of probed) {
    const prev = existing.adapters?.[item.id] || {};
    const hadExplicitEnabled = existing._meta.exists && typeof prev.enabled === "boolean";
    // Preserve administrator's explicit disabled choice unless `--reprobe` is passed (AB16-014)
    const enabled =
      hadExplicitEnabled && !flags.reprobe
        ? prev.enabled
        : item.id === "openai-compatible"
          ? true
          : Boolean(item.probe?.ok);

    const entry = { ...prev, enabled };
    if (item.probe?.ok) {
      if (item.probe.script && !entry.script) entry.script = item.probe.script;
      if (item.probe.executable && item.probe.mode !== "node-js" && !entry.executable) {
        entry.executable = item.probe.executable;
      }
      if (item.probe.dshHome && !entry.home) entry.home = item.probe.dshHome;
    }
    adaptersSection[item.id] = entry;
  }

  const prevOllama = existing.providers?.ollama || {};
  const nextConfig = {
    schemaVersion: "1.7",
    policy: existing.policy,
    adapters: adaptersSection,
    providers: {
      ...(existing.providers || {}),
      ollama: {
        ...prevOllama,
        baseUrl: prevOllama.baseUrl || "http://localhost:11434/v1",
        apiKeyEnv: prevOllama.apiKeyEnv ?? "",
        defaultModel:
          prevOllama.defaultModel || ollama.models[0] || "qwen3:8b",
      },
    },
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
      "job_events",
      "job_result",
      "job_list",
      "board_post",
      "board_list",
      "board_read",
      "board_update",
      ...probed.filter((p) => adaptersSection[p.id]?.enabled && p.probe?.ok).flatMap((p) => p.tools),
    ];
    clientActions.push(patchCodexToml(codexCfg, enabledTools, Boolean(flags.dryRun), clientExtraEnv));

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
      const schemaOk = dbInfo.schemaVersion >= dbInfo.expectedSchemaVersion;
      checks.push({
        name: "sqlite_wal",
        status: walOk && schemaOk ? "ok" : "warn",
        detail: `${dbInfo.dbPath} (journal_mode=${dbInfo.journalMode}, schema_version=${dbInfo.schemaVersion}/${dbInfo.expectedSchemaVersion})`,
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

  const probed = registry.probeAll((id) => getAdapterConfig(id, flags.config || null));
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
    console.log(`Agent Bridge v1.7.2 Doctor (${process.platform} / Node ${process.version})\n`);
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
  const registry = await createDefaultRegistry({ configPath: flags.config || null });
  const probed = registry.probeAll((id) => getAdapterConfig(id, flags.config || null));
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
  const registry = await createDefaultRegistry({ configPath: flags.config || null });
  const summary = {
    version: "1.7.2",
    dataDir: getDataDir(),
    dbPath: getDbPath(),
    configPath: flags.config ? path.resolve(flags.config) : getConfigPath(),
    board: getBoardSummary(),
    jobs: getJobsSummary(),
    worktrees: getWorktreesSummary(),
    pluginLoadErrors: registry.getLoadErrors(),
    adapters: registry.probeAll((id) => getAdapterConfig(id, flags.config || null)).map((a) => ({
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

  switch (cmd) {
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
