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
  resolveUiConfig,
  getAdapterConfig,
  isAdapterEnabledInConfig,
  saveBridgeConfig,
  withConfigEditLock,
  listPresets,
  upsertPreset,
  deletePreset,
  setFavorite,
} from "../core/config.mjs";
import { discoverModelsCatalog } from "../core/models.mjs";
import { resolveDispatchPlan, translateIntensityForTarget } from "../core/dispatch.mjs";
import { captureJobsWatchSnapshot, formatJobsWatchFrame, resolveWatchProjectKey } from "../lib/monitor/cli_watch.mjs";
import { GROUP_PATTERN } from "../lib/job_budget.mjs";
import { startWebMonitorSidecar } from "../lib/monitor/web_sidecar.mjs";
import {
  getWebMonitorPaths,
  computeDataDirHash,
  writeSharedWebMonitorState,
  removeSharedWebMonitorState,
  getSharedWebMonitorStatus,
  issueSharedWebMonitorAuthUrl,
  stopSharedWebMonitor,
} from "../lib/monitor/web_daemon.mjs";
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

export function assertAllowedCommandFlags(
  cmdLabel,
  flags,
  allowedKeys,
  { minPositional = 1, maxPositional = Infinity } = {}
) {
  if (flags.unknownFlags && flags.unknownFlags.length > 0) {
    throw new Error(`Unknown flag(s) for ${cmdLabel}: ${flags.unknownFlags.join(", ")}`);
  }
  const allowed = new Set(["_", "unknownFlags", "help", ...allowedKeys]);
  const disallowed = Object.keys(flags).filter((k) => !allowed.has(k));
  if (disallowed.length > 0) {
    throw new Error(`Unsupported flag(s) for ${cmdLabel}: ${disallowed.join(", ")}. See --help.`);
  }
  if (flags._.length < minPositional) {
    throw new Error(`Missing required argument(s) for ${cmdLabel}. See --help.`);
  }
  if (flags._.length > maxPositional) {
    throw new Error(`Unexpected positional argument(s) for ${cmdLabel}: ${flags._.slice(maxPositional).join(", ")}`);
  }
}

export function parseFlags(argv) {
  const flags = { _: [], unknownFlags: [] };
  const valueFlags = {
    "--adapter": "adapter",
    "--capability": "capability",
    "--target": "target",
    "--model": "model",
    "--provider": "provider",
    "--intensity": "intensity",
    "--reasoning-effort": "reasoningEffort",
    "--effort": "effort",
    "--label": "label",
    "--description": "description",
    "--expected-hash": "expectedHash",
    "--cwd": "cwd",
    "--group": "group",
    "--title": "title",
    "--project": "project",
    "--mode": "mode",
    "--profile": "profile",
    "--request-key": "requestKey",
    "--scope": "scope",
    "--files": "files",
    "--review-id": "reviewId",
    "--fallback": "fallback",
    "--notify":"notify",
    "--note":"note",
  };
  const intFlags = {
    "--timeout": "timeout",
    "--wait-sec": "waitSec",
    "--retries":"retries",
    "--after":"after",
    "--interval": "interval",
    "--limit": "limit",
    "--max-ticks": "maxTicks",
    "--port": "port",
    "--keep": "keep",
    "--min-age-hours": "minAgeHours",
    "--idle-ms": "idleMs",
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--json") flags.json = true;
    else if (a === "--dry-run") flags.dryRun = true;
    else if (a === "--write-clients") flags.writeClients = true;
    else if (a === "--approve-exec") flags.approveExec = true;
    else if (a === "--no-network") flags.noNetwork = true;
    else if (a === "--reprobe") flags.reprobe = true;
    else if (a === "--refresh-quota") flags.refreshQuota = true;
    else if (a === "--refresh") flags.refresh = true;
    else if (a === "--all" || a === "--include-unavailable") flags.includeUnavailable = true;
    else if (a === "--favorite") flags.favorite = true;
    else if (a === "--off") flags.off = true;
    else if (a === "--write") flags.write = true;
    else if (a === "--confirm") flags.confirm = true;
    else if (a === "--user-requested") flags.userRequested = true;
    else if (a === "--local") flags.local = true;
    else if (a === "--auto-rework") flags.autoRework = true;
    else if (a === "--async") flags.async = true;
    else if (a === "--allow-default-intensity") flags.allowDefaultIntensity = true;
    else if (a === "--watch") flags.watch = true;
    else if (a === "--no-open") flags.noOpen = true;
    else if (a === "--auth") flags.auth = true;
    else if (a === "--daemon") flags.daemon = true;
    else if (a === "--status") flags.status = true;
    else if (a === "--stop") flags.stop = true;
    else if (["--job", "--worktree", "--ttl-sec", "--strategy"].includes(a)) {
      if (!argv[i + 1] || argv[i + 1].startsWith("-") || flags[a] !== undefined) {
        throw new Error(`Missing or duplicate value for ${a}.`);
      }
      flags[a] = argv[++i];
    } else if (Object.prototype.hasOwnProperty.call(valueFlags, a)) {
      const key = valueFlags[a];
      const next = argv[i + 1];
      if (!next || next.startsWith("-") || flags[key] !== undefined) {
        throw new Error(`Missing or duplicate value for ${a}.`);
      }
      flags[key] = next;
      i++;
    } else if (a === "--config") {
      const next = argv[i + 1];
      if (!next || next.startsWith("-") || flags.config !== undefined) {
        throw new Error("Missing or duplicate path value for --config.");
      }
      flags.config = next;
      i++;
    } else if (Object.prototype.hasOwnProperty.call(intFlags, a)) {
      const key = intFlags[a];
      if (flags[key] !== undefined) {
        throw new Error(`Duplicate value for ${a}.`);
      }
      flags[key] = parseStrictNonNegativeInt(argv[i + 1], a);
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
  agent-bridge models [--adapter <id>] [--capability <cap>] [--refresh] [--refresh-quota] [--all] [--config <path>] [--json]
      Browse callable models, @presets, trust levels, and real reasoning intensity controls.

  agent-bridge presets list [--config <path>] [--json]
  agent-bridge presets set <name> --target <tool> [--model <id>] [--provider <p>] [--intensity <tier>] [--reasoning-effort <e>] [--effort <e>] [--label <text>] [--description <text>] [--favorite] [--expected-hash <sha>] [--config <path>] [--json]
  agent-bridge presets delete <name> [--expected-hash <sha>] [--config <path>] [--json]
  agent-bridge presets favorite <entry> [--off] [--expected-hash <sha>] [--config <path>] [--json]
      Safely manage @presets and favorites in bridge.config.json (locked, hash-checked, raw-config preserving).

  agent-bridge ask <@preset[:intensity]|runner[:intensity]|model> <prompt...> [--write] [--intensity <auto|fast|normal|deep|max>] [--target <tool>] [--model <id>] [--provider <p>] [--cwd <dir>] [--timeout <sec>] [--group <id>] [--title <text>] [--allow-default-intensity] [--dry-run] [--async] [--config <path>] [--json]
      Unified one-liner to preview (--dry-run) or invoke any configured agent/model with honest reasoning control.

  agent-bridge workflow discover [--cwd <path>] | acceptance|compare|hold|release <run_id>
  agent-bridge workflow rework <run_id> --note "<request>" [--scope <paths> | --files <subset>] --confirm [--request-key <key>]
  agent-bridge workflow deliver|rollback <run_id> [--confirm --review-id <id>]
  agent-bridge workflow decide|auto "<goal>" [--cwd <path>] [--mode quick|auto|deep] [--user-requested] [--local] [--async] [--retries 0..2] [--fallback <tool,...>] [--notify all|attention|off]
  agent-bridge workflow progress <run_id> [--after <seq>] | update <run_id> --note "<text>"
  agent-bridge workflow preview|run "<goal>" [--cwd <path>] [--mode quick|auto|deep] [--user-requested] [--write --profile <name> --auto-rework] [--request-key <key>] [--async] [--timeout <sec>]
  agent-bridge workflow start <plan.json> [--user-requested] | list | status|pause|resume|cancel|recover|ack <run_id>
  agent-bridge workflow wait <run_id> [--wait-sec <0..110>] | inbox [--cwd <path>]
  agent-bridge scheduler recover | watch
  agent-bridge jobs [--watch] [--interval <ms>] [--group <id>] [--project <path>] [--limit <N>] [--config <path>] [--json]
      Zero-port terminal live job & activity dashboard (great for Codex CLI / DSH / terminal workflows).

  agent-bridge ui [--port <N>] [--project <path>] [--no-open] [--config <path>] [--json]
  agent-bridge ui --auth [--job <jobId>] [--group <groupId>] [--port <N>] [--no-open] [--config <path>] [--json]
  agent-bridge ui --status | --stop [--json]
      Start standalone local Web Monitor (Observe-Only Edition, loopback 127.0.0.1 + one-time token auth),
      or authorize / inspect / stop the shared single-instance background Web Monitor daemon.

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
  assertAllowedCommandFlags(
    "init",
    flags,
    ["dryRun", "writeClients", "approveExec", "noNetwork", "reprobe", "config", "json"],
    { minPositional: 1, maxPositional: 1 }
  );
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

  const buildInitConfigFromBase = (baseCfg) => {
    const rawAdapters =
      baseCfg._rawFileConfig?.adapters &&
      typeof baseCfg._rawFileConfig.adapters === "object" &&
      !Array.isArray(baseCfg._rawFileConfig.adapters)
        ? baseCfg._rawFileConfig.adapters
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
      const prev = baseCfg.adapters?.[item.id] || {};
      const hadExplicitEnabled = baseCfg._meta.exists && typeof rawPrev.enabled === "boolean";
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

    const rawOllama = baseCfg._rawFileConfig?.providers?.ollama || {};
    const prevOllama = baseCfg.providers?.ollama || {};
    return {
      schemaVersion: "1.13",
      policy: baseCfg.policy,
      adapters: adaptersSection,
      providers: {
        ...(baseCfg.providers || {}),
        ollama: {
          ...prevOllama,
          baseUrl: rawOllama.baseUrl || prevOllama.baseUrl || "http://localhost:11434/v1",
          apiKeyEnv: rawOllama.apiKeyEnv ?? prevOllama.apiKeyEnv ?? "",
          defaultModel:
            rawOllama.defaultModel || ollama.models[0] || prevOllama.defaultModel || "qwen3:8b",
        },
      },
      presets: baseCfg._rawFileConfig?.presets || baseCfg.presets || {},
      favorites: Array.isArray(baseCfg._rawFileConfig?.favorites)
        ? baseCfg._rawFileConfig.favorites
        : Array.isArray(baseCfg.favorites)
          ? baseCfg.favorites
          : [],
      // Only persist file-declared pluginAdapters, never env-injected AGENT_BRIDGE_EXTRA_ADAPTERS (AB16-014)
      pluginAdapters: baseCfg._filePluginAdapters || [],
    };
  };

  let nextConfig = buildInitConfigFromBase(existing);
  let savedMeta = null;
  if (!flags.dryRun) {
    // R2-P1-10: Re-read latest config INSIDE `withConfigEditLock` and merge probe results so concurrent
    // preset/favorite/plugin edits made during async probing are NEVER lost!
    savedMeta = withConfigEditLock(targetConfigPath, () => {
      const latest = loadBridgeConfig(targetConfigPath);
      if (latest._meta.corruptConfig) {
        throw new Error(
          `Refusing to overwrite corrupt config at "${targetConfigPath}": ${latest._meta.loadError}. Fix or move it first.`
        );
      }
      nextConfig = buildInitConfigFromBase(latest);
      return saveBridgeConfig(nextConfig, targetConfigPath);
    });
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
      ...probed.filter((p) => nextConfig.adapters[p.id]?.enabled && p.probe?.ok).flatMap((p) => p.tools),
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
      enabled: nextConfig.adapters[p.id].enabled,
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
  assertAllowedCommandFlags("doctor", flags, ["config", "json"], { minPositional: 1, maxPositional: 1 });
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

  // Read-only Skill installation check (v1.15 V15-04): verifies repo skills are synced to user skills dir.
  const repoSkillsDir = path.join(PROJECT_ROOT, "skills");
  const userSkillsDir = process.env.AGENT_BRIDGE_SKILLS_DIR
    ? path.resolve(process.env.AGENT_BRIDGE_SKILLS_DIR)
    : path.join(os.homedir(), ".gemini", "config", "skills");
  try {
    const bundledSkills = fs.existsSync(repoSkillsDir)
      ? fs
          .readdirSync(repoSkillsDir, { withFileTypes: true })
          .filter((d) => d.isDirectory() && fs.existsSync(path.join(repoSkillsDir, d.name, "SKILL.md")))
          .map((d) => d.name)
          .sort()
      : [];
    const missingSkills = [];
    const driftedSkills = [];
    for (const sk of bundledSkills) {
      const srcFile = path.join(repoSkillsDir, sk, "SKILL.md");
      const dstFile = path.join(userSkillsDir, sk, "SKILL.md");
      if (!fs.existsSync(dstFile)) {
        missingSkills.push(sk);
      } else {
        const srcHash = crypto.createHash("sha256").update(fs.readFileSync(srcFile)).digest("hex");
        const dstHash = crypto.createHash("sha256").update(fs.readFileSync(dstFile)).digest("hex");
        if (srcHash !== dstHash) driftedSkills.push(sk);
      }
    }
    const skillHealthy = bundledSkills.length > 0 && missingSkills.length === 0 && driftedSkills.length === 0;
    const parts = [];
    if (missingSkills.length > 0) parts.push(`missing: ${missingSkills.join(", ")}`);
    if (driftedSkills.length > 0) parts.push(`outdated: ${driftedSkills.join(", ")}`);
    checks.push({
      name: "skills_install",
      status: skillHealthy ? "ok" : "warn",
      detail: skillHealthy
        ? `${bundledSkills.length}/${bundledSkills.length} bundled skills synced in ${userSkillsDir}`
        : `${bundledSkills.length - missingSkills.length}/${bundledSkills.length} installed in ${userSkillsDir} (${parts.join("; ")})`,
    });
  } catch (err) {
    checks.push({
      name: "skills_install",
      status: "warn",
      detail: `Unable to inspect skills directory "${userSkillsDir}": ${err?.message || String(err)}`,
    });
  }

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
  assertAllowedCommandFlags("adapters", flags, ["config", "json"], { minPositional: 1, maxPositional: 2 });
  if (subcmd && subcmd !== "list" && subcmd !== "verify") {
    throw new Error(`Unknown \`adapters\` subcommand "${subcmd}". Expected: list | verify.`);
  }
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
  assertAllowedCommandFlags("status", flags, ["config", "json"], { minPositional: 1, maxPositional: 1 });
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

async function cmdModels(flags) {
  assertAllowedCommandFlags(
    "models",
    flags,
    ["adapter", "capability", "refresh", "refreshQuota", "includeUnavailable", "config", "json"],
    { minPositional: 1, maxPositional: 1 }
  );
  const registry = await createDefaultRegistry({ configPath: flags.config || null });
  const catalog = await discoverModelsCatalog({
    registry,
    adapter: flags.adapter || null,
    capability: flags.capability || null,
    refresh: Boolean(flags.refresh),
    refreshQuota: flags.refreshQuota === true,
    include_unavailable: Boolean(flags.includeUnavailable),
    detail: "compact",
    configPath: flags.config || null,
  });
  closeAllDbs();

  if (flags.json) {
    console.log(JSON.stringify(catalog, null, 2));
    return;
  }

  console.log(
    `Agent Bridge Models (matched=${catalog.totalMatched}, returned=${catalog.returnedCount}, refreshed=${catalog.refreshed})`
  );
  for (const [id, q] of Object.entries(catalog.quotas)) {
    const detail = q.windows.map(w => w.minutes + "m " + w.remainingPercent + "% remaining").join(", ");
    console.log("Quota " + id + ": " + (detail || q.reason) + (q.cached ? " (cached)" : ""));
  }
  if (catalog.presets.length > 0) {
    console.log("\nPresets:");
    for (const p of catalog.presets) {
      const star = p.favorite ? "*" : " ";
      const rc = p.reasoningControl?.supported
        ? `${p.reasoningControl.parameter}=${p.reasoning_effort || p.effort || "auto"} (${p.reasoningControl.values.join("|")})`
        : "default-only";
      console.log(
        `  ${star} ${p.alias.padEnd(18)} ${String(p.target).padEnd(13)} ${String(p.model || "(default)").padEnd(28)} reasoning=${rc} callable=${p.callable}`
      );
    }
  }
  console.log("\nModels:");
  for (const m of catalog.models) {
    const star = m.favorite ? "*" : " ";
    const rc = m.reasoningControl?.supported
      ? `${m.reasoningControl.parameter}(${m.reasoningControl.values.join("|")})`
      : "unsupported";
    const presetTag = Array.isArray(m.presets) && m.presets.length > 0 ? ` [${m.presets.join(", ")}]` : "";
    console.log(
      `  ${star} ${m.canonicalId.padEnd(36)} trust=${String(m.trustLevel || "unverified").padEnd(10)} reasoning=${rc.padEnd(38)} callable=${m.callable}${presetTag}`
    );
  }
  if (Array.isArray(catalog.warnings) && catalog.warnings.length > 0) {
    console.log("\nWarnings:");
    for (const w of catalog.warnings) console.log(`  - ${w}`);
  }
}

async function cmdPresets(subcmd, flags) {
  const action = subcmd || "list";
  const configPath = flags.config || null;

  if (action === "list") {
    assertAllowedCommandFlags("presets list", flags, ["config", "json"], { minPositional: 1, maxPositional: 2 });
    const res = listPresets(configPath);
    if (flags.json) {
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    const entries = Object.entries(res.presets || {});
    const favSet = new Set(res.favorites || []);
    console.log(`Presets (${entries.length}) in ${res.configPath} [rawHash=${res.rawHash}]:`);
    if (entries.length === 0) {
      console.log("  (none configured — create one with `agent-bridge presets set <name> --target <tool> ...`)");
    } else {
      for (const [pName, p] of entries) {
        const alias = `@${pName}`;
        const star = p.favorite || favSet.has(pName) || favSet.has(alias) ? "*" : " ";
        const eff = p.reasoning_effort || p.effort || "auto";
        console.log(
          `  ${star} ${alias.padEnd(18)} target=${String(p.target).padEnd(13)} model=${String(p.model || "(default)").padEnd(26)} intensity=${eff}${p.provider ? ` provider=${p.provider}` : ""}`
        );
      }
    }
    if (res.favorites.length > 0) {
      console.log(`\nFavorites: ${res.favorites.join(", ")}`);
    }
    return;
  }

  if (action === "set") {
    assertAllowedCommandFlags(
      "presets set",
      flags,
      ["target", "model", "provider", "intensity", "reasoningEffort", "effort", "label", "description", "favorite", "expectedHash", "config", "json"],
      { minPositional: 3, maxPositional: 3 }
    );
    const name = flags._[2];
    if (!name) {
      throw new Error("Usage: agent-bridge presets set <name> --target <tool> [--model <id>] [--provider <p>] [--intensity <tier>]");
    }
    if (!flags.target) {
      throw new Error("`--target <tool>` is required when setting a preset (e.g. codex_run, dsh_run, agy_run, claude_run, llm_run).");
    }
    let reasoning_effort = flags.reasoningEffort;
    let effort = flags.effort;
    if (flags.intensity && !reasoning_effort && !effort) {
      const tr = translateIntensityForTarget(flags.target, flags.intensity);
      if (!tr.ok) {
        throw new Error(`[${tr.errorCode}] ${tr.reason}`);
      }
      if (tr.applied && tr.parameter === "reasoning_effort") reasoning_effort = tr.value;
      if (tr.applied && tr.parameter === "effort") effort = tr.value;
    }
    const def = {
      target: flags.target,
      ...(flags.provider ? { provider: flags.provider } : {}),
      ...(flags.model ? { model: flags.model } : {}),
      ...(reasoning_effort ? { reasoning_effort } : {}),
      ...(effort ? { effort } : {}),
      ...(flags.label ? { label: flags.label } : {}),
      ...(flags.description ? { description: flags.description } : {}),
      ...(flags.favorite ? { favorite: true } : {}),
    };
    const res = await upsertPreset(name, def, {
      configPath,
      expectedRawHash: flags.expectedHash || null,
    });
    if (flags.json) {
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    console.log(
      `[OK] Saved preset ${res.alias} -> target=${res.preset.target}${res.preset.model ? ` model=${res.preset.model}` : ""} (rawHash=${res.rawHash.slice(0, 12)})`
    );
    return;
  }

  if (action === "delete" || action === "rm") {
    assertAllowedCommandFlags("presets delete", flags, ["expectedHash", "config", "json"], {
      minPositional: 3,
      maxPositional: 3,
    });
    const name = flags._[2];
    if (!name) {
      throw new Error("Usage: agent-bridge presets delete <name>");
    }
    const res = await deletePreset(name, {
      configPath,
      expectedRawHash: flags.expectedHash || null,
    });
    if (flags.json) {
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    console.log(
      res.deleted
        ? `[OK] Deleted preset ${res.alias} (rawHash=${res.rawHash.slice(0, 12)})`
        : `[INFO] Preset ${res.alias} was not found.`
    );
    return;
  }

  if (action === "favorite" || action === "fav") {
    assertAllowedCommandFlags("presets favorite", flags, ["off", "expectedHash", "config", "json"], {
      minPositional: 3,
      maxPositional: 3,
    });
    const entry = flags._[2];
    if (!entry) {
      throw new Error("Usage: agent-bridge presets favorite <@preset|canonicalId> [--off]");
    }
    const res = await setFavorite(entry, !flags.off, {
      configPath,
      expectedRawHash: flags.expectedHash || null,
    });
    if (flags.json) {
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    console.log(
      `[OK] ${res.favorite ? "Starred" : "Unstarred"} ${res.entry} (favorites=${res.favorites.length}, rawHash=${res.rawHash.slice(0, 12)})`
    );
    return;
  }

  throw new Error(`Unknown presets subcommand "${action}". Expected one of: list, set, delete, favorite.`);
}

async function cmdAsk(flags) {
  assertAllowedCommandFlags(
    "ask",
    flags,
    [
      "write",
      "intensity",
      "reasoningEffort",
      "effort",
      "target",
      "model",
      "provider",
      "cwd",
      "timeout",
      "group",
      "title",
      "allowDefaultIntensity",
      "dryRun",
      "async",
      "config",
      "json",
    ],
    { minPositional: 2 }
  );
  const spec = flags._[1];
  const prompt = flags._.slice(2).join(" ").trim();

  const plan = resolveDispatchPlan({
    spec,
    prompt,
    target: flags.target || null,
    model: flags.model || null,
    provider: flags.provider || null,
    intensity: flags.intensity || null,
    explicitAutoOverride:
      flags.intensity !== undefined && String(flags.intensity).trim().toLowerCase() === "auto",
    reasoning_effort: flags.reasoningEffort || null,
    effort: flags.effort || null,
    write: Boolean(flags.write),
    cwd: flags.cwd || process.cwd(),
    timeout_sec: flags.timeout ?? null,
    group_id: flags.group || null,
    job_title: flags.title || null,
    allowDefaultIntensityFallback: Boolean(flags.allowDefaultIntensity),
    allowEmptyPrompt: Boolean(flags.dryRun && !prompt),
    configPath: flags.config || null,
  });

  if (!plan.ok) {
    if (flags.json) {
      console.log(JSON.stringify(plan, null, 2));
      process.exitCode = 1;
      return;
    }
    throw new Error(`[${plan.errorCode}] ${plan.reason}`);
  }

  if (flags.dryRun) {
    if (flags.json) {
      console.log(JSON.stringify({ dryRun: true, ...plan }, null, 2));
      return;
    }
    const pv = plan.preview;
    console.log("[DRY-RUN] Agent Bridge Dispatch Preview:");
    console.log(`  Target:     ${pv.target}${pv.preset ? ` (via ${pv.preset})` : ""}`);
    console.log(`  Model:      ${pv.model}${pv.provider ? ` [provider=${pv.provider}]` : ""}`);
    console.log(`  Access:     ${pv.access} (sandbox=${pv.sandbox}, worktree=${pv.worktree})`);
    console.log(
      `  Intensity:  requested=${pv.intensity.requested} -> ${
        pv.intensity.applied
          ? `${pv.intensity.parameter}=${pv.intensity.value}`
          : pv.intensity.supported
            ? "runner default"
            : "runner default (single-call override unsupported)"
      }`
    );
    if (pv.cwd) console.log(`  Workspace:  ${pv.cwd}`);
    if (pv.baselinePrecheck) {
      console.log(
        `  Git status: ${pv.baselinePrecheck.status}${
          pv.baselinePrecheck.dirty ? ` (${pv.baselinePrecheck.dirtyCount} uncommitted)` : ""
        }`
      );
    }
    for (const w of plan.warnings) {
      console.log(`  [WARN] ${w}`);
    }
    return;
  }

  const { submitJob, waitForJobs, getJobResult } = await import("../lib/jobs.mjs");
  let sub;
  try {
    sub = await submitJob({
      target: plan.target,
      params: plan.params,
      _expectedRoute: plan.resolvedRoute,
      group_id: plan.group_id || undefined,
      job_title: plan.job_title || undefined,
    });

    if (flags.async) {
      const out = { submitted: true, ...sub, preview: plan.preview, warnings: plan.warnings };
      if (flags.json) {
        console.log(JSON.stringify(out, null, 2));
      } else {
        console.log(`[OK] Submitted async job ${sub.jobId} (target=${plan.target}, status=${sub.status})`);
        for (const w of plan.warnings) console.log(`  [WARN] ${w}`);
      }
      return;
    }

    // P1-03: Loop waitForJobs in bounded slices <= 150s (matching job_wait's strict 1..150 contract),
    // inspect `finished`/`pending`/`missing` properly, and `await getJobResult()`!
    const totalWaitSec = Math.max(5, Math.min(1800, Number(flags.timeout || 600)));
    const deadlineMs = Date.now() + totalWaitSec * 1000;
    let finalJob = null;
    let missingJob = false;

    while (true) {
      const remSec = Math.ceil((deadlineMs - Date.now()) / 1000);
      if (remSec <= 0) break;
      const sliceSec = Math.max(1, Math.min(150, remSec));
      const waited = await waitForJobs({ job_ids: [sub.jobId], mode: "all", wait_sec: sliceSec });
      if (Array.isArray(waited.missing) && waited.missing.includes(sub.jobId)) {
        missingJob = true;
        break;
      }
      if (Array.isArray(waited.finished) && waited.finished.length > 0) {
        finalJob = waited.finished[0];
        break;
      }
      if (Array.isArray(waited.pending) && waited.pending.length > 0) {
        finalJob = waited.pending[0];
      }
      if (!waited.waitExpired) break;
    }

    // R2-P2-02: Paginate full result output (bounded at 2 MiB) and check integrity before returning exit code 0!
    const MAX_CLI_RESULT_CHARS = 2 * 1024 * 1024;
    let resultPayload = null;
    let resultIntegrityOk = true;
    let cliOutputTruncated = false;
    let cliResumeOffset = null;

    if (finalJob && ["succeeded", "failed", "timed_out", "cancelled", "interrupted"].includes(finalJob.status)) {
      try {
        const firstPage = await getJobResult(sub.jobId, { offset: 0, limit: 48000 });
        if (
          !firstPage ||
          firstPage.ok === false ||
          firstPage.resultState === "missing" ||
          firstPage.resultState === "corrupt" ||
          firstPage.resultState === "expired"
        ) {
          resultIntegrityOk = false;
          resultPayload = firstPage || { ok: false, error: "Result unavailable." };
        } else {
          let fullContent = typeof firstPage.content === "string" ? firstPage.content : "";
          let hasMore = Boolean(firstPage.hasMore);
          let nextOff = firstPage.nextOffset;
          while (hasMore && Number.isInteger(nextOff) && fullContent.length < MAX_CLI_RESULT_CHARS) {
            const page = await getJobResult(sub.jobId, {
              offset: nextOff,
              limit: Math.min(48000, MAX_CLI_RESULT_CHARS - fullContent.length),
            });
            if (!page || page.ok === false) {
              resultIntegrityOk = false;
              break;
            }
            fullContent += typeof page.content === "string" ? page.content : "";
            hasMore = Boolean(page.hasMore);
            nextOff = page.nextOffset;
          }
          if (hasMore && Number.isInteger(nextOff)) {
            cliOutputTruncated = true;
            cliResumeOffset = nextOff;
          }
          resultPayload = {
            ...firstPage,
            content: fullContent,
            returnedChars: fullContent.length,
            hasMore: cliOutputTruncated,
            nextOffset: cliResumeOffset,
          };
        }
      } catch (err) {
        resultIntegrityOk = false;
        resultPayload = { ok: false, error: err?.message || String(err) };
      }
    }

    const finalStatus = missingJob ? "missing" : finalJob?.status || sub.status;
    const out = {
      jobId: sub.jobId,
      groupId: sub.groupId || null,
      target: plan.target,
      status: finalStatus,
      ...(missingJob ? { missing: true } : {}),
      ...(cliOutputTruncated ? { outputTruncated: true, nextOffset: cliResumeOffset } : {}),
      ...(!resultIntegrityOk ? { resultIntegrityError: true } : {}),
      preview: plan.preview,
      warnings: plan.warnings,
      result: resultPayload,
    };
    if (flags.json) {
      console.log(JSON.stringify(out, null, 2));
    } else {
      console.log(`Job ${out.jobId} [${out.target}] -> ${out.status}`);
      for (const w of plan.warnings) console.log(`  [WARN] ${w}`);
      const text =
        (typeof resultPayload?.content === "string" && resultPayload.content.trim()) ||
        resultPayload?.error ||
        finalJob?.error ||
        null;
      if (text) console.log(`\n${text}`);
      else if (["queued", "running", "cancelling", "cancel_failed"].includes(finalStatus)) {
        console.log(`\nJob is still ${finalStatus}. Inspect with \`agent-bridge jobs\` or \`job_status("${sub.jobId}")\`.`);
      }
      if (cliOutputTruncated) {
        console.log(
          `\n[TRUNCATED] Output exceeded ${MAX_CLI_RESULT_CHARS} chars; continue with \`job_result("${sub.jobId}", { offset: ${cliResumeOffset} })\`.`
        );
      }
      if (!resultIntegrityOk) {
        console.error(
          `\n[ERROR] Job reported "${finalStatus}" but result artifact could not be read cleanly (${resultPayload?.error || resultPayload?.resultState || "integrity error"}).`
        );
      }
    }
    if (finalStatus !== "succeeded" || !resultIntegrityOk) {
      process.exitCode = 1;
    }
  } finally {
    closeAllDbs();
  }
}

async function cmdJobs(flags) {
  assertAllowedCommandFlags(
    "jobs",
    flags,
    ["watch", "interval", "group", "project", "limit", "maxTicks", "config", "json"],
    { minPositional: 1, maxPositional: 1 }
  );
  // P2-08: Pre-validate group and project arguments BEFORE entering watch loop!
  if (flags.group !== undefined && !new RegExp(GROUP_PATTERN).test(String(flags.group))) {
    throw new Error(`Invalid --group "${flags.group}": expected pattern ${GROUP_PATTERN}.`);
  }
  if (flags.project !== undefined) {
    resolveWatchProjectKey(flags.project);
  }
  const registry = await createDefaultRegistry({ configPath: flags.config || null });
  const serverInfo = { name: "agent-bridge", version: PKG_VERSION };
  const limit = flags.limit !== undefined ? flags.limit : 15;
  const intervalMs = Math.max(500, Math.min(30_000, flags.interval !== undefined ? flags.interval : 2000));
  const maxTicks = flags.maxTicks !== undefined ? Math.max(1, flags.maxTicks) : Infinity;

  const renderOnce = () => {
    const snap = captureJobsWatchSnapshot({
      groupId: flags.group || null,
      project: flags.project || null,
      limit,
      registry,
      serverInfo,
    });
    if (flags.json) {
      console.log(JSON.stringify(snap));
    } else {
      if (flags.watch && process.stdout.isTTY) {
        process.stdout.write("\x1b[2J\x1b[H");
      }
      console.log(formatJobsWatchFrame(snap, { watch: Boolean(flags.watch), intervalMs }));
    }
  };

  if (!flags.watch) {
    try {
      renderOnce();
    } finally {
      closeAllDbs();
    }
    return;
  }

  let ticks = 0;
  let failedTicks = 0;
  let lastTickFailed = false;
  let stopped = false;
  let timer = null;

  await new Promise((resolve) => {
    const finish = () => {
      if (stopped) return;
      stopped = true;
      if (timer) clearTimeout(timer);
      process.off("SIGINT", finish);
      process.off("SIGTERM", finish);
      closeAllDbs();
      if (lastTickFailed || (ticks > 0 && failedTicks === ticks)) {
        process.exitCode = 1;
      }
      resolve();
    };
    process.on("SIGINT", finish);
    process.on("SIGTERM", finish);

    const step = () => {
      if (stopped) return;
      try {
        renderOnce();
        lastTickFailed = false;
      } catch (err) {
        failedTicks++;
        lastTickFailed = true;
        console.error(`watch tick error: ${err?.message || err}`);
      }
      ticks++;
      if (ticks >= maxTicks) {
        finish();
        return;
      }
      timer = setTimeout(step, intervalMs);
    };
    step();
  });
}

function tryOpenBrowser(url) {
  try {
    if (process.platform === "win32") {
      spawnSync(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-Command", "Start-Process -FilePath $env:AB_OPEN_URL"],
        {
          env: { ...process.env, AB_OPEN_URL: String(url) },
          stdio: "ignore",
          windowsHide: true,
          timeout: 4000,
        }
      );
    } else if (process.platform === "darwin") {
      spawnSync("open", [url], { stdio: "ignore", timeout: 3000 });
    } else {
      spawnSync("xdg-open", [url], { stdio: "ignore", timeout: 3000 });
    }
  } catch {}
}

async function cmdUi(flags) {
  assertAllowedCommandFlags(
    "ui",
    flags,
    ["port", "project", "noOpen", "config", "json", "auth", "daemon", "status", "stop", "--job", "group", "idleMs"],
    {
      minPositional: 1,
      maxPositional: 1,
    }
  );

  const modeCount = [flags.auth, flags.daemon, flags.status, flags.stop].filter(Boolean).length;
  if (modeCount > 1) {
    throw new Error("Flags --auth, --daemon, --status, and --stop are mutually exclusive.");
  }
  if (flags.project && modeCount > 0) {
    throw new Error("--project can only be used in standalone foreground mode (without --auth/--daemon/--status/--stop).");
  }

  if (flags.status) {
    const status = await getSharedWebMonitorStatus();
    closeAllDbs();
    if (flags.json) {
      console.log(JSON.stringify({ ok: true, ...status }));
    } else if (status.running) {
      console.log(`Shared Web Monitor is running at ${status.baseUrl} (pid=${status.pid}, instance=${status.instanceId}).`);
    } else {
      console.log("Shared Web Monitor is not running.");
    }
    return;
  }

  if (flags.stop) {
    const res = await stopSharedWebMonitor();
    closeAllDbs();
    if (flags.json) {
      console.log(JSON.stringify({ ok: true, ...res }));
    } else if (res.wasRunning) {
      console.log(`Stopped shared Web Monitor (pid=${res.pid}, port=${res.port}).`);
    } else {
      console.log("Shared Web Monitor was not running.");
    }
    return;
  }

  if (flags.auth) {
    const res = await issueSharedWebMonitorAuthUrl({
      jobId: flags["--job"] || null,
      groupId: flags.group || null,
      port: flags.port ?? null,
      configPath: flags.config || null,
    });
    closeAllDbs();
    if (flags.json) {
      console.log(
        JSON.stringify({
          ok: true,
          mode: "shared",
          observeOnly: true,
          pid: res.pid,
          port: res.port,
          instanceId: res.instanceId,
          baseUrl: res.baseUrl,
          targetUrl: res.targetUrl,
          token: res.token,
          authUrl: res.authUrl,
          expiresAt: res.expiresAt,
          spawned: Boolean(res.spawned),
        })
      );
    } else {
      console.log(`Agent Bridge Shared Web Monitor v${PKG_VERSION} (Observe-Only Edition)`);
      console.log(`  Loopback: ${res.baseUrl} (pid=${res.pid})`);
      console.log(`  One-time browser auth URL (valid 5 min, do not share):`);
      console.log(`    ${res.authUrl}`);
      console.log(`  One-time auth token (for IDE built-in browser / custom profile):`);
      console.log(`    ${res.token}`);
      if (!flags.noOpen) {
        tryOpenBrowser(res.authUrl);
      }
    }
    return;
  }

  if (flags.daemon) {
    const cfg = loadBridgeConfig(flags.config || null);
    const uiCfg = resolveUiConfig(cfg);
    const preferredPort = flags.port !== undefined ? flags.port : uiCfg.webMonitor.port;
    const envIdle = Number(process.env.AGENT_BRIDGE_WEB_MONITOR_IDLE_MS);
    const idleMs =
      flags.idleMs !== undefined
        ? flags.idleMs
        : Number.isFinite(envIdle) && envIdle >= 0
          ? envIdle
          : 30 * 60_000;
    const registry = await createDefaultRegistry({ configPath: flags.config || null });
    const { authTokensPath } = getWebMonitorPaths();
    let idleTimer = null;
    let shutdownFn = null;
    const resetIdleTimer = () => {
      if (idleMs <= 0) return;
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        if (shutdownFn) void shutdownFn();
      }, idleMs);
      idleTimer.unref?.();
    };

    const sidecar = await startWebMonitorSidecar({
      port: preferredPort,
      fallbackToEphemeral: true,
      project: null,
      registry,
      serverInfo: { name: "agent-bridge", version: PKG_VERSION },
      authTokensFilePath: authTokensPath,
      mode: "shared",
      dataDirHash: computeDataDirHash(),
      onActivity: resetIdleTimer,
    });

    writeSharedWebMonitorState({
      pid: process.pid,
      port: sidecar.port,
      instanceId: sidecar.instanceId,
      startedAt: new Date().toISOString(),
      mode: "shared",
      observeOnly: true,
    });
    resetIdleTimer();

    await new Promise((resolve) => {
      let closing = false;
      const shutdown = async () => {
        if (closing) return;
        closing = true;
        if (idleTimer) clearTimeout(idleTimer);
        process.off("SIGINT", shutdown);
        process.off("SIGTERM", shutdown);
        removeSharedWebMonitorState(sidecar.instanceId);
        await sidecar.close();
        closeAllDbs();
        resolve();
      };
      shutdownFn = shutdown;
      process.on("SIGINT", shutdown);
      process.on("SIGTERM", shutdown);
    });
    return;
  }

  const registry = await createDefaultRegistry({ configPath: flags.config || null });
  const sidecar = await startWebMonitorSidecar({
    port: flags.port ?? 0,
    project: flags.project || null,
    registry,
    serverInfo: { name: "agent-bridge", version: PKG_VERSION },
  });

  if (flags.json) {
    console.log(
      JSON.stringify({
        ok: true,
        mode: "observe-only",
        host: sidecar.host,
        port: sidecar.port,
        baseUrl: sidecar.baseUrl,
        bootstrapUrl: sidecar.bootstrapUrl,
        pinnedProjectKey: sidecar.pinnedProjectKey,
      })
    );
  } else {
    console.log(`Agent Bridge Standalone Web Monitor v${PKG_VERSION} (Observe-Only Edition)`);
    console.log(`  Loopback: ${sidecar.baseUrl}`);
    if (sidecar.pinnedProjectKey) {
      console.log(`  Pinned project: ${sidecar.pinnedProjectKey}`);
    }
    console.log(`  One-time startup URL (do not share):`);
    console.log(`    ${sidecar.bootstrapUrl}`);
    console.log("  Press Ctrl+C to stop.");
    if (!flags.noOpen) {
      tryOpenBrowser(sidecar.bootstrapUrl);
    }
  }

  await new Promise((resolve) => {
    let closing = false;
    const shutdown = async () => {
      if (closing) return;
      closing = true;
      process.off("SIGINT", shutdown);
      process.off("SIGTERM", shutdown);
      await sidecar.close();
      closeAllDbs();
      resolve();
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
  });
}

async function cmdGc(flags) {
  // P0-05 / P1-01: Destructive command strictly rejects ANY flag outside gc's own allowlist!
  assertAllowedCommandFlags("gc", flags, ["keep", "minAgeHours", "dryRun", "json", "config"], {
    minPositional: 1,
    maxPositional: 1,
  });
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
    case "workflow":
    case "scheduler": {
      const { workflowCli } = await import("../lib/workflow/index.mjs");
      console.log(JSON.stringify(await workflowCli(flags), null, 2));
      break;
    }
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
    case "models":
      await cmdModels(flags);
      break;
    case "presets":
      await cmdPresets(sub || "list", flags);
      break;
    case "ask":
      await cmdAsk(flags);
      break;
    case "jobs":
      await cmdJobs(flags);
      break;
    case "ui":
      await cmdUi(flags);
      break;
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
      assertAllowedCommandFlags("serve", flags, ["config"], { minPositional: 1, maxPositional: 1 });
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
