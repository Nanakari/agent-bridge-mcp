import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { getConfigPath } from "../lib/paths.mjs";

const VALID_SANDBOXES = new Set(["read-only", "workspace-write", "danger-full-access"]);
const VALID_LOG_MODES = new Set(["metadata-only", "redacted-preview", "full-debug"]);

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
  schemaVersion: "1.7",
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
  pluginAdapters: [],
});

function validateFileConfig(parsed) {
  const errors = [];
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return ["Root config must be a JSON object."];
  }
  if (parsed.policy !== undefined) {
    if (!parsed.policy || typeof parsed.policy !== "object" || Array.isArray(parsed.policy)) {
      errors.push("`policy` must be an object.");
    } else {
      const p = parsed.policy;
      if (p.applyApproval !== undefined && !["auto_after_verify", "require_human"].includes(p.applyApproval)) {
        errors.push("Invalid policy.applyApproval.");
      }
      for (const key of Object.keys(BUDGET_FIELDS)) {
        if (p[key] === undefined) continue;
        const error = validateBudget({ [key]: p[key] });
        if (error) errors.push(`policy.${error}`);
      }
      if (p.maxSandbox !== undefined && !VALID_SANDBOXES.has(p.maxSandbox)) {
        errors.push(`Invalid policy.maxSandbox "${p.maxSandbox}".`);
      }
      if (p.allowDangerous !== undefined && typeof p.allowDangerous !== "boolean") {
        errors.push("`policy.allowDangerous` must be a boolean.");
      }
      if (p.allowedRoots !== undefined) {
        if (!Array.isArray(p.allowedRoots) || !p.allowedRoots.every((r) => typeof r === "string")) {
          errors.push("`policy.allowedRoots` must be an array of strings.");
        }
      }
      if (p.logMode !== undefined && !VALID_LOG_MODES.has(p.logMode)) {
        errors.push(`Invalid policy.logMode "${p.logMode}".`);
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
    if (!parsed.adapters || typeof parsed.adapters !== "object" || Array.isArray(parsed.adapters)) {
      errors.push("`adapters` must be an object.");
    }
  }
  if (parsed.providers !== undefined) {
    if (!parsed.providers || typeof parsed.providers !== "object" || Array.isArray(parsed.providers)) {
      errors.push("`providers` must be an object.");
    }
  }
  if (parsed.pluginAdapters !== undefined && !Array.isArray(parsed.pluginAdapters)) {
    errors.push("`pluginAdapters` must be an array.");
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
    } catch (err) {
      corruptConfig = true;
      loadError = err?.message || String(err);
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
    .update(JSON.stringify({ policy: baseMerged.policy, adapters: baseMerged.adapters, corruptConfig }))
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
