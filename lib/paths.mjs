import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PROJECT_ROOT = path.resolve(__dirname, "..");

function safeRealpath(dir) {
  fs.mkdirSync(dir, { recursive: true });
  try {
    return fs.realpathSync.native(dir);
  } catch {
    return path.resolve(dir);
  }
}

export function getDataDir() {
  const custom = process.env.AGENT_BRIDGE_DATA_DIR;
  if (custom && custom.trim()) {
    return safeRealpath(path.resolve(custom.trim()));
  }
  const base =
    process.env.LOCALAPPDATA ||
    path.join(os.homedir(), ".local", "share") ||
    os.tmpdir();
  return safeRealpath(path.join(base, "AgentBridge"));
}

export function getDbPath() {
  if (process.env.AGENT_BRIDGE_DB_PATH) {
    const p = path.resolve(process.env.AGENT_BRIDGE_DB_PATH);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    return p;
  }
  return path.join(getDataDir(), "bridge.sqlite");
}

export function getLogsDir() {
  if (process.env.AGENT_BRIDGE_LOGS_DIR) {
    return safeRealpath(path.resolve(process.env.AGENT_BRIDGE_LOGS_DIR));
  }
  return safeRealpath(path.join(getDataDir(), "logs"));
}

export function getJobsDir() {
  return safeRealpath(path.join(getDataDir(), "jobs"));
}

export function getPayloadsDir() {
  return safeRealpath(path.join(getDataDir(), "payloads"));
}

export function getWorktreesDir() {
  return safeRealpath(path.join(getDataDir(), "worktrees"));
}

export function getTmpDir() {
  return safeRealpath(path.join(getDataDir(), "tmp"));
}

export function getConfigPath() {
  if (process.env.AGENT_BRIDGE_CONFIG_PATH && process.env.AGENT_BRIDGE_CONFIG_PATH.trim()) {
    const p = path.resolve(process.env.AGENT_BRIDGE_CONFIG_PATH.trim());
    fs.mkdirSync(path.dirname(p), { recursive: true });
    return p;
  }
  return path.join(getDataDir(), "bridge.config.json");
}

export function cleanupStaleTmpFiles(maxAgeMs = 3_600_000) {
  for (const dirGetter of [getTmpDir, getPayloadsDir]) {
    try {
      const dir = dirGetter();
      const now = Date.now();
      for (const name of fs.readdirSync(dir)) {
        const full = path.join(dir, name);
        try {
          const stat = fs.statSync(full);
          if (stat.isFile() && now - stat.mtimeMs > maxAgeMs) {
            fs.unlinkSync(full);
          }
        } catch {}
      }
    } catch {}
  }
}

export function pruneOldLogs(maxFiles = 200) {
  try {
    const dir = getLogsDir();
    const files = fs
      .readdirSync(dir)
      .filter((f) => f.startsWith("call-") && f.endsWith(".json"))
      .map((f) => {
        const full = path.join(dir, f);
        try {
          return { full, mtimeMs: fs.statSync(full).mtimeMs };
        } catch {
          return null;
        }
      })
      .filter(Boolean)
      .sort((a, b) => b.mtimeMs - a.mtimeMs);

    if (files.length > maxFiles) {
      for (const item of files.slice(maxFiles)) {
        try {
          fs.unlinkSync(item.full);
        } catch {}
      }
    }
  } catch {}
}

export function pruneOldJobFiles(maxJobs = 200) {
  try {
    const dir = getJobsDir();
    const byJob = new Map();
    for (const f of fs.readdirSync(dir)) {
      const m = f.match(/^(job-[0-9]{8}-[0-9a-f]{10,16})\.(?:result\.txt|events\.jsonl)$/);
      if (!m) continue;
      const jobId = m[1];
      const full = path.join(dir, f);
      try {
        const mtimeMs = fs.statSync(full).mtimeMs;
        const entry = byJob.get(jobId) || { files: [], latestMtimeMs: 0 };
        entry.files.push(full);
        if (mtimeMs > entry.latestMtimeMs) entry.latestMtimeMs = mtimeMs;
        byJob.set(jobId, entry);
      } catch {}
    }
    if (byJob.size <= maxJobs) return;
    const sorted = [...byJob.entries()].sort((a, b) => b[1].latestMtimeMs - a[1].latestMtimeMs);
    for (const [, entry] of sorted.slice(maxJobs)) {
      for (const full of entry.files) {
        try {
          fs.unlinkSync(full);
        } catch {}
      }
    }
  } catch {}
}

export function getLogMode(configFallback = null) {
  const raw = process.env.AGENT_BRIDGE_LOG_MODE !== undefined
    ? String(process.env.AGENT_BRIDGE_LOG_MODE).trim().toLowerCase()
    : String(configFallback || "metadata-only").trim().toLowerCase();
  if (raw === "redacted-preview" || raw === "full-debug") return raw;
  return "metadata-only";
}

export function normalizeWorkspaceKey(workspace) {
  if (!workspace || typeof workspace !== "string" || !workspace.trim()) return "";
  const resolved = path.resolve(workspace.trim());
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

const SENSITIVE_KEY_RE =
  /(?:^|[_-])(?:api[_-]?key|access[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|id[_-]?token|session[_-]?token|token|secret|password|passwd|pwd|private[_-]?key|client[_-]?secret|authorization|cookie|set[_-]?cookie|credential|credentials|bearer)(?:$|[_-])/i;
const SAFE_KEY_EXCEPTIONS = new Set([
  "progresstoken",
  "token_count",
  "tokencount",
  "tokensused",
  "totaltokens",
  "inputtokens",
  "outputtokens",
  "cachereadtokens",
  "input_tokens",
  "output_tokens",
  "cached_input_tokens",
  "cache_write_input_tokens",
  "reasoning_output_tokens",
  "prompt_tokens",
  "completion_tokens",
  "total_tokens",
  "max_tokens",
]);

function isSensitiveKeyName(key) {
  const k = String(key || "");
  if (!k) return false;
  const lower = k.toLowerCase();
  if (SAFE_KEY_EXCEPTIONS.has(lower)) return false;
  if (
    /(?:tokens(?:used|count|_count)?|token(?:_count|count))$/i.test(k) &&
    !/(?:access|refresh|auth|id|session|bearer|api)[_-]?token/i.test(k)
  ) {
    return false;
  }
  return SENSITIVE_KEY_RE.test(k);
}

function redactRegexSecrets(text) {
  return text
    .replace(/\b(sk-[A-Za-z0-9_-]{16,})\b/g, "sk-***REDACTED***")
    .replace(/\b(AIza[0-9A-Za-z_-]{20,})\b/g, "AIza***REDACTED***")
    .replace(/\b(AQ\.[A-Za-z0-9._-]{20,})\b/g, "AQ.***REDACTED***")
    .replace(/\b(gh[pousr]_[A-Za-z0-9]{20,})\b/g, "gh_***REDACTED***")
    .replace(/(Bearer\s+)[A-Za-z0-9._-]{12,}/gi, "$1***REDACTED***")
    // Quoted secret values (supports short passwords, spaces, commas, escaped quotes)
    .replace(
      /(["']?(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|id[_-]?token|token|secret|password|passwd|pwd|private[_-]?key|client[_-]?secret|authorization|cookie)["']?\s*[:=]\s*)(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')/gi,
      '$1"***REDACTED***"'
    )
    // Unquoted secret values in key=value or key: value lines
    .replace(
      /(["']?(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|id[_-]?token|token|secret|password|passwd|pwd|private[_-]?key|client[_-]?secret|authorization|cookie)["']?\s*[:=]\s*)([^\s"',;}\]]+)/gi,
      "$1***REDACTED***"
    );
}

export function redactSecrets(text) {
  if (typeof text !== "string" || !text) return "";
  // P1-REM-03: Prefer structured JSON-aware redaction when string is valid JSON
  const trimmed = text.trim();
  if (
    (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
    (trimmed.startsWith("[") && trimmed.endsWith("]"))
  ) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object") {
        return JSON.stringify(redactDeep(parsed));
      }
    } catch {}
  }
  return redactRegexSecrets(text);
}

export function redactDeep(value, depth = 0) {
  if (value === null || value === undefined) return value;
  if (depth > 8) return "[REDACTED_MAX_DEPTH]";
  if (typeof value === "string") return redactSecrets(value);
  if (Array.isArray(value)) return value.map((item) => redactDeep(item, depth + 1));
  if (typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (isSensitiveKeyName(k) && v !== null && v !== undefined && v !== "") {
        out[k] = "[REDACTED]";
      } else {
        out[k] = redactDeep(v, depth + 1);
      }
    }
    return out;
  }
  return value;
}

export function parsePositiveIntEnv(
  name,
  defaultVal,
  { min = 0, max = Number.MAX_SAFE_INTEGER } = {}
) {
  const raw = process.env[name];
  if (raw === undefined || raw === null || String(raw).trim() === "") {
    return defaultVal;
  }
  const n = Number(raw);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < min || n > max) {
    return defaultVal;
  }
  return n;
}
