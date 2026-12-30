import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { StringDecoder } from "node:string_decoder";
import { spawn } from "node:child_process";
import {
  getLogsDir,
  getTmpDir,
  getWorktreesDir,
  getLogMode,
  normalizeWorkspaceKey,
  redactSecrets,
  redactDeep,
  pruneOldLogs,
  parsePositiveIntEnv,
} from "../lib/paths.mjs";
import { getDb, runInTransaction } from "../lib/db.mjs";
import { isPidAlive, killProcessTreeRaw } from "../lib/proc.mjs";
import { BUDGET_FIELDS, loadBridgeConfig, validateBudget } from "./config.mjs";
import { BridgeError } from "../lib/errors.mjs";

export const MAX_SYNC_TIMEOUT_SEC = parsePositiveIntEnv("AGENT_BRIDGE_SYNC_MAX_TIMEOUT_SEC", 150, {
  min: 10,
  max: 600,
});
export const MAX_JOB_TIMEOUT_SEC = 1800;
export const DEFAULT_SYNC_TIMEOUT_SEC = Math.min(150, MAX_SYNC_TIMEOUT_SEC);
export const DEFAULT_MAX_DEPTH = parsePositiveIntEnv("AGENT_BRIDGE_MAX_DEPTH", 2, {
  min: 1,
  max: 5,
});

export const MAX_STDOUT_BYTES = 8 * 1024 * 1024;
export const MAX_NDJSON_LINE_BYTES = 2 * 1024 * 1024;
export const MAX_DENIED_ACTIONS = 64;
export const STDERR_HEAD_BYTES = 8 * 1024;
export const STDERR_TAIL_BYTES = 64 * 1024;
export const SESSION_LEASE_MS = 35_000;
export const SESSION_WAIT_TIMEOUT_MS = 120_000;

export function delay(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

export function getMaxInlineChars() {
  return parsePositiveIntEnv("AGENT_BRIDGE_MAX_OUTPUT_CHARS", 24000, { min: 40, max: 200_000 });
}

export function getCallerInfo() {
  const cfg = loadBridgeConfig();
  const cfgMaxDepth = Number(cfg.policy?.maxDepth);
  const hasFileMaxDepth =
    Boolean(cfg._meta?.filePolicyPresent) &&
    Number.isInteger(cfgMaxDepth) &&
    cfgMaxDepth >= 1 &&
    cfgMaxDepth <= 5;
  const hasEnvMaxDepth =
    process.env.AGENT_BRIDGE_MAX_DEPTH !== undefined &&
    String(process.env.AGENT_BRIDGE_MAX_DEPTH).trim() !== "";
  const envMaxDepth = hasEnvMaxDepth
    ? parsePositiveIntEnv("AGENT_BRIDGE_MAX_DEPTH", DEFAULT_MAX_DEPTH, { min: 1, max: 5 })
    : null;

  // P0-04: Strict policy intersection — env var can tighten maxDepth, NEVER widen file policy!
  let effectiveMaxDepth;
  if (hasFileMaxDepth && envMaxDepth !== null) {
    effectiveMaxDepth = Math.min(cfgMaxDepth, envMaxDepth);
  } else if (hasFileMaxDepth) {
    effectiveMaxDepth = cfgMaxDepth;
  } else if (envMaxDepth !== null) {
    effectiveMaxDepth = envMaxDepth;
  } else {
    effectiveMaxDepth = Number.isInteger(cfgMaxDepth) && cfgMaxDepth >= 1 && cfgMaxDepth <= 5
      ? cfgMaxDepth
      : DEFAULT_MAX_DEPTH;
  }

  const caller = (process.env.BRIDGE_CALLER || "unknown").trim() || "unknown";
  const rawDepth = process.env.AGENT_BRIDGE_CALL_DEPTH;
  let depth = 0;
  if (rawDepth !== undefined && String(rawDepth).trim() !== "") {
    const parsed = Number(rawDepth);
    if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed < 0) {
      depth = effectiveMaxDepth;
    } else {
      depth = parsed;
    }
  }
  return {
    caller,
    depth,
    maxDepth: effectiveMaxDepth,
  };
}

export function getBudgetPolicy(overrides = {}, cfg = loadBridgeConfig()) {
  const problem = validateBudget(overrides);
  if (problem) throw new BridgeError("INVALID_ARGUMENTS", problem);
  const limits = {};
  for (const [key, { env }] of Object.entries(BUDGET_FIELDS)) {
    const raw = process.env[env]?.trim();
    if (raw && (!/^\d+$/.test(raw) || validateBudget({ [key]: Number(raw) }))) {
      throw new BridgeError("CONFIG_CORRUPT", `Invalid budget limit in ${env}.`);
    }
    limits[key] = Math.min(cfg.policy[key], raw ? Number(raw) : Infinity, overrides[key] ?? Infinity);
  }
  return limits;
}

export function getSandboxPolicyInfo() {
  const cfg = loadBridgeConfig();
  const corruptConfig = Boolean(cfg._meta?.corruptConfig);
  if (corruptConfig) {
    return {
      allowDangerous: false,
      applyApproval: "require_human",
      maxSandbox: "read-only",
      invalidMaxSandboxConfig: true,
      corruptConfig: true,
      configError: cfg._meta?.loadError || "Corrupt bridge.config.json",
      allowedRoots: [],
    };
  }

  const validModes = new Set(["read-only", "workspace-write", "danger-full-access"]);
  const rawEnvApproval = process.env.AGENT_BRIDGE_APPLY_APPROVAL;
  const envApproval = rawEnvApproval !== undefined && rawEnvApproval.trim() !== ""
    ? rawEnvApproval.trim()
    : undefined;
  const invalidApplyApproval = envApproval !== undefined &&
    !["auto_after_verify", "require_human"].includes(envApproval);
  const rank = { "read-only": 0, "workspace-write": 1, "danger-full-access": 2 };

  // Policy intersection (FIX-01 / AB16-002): env var can tighten a file policy, NEVER silently widen it!
  const fileAllowDangerous = cfg._meta?.fileAllowDangerous;
  const envAllowDangerous =
    process.env.AGENT_BRIDGE_ALLOW_DANGEROUS !== undefined
      ? process.env.AGENT_BRIDGE_ALLOW_DANGEROUS === "1"
      : null;

  let allowDangerous = false;
  if (fileAllowDangerous === false) {
    allowDangerous = false;
  } else if (envAllowDangerous !== null) {
    allowDangerous = envAllowDangerous;
  } else if (fileAllowDangerous === true) {
    allowDangerous = true;
  }

  const hasEnvMax = process.env.AGENT_BRIDGE_MAX_SANDBOX !== undefined;
  const rawEnvMax = hasEnvMax ? process.env.AGENT_BRIDGE_MAX_SANDBOX.trim() : "";
  const fileMax = cfg._meta?.fileMaxSandbox;

  let maxSandbox;
  let invalidMaxSandboxConfig = false;

  if (hasEnvMax && rawEnvMax !== "" && !validModes.has(rawEnvMax)) {
    maxSandbox = "read-only";
    invalidMaxSandboxConfig = true;
  } else {
    const candidates = [];
    if (fileMax && validModes.has(fileMax)) candidates.push(fileMax);
    if (hasEnvMax && rawEnvMax !== "" && validModes.has(rawEnvMax)) candidates.push(rawEnvMax);
    if (candidates.length === 0) {
      maxSandbox = allowDangerous ? "danger-full-access" : "workspace-write";
    } else {
      // Take the most restrictive (lowest rank) policy across file and env
      maxSandbox = candidates.reduce((a, b) => (rank[a] <= rank[b] ? a : b));
    }
  }

  const envRoots = (process.env.AGENT_BRIDGE_ALLOWED_ROOTS || "")
    .split(path.delimiter)
    .map((s) => s.trim())
    .filter(Boolean);
  const cfgRoots = Array.isArray(cfg.policy?.allowedRoots)
    ? cfg.policy.allowedRoots.map((s) => String(s).trim()).filter(Boolean)
    : [];
  // P0-04: Expose both file and env roots so path enforcement validates strict intersection
  const allowedRoots =
    cfgRoots.length > 0 && envRoots.length > 0
      ? [...new Set([...cfgRoots, ...envRoots])]
      : envRoots.length > 0
        ? envRoots
        : cfgRoots;

  return {
    allowDangerous,
    applyApproval: invalidApplyApproval || envApproval === "require_human" ||
      cfg.policy.applyApproval === "require_human" ? "require_human" : "auto_after_verify",
    invalidApplyApproval,
    maxSandbox,
    invalidMaxSandboxConfig,
    corruptConfig: false,
    allowedRoots,
    fileAllowedRoots: cfgRoots,
    envAllowedRoots: envRoots,
    allowedRootsPolicyMode:
      cfgRoots.length > 0 && envRoots.length > 0
        ? "intersection"
        : allowedRoots.length > 0
          ? "restricted"
          : "unrestricted",
  };
}

export function assertConfigHealthyForExecution() {
  const cfg = loadBridgeConfig();
  if (cfg._meta?.corruptConfig) {
    throw new Error(
      `CONFIG_CORRUPT: Refusing execution while bridge config "${cfg._meta.configPath}" is invalid (${cfg._meta.loadError}). Fix the config or run \`agent-bridge doctor\`.`
    );
  }
}

export function assertCallGuard(targetAgent) {
  assertConfigHealthyForExecution();
  const { caller, depth, maxDepth } = getCallerInfo();
  if (depth >= maxDepth) {
    throw new Error(
      `Recursive agent call blocked: current AGENT_BRIDGE_CALL_DEPTH=${depth} reached limit (${maxDepth}). Finish the task directly or post a handoff to the shared board instead.`
    );
  }
  if (caller === targetAgent) {
    throw new Error(
      `Self-call blocked: caller "${caller}" is not allowed to invoke "${targetAgent}" through agent-bridge.`
    );
  }
}

export function enforceSandboxPolicy(requestedSandbox) {
  assertConfigHealthyForExecution();
  const valid = ["read-only", "workspace-write", "danger-full-access"];
  if (!valid.includes(requestedSandbox)) {
    throw new Error(
      `Invalid sandbox "${requestedSandbox}". Expected one of: ${valid.join(", ")}.`
    );
  }
  const { allowDangerous, maxSandbox, invalidMaxSandboxConfig } = getSandboxPolicyInfo();
  if (requestedSandbox === "danger-full-access" && !allowDangerous) {
    throw new Error(
      `Sandbox "danger-full-access" is disabled by Bridge policy. Use "read-only" or "workspace-write" (or set AGENT_BRIDGE_ALLOW_DANGEROUS=1 explicitly).`
    );
  }
  const rank = { "read-only": 0, "workspace-write": 1, "danger-full-access": 2 };
  const maxRank = rank[maxSandbox] ?? 0;
  if (rank[requestedSandbox] > maxRank) {
    throw new Error(
      `Requested sandbox "${requestedSandbox}" exceeds AGENT_BRIDGE_MAX_SANDBOX="${maxSandbox}"${
        invalidMaxSandboxConfig ? " (invalid env fell back to read-only)" : ""
      }.`
    );
  }
  return requestedSandbox;
}

export function isPathWithinRoot(realTarget, realRoot) {
  const caseInsensitive = process.platform === "win32";
  const normRoot = caseInsensitive ? realRoot.toLowerCase() : realRoot;
  const normTarget = caseInsensitive ? realTarget.toLowerCase() : realTarget;
  if (normTarget === normRoot) return true;
  const rel = path.relative(normRoot, normTarget);
  return Boolean(rel) && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function matchesAnyAllowedRoot(realTarget, roots) {
  return roots.some((root) => {
    try {
      const resolvedRoot = fs.realpathSync.native(path.resolve(root));
      return isPathWithinRoot(realTarget, resolvedRoot);
    } catch {
      return false;
    }
  });
}

export function assertPathWithinAllowedRoots(realTarget, label = "Working directory") {
  const { fileAllowedRoots = [], envAllowedRoots = [], allowedRoots = [] } = getSandboxPolicyInfo();
  const fileSet = fileAllowedRoots;
  const envSet = envAllowedRoots;

  // P0-04: Strict intersection — if BOTH file and env specify allowedRoots,
  // target MUST satisfy BOTH sets (never allow env to widen file policy)!
  if (fileSet.length > 0 && !matchesAnyAllowedRoot(realTarget, fileSet)) {
    throw new Error(`${label} "${realTarget}" is outside policy.allowedRoots (bridge.config.json).`);
  }
  if (envSet.length > 0 && !matchesAnyAllowedRoot(realTarget, envSet)) {
    throw new Error(`${label} "${realTarget}" is outside AGENT_BRIDGE_ALLOWED_ROOTS.`);
  }
  if (fileSet.length === 0 && envSet.length === 0 && allowedRoots.length > 0) {
    if (!matchesAnyAllowedRoot(realTarget, allowedRoots)) {
      throw new Error(`${label} "${realTarget}" is outside AGENT_BRIDGE_ALLOWED_ROOTS.`);
    }
  }
}

export function resolveWorkingDir(cwd) {
  const raw = cwd ? path.resolve(String(cwd)) : process.cwd();
  if (!fs.existsSync(raw) || !fs.statSync(raw).isDirectory()) {
    throw new Error(`Working directory does not exist: ${raw}`);
  }
  const realTarget = fs.realpathSync.native(raw);

  // P0-05: If resuming inside a Bridge-managed worktree, authorize via its registered repo_root
  // so restricted allowedRoots pointing only to the user's repo do not break worktree resume!
  let authorizedViaManagedWorktree = false;
  try {
    const realWtBase = fs.realpathSync.native(getWorktreesDir());
    if (isPathWithinRoot(realTarget, realWtBase) && realTarget !== realWtBase) {
      const db = getDb();
      const row = db
        .prepare(`SELECT path, repo_root, status FROM worktrees WHERE status != 'cleaned'`)
        .all()
        .find((r) => {
          try {
            return isPathWithinRoot(realTarget, fs.realpathSync.native(path.resolve(r.path)));
          } catch {
            return false;
          }
        });
      if (row && row.repo_root && fs.existsSync(row.repo_root)) {
        const realRepoRoot = fs.realpathSync.native(path.resolve(row.repo_root));
        assertPathWithinAllowedRoots(realRepoRoot, "Managed worktree source repository");
        authorizedViaManagedWorktree = true;
      }
    }
  } catch (err) {
    if (/outside (?:AGENT_BRIDGE_ALLOWED_ROOTS|policy\.allowedRoots)/i.test(err?.message || "")) {
      throw err;
    }
  }

  if (!authorizedViaManagedWorktree) {
    assertPathWithinAllowedRoots(realTarget, "Working directory");
  }
  return realTarget;
}

export function buildChildEnv(targetCaller, extra = {}) {
  const { depth } = getCallerInfo();
  return {
    ...process.env,
    BRIDGE_CALLER: targetCaller,
    AGENT_BRIDGE_CALL_DEPTH: String(depth + 1),
    ...extra,
  };
}

export function computeDeadline(timeoutSec, allowLongTimeout = false, defaultLongTimeoutSec = 600) {
  const maxTimeout = allowLongTimeout ? MAX_JOB_TIMEOUT_SEC : MAX_SYNC_TIMEOUT_SEC;
  const fallbackSec = allowLongTimeout
    ? parsePositiveIntEnv("AGENT_BRIDGE_DEFAULT_JOB_TIMEOUT_SEC", defaultLongTimeoutSec, {
        min: 30,
        max: MAX_JOB_TIMEOUT_SEC,
      })
    : DEFAULT_SYNC_TIMEOUT_SEC;
  const hasExplicit =
    timeoutSec !== undefined &&
    timeoutSec !== null &&
    Number.isFinite(Number(timeoutSec)) &&
    Number(timeoutSec) > 0;
  const clampedTimeoutSec = Math.max(
    5,
    Math.min(maxTimeout, hasExplicit ? Number(timeoutSec) : fallbackSec)
  );
  return {
    maxTimeout,
    clampedTimeoutSec,
    deadlineMs: Date.now() + clampedTimeoutSec * 1000,
  };
}

export function findExecutableInPath(names) {
  const pathEnv = process.env.PATH || process.env.Path || "";
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    for (const name of names) {
      const candidate = path.join(dir, name);
      try {
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
          return candidate;
        }
      } catch {}
    }
  }
  return null;
}

class ByteTailBuffer {
  constructor(maxBytes) {
    this.maxBytes = maxBytes;
    this.chunks = [];
    this.totalBytes = 0;
  }
  push(buf) {
    if (!buf || buf.length === 0) return;
    this.chunks.push(buf);
    this.totalBytes += buf.length;
    while (this.totalBytes > this.maxBytes && this.chunks.length > 1) {
      const removed = this.chunks.shift();
      this.totalBytes -= removed.length;
    }
    if (this.totalBytes > this.maxBytes && this.chunks.length === 1) {
      this.chunks[0] = this.chunks[0].subarray(this.chunks[0].length - this.maxBytes);
      this.totalBytes = this.chunks[0].length;
    }
  }
  toString() {
    if (this.chunks.length === 0) return "";
    return Buffer.concat(this.chunks, this.totalBytes).toString("utf8");
  }
}

class ByteHeadBuffer {
  constructor(maxBytes) {
    this.maxBytes = maxBytes;
    this.chunks = [];
    this.totalBytes = 0;
    this.overflow = false;
  }
  push(buf) {
    if (!buf || buf.length === 0) return;
    if (this.totalBytes >= this.maxBytes) {
      this.overflow = true;
      return;
    }
    const remaining = this.maxBytes - this.totalBytes;
    if (buf.length <= remaining) {
      this.chunks.push(buf);
      this.totalBytes += buf.length;
    } else {
      this.chunks.push(buf.subarray(0, remaining));
      this.totalBytes += remaining;
      this.overflow = true;
    }
  }
  toString() {
    if (this.chunks.length === 0) return "";
    return Buffer.concat(this.chunks, this.totalBytes).toString("utf8");
  }
}

export function budgetTimeoutError() {
  return Object.assign(new Error("Execution budget deadline exceeded."), { code: "BUDGET_TIMEOUT" });
}

export function isBudgetTimeout(signal) {
  return signal?.aborted && signal.reason?.code === "BUDGET_TIMEOUT";
}

export function runSubprocess({
  command,
  args,
  cwd,
  env,
  stdinText = null,
  onStdinReady = null,
  timeoutSec = DEFAULT_SYNC_TIMEOUT_SEC,
  maxTimeoutSec = MAX_SYNC_TIMEOUT_SEC,
  deadlineMs = null,
  signal = null,
  onSpawn = null,
  onStdoutLine = null,
  killTreeFn = null,
  isAliveFn = isPidAlive,
  forceSettleMs = 2000,
}) {
  let clampedTimeoutMs =
    Math.max(5, Math.min(maxTimeoutSec, Number(timeoutSec) || DEFAULT_SYNC_TIMEOUT_SEC)) *
    1000;
  if (typeof deadlineMs === "number" && Number.isFinite(deadlineMs)) {
    const remainingMs = deadlineMs - Date.now();
    if (remainingMs <= 0) {
      return Promise.resolve({
        exitCode: -1,
        timedOut: true,
        cancelled: false,
        stdoutOverflow: false,
        childExitConfirmed: true,
        terminationStatus: "confirmed",
        terminationReason: "deadline_before_start",
        terminationUnconfirmed: false,
        durationMs: 0,
        stdout: "",
        stderrHead: "",
        stderrTail: "Deadline exceeded before subprocess start.",
      });
    }
    clampedTimeoutMs = Math.min(clampedTimeoutMs, remainingMs);
  }

  return new Promise((resolve) => {
    if (signal?.aborted) {
      const expired = isBudgetTimeout(signal);
      resolve({
        exitCode: -1,
        timedOut: expired,
        cancelled: !expired,
        stdoutOverflow: false,
        childExitConfirmed: true,
        terminationStatus: "confirmed",
        terminationReason: expired ? "deadline_before_start" : "cancelled_before_start",
        terminationUnconfirmed: false,
        durationMs: 0,
        stdout: "",
        stderrHead: "",
        stderrTail: expired ? signal.reason.message : "Cancelled before start.",
      });
      return;
    }

    const start = Date.now();
    const stdoutBuf = new ByteHeadBuffer(MAX_STDOUT_BYTES);
    const stderrHeadBuf = new ByteHeadBuffer(STDERR_HEAD_BYTES);
    const stderrTailBuf = new ByteTailBuffer(STDERR_TAIL_BYTES);
    const stdoutDecoder = onStdoutLine ? new StringDecoder("utf8") : null;
    let lineRemainder = "";
    let lineRemainderBytes = 0;
    let droppingOversizedLine = false;
    let stdoutLineOverflow = false;
    let timedOut = false;
    let cancelled = false;
    let settled = false;
    let childExited = false;
    let spawnErrored = false;
    let terminationReason = null;
    let terminationUnconfirmed = false;
    let treeKillPending = false;
    let treeUnconfirmed = false;
    let deferredClose = null;
    let killTimer = null;

    const isPosix = process.platform !== "win32";
    const child = spawn(command, args, {
      cwd,
      env,
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      // P1-05: On POSIX, place spawned CLI adapters in their own process group so `-pid` kills
      // the entire descendant tree cleanly without harming the worker process.
      ...(isPosix ? { detached: true } : {}),
    });

    if (onSpawn && child.pid) {
      try {
        onSpawn(child.pid);
      } catch {}
    }

    const finish = (code, { forced = false } = {}) => {
      if (settled) return;
      // The launcher may close before taskkill reports whether descendants
      // were stopped. Wait for both pieces of evidence, in either order.
      if (treeKillPending) {
        deferredClose = { code };
        return;
      }
      settled = true;
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      if (signal) signal.removeEventListener("abort", onAbort);
      try {
        child.stdout?.removeAllListeners("data");
        child.stderr?.removeAllListeners("data");
      } catch {}
      if (forced) {
        try {
          child.stdin?.destroy();
          child.stdout?.destroy();
          child.stderr?.destroy();
        } catch {}
      }
      if (onStdoutLine) {
        const trailing = stdoutDecoder ? stdoutDecoder.end() : "";
        if (trailing && !droppingOversizedLine) {
          lineRemainder += trailing;
        }
        if (lineRemainder.trim() && !droppingOversizedLine) {
          try {
            onStdoutLine(lineRemainder);
          } catch {}
        }
        lineRemainder = "";
        lineRemainderBytes = 0;
      }

      const pidStillAlive = !childExited && !spawnErrored && Boolean(child.pid) && isAliveFn(child.pid);
      const exitConfirmed = childExited || spawnErrored || !pidStillAlive;
      const unconfirmed = Boolean(terminationUnconfirmed || (forced && !exitConfirmed));
      const termStatus =
        timedOut || cancelled
          ? unconfirmed
            ? "unconfirmed"
            : "confirmed"
          : "normal";

      resolve({
        exitCode: code ?? -1,
        timedOut,
        cancelled,
        stdoutOverflow: stdoutBuf.overflow || stdoutLineOverflow,
        childExitConfirmed: !unconfirmed && exitConfirmed,
        terminationStatus: termStatus,
        terminationReason,
        terminationUnconfirmed: unconfirmed,
        ...(treeUnconfirmed ? { treeUnconfirmed: true } : {}),
        durationMs: Date.now() - start,
        stdout: stdoutBuf.toString(),
        stderrHead: stderrHeadBuf.toString(),
        stderrTail: stderrTailBuf.toString(),
      });
    };

    const terminate = async (reason) => {
      if (terminationReason || settled) return;
      timedOut = reason === "timeout";
      cancelled = reason === "cancel";
      terminationReason = reason;
      treeKillPending = true;
      let killed = false;
      try {
        if (!childExited) killed = Boolean(await (killTreeFn ?? killProcessTreeRaw)(child.pid));
      } catch {}
      treeKillPending = false;
      if (!killed) {
        treeUnconfirmed = true;
        terminationUnconfirmed = true;
        // A handle can stop our launcher, never prove termination of its tree.
        if (!killTreeFn && process.platform === "win32" && !childExited) {
          try { child.kill("SIGKILL"); } catch {}
        }
      }
      if (deferredClose) return finish(deferredClose.code);
      if (!settled && !killTimer) {
        killTimer = setTimeout(() => {
          const stillAlive = !childExited && Boolean(child.pid) && isAliveFn(child.pid);
          if (!killed || stillAlive) {
            terminationUnconfirmed = true;
          }
          stderrTailBuf.push(
            Buffer.from(
              `\n[agent-bridge] Forced settlement after ${reason} cleanup (exitConfirmed=${!terminationUnconfirmed}).`,
              "utf8"
            )
          );
          finish(-1, { forced: true });
        }, Math.max(50, Number(forceSettleMs) || 2000));
      }
    };

    const timer = setTimeout(() => {
      terminate("timeout");
    }, clampedTimeoutMs);

    const onAbort = () => {
      terminate(isBudgetTimeout(signal) ? "timeout" : "cancel");
    };
    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }

    child.stdin.on("error", () => {});
    child.stdout.on("error", () => {});
    child.stderr.on("error", () => {});

    child.stdout.on("data", (buf) => {
      if (onStdoutLine) {
        const decoded = stdoutDecoder.write(buf);
        const parts = decoded.split(/\r?\n/);
        for (let i = 0; i < parts.length; i++) {
          const piece = parts[i];
          const isLineEnd = i < parts.length - 1;
          if (!droppingOversizedLine) {
            const pieceBytes = Buffer.byteLength(piece, "utf8");
            if (lineRemainderBytes + pieceBytes > MAX_NDJSON_LINE_BYTES) {
              stdoutLineOverflow = true;
              droppingOversizedLine = true;
              lineRemainder = "";
              lineRemainderBytes = 0;
            } else {
              lineRemainder += piece;
              lineRemainderBytes += pieceBytes;
            }
          }
          if (isLineEnd) {
            if (!droppingOversizedLine && lineRemainder.length > 0) {
              try {
                onStdoutLine(lineRemainder);
              } catch {}
            }
            lineRemainder = "";
            lineRemainderBytes = 0;
            droppingOversizedLine = false;
          }
        }
      } else {
        stdoutBuf.push(buf);
      }
    });

    child.stderr.on("data", (buf) => {
      stderrHeadBuf.push(buf);
      stderrTailBuf.push(buf);
    });

    child.on("error", (err) => {
      spawnErrored = true;
      stderrTailBuf.push(Buffer.from(`\nSpawn error: ${err.message}`, "utf8"));
      finish(-1);
    });

    child.on("exit", () => {
      childExited = true;
    });

    child.on("close", (code) => {
      childExited = true;
      finish(code);
    });

    try {
      if (stdinText !== null && stdinText !== undefined) {
        child.stdin.write(stdinText, "utf8");
      }
      if (onStdinReady) onStdinReady(child.stdin);
      else child.stdin.end();
    } catch {}
  });
}

export async function runGitAsync(args, cwd, { timeoutSec = 20, signal = null } = {}) {
  return await runSubprocess({
    command: "git",
    args,
    cwd,
    env: process.env,
    stdinText: null,
    timeoutSec,
    maxTimeoutSec: 60,
    signal,
  });
}

export async function inspectGitSummary(cwd, signal = null, baseCommit = null) {
  const statusRes = await runGitAsync(["status", "--porcelain=v1", "-z", "--untracked-files=all"], cwd, { signal });
  if (statusRes.exitCode !== 0 || statusRes.timedOut || statusRes.cancelled || statusRes.stdoutOverflow) {
    return null;
  }
  const staged = [], unstaged = [], untracked = [];
  const uniqueFiles = new Set(), stagedPaths = new Set();
  const entries = parsePorcelainZ(statusRes.stdout, cwd);
  for (const { code, relPath } of entries) {
    uniqueFiles.add(relPath);
    if (code === "??") untracked.push(relPath);
    else {
      if (code[0] !== " ") {
        staged.push(`${code[0]} ${relPath}`);
        stagedPaths.add(relPath);
      }
      if (code[1] !== " ") unstaged.push(`${code[1]} ${relPath}`);
    }
  }
  const stagedWorktreeDivergence = entries.some(e => e.code[1] !== " " && stagedPaths.has(e.relPath));
  if (baseCommit) {
    const committed = await runGitAsync(["diff", "--name-only", "-z", baseCommit, "HEAD"], cwd, { signal });
    if (committed.exitCode !== 0 || committed.stdoutOverflow || committed.timedOut || committed.cancelled) return null;
    for (const file of committed.stdout.split("\0")) if (file) uniqueFiles.add(file);
  }
  const diffStatRes = await runGitAsync(["diff", "HEAD", "--stat"], cwd, { signal });
  const branchRes = await runGitAsync(["rev-parse", "--abbrev-ref", "HEAD"], cwd, { signal });
  const headRes = await runGitAsync(["rev-parse", "HEAD"], cwd, { signal });
  const changedFiles = [...staged, ...unstaged, ...untracked.map((f) => `?? ${f}`)];
  return {
    branch: branchRes.exitCode === 0 ? (branchRes.stdout || "").trim() : null,
    headCommit: headRes.exitCode === 0 ? (headRes.stdout || "").trim() : null,
    staged: staged.slice(0, 50),
    unstaged: unstaged.slice(0, 50),
    untracked: untracked.slice(0, 50),
    changedFiles: changedFiles.slice(0, 50),
    changedFileCount: uniqueFiles.size,
    stagedWorktreeDivergence,
    diffStat: diffStatRes.exitCode === 0 ? (diffStatRes.stdout || "").trim() : "",
  };
}

export async function resolveStrictGitCommitRef(ref, workdir, label, signal = null) {
  if (typeof ref !== "string" || !ref.trim()) {
    throw new Error(`Invalid Git ${label}: must be a non-empty string.`);
  }
  const clean = ref.trim();
  if (clean.startsWith("-") || !/^[A-Za-z0-9._/~^@{}+-]+$/.test(clean) || clean.includes("..")) {
    throw new Error(
      `Invalid Git ${label} "${clean}": must be a valid branch/tag/commit ref without flags or ranges.`
    );
  }
  const check = await runGitAsync(["rev-parse", "--verify", "--quiet", `${clean}^{commit}`], workdir, {
    signal,
  });
  if (check.exitCode !== 0) {
    throw new Error(`Git ${label} "${clean}" did not resolve to a valid commit in "${workdir}".`);
  }
  const sha = (check.stdout || "").trim();
  if (!/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i.test(sha)) {
    throw new Error(`Unexpected resolved SHA for ${label} "${clean}".`);
  }
  return { original: clean, sha };
}

export function parsePorcelainZ(rawStdout, rootDir) {
  const entries = [];
  const tokens = String(rawStdout || "").split("\0");
  for (let i = 0; i < tokens.length; i++) {
    const entry = tokens[i];
    if (!entry || entry.length < 4) continue;
    const code = entry.slice(0, 2);
    const relPath = entry.slice(3);
    let origPath = null;
    if (code[0] === "R" || code[0] === "C" || code[1] === "R" || code[1] === "C") {
      origPath = tokens[i + 1] || null;
      i++;
    }
    entries.push({
      code,
      relPath,
      ...(origPath ? { origPath } : {}),
      absPath: path.join(rootDir, relPath),
    });
  }
  return entries;
}

export async function readWorktreeBaseline(repoDir, signal = null) {
  const options = { signal };
  const [head, status] = await Promise.all([
    runGitAsync(["rev-parse", "--verify", "HEAD"], repoDir, options).catch(() => null),
    runGitAsync(["--no-optional-locks", "status", "--porcelain=v1", "-z", "--untracked-files=all"], repoDir, options).catch(() => null),
  ]);
  const valid = (res) => res?.exitCode === 0 && !res.stdoutOverflow && !res.cancelled && !res.timedOut;
  const baseCommit = valid(head) ? head.stdout.trim() : null;
  if (!valid(status) || !baseCommit) {
    return {
      baseCommit, gitStatusKnown: false, targetDirty: "unknown",
      stagedCount: null, unstagedCount: null, untrackedCount: null,
      files: [], totalFiles: null, truncated: false,
      warning: "Cannot verify Git baseline. Only committed HEAD can be used. Local changes are not copied.",
    };
  }
  const entries = parsePorcelainZ(status.stdout, repoDir);
  const tracked = entries.filter(e => e.code !== "??");
  return {
    baseCommit, gitStatusKnown: true, targetDirty: entries.length > 0,
    stagedCount: tracked.filter(e => e.code[0] !== " ").length,
    unstagedCount: tracked.filter(e => e.code[1] !== " ").length,
    untrackedCount: entries.length - tracked.length,
    files: entries.slice(0, 50).map(({ code, relPath }) => ({ code, path: redactSecrets(relPath) })),
    totalFiles: entries.length, truncated: entries.length > 50,
    warning: entries.length ? "Worktree starts at committed HEAD. Staged, unstaged and untracked changes are not copied." : null,
  };
}

export async function createManagedWorktree(repoDir, prefix, {
  signal = null, jobId = null, onEvent = null, integration = null,
} = {}) {
  const topRes = await runGitAsync(["rev-parse", "--show-toplevel"], repoDir, { signal });
  if (topRes.exitCode !== 0) {
    throw new Error(
      `worktree=true requires a Git repository, but "${repoDir}" is not inside one.`
    );
  }
  const commonDirRes = await runGitAsync(["rev-parse", "--git-common-dir"], repoDir, { signal });
  if (commonDirRes.exitCode !== 0 || !(commonDirRes.stdout || "").trim()) {
    throw new Error(
      `Failed to resolve Git common directory for "${repoDir}": ${(commonDirRes.stderrTail || "").trim()}`
    );
  }
  const repoRoot = fs.realpathSync.native((topRes.stdout || "").trim());
  assertPathWithinAllowedRoots(repoRoot, "Derived Git repository root");

  const gitCommonDir = fs.realpathSync.native(
    path.resolve(repoDir, (commonDirRes.stdout || "").trim())
  );
  assertPathWithinAllowedRoots(gitCommonDir, "Derived Git common dir");

  const baseline = await readWorktreeBaseline(repoRoot, signal);
  const { baseCommit } = baseline;
  if (!baseCommit) throw new Error("Failed to resolve HEAD commit for worktree creation.");
  if (integration && (baseCommit !== integration.targetHead || baseline.targetDirty !== false)) {
    throw new BridgeError("WORKTREE_APPLY_CONFLICT", "Target changed before integration. Repeat preflight.");
  }

  const stamp = new Date().toISOString().replace(/[-:T.Z]/g, "").slice(0, 14);
  const rand = crypto.randomBytes(3).toString("hex");
  const branch = `collab/${prefix}-${stamp}-${rand}`;
  const wtBase = getWorktreesDir();
  const wtPath = path.join(wtBase, `${prefix}-${stamp}-${rand}`);

  const addRes = await runGitAsync(["worktree", "add", "-b", branch, wtPath, baseCommit], repoRoot, {
    signal,
  });
  if (addRes.exitCode !== 0) {
    throw new Error(
      `Failed to create Git worktree: ${(addRes.stderrTail || addRes.stdout || "").trim()}`
    );
  }

  const wt = {
    path: wtPath,
    branch,
    repoRoot,
    gitCommonDir,
    baseline,
    baseCommit,
    sharedGitCommonDir: true,
  };

  const now = new Date().toISOString();
  const { caller } = getCallerInfo();
  const repoRootKey = normalizeWorkspaceKey(repoRoot);
  try {
    runInTransaction((db) => {
      db.prepare(`
        INSERT OR REPLACE INTO worktrees
          (path, branch, repo_root, repo_root_key, base_commit, owner_job_id, current_job_id, owner_caller, status, revision, created_at, updated_at,
           baseline_json, kind, operation, operation_token, operation_started_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', 1, ?, ?, ?, ?, ?, ?, ?)
      `).run(wtPath, branch, repoRoot, repoRootKey, baseCommit, jobId, jobId, caller, now, now,
        JSON.stringify(baseline), integration ? "integration" : "task",
        integration ? "integrating" : null, integration?.token ?? null, integration ? now : null);
      if (jobId) {
        db.prepare(`UPDATE jobs SET worktree_id = ?, meta_json = json_set(meta_json, '$.baseline', json(?))
          WHERE job_id = ?`).run(wtPath, JSON.stringify(baseline), jobId);
      }
    });
  } catch (dbErr) {
    await safeCleanupEmptyWorktree(wt);
    throw new Error(`Failed to register worktree in SQLite: ${dbErr?.message || String(dbErr)}`);
  }

  onEvent?.({
    source: "bridge", kind: "worktree_baseline", title: "Worktree created from HEAD",
    data: baseline, ...(baseline.warning ? { text: baseline.warning } : {}),
  });
  return wt;
}

export function updateWorktreeRecordStatus(wtPath, status) {
  try {
    const res = runInTransaction((db) =>
      db
        .prepare(
          `UPDATE worktrees SET status = ?, revision = revision + 1, updated_at = ? WHERE path = ?`
        )
        .run(status, new Date().toISOString(), wtPath)
    );
    return Number(res?.changes || 0);
  } catch {
    return 0;
  }
}

export async function safeCleanupEmptyWorktree(
  wt,
  { inspectGitSummaryFn = inspectGitSummary, runGitFn = runGitAsync } = {}
) {
  if (!wt) return { cleaned: false, reason: "no_worktree" };
  try {
    // P1-08: Never auto-clean a worktree if a delivery operation or ANOTHER active job is using it!
    try {
      const db = getDb();
      const wtRow = db
        .prepare(`SELECT path, operation, operation_started_at, owner_job_id FROM worktrees WHERE path = ?`)
        .get(wt.path);
      if (wtRow?.operation) {
        const startedMs = wtRow.operation_started_at ? Date.parse(wtRow.operation_started_at) : 0;
        if (!startedMs || Date.now() - startedMs < 15 * 60 * 1000) {
          return { cleaned: false, preserved: true, reason: "operation_busy" };
        }
      }
      const otherActive = db
        .prepare(
          `SELECT job_id FROM jobs
           WHERE status IN ('queued', 'running', 'cancelling', 'cancel_failed')
             AND worktree_id = ?
             AND job_id != ?`
        )
        .all(wt.path, wt.ownerJobId || "");
      if (otherActive.length > 0) {
        return { cleaned: false, preserved: true, reason: "active_jobs_present" };
      }
    } catch {}

    const summary = await inspectGitSummaryFn(wt.path);
    // Strict positive proof (FIX-06 / I7): HEAD AND branch MUST BOTH be resolved and verified!
    if (!summary || !wt.baseCommit || !summary.headCommit || !summary.branch) {
      updateWorktreeRecordStatus(wt.path, "cleanup_required");
      return {
        cleaned: false,
        cleanupRequired: true,
        reason: "clean_state_not_proven",
        ...(summary ? { summary } : {}),
      };
    }

    const hasNewCommits = summary.headCommit !== wt.baseCommit;
    if (hasNewCommits || summary.changedFileCount > 0) {
      updateWorktreeRecordStatus(wt.path, "preserved");
      return {
        cleaned: false,
        preserved: true,
        hasNewCommits,
        summary,
        reason: hasNewCommits ? "new_commits_preserved" : "working_tree_changes_preserved",
      };
    }

    if (wt.branch && summary.branch !== wt.branch) {
      updateWorktreeRecordStatus(wt.path, "cleanup_required");
      return {
        cleaned: false,
        cleanupRequired: true,
        summary,
        reason: "branch_mismatch",
      };
    }

    // P0-01: Verify no untracked ignored files exist right before auto-removing a failed empty worktree!
    const ignoredRes = await runGitFn(
      ["--no-optional-locks", "ls-files", "--others", "--ignored", "--exclude-standard", "-z"],
      wt.path
    );
    if (
      ignoredRes.exitCode !== 0 ||
      ignoredRes.stdoutOverflow ||
      String(ignoredRes.stdout || "").replace(/\0/g, "").trim().length > 0
    ) {
      updateWorktreeRecordStatus(wt.path, "cleanup_required");
      return {
        cleaned: false,
        preserved: true,
        cleanupRequired: true,
        summary,
        reason: "ignored_files_preserved",
      };
    }

    const rmRes = await runGitFn(["worktree", "remove", wt.path], wt.repoRoot);
    if (rmRes.exitCode !== 0) {
      updateWorktreeRecordStatus(wt.path, "cleanup_required");
      return {
        cleaned: false,
        cleanupRequired: true,
        reason: "worktree_remove_failed",
        detail: (rmRes.stderrTail || "").trim(),
      };
    }

    const brRes = await runGitFn(["branch", "-d", wt.branch], wt.repoRoot);
    if (brRes.exitCode !== 0) {
      updateWorktreeRecordStatus(wt.path, "cleanup_required");
      return {
        cleaned: false,
        cleanupRequired: true,
        reason: "branch_delete_failed",
        detail: (brRes.stderrTail || "").trim(),
      };
    }

    updateWorktreeRecordStatus(wt.path, "cleaned");
    return { cleaned: true, branch: wt.branch };
  } catch (err) {
    updateWorktreeRecordStatus(wt.path, "cleanup_required");
    return {
      cleaned: false,
      cleanupRequired: true,
      reason: "exception",
      detail: err?.message || String(err),
    };
  }
}

export async function finalizeWorktreeAfterRun(
  createdWorktree,
  ok,
  { preserveIfResumable = false, terminationUnconfirmed = false } = {}
) {
  if (!createdWorktree) return undefined;
  const result = await finalizeWorktreeState(createdWorktree, ok, { preserveIfResumable, terminationUnconfirmed });
  return { ...result, baseline: createdWorktree.baseline };
}

async function finalizeWorktreeState(createdWorktree, ok, { preserveIfResumable, terminationUnconfirmed }) {
  if (terminationUnconfirmed) {
    // P0-01: Never remove a worktree while child process exit is unconfirmed!
    updateWorktreeRecordStatus(createdWorktree.path, "preserved");
    return {
      path: createdWorktree.path,
      branch: createdWorktree.branch,
      repoRoot: createdWorktree.repoRoot,
      baseCommit: createdWorktree.baseCommit,
      sharedGitCommonDir: true,
      preserved: true,
      cleanupRequired: true,
      cleanupReason: "termination_unconfirmed",
      ...((await inspectGitSummary(createdWorktree.path, null, createdWorktree.baseCommit)) || {}),
    };
  }
  if (!ok && preserveIfResumable) {
    // P0-05: Keep isolated worktree intact for resumable timed-out runs even if no files changed yet
    updateWorktreeRecordStatus(createdWorktree.path, "preserved");
    return {
      path: createdWorktree.path,
      branch: createdWorktree.branch,
      repoRoot: createdWorktree.repoRoot,
      baseCommit: createdWorktree.baseCommit,
      sharedGitCommonDir: true,
      preserved: true,
      cleanupReason: "resumable_timeout_preserved",
      ...((await inspectGitSummary(createdWorktree.path, null, createdWorktree.baseCommit)) || {}),
    };
  }
  if (!ok) {
    const cleanup = await safeCleanupEmptyWorktree(createdWorktree);
    return cleanup.cleaned
      ? { cleaned: true, branch: createdWorktree.branch }
      : {
          path: createdWorktree.path,
          branch: createdWorktree.branch,
          repoRoot: createdWorktree.repoRoot,
          baseCommit: createdWorktree.baseCommit,
          sharedGitCommonDir: true,
          preserved: Boolean(cleanup.preserved),
          cleanupRequired: Boolean(cleanup.cleanupRequired),
          cleanupReason: cleanup.reason,
          ...(cleanup.summary || (await inspectGitSummary(createdWorktree.path, null, createdWorktree.baseCommit)) || {}),
        };
  }
  updateWorktreeRecordStatus(createdWorktree.path, "preserved");
  return {
    path: createdWorktree.path,
    branch: createdWorktree.branch,
    repoRoot: createdWorktree.repoRoot,
    baseCommit: createdWorktree.baseCommit,
    sharedGitCommonDir: true,
    ...((await inspectGitSummary(createdWorktree.path, null, createdWorktree.baseCommit)) || {}),
  };
}

export function getWorktreesSummary() {
  try {
    const db = getDb();
    const rows = db.prepare(`SELECT status, COUNT(*) AS cnt FROM worktrees GROUP BY status`).all();
    const counts = {
      active: 0,
      preserved: 0,
      reviewing: 0,
      applied: 0,
      cleaned: 0,
      cleanup_required: 0,
    };
    let total = 0;
    for (const r of rows) {
      if (counts[r.status] !== undefined) counts[r.status] = Number(r.cnt);
      total += Number(r.cnt);
    }
    return { total, counts };
  } catch {
    return { total: 0, counts: {} };
  }
}

const SAFE_METADATA_LOG_KEYS = [
  "timestamp",
  "caller",
  "depth",
  "tool",
  "ok",
  "executionStatus",
  "verificationStatus",
  "exitCode",
  "httpStatus",
  "timedOut",
  "cancelled",
  "stdoutOverflow",
  "durationMs",
  "cwd",
  "requestedSandbox",
  "effectiveSandbox",
  "isolation",
  "provider",
  "model",
  "modelIdentity",
  "effort",
  "mode",
  "sessionId",
  "status",
  "sawFinal",
  "numTurns",
  "usage",
  "tokensUsed",
  "totalCostUsd",
  "worktree",
];

export function writeCallLog(record) {
  try {
    const logsDir = getLogsDir();
    const cfg = loadBridgeConfig();
    const logMode = getLogMode(cfg.policy?.logMode);
    const stamp = new Date().toISOString().replace(/[-:T.Z]/g, "").slice(0, 14);
    const rand = crypto.randomBytes(3).toString("hex");
    const logFile = path.join(logsDir, `call-${stamp}-${record.tool}-${rand}.json`);
    const { promptPreview, fullText, stderrTail } = record;

    // Explicit field whitelist in default metadata-only mode (FIX-07 / AB16-015):
    // NO stderrTail, NO promptPreview, NO fullText, NO raw endpoint URL!
    const safeMeta = {};
    for (const k of SAFE_METADATA_LOG_KEYS) {
      if (record[k] !== undefined) {
        safeMeta[k] = redactDeep(record[k]);
      }
    }

    const payload = {
      logMode,
      ...safeMeta,
      promptChars:
        typeof record.promptChars === "number"
          ? record.promptChars
          : (promptPreview || "").length,
      responseChars: (fullText || "").length,
    };
    if (logMode === "redacted-preview") {
      payload.promptPreview = redactSecrets((promptPreview || "").slice(0, 240));
      payload.responsePreview = redactSecrets((fullText || "").slice(0, 500));
      payload.stderrTail = redactSecrets((stderrTail || "").slice(0, 500));
    } else if (logMode === "full-debug") {
      payload.promptPreview = redactSecrets(promptPreview || "");
      payload.fullText = redactSecrets(fullText || "");
      payload.stderrTail = redactSecrets(stderrTail || "");
    }

    fs.writeFileSync(logFile, JSON.stringify(payload, null, 2) + "\n", "utf8");

    const auditLine = JSON.stringify(
      redactDeep({
        ts: record.timestamp,
        caller: record.caller,
        depth: record.depth,
        tool: record.tool,
        ok: record.ok,
        exitCode: record.exitCode,
        timedOut: record.timedOut,
        cancelled: Boolean(record.cancelled),
        durationMs: record.durationMs,
        model: record.model || null,
        sessionId: record.sessionId || null,
        cwd: record.cwd || null,
        responseChars: (fullText || "").length,
        logMode,
        logFile,
      })
    );
    fs.appendFileSync(path.join(logsDir, "audit.jsonl"), auditLine + "\n", "utf8");
    pruneOldLogs(200);
    return logFile;
  } catch {
    return null;
  }
}

export function truncateIfNeeded(text, logFile, maxCharsOverride = null) {
  const maxChars = maxCharsOverride ?? getMaxInlineChars();
  const str = typeof text === "string" ? text : "";
  if (str.length <= maxChars) {
    return { text: str, truncated: false, totalChars: str.length };
  }
  const notice = `\n...[truncated ${str.length} chars${logFile ? `; log: ${logFile}` : ""}]...\n`;
  if (maxChars <= notice.length + 16) {
    const sliceLen = Math.max(0, maxChars - 3);
    return {
      text: str.slice(0, sliceLen) + "...",
      truncated: true,
      totalChars: str.length,
    };
  }
  const budget = maxChars - notice.length;
  const headLen = Math.floor(budget * 0.75);
  const tailLen = budget - headLen;
  const result = str.slice(0, headLen) + notice + (tailLen > 0 ? str.slice(-tailLen) : "");
  return {
    text: result,
    truncated: true,
    totalChars: str.length,
  };
}

export async function withCrossProcessSessionLock(
  adapterId,
  sessionId,
  externalSignal,
  fn,
  {
    leaseMs = SESSION_LEASE_MS,
    renewIntervalMs = 10_000,
    waitTimeoutMs = SESSION_WAIT_TIMEOUT_MS,
    deadlineMs = null,
  } = {}
) {
  const cleanSessionId =
    sessionId !== undefined && sessionId !== null ? String(sessionId).trim() : "";
  if (!cleanSessionId) {
    return await fn({
      signal: externalSignal || null,
      generation: 0,
      isLeaseLost: () => false,
      assertLeaseCurrent: () => {},
    });
  }
  const compositeKey = `${adapterId}:${cleanSessionId}`;
  const ownerToken = `${process.pid}-${crypto.randomBytes(6).toString("hex")}`;
  const effectiveDeadline =
    typeof deadlineMs === "number" && Number.isFinite(deadlineMs)
      ? Math.min(Date.now() + waitTimeoutMs, deadlineMs)
      : Date.now() + waitTimeoutMs;

  let acquired = false;
  let generation = 1;

  while (!acquired) {
    if (externalSignal?.aborted) {
      if (isBudgetTimeout(externalSignal)) throw externalSignal.reason;
      throw new Error(`Cancelled while waiting for session lock "${compositeKey}".`);
    }
    if (Date.now() >= effectiveDeadline) {
      throw new Error(`Timed out waiting for session lock "${compositeKey}".`);
    }
    const now = Date.now();
    const res = runInTransaction((db) => {
      const existing = db
        .prepare(`SELECT * FROM session_locks WHERE session_id = ?`)
        .get(compositeKey);
      if (existing) {
        const expired = Number(existing.expires_at) <= now;
        const deadOwner = !isPidAlive(Number(existing.owner_pid));
        if (!expired && !deadOwner) {
          return { ok: false, generation: 0 };
        }
        db.prepare(`DELETE FROM session_locks WHERE session_id = ?`).run(compositeKey);
      }

      // Strictly monotonic persistent Fencing generation (REL-04 / I5): never resets on release!
      const genRow = db
        .prepare(`SELECT generation FROM session_generations WHERE session_id = ?`)
        .get(compositeKey);
      const nextGen = Math.max(Number(genRow?.generation || 0), Number(existing?.generation || 0)) + 1;
      db.prepare(`
        INSERT INTO session_generations (session_id, generation) VALUES (?, ?)
        ON CONFLICT(session_id) DO UPDATE SET generation = excluded.generation
      `).run(compositeKey, nextGen);

      db.prepare(`
        INSERT INTO session_locks (session_id, owner_token, owner_pid, generation, acquired_at, expires_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(compositeKey, ownerToken, process.pid, nextGen, now, now + leaseMs);
      return { ok: true, generation: nextGen };
    });
    if (res.ok) {
      acquired = true;
      generation = res.generation;
    } else {
      await delay(150);
    }
  }

  const leaseController = new AbortController();
  let leaseLost = false;
  let leaseLostReason = null;

  const assertLeaseCurrent = () => {
    // P0-03: Once leaseLost has been latched (e.g. renewal error), it is IRREVERSIBLE!
    // Even if DB row has not expired yet when callback returns normally, MUST reject stale result!
    if (leaseLost) {
      throw new Error(
        `SESSION_LEASE_LOST: ${leaseLostReason || `Session lease "${compositeKey}" (gen=${generation}) was previously lost.`}`
      );
    }
    const now = Date.now();
    const row = getDb()
      .prepare(
        `SELECT owner_token, generation, expires_at FROM session_locks WHERE session_id = ?`
      )
      .get(compositeKey);
    if (
      !row ||
      row.owner_token !== ownerToken ||
      Number(row.generation) !== generation ||
      Number(row.expires_at) <= now
    ) {
      leaseLost = true;
      leaseLostReason = `Session lease "${compositeKey}" (gen=${generation}) is no longer held or expired.`;
      if (!leaseController.signal.aborted) {
        leaseController.abort(new Error(leaseLostReason));
      }
      throw new Error(`SESSION_LEASE_LOST: ${leaseLostReason}`);
    }
  };

  const onExternalAbort = () => {
    if (!leaseController.signal.aborted) {
      leaseController.abort(externalSignal.reason);
    }
  };
  if (externalSignal) {
    if (externalSignal.aborted) onExternalAbort();
    else externalSignal.addEventListener("abort", onExternalAbort, { once: true });
  }

  const renewTimer = setInterval(() => {
    try {
      const now = Date.now();
      const nextExp = now + leaseMs;
      const updated = runInTransaction((db) => {
        // Require lease STILL unexpired when renewing (REL-04)
        const r = db
          .prepare(
            `UPDATE session_locks SET expires_at = ?
             WHERE session_id = ? AND owner_token = ? AND generation = ? AND expires_at > ?`
          )
          .run(nextExp, compositeKey, ownerToken, generation, now);
        return r.changes;
      });
      if (updated === 0) {
        leaseLost = true;
        leaseLostReason = `Session lease "${compositeKey}" (gen=${generation}) was lost, expired, or superseded.`;
        if (!leaseController.signal.aborted) {
          leaseController.abort(new Error(leaseLostReason));
        }
      }
    } catch (err) {
      leaseLost = true;
      leaseLostReason = `Session lease renewal failed for "${compositeKey}": ${err?.message || String(err)}`;
      if (!leaseController.signal.aborted) {
        leaseController.abort(new Error(leaseLostReason));
      }
    }
  }, Math.max(50, renewIntervalMs));

  try {
    const out = await fn({
      signal: leaseController.signal,
      generation,
      isLeaseLost: () => leaseLost,
      assertLeaseCurrent,
    });
    // Final fencing verification BEFORE accepting/returning result (REL-04 / I5)
    assertLeaseCurrent();
    return out;
  } catch (err) {
    if (leaseLost) {
      throw new Error(`SESSION_LEASE_LOST: ${leaseLostReason}`);
    }
    throw err;
  } finally {
    clearInterval(renewTimer);
    if (externalSignal) {
      externalSignal.removeEventListener("abort", onExternalAbort);
    }
    try {
      runInTransaction((db) => {
        db.prepare(
          `DELETE FROM session_locks WHERE session_id = ? AND owner_token = ? AND generation = ?`
        ).run(compositeKey, ownerToken, generation);
      });
    } catch {}
  }
}

export function createTempFilePath(prefix, ext) {
  return path.join(getTmpDir(), `${prefix}-${process.pid}-${crypto.randomBytes(4).toString("hex")}.${ext}`);
}
