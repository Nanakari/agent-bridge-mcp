import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { getConfigPath } from "../lib/paths.mjs";

const VALID_SANDBOXES = new Set(["read-only", "workspace-write", "danger-full-access"]);
const VALID_LOG_MODES = new Set(["metadata-only", "redacted-preview", "full-debug"]);
const PRESET_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/i;
const PRESET_ALLOWED_KEYS = new Set([
  "target",
  "provider",
  "model",
  "reasoning_effort",
  "effort",
  "label",
  "description",
  "favorite",
]);
const CODEX_EFFORTS = new Set(["low", "medium", "high", "xhigh"]);
const AGY_EFFORTS = new Set(["none", "low", "medium", "high", "xhigh", "max"]);
const BUILTIN_PRESET_TARGET_RULES = Object.freeze({
  dsh_run: { allowed: new Set(["provider", "model"]) },
  codex_run: { allowed: new Set(["model", "reasoning_effort"]), reasoning_effort: CODEX_EFFORTS },
  codex_review: { allowed: new Set(["model", "reasoning_effort"]), reasoning_effort: CODEX_EFFORTS },
  agy_run: { allowed: new Set(["model", "effort"]), effort: AGY_EFFORTS },
  claude_run: { allowed: new Set(["model"]) },
  llm_run: { allowed: new Set(["provider", "model"]) },
});
function isForbiddenPresetName(name) {
  return name === "__proto__" || name === "prototype" || name in Object.prototype;
}

export const BUDGET_FIELDS = Object.freeze({
  maxResumeAttempts: { default: 32, minimum: 0, env: "AGENT_BRIDGE_MAX_RESUME_ATTEMPTS" },
  maxGroupJobs: { default: 256, minimum: 1, env: "AGENT_BRIDGE_MAX_GROUP_JOBS" },
  maxCumulativeExecutionSec: { default: 86400, minimum: 1, env: "AGENT_BRIDGE_MAX_CUMULATIVE_EXECUTION_SEC" },
  maxGroupWallClockSec: { default: 86400, minimum: 1, env: "AGENT_BRIDGE_MAX_GROUP_WALL_CLOCK_SEC" },
});

export function validateBudget(budget) {
  if (!budget || typeof budget !== "object" || Array.isArray(budget)) return "Expected a budget object.";
  for (const [key, value] of Object.entries(budget)) {
    if (!Object.hasOwn(BUDGET_FIELDS, key)) return `Unknown budget field "${key}".`;
    const { minimum } = BUDGET_FIELDS[key];
    if (!Number.isInteger(value) || value < minimum || value > 31536000) {
      return `${key} must be an integer between ${minimum} and 31536000.`;
    }
  }
}

const DEFAULT_CONFIG = Object.freeze({
  schemaVersion: "1.13",
  policy: {
    applyApproval: "auto_after_verify",
    maxSandbox: "workspace-write",
    allowDangerous: false,
    allowedRoots: [],
    logMode: "metadata-only",
    maxDepth: 2,
    maxConcurrentJobs: 8,
    ...Object.fromEntries(Object.entries(BUDGET_FIELDS).map(([k, v]) => [k, v.default])),
    syncWaitSec: 110,
  },
  adapters: {
    codex: { enabled: true },
    dsh: { enabled: true },
    antigravity: { enabled: true },
    "claude-code": { enabled: true },
    "openai-compatible": { enabled: true },
  },
  providers: {
    ollama: {
      baseUrl: "http://localhost:11434/v1",
      apiKeyEnv: "",
      defaultModel: "qwen3:8b",
    },
  },
  presets: {},
  favorites: [],
  pluginAdapters: [],
});

const POLICY_ALLOWED_KEYS = new Set([
  "applyApproval",
  "maxSandbox",
  "allowDangerous",
  "allowedRoots",
  "logMode",
  "maxDepth",
  "maxConcurrentJobs",
  "syncWaitSec",
  ...Object.keys(BUDGET_FIELDS),
]);

function isPlainObject(v) {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

function validateFileConfig(parsed) {
  const errors = [];
  if (!isPlainObject(parsed)) {
    return ["Root config must be a JSON object."];
  }
  if (parsed.policy !== undefined) {
    if (!isPlainObject(parsed.policy)) {
      errors.push("`policy` must be an object.");
    } else {
      const p = parsed.policy;
      // P0-03: Strict allowlist on security policy keys so typos like `applyAproval` fail closed instead of silently weakening security!
      for (const k of Object.keys(p)) {
        if (!POLICY_ALLOWED_KEYS.has(k)) {
          errors.push("`policy` contains an unknown field.");
          break;
        }
      }
      if (p.applyApproval !== undefined && !["auto_after_verify", "require_human"].includes(p.applyApproval)) {
        errors.push("Invalid policy.applyApproval.");
      }
      for (const key of Object.keys(BUDGET_FIELDS)) {
        if (p[key] === undefined) continue;
        const error = validateBudget({ [key]: p[key] });
        if (error) errors.push(`policy.${error}`);
      }
      if (p.maxSandbox !== undefined && !VALID_SANDBOXES.has(p.maxSandbox)) {
        errors.push("Invalid policy.maxSandbox.");
      }
      if (p.allowDangerous !== undefined && typeof p.allowDangerous !== "boolean") {
        errors.push("`policy.allowDangerous` must be a boolean.");
      }
      if (p.allowedRoots !== undefined) {
        // P0-03: Reject whitespace-only or empty entries so `["   "]` can NEVER silently degrade to `unrestricted`!
        if (
          !Array.isArray(p.allowedRoots) ||
          !p.allowedRoots.every((r) => typeof r === "string" && r.trim().length > 0)
        ) {
          errors.push("`policy.allowedRoots` must be an array of non-empty strings.");
        }
      }
      if (p.logMode !== undefined && !VALID_LOG_MODES.has(p.logMode)) {
        errors.push("Invalid policy.logMode.");
      }
      if (
        p.maxDepth !== undefined &&
        (!Number.isInteger(p.maxDepth) || p.maxDepth < 1 || p.maxDepth > 5)
      ) {
        errors.push("`policy.maxDepth` must be an integer between 1 and 5.");
      }
      if (
        p.maxConcurrentJobs !== undefined &&
        (!Number.isInteger(p.maxConcurrentJobs) || p.maxConcurrentJobs < 1 || p.maxConcurrentJobs > 32)
      ) {
        errors.push("`policy.maxConcurrentJobs` must be an integer between 1 and 32.");
      }
      if (
        p.syncWaitSec !== undefined &&
        (!Number.isInteger(p.syncWaitSec) || p.syncWaitSec < 1 || p.syncWaitSec > 300)
      ) {
        errors.push("`policy.syncWaitSec` must be an integer between 1 and 300.");
      }
    }
  }
  if (parsed.adapters !== undefined) {
    if (!isPlainObject(parsed.adapters)) {
      errors.push("`adapters` must be an object.");
    } else {
      // P0-03: Strictly validate adapter entries (reject `enabled: "false"` so disabled intent never silently stays enabled!)
      for (const [, adpCfg] of Object.entries(parsed.adapters)) {
        if (!isPlainObject(adpCfg)) {
          errors.push("Each entry in `adapters` must be an object.");
          break;
        }
        if (adpCfg.enabled !== undefined && typeof adpCfg.enabled !== "boolean") {
          errors.push("`adapters.<id>.enabled` must be a boolean.");
          break;
        }
      }
    }
  }
  if (parsed.providers !== undefined) {
    if (!isPlainObject(parsed.providers)) {
      errors.push("`providers` must be an object.");
    } else {
      for (const [, provCfg] of Object.entries(parsed.providers)) {
        if (!isPlainObject(provCfg)) {
          errors.push("Each entry in `providers` must be an object.");
          break;
        }
        if (provCfg.baseUrl !== undefined && (typeof provCfg.baseUrl !== "string" || !provCfg.baseUrl.trim())) {
          errors.push("`providers.<name>.baseUrl` must be a non-empty string.");
          break;
        }
        if (provCfg.apiKeyEnv !== undefined && typeof provCfg.apiKeyEnv !== "string") {
          errors.push("`providers.<name>.apiKeyEnv` must be a string.");
          break;
        }
        if (provCfg.defaultModel !== undefined && typeof provCfg.defaultModel !== "string") {
          errors.push("`providers.<name>.defaultModel` must be a string.");
          break;
        }
      }
    }
  }
  if (parsed.presets !== undefined) {
    if (!parsed.presets || typeof parsed.presets !== "object" || Array.isArray(parsed.presets)) {
      errors.push("`presets` must be an object.");
    } else {
      for (const [name, def] of Object.entries(parsed.presets)) {
        if (!PRESET_NAME_RE.test(name) || isForbiddenPresetName(name)) {
          errors.push(
            'Invalid preset name: expected 1-48 alphanumeric, "_" or "-" chars (prototype keys forbidden).'
          );
          continue;
        }
        if (!def || typeof def !== "object" || Array.isArray(def)) {
          errors.push(`Preset "${name}" must be an object.`);
          continue;
        }
        for (const k of Object.keys(def)) {
          if (!PRESET_ALLOWED_KEYS.has(k)) {
            errors.push(
              `Preset "${name}" contains a disallowed field. Presets may only set: ${[...PRESET_ALLOWED_KEYS].join(", ")}.`
            );
          }
        }
        if (!def.target || typeof def.target !== "string" || !/^[a-z][a-z0-9_-]{0,63}$/.test(def.target)) {
          errors.push(`Preset "${name}" requires a valid string \`target\` tool name.`);
          continue;
        }
        for (const strField of ["provider", "model", "label", "description"]) {
          if (def[strField] !== undefined && (typeof def[strField] !== "string" || !def[strField].trim())) {
            errors.push(`Preset "${name}.${strField}" must be a non-empty string.`);
          }
        }
        if (typeof def.model === "string" && def.model.trim().startsWith("@")) {
          errors.push(`Preset "${name}.model" must not reference another "@preset" alias (nested aliases are forbidden).`);
        }
        if (def.reasoning_effort !== undefined) {
          if (typeof def.reasoning_effort !== "string" || !CODEX_EFFORTS.has(def.reasoning_effort)) {
            errors.push(`Preset "${name}.reasoning_effort" must be a string in: ${[...CODEX_EFFORTS].join(", ")}.`);
          }
        }
        if (def.effort !== undefined) {
          if (typeof def.effort !== "string" || !AGY_EFFORTS.has(def.effort)) {
            errors.push(`Preset "${name}.effort" must be a string in: ${[...AGY_EFFORTS].join(", ")}.`);
          }
        }
        const targetRule = BUILTIN_PRESET_TARGET_RULES[def.target];
        if (targetRule) {
          for (const routedKey of ["provider", "model", "reasoning_effort", "effort"]) {
            if (def[routedKey] !== undefined && !targetRule.allowed.has(routedKey)) {
              errors.push(`Preset "${name}" sets "${routedKey}" which is not supported by target "${def.target}".`);
            }
          }
        }
        if (def.favorite !== undefined && typeof def.favorite !== "boolean") {
          errors.push(`Preset "${name}.favorite" must be a boolean.`);
        }
      }
    }
  }
  if (parsed.favorites !== undefined) {
    if (!Array.isArray(parsed.favorites) || !parsed.favorites.every((f) => typeof f === "string" && f.trim().length > 0)) {
      errors.push("`favorites` must be an array of non-empty strings.");
    }
  }
  if (parsed.pluginAdapters !== undefined) {
    if (!Array.isArray(parsed.pluginAdapters)) {
      errors.push("`pluginAdapters` must be an array.");
    } else {
      for (const item of parsed.pluginAdapters) {
        if (typeof item === "string") {
          if (!item.trim()) {
            errors.push("Each string entry in `pluginAdapters` must be non-empty.");
            break;
          }
          continue;
        }
        if (!isPlainObject(item)) {
          errors.push("Each entry in `pluginAdapters` must be a string path or manifest object.");
          break;
        }
        if (typeof item.entry !== "string" || !item.entry.trim()) {
          errors.push("Plugin manifest requires a non-empty string `entry`.");
          break;
        }
        if (item.enabled !== undefined && typeof item.enabled !== "boolean") {
          errors.push("Plugin manifest `enabled` must be a boolean.");
          break;
        }
        if (item.id !== undefined && (typeof item.id !== "string" || !item.id.trim())) {
          errors.push("Plugin manifest `id` must be a non-empty string.");
          break;
        }
        if (item.integrity !== undefined && (typeof item.integrity !== "string" || !item.integrity.trim())) {
          errors.push("Plugin manifest `integrity` must be a non-empty string.");
          break;
        }
      }
    }
  }
  return errors;
}

function mergeObjects(base, override) {
  if (!override || typeof override !== "object" || Array.isArray(override)) {
    return base;
  }
  const out = { ...base };
  for (const [k, v] of Object.entries(override)) {
    if (
      v &&
      typeof v === "object" &&
      !Array.isArray(v) &&
      base[k] &&
      typeof base[k] === "object" &&
      !Array.isArray(base[k])
    ) {
      out[k] = mergeObjects(base[k], v);
    } else if (v !== undefined) {
      out[k] = v;
    }
  }
  return out;
}

export function loadBridgeConfig(customPath = null) {
  const configPath = customPath ? path.resolve(customPath) : getConfigPath();
  const exists = fs.existsSync(configPath);
  let fileConfig = null;
  let loadError = null;
  let corruptConfig = false;

  if (exists) {
    try {
      const parsed = JSON.parse(fs.readFileSync(configPath, "utf8"));
      const validationErrors = validateFileConfig(parsed);
      if (validationErrors.length > 0) {
        corruptConfig = true;
        loadError = `Config schema error: ${validationErrors.join("; ")}`;
      } else {
        fileConfig = parsed;
      }
    } catch {
      // P0-R01: Never expose raw JSON.parse error message (may echo sensitive tokens from malformed config!)
      corruptConfig = true;
      loadError = "INVALID_CONFIG_JSON: Failed to parse bridge.config.json (syntax error).";
    }
  }

  // Fail-closed on corrupt config (FIX-01 / AB16-002): NEVER widen to workspace-write!
  const baseMerged = corruptConfig
    ? {
        ...DEFAULT_CONFIG,
        policy: {
          ...DEFAULT_CONFIG.policy,
          applyApproval: "require_human",
          maxSandbox: "read-only",
          allowDangerous: false,
        },
        pluginAdapters: [],
      }
    : mergeObjects(DEFAULT_CONFIG, fileConfig || {});

  const filePluginAdapters = Array.isArray(baseMerged.pluginAdapters)
    ? baseMerged.pluginAdapters
    : [];
  const envPluginAdapters = corruptConfig
    ? []
    : (process.env.AGENT_BRIDGE_EXTRA_ADAPTERS || "")
        .split(path.delimiter)
        .map((s) => s.trim())
        .filter(Boolean);
  const pluginAdapters = [...filePluginAdapters, ...envPluginAdapters];

  const configRevision = crypto
    .createHash("sha256")
    .update(
      JSON.stringify({
        policy: baseMerged.policy,
        adapters: baseMerged.adapters,
        providers: baseMerged.providers,
        presets: baseMerged.presets,
        favorites: baseMerged.favorites,
        pluginAdapters: filePluginAdapters,
        corruptConfig,
      })
    )
    .digest("hex")
    .slice(0, 16);

  return {
    ...baseMerged,
    pluginAdapters,
    _filePluginAdapters: filePluginAdapters,
    _rawFileConfig: fileConfig,
    _meta: {
      configPath,
      exists,
      corruptConfig,
      loadError,
      configRevision,
      filePolicyPresent: Boolean(fileConfig?.policy),
      fileMaxSandbox: fileConfig?.policy?.maxSandbox || null,
      fileAllowDangerous:
        typeof fileConfig?.policy?.allowDangerous === "boolean"
          ? fileConfig.policy.allowDangerous
          : null,
    },
  };
}

export function normalizeComparablePath(p) {
  let resolved = path.resolve(String(p).trim());
  try {
    resolved = fs.realpathSync.native(resolved);
  } catch {}
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export function isImplicitDefaultProvider(providerName, cfg) {
  if (providerName !== "ollama") return false;
  const rawProviders = cfg?._rawFileConfig?.providers;
  if (rawProviders && Object.prototype.hasOwnProperty.call(rawProviders, "ollama")) {
    return false;
  }
  return true;
}

export function shouldAllowGlobalLlmKeyFallback(providerName) {
  // P1-04 + R5-02: Local default `ollama` (whether implicit or auto-written by `agent-bridge init`
  // with empty `apiKeyEnv`) MUST NEVER inherit global `AGENT_BRIDGE_LLM_API_KEY` /
  // `AGENT_BRIDGE_LLM_API_KEY_ENV`. Authenticated Ollama requires explicit `providers.ollama.apiKeyEnv`.
  return providerName !== "ollama";
}

export function isAdapterEnabledInConfig(adapterId, cfg, { pluginEntry = null } = {}) {
  if (!cfg || cfg._meta?.corruptConfig) return false;
  if (cfg.adapters?.[adapterId]?.enabled === false) return false;
  const manifests = Array.isArray(cfg._filePluginAdapters)
    ? cfg._filePluginAdapters
    : Array.isArray(cfg.pluginAdapters)
      ? cfg.pluginAdapters
      : [];
  const normEntry = pluginEntry ? normalizeComparablePath(pluginEntry) : null;
  for (const m of manifests) {
    if (!m || typeof m !== "object" || Array.isArray(m)) continue;
    if (m.enabled !== false) continue;
    if (m.id && m.id === adapterId) return false;
    if (normEntry && typeof m.entry === "string" && m.entry.trim()) {
      try {
        if (normalizeComparablePath(m.entry) === normEntry) return false;
      } catch {}
    }
  }
  return true;
}

export function getAdapterConfig(adapterId, customPath = null) {
  const cfg = loadBridgeConfig(customPath);
  return (cfg.adapters && cfg.adapters[adapterId]) || { enabled: true };
}

export function saveBridgeConfig(config, targetPath = null) {
  const dest = targetPath ? path.resolve(targetPath) : getConfigPath();
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const clean = { ...config };
  delete clean._meta;
  delete clean._filePluginAdapters;
  delete clean._rawFileConfig;
  const serialized = JSON.stringify(clean, null, 2) + "\n";

  // Atomic write via temp + rename (ENG-05 / AB16-014)
  const tmpPath = `${dest}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
  let backupPath = null;
  if (fs.existsSync(dest)) {
    backupPath = `${dest}.bak-${Date.now()}`;
    fs.copyFileSync(dest, backupPath);
  }
  fs.writeFileSync(tmpPath, serialized, "utf8");
  fs.renameSync(tmpPath, dest);
  return { path: dest, backupPath };
}
