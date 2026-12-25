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

const SAFE_KEY_EXCEPTIONS = new Set([
  "progresstoken",
  "progress_token",
  "token_count",
  "tokencount",
  "tokensused",
  "tokens_used",
  "totaltokens",
  "total_tokens",
  "inputtokens",
  "input_tokens",
  "outputtokens",
  "output_tokens",
  "cachereadtokens",
  "cache_read_tokens",
  "cached_input_tokens",
  "cache_write_input_tokens",
  "reasoning_output_tokens",
  "prompt_tokens",
  "completion_tokens",
  "max_tokens",
]);

const ALWAYS_SENSITIVE_WORDS = new Set([
  "password",
  "passwords",
  "passwd",
  "pwd",
  "secret",
  "secrets",
  "credential",
  "credentials",
  "authorization",
  "cookie",
  "cookies",
  "bearer",
  "apikey",
  "apikeys",
  "passphrase",
  "privatekey",
]);

const SENSITIVE_KEY_PAIRS = [
  ["api", "key"],
  ["api", "keys"],
  ["access", "key"],
  ["access", "keys"],
  ["private", "key"],
  ["private", "keys"],
  ["signing", "key"],
  ["client", "secret"],
  ["set", "cookie"],
];

const SAFE_TOKEN_MODIFIERS = new Set([
  "input",
  "output",
  "prompt",
  "completion",
  "total",
  "max",
  "cached",
  "cache",
  "read",
  "write",
  "reasoning",
  "used",
  "count",
  "progress",
  "budget",
  "limit",
]);

function splitKeyWords(key) {
  return String(key || "")
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

function isSensitiveKeyName(key) {
  const k = String(key || "").trim();
  if (!k) return false;
  const lower = k.toLowerCase();
  if (SAFE_KEY_EXCEPTIONS.has(lower)) return false;

  const words = splitKeyWords(k);
  if (words.length === 0) return false;

  for (const w of words) {
    if (ALWAYS_SENSITIVE_WORDS.has(w)) return true;
  }
  for (let i = 0; i < words.length - 1; i++) {
    for (const [a, b] of SENSITIVE_KEY_PAIRS) {
      if (words[i] === a && words[i + 1] === b) return true;
    }
  }
  if (words.includes("token") || words.includes("tokens")) {
    // Only spare pure token-count / progress-token metrics; redact access_tokens, authToken, token, etc.
    const nonTokenWords = words.filter((w) => w !== "token" && w !== "tokens");
    if (nonTokenWords.length > 0 && nonTokenWords.every((w) => SAFE_TOKEN_MODIFIERS.has(w))) {
      return false;
    }
    return true;
  }
  return false;
}

// Linear-time O(n) key-value secret redactor: uses word-boundary + bounded key + callback
// so arbitrary large non-secret text (e.g. 16 KiB ASCII/base64/code) completes in < 1 ms!
const LINEAR_KV_RE =
  /(["']?)\b([A-Za-z][A-Za-z0-9_-]{0,63})\1(\s*[:=]\s*)("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\s"',;}\]]+)/g;

function redactRegexSecrets(text) {
  let out = text
    .replace(/\b(sk-[A-Za-z0-9_-]{16,})\b/g, "sk-***REDACTED***")
    .replace(/\b(AIza[0-9A-Za-z_-]{20,})\b/g, "AIza***REDACTED***")
    .replace(/\b(AQ\.[A-Za-z0-9._-]{20,})\b/g, "AQ.***REDACTED***")
    .replace(/\b(gh[pousr]_[A-Za-z0-9]{20,})\b/g, "gh_***REDACTED***")
    // Full Authorization / Proxy-Authorization Digest header (covers username/nonce/response/etc. to EOL)
    .replace(/((?:Proxy-)?Authorization\s*[:=]\s*["']?)Digest\b[^\r\n]*/gi, "$1***REDACTED***")
    // Full Authorization / Proxy-Authorization Bearer/Basic/Token/ApiKey header
    .replace(
      /((?:Proxy-)?Authorization\s*[:=]\s*["']?)(?:(?:Bearer|Basic|Token|ApiKey)\s+)?([^\s"',;}\]]+)/gi,
      "$1***REDACTED***"
    )
    .replace(/(Bearer\s+)[A-Za-z0-9._+/=-]{8,}/gi, "$1***REDACTED***");

  if (!/[:=]/.test(out)) return out;

  return out.replace(LINEAR_KV_RE, (full, quote, key, sep, val) => {
    if (!isSensitiveKeyName(key)) return full;
    const isQuoted = (val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"));
    return isQuoted ? `${quote}${key}${quote}${sep}"***REDACTED***"` : `${quote}${key}${quote}${sep}***REDACTED***`;
  });
}

// Losslessly protect 16+ digit JSON integer literals outside string literals so JSON.parse
// can safely run structured `redactDeep()` without losing 64-bit integer precision!
const BIGINT_SENTINEL_PREFIX = "__AB_BIGINT_LIT_";
const BIGINT_SENTINEL_SUFFIX = "__";

function protectJsonBigInts(jsonStr) {
  if (!/\d{16}/.test(jsonStr) || jsonStr.includes(BIGINT_SENTINEL_PREFIX)) {
    return { text: jsonStr, count: 0 };
  }
  let out = "";
  let inStr = false;
  let escaped = false;
  let count = 0;
  const len = jsonStr.length;
  for (let i = 0; i < len; i++) {
    const ch = jsonStr[i];
    if (inStr) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inStr = false;
      }
      continue;
    }
    if (ch === '"') {
      inStr = true;
      out += ch;
      continue;
    }
    if ((ch >= "0" && ch <= "9") || (ch === "-" && i + 1 < len && jsonStr[i + 1] >= "0" && jsonStr[i + 1] <= "9")) {
      let j = ch === "-" ? i + 1 : i;
      while (j < len && jsonStr[j] >= "0" && jsonStr[j] <= "9") j++;
      const digitsLen = j - (ch === "-" ? i + 1 : i);
      const nextCh = j < len ? jsonStr[j] : "";
      if (digitsLen >= 16 && nextCh !== "." && nextCh !== "e" && nextCh !== "E") {
        out += `"${BIGINT_SENTINEL_PREFIX}${jsonStr.slice(i, j)}${BIGINT_SENTINEL_SUFFIX}"`;
        count++;
        i = j - 1;
        continue;
      }
      out += jsonStr.slice(i, j);
      i = j - 1;
      continue;
    }
    out += ch;
  }
  return { text: out, count };
}

function restoreJsonBigInts(jsonStr) {
  return jsonStr.replace(/"__AB_BIGINT_LIT_(-?\d{16,})__"/g, "$1");
}

export function redactSecrets(text) {
  if (typeof text !== "string" || !text) return "";
  const trimmed = text.trim();
  if (
    (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
    (trimmed.startsWith("[") && trimmed.endsWith("]"))
  ) {
    try {
      const protectedRes = protectJsonBigInts(trimmed);
      const parsed = JSON.parse(protectedRes.text);
      if (parsed && typeof parsed === "object") {
        const serialized = JSON.stringify(redactDeep(parsed));
        return protectedRes.count > 0 ? restoreJsonBigInts(serialized) : serialized;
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
