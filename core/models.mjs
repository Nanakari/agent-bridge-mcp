/**
 * Unified Model Catalog, Bounded Discovery Cache & Static Preset Resolver (v1.13).
 *
 * Hardening guarantees (P1-R01..08, P2-R01):
 * - Hot-disable & corrupt config checked against live `loadBridgeConfig()` BEFORE probing (zero HTTP/CLI calls).
 * - Failure states (401/403/unreachable) are persisted alongside last known catalog so subsequent reads stay accurate.
 * - Shared `validateProviderHttpPolicy()` enforces identical URL/userinfo/plaintext-Bearer rules across static, refresh, and execution.
 * - Isolated single-flight `AbortController`: aborting caller A never aborts caller B; underlying probe aborts only when last waiter leaves.
 * - Preset callability reuses exact side-effect-free route resolution (ambiguous/empty/missing-provider presets accurately report uncallable).
 * - Per-provider cap (100) applied AFTER merging defaultModel, and truncation flags propagate cleanly to top-level `truncated`.
 */

import { quotaSnapshot } from "./quota.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import {
  loadBridgeConfig,
  getAdapterConfig,
  isAdapterEnabledInConfig,
  shouldAllowGlobalLlmKeyFallback,
} from "./config.mjs";
import { getCallerInfo } from "./execution.mjs";
import { validateProviderHttpPolicy, resolveProviderApiKey } from "./schema.mjs";
import { inspectDshModelDefaults, resolveDshModelSelection } from "../adapters/dsh.mjs";
import { getDb } from "../lib/db.mjs";
import { normalizeWorkspaceKey } from "../lib/paths.mjs";
import { BridgeError } from "../lib/errors.mjs";

const DEFAULT_CACHE_TTL_MS = 5 * 60 * 1000;
const MAX_CACHE_ENTRIES = 64;
const MAX_CATALOG_HTTP_BYTES = 1024 * 1024; // 1 MiB
const MAX_CLI_STDOUT_BYTES = 256 * 1024; // 256 KiB
const HTTP_DISCOVERY_TIMEOUT_MS = 1500;
const AGY_MODELS_TIMEOUT_MS = 4000;
const TOTAL_REFRESH_BUDGET_MS = 6000;
const MAX_MODELS_PER_PROVIDER = 100;
const MAX_TOTAL_RETURNED_MODELS = 200;

const CONTROL_CHARS_RE = /[\p{Cc}\p{Bidi_Control}]+/gu;

// Bounded LRU cache keyed by `${configPath}:${configRevision}:${scope}`
// Value shape: { models, truncated, catalogFetchedAt, lastProbeStatus, lastProbeAt, lastErrorCode }
const discoveryCache = new Map();
// Single-flight map with independent shared AbortController & waiter tracking (P1-R07)
const inFlightProbes = new Map();

export function clearModelDiscoveryCache() {
  discoveryCache.clear();
  for (const entry of inFlightProbes.values()) {
    try {
      entry.controller.abort();
    } catch {}
  }
  inFlightProbes.clear();
}

export function getModelDiscoveryCacheSize() {
  return discoveryCache.size;
}

function getCached(cacheKey, now = Date.now()) {
  const entry = discoveryCache.get(cacheKey);
  if (!entry) return null;
  discoveryCache.delete(cacheKey);
  discoveryCache.set(cacheKey, entry);
  const expired =
    entry.value.catalogFetchedAt === null || now - entry.value.catalogFetchedAt > entry.ttlMs;
  const probeExpired = now - entry.value.lastProbeAt > entry.ttlMs;
  return { ...entry, expired, probeExpired };
}

function setCached(cacheKey, value, ttlMs = DEFAULT_CACHE_TTL_MS, now = Date.now()) {
  if (discoveryCache.has(cacheKey)) discoveryCache.delete(cacheKey);
  discoveryCache.set(cacheKey, { value, fetchedAt: now, ttlMs });
  if (discoveryCache.size > MAX_CACHE_ENTRIES) {
    for (const [k, v] of discoveryCache.entries()) {
      if (now - v.fetchedAt > v.ttlMs) discoveryCache.delete(k);
      if (discoveryCache.size <= MAX_CACHE_ENTRIES) break;
    }
    while (discoveryCache.size > MAX_CACHE_ENTRIES) {
      const oldestKey = discoveryCache.keys().next().value;
      if (oldestKey === undefined) break;
      discoveryCache.delete(oldestKey);
    }
  }
}

/**
 * Isolated single-flight coordinator (P1-R07):
 * - The shared probe runs with its own `sharedController.signal`.
 * - Each caller can independently abort or time out without aborting sibling waiters.
 * - The shared probe is aborted ONLY when all active waiters have detached.
 */
function runSingleFlightIsolated(
  key,
  fn,
  { signal = null, timeoutMs = HTTP_DISCOVERY_TIMEOUT_MS, timeoutErrorCode = "HTTP_TIMEOUT" } = {}
) {
  if (signal?.aborted) {
    return Promise.resolve({ status: "unreachable", models: [], truncated: false, errorCode: "REQUEST_ABORTED" });
  }
  if (timeoutMs <= 0) {
    return Promise.resolve({ status: "unreachable", models: [], truncated: false, errorCode: "REFRESH_BUDGET_EXCEEDED" });
  }

  let flight = inFlightProbes.get(key);
  if (!flight) {
    const controller = new AbortController();
    const waiters = new Set();
    const promise = Promise.resolve()
      .then(() => fn(controller.signal))
      .finally(() => {
        if (inFlightProbes.get(key) === flight) inFlightProbes.delete(key);
      });
    flight = { controller, waiters, promise };
    inFlightProbes.set(key, flight);
  }

  return new Promise((resolve) => {
    const waiter = { done: false };
    flight.waiters.add(waiter);

    const detach = (result) => {
      if (waiter.done) return;
      waiter.done = true;
      clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
      flight.waiters.delete(waiter);
      if (flight.waiters.size === 0 && inFlightProbes.get(key) === flight) {
        // Delete immediately BEFORE aborting so a subsequent caller can NEVER join an already-aborted flight!
        inFlightProbes.delete(key);
        try {
          flight.controller.abort();
        } catch {}
      }
      resolve(result);
    };

    const timer = setTimeout(() => {
      detach({ status: "unreachable", models: [], truncated: false, errorCode: timeoutErrorCode });
    }, Math.max(1, timeoutMs));

    const onAbort = () => {
      detach({ status: "unreachable", models: [], truncated: false, errorCode: "REQUEST_ABORTED" });
    };
    if (signal) signal.addEventListener("abort", onAbort, { once: true });

    flight.promise.then(
      (res) => detach(res),
      () => detach({ status: "unreachable", models: [], truncated: false, errorCode: "NETWORK_ERROR" })
    );
  });
}

function sanitizeShortString(raw, maxLen = 128) {
  if (typeof raw !== "string") return null;
  const cleaned = raw.replace(CONTROL_CHARS_RE, " ").replace(/\s+/g, " ").trim();
  if (!cleaned) return null;
  const chars = Array.from(cleaned);
  return chars.length > maxLen ? chars.slice(0, maxLen).join("") : cleaned;
}

const TARGET_REASONING_CONTROL = Object.freeze({
  codex_run: Object.freeze({
    supported: true,
    parameter: "reasoning_effort",
    values: Object.freeze(["low", "medium", "high", "xhigh"]),
    source: "adapter_cli",
    resumeOverride: true,
  }),
  codex_review: Object.freeze({
    supported: true,
    parameter: "reasoning_effort",
    values: Object.freeze(["low", "medium", "high", "xhigh"]),
    source: "adapter_cli",
    resumeOverride: false,
  }),
  agy_run: Object.freeze({
    supported: true,
    parameter: "effort",
    values: Object.freeze(["none", "low", "medium", "high", "xhigh", "max"]),
    source: "adapter_cli",
    resumeOverride: true,
  }),
});

/**
 * Return honest single-call reasoning intensity control capability for a Bridge tool target.
 * Distinguishes actual CLI/API override support from catalog-declared `reasoningEfforts`.
 */
export function getReasoningControlForTarget(target) {
  const key = String(target || "").trim();
  const entry = Object.hasOwn(TARGET_REASONING_CONTROL, key) ? TARGET_REASONING_CONTROL[key] : null;
  if (entry) {
    return {
      supported: true,
      parameter: entry.parameter,
      values: [...entry.values],
      source: entry.source,
      resumeOverride: entry.resumeOverride,
    };
  }
  return {
    supported: false,
    parameter: null,
    values: [],
    source: "unsupported",
    resumeOverride: false,
  };
}

const UNVERIFIED_PROBE_STATUSES = new Set([
  "unreachable",
  "auth_failed",
  "missing_credentials",
  "invalid_config",
  "entry_not_found",
  "probe_failed",
]);

const CATALOG_MODEL_SOURCES = new Set([
  "openai-models-api",
  "agy-models-cli",
  "agy-cli",
  "dsh-models-json",
  "http-catalog",
]);

const CONFIGURED_MODEL_SOURCES = new Set([
  "dsh-profile",
  "dsh-default",
  "dsh-config",
  "config-default",
  "codex-config",
  "preset-config",
  "claude-config",
]);

/**
 * Derive an honest trust level for a catalog model entry (P2-01):
 * - "verified": has succeeded in real local Bridge execution history (`lastSucceededAt`).
 * - "catalog": model itself was discovered from a live CLI/HTTP catalog (never promoted solely by provider reachability!).
 * - "configured": declared in local CLI/Bridge/DSH config or presets.
 * - "unverified": placeholder (`(default)`), stale, failed probe, or unknown provenance.
 */
export function deriveModelTrustLevel(model) {
  if (!model || typeof model !== "object") return "unverified";
  if (model.lastSucceededAt) return "verified";
  if (model.stale || UNVERIFIED_PROBE_STATUSES.has(model.lastProbeStatus)) {
    return "unverified";
  }
  const src = String(model.source || "");
  if (CATALOG_MODEL_SOURCES.has(src)) {
    return "catalog";
  }
  if (CONFIGURED_MODEL_SOURCES.has(src)) {
    return "configured";
  }
  return "unverified";
}

async function readBoundedText(resp, maxBytes) {
  if (!resp.body || typeof resp.body.getReader !== "function") {
    const text = await resp.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      throw Object.assign(new Error("RESPONSE_TOO_LARGE"), { code: "RESPONSE_TOO_LARGE" });
    }
    return text;
  }
  const reader = resp.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          try {
            await reader.cancel();
          } catch {}
          throw Object.assign(new Error("RESPONSE_TOO_LARGE"), { code: "RESPONSE_TOO_LARGE" });
        }
        chunks.push(Buffer.from(value));
      }
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {}
  }
  return Buffer.concat(chunks, total).toString("utf8");
}

async function fetchOpenAiModels(
  providerName,
  providerCfg,
  {
    signal = null,
    timeoutMs = HTTP_DISCOVERY_TIMEOUT_MS,
    timeoutErrorCode = "HTTP_TIMEOUT",
    allowGlobalFallback = true,
  } = {}
) {
  const { apiKey, hasCredentials } = resolveProviderApiKey(providerCfg, { allowGlobalFallback });
  if (!hasCredentials) {
    return { status: "missing_credentials", models: [], truncated: false, errorCode: "MISSING_CREDENTIALS" };
  }
  const policy = validateProviderHttpPolicy({ baseUrl: providerCfg?.baseUrl, apiKey });
  if (!policy.ok) {
    return { status: "invalid_config", models: [], truncated: false, errorCode: policy.errorCode };
  }

  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, Math.max(1, timeoutMs));
  const onAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener("abort", onAbort, { once: true });
  }

  try {
    const resp = await fetch(`${policy.cleanBase}/models`, {
      method: "GET",
      headers: {
        Accept: "application/json",
        ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
      },
      redirect: "error",
      signal: controller.signal,
    });
    if (resp.status === 401 || resp.status === 403) {
      try {
        await resp.body?.cancel?.();
      } catch {}
      return { status: "auth_failed", models: [], truncated: false, errorCode: `HTTP_${resp.status}` };
    }
    if (!resp.ok) {
      try {
        await resp.body?.cancel?.();
      } catch {}
      return { status: "unreachable", models: [], truncated: false, errorCode: `HTTP_${resp.status}` };
    }
    const raw = await readBoundedText(resp, MAX_CATALOG_HTTP_BYTES);
    let data;
    try {
      data = JSON.parse(raw);
    } catch {
      return { status: "unreachable", models: [], truncated: false, errorCode: "INVALID_CATALOG_JSON" };
    }
    const list = Array.isArray(data?.data)
      ? data.data
      : Array.isArray(data?.models)
        ? data.models
        : [];
    const ids = [];
    const seen = new Set();
    let truncated = false;
    for (const item of list) {
      const rawId = typeof item === "string" ? item : item?.id;
      const cleanId = sanitizeShortString(rawId, 128);
      if (!cleanId || seen.has(cleanId)) continue;
      if (ids.length >= MAX_MODELS_PER_PROVIDER) {
        truncated = true;
        break;
      }
      seen.add(cleanId);
      const cleanName = typeof item === "object" && item !== null ? sanitizeShortString(item.name, 128) : null;
      ids.push({ id: cleanId, name: cleanName || cleanId });
    }
    return { status: "catalog_reachable", models: ids, truncated, errorCode: null };
  } catch (err) {
    const code =
      err?.code === "RESPONSE_TOO_LARGE"
        ? "RESPONSE_TOO_LARGE"
        : timedOut
          ? timeoutErrorCode
          : signal?.aborted
            ? "REQUEST_ABORTED"
            : "NETWORK_ERROR";
    return { status: "unreachable", models: [], truncated: false, errorCode: code };
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener("abort", onAbort);
  }
}

function readCodexLocalDefaults() {
  const codexHome = process.env.CODEX_HOME
    ? path.resolve(process.env.CODEX_HOME)
    : path.join(os.homedir(), ".codex");
  const configPath = path.join(codexHome, "config.toml");
  if (!fs.existsSync(configPath)) return { model: null, reasoningEffort: null };
  try {
    const raw = fs.readFileSync(configPath, "utf8");
    const head = raw.split(/^\s*\[/m)[0] || "";
    const mModel = head.match(/^\s*model\s*=\s*["']([^"']+)["']/m);
    const mEffort = head.match(/^\s*model_reasoning_effort\s*=\s*["']([^"']+)["']/m);
    return {
      model: mModel ? sanitizeShortString(mModel[1], 128) : null,
      reasoningEffort: mEffort ? sanitizeShortString(mEffort[1], 32) : null,
    };
  } catch {
    return { model: null, reasoningEffort: null };
  }
}

async function probeAgyModelsCliAsync(
  probeResult,
  { signal = null, timeoutMs = AGY_MODELS_TIMEOUT_MS, timeoutErrorCode = "CLI_TIMEOUT" } = {}
) {
  if (!probeResult?.ok || !probeResult?.executable) {
    return { status: "entry_not_found", models: [], truncated: false, errorCode: "ENTRY_NOT_FOUND" };
  }
  if (signal?.aborted) {
    return { status: "unreachable", models: [], truncated: false, errorCode: "REQUEST_ABORTED" };
  }

  return await new Promise((resolve) => {
    const args = probeResult.script ? [probeResult.script, "models"] : ["models"];
    let child;
    try {
      child = spawn(probeResult.executable, args, {
        stdio: ["ignore", "pipe", "ignore"],
        windowsHide: true,
      });
    } catch {
      resolve({ status: "probe_failed", models: [], truncated: false, errorCode: "SPAWN_FAILED" });
      return;
    }

    let settled = false;
    let timedOut = false;
    let stdoutBytes = 0;
    const chunks = [];

    const finish = (res) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
      resolve(res);
    };

    const killChild = () => {
      try {
        child.kill();
      } catch {}
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killChild();
      finish({ status: "unreachable", models: [], truncated: false, errorCode: timeoutErrorCode });
    }, Math.max(1, timeoutMs));

    const onAbort = () => {
      killChild();
      finish({ status: "unreachable", models: [], truncated: false, errorCode: "REQUEST_ABORTED" });
    };
    if (signal) signal.addEventListener("abort", onAbort, { once: true });

    child.stdout?.on("data", (buf) => {
      if (stdoutBytes >= MAX_CLI_STDOUT_BYTES) return;
      const slice =
        stdoutBytes + buf.byteLength > MAX_CLI_STDOUT_BYTES
          ? buf.subarray(0, MAX_CLI_STDOUT_BYTES - stdoutBytes)
          : buf;
      chunks.push(slice);
      stdoutBytes += slice.byteLength;
    });

    child.on("error", () => {
      finish({ status: "probe_failed", models: [], truncated: false, errorCode: "CLI_ERROR" });
    });

    child.on("close", (code) => {
      if (settled) return;
      if (timedOut) {
        finish({ status: "unreachable", models: [], truncated: false, errorCode: timeoutErrorCode });
        return;
      }
      if (code !== 0) {
        finish({ status: "probe_failed", models: [], truncated: false, errorCode: `CLI_EXIT_${code}` });
        return;
      }
      const stdout = Buffer.concat(chunks).toString("utf8");
      const models = [];
      const seen = new Set();
      let truncated = false;
      for (const line of stdout.split(/\r?\n/)) {
        const m = line.trim().match(/^([a-z0-9][a-z0-9._-]{2,64})\b/i);
        if (m && !seen.has(m[1]) && !["model", "models", "available", "name", "id"].includes(m[1].toLowerCase())) {
          if (models.length >= MAX_MODELS_PER_PROVIDER) {
            truncated = true;
            break;
          }
          seen.add(m[1]);
          models.push({ id: m[1], name: m[1] });
        }
      }
      finish({ status: "catalog_reachable", models, truncated, errorCode: null });
    });
  });
}

function queryRecentSuccessfulModels({ projectKey = null } = {}) {
  const byKey = new Map();
  try {
    const db = getDb();
    let whereSql = "status = 'succeeded'";
    const binds = [];
    if (projectKey) {
      const cleanKey = normalizeWorkspaceKey(projectKey);
      if (!cleanKey) return byKey;
      const sep = process.platform === "win32" ? "\\" : "/";
      const prefix = cleanKey.endsWith(sep) ? cleanKey : cleanKey + sep;
      whereSql += ` AND (repo_root_key = ? OR (repo_root_key = '' AND (workspace_key = ? OR substr(workspace_key, 1, length(?)) = ?)))`;
      binds.push(cleanKey, cleanKey, prefix, prefix);
    }
    const rows = db
      .prepare(
        `SELECT target, params_summary_json, meta_json, finished_at, updated_at
         FROM jobs
         WHERE ${whereSql}
         ORDER BY COALESCE(finished_at, updated_at) DESC
         LIMIT 200`
      )
      .all(...binds);
    for (const row of rows) {
      let summary = {};
      let meta = {};
      try {
        summary = JSON.parse(row.params_summary_json || "{}");
      } catch {}
      try {
        meta = JSON.parse(row.meta_json || "{}");
      } catch {}
      const resolvedRoute = summary.modelIdentity?.resolvedRoute || meta.modelIdentity?.resolvedRoute || null;
      const provider = meta.provider || resolvedRoute?.provider || summary.provider || null;
      const model = meta.model || resolvedRoute?.model || summary.model || null;
      if (!model) continue;
      const ts = row.finished_at || row.updated_at || null;
      const key = `${row.target}::${provider || ""}::${model}`;
      const prev = byKey.get(key);
      if (!prev) {
        byKey.set(key, {
          target: row.target,
          provider,
          model,
          lastSucceededAt: ts,
          successCount: 1,
        });
      } else {
        prev.successCount++;
      }
    }
  } catch {}
  return byKey;
}

function computeCallerAvailability({
  corruptConfig = false,
  enabled,
  probeOk,
  agentName,
  caller,
  depth,
  maxDepth,
  lastProbeStatus,
}) {
  if (corruptConfig) {
    return {
      callable: false,
      availability: "corrupt_config",
      reason: "bridge.config.json is corrupt (fail-closed). Fix configuration before invoking models.",
    };
  }
  if (!enabled) {
    return {
      callable: false,
      availability: "disabled",
      reason: "Adapter is disabled in bridge.config.json.",
    };
  }
  if (depth >= maxDepth) {
    return {
      callable: false,
      availability: "blocked_max_depth",
      reason: `Current call depth (${depth}) reached maxDepth (${maxDepth}).`,
    };
  }
  if (agentName && caller === agentName) {
    return {
      callable: false,
      availability: "blocked_self_call",
      reason: `Current caller "${caller}" cannot self-delegate to "${agentName}".`,
    };
  }
  if (lastProbeStatus === "missing_credentials") {
    return {
      callable: false,
      availability: "missing_credentials",
      reason: "Configured provider API key environment variable is not set.",
    };
  }
  if (lastProbeStatus === "invalid_config") {
    return {
      callable: false,
      availability: "invalid_config",
      reason: "Provider endpoint configuration is invalid or insecure.",
    };
  }
  if (lastProbeStatus === "auth_failed") {
    return {
      callable: false,
      availability: "auth_failed",
      reason: "Provider endpoint rejected credentials (HTTP 401/403) on last refresh.",
    };
  }
  if (lastProbeStatus === "unreachable" || lastProbeStatus === "probe_failed") {
    return {
      callable: false,
      availability: lastProbeStatus,
      reason: `Provider endpoint reported ${lastProbeStatus} on last refresh.`,
    };
  }
  if (!probeOk) {
    return {
      callable: false,
      availability: "entry_not_found",
      reason: "Local CLI or runtime entry not found.",
    };
  }
  return {
    callable: true,
    availability: lastProbeStatus === "catalog_reachable" ? "ready" : "configured",
    reason: null,
  };
}

function matchesCapabilityFilter(entry, capability) {
  if (!capability) return true;
  const c = String(capability).trim().toLowerCase();
  const caps = entry.capabilities || {};
  if (c === "edit" || c === "write" || c === "file_editing") return Boolean(caps.fileEditing);
  if (c === "worktree") return Boolean(caps.worktree);
  if (c === "resume" || c === "session_resume") return Boolean(caps.sessionResume);
  if (c === "review" || c === "repo_read") return Boolean(caps.repoRead);
  if (c === "streaming") return Boolean(caps.streaming);
  if (c === "vision" || c === "image") return Array.isArray(entry.input) && entry.input.includes("image");
  if (c === "reasoning" || c === "thinking") return Array.isArray(entry.reasoningEfforts) && entry.reasoningEfforts.length > 0;
  return true;
}

// Resolve defaults without changing the caller's raw parameters or idempotency key.
export function resolveLlmRoute(params, cfg) {
  const provider = params.provider || process.env.AGENT_BRIDGE_LLM_PROVIDER || "ollama";
  const configured = Object.hasOwn(cfg.providers || {}, provider) ? cfg.providers[provider] : null;
  const explicitModel = typeof params.model === "string" ? params.model.trim() || null : null;
  const model = explicitModel || configured?.defaultModel?.trim() || process.env.AGENT_BRIDGE_LLM_MODEL?.trim() || null;
  return { provider, model, explicitModel };
}

export function resolvePresetInParams(target, params, cfg = null) {
  if (!params || typeof params !== "object") {
    return { resolvedParams: params, presetMeta: null };
  }
  const rawModel = typeof params.model === "string" ? params.model.trim() : "";
  if (!rawModel.startsWith("@")) {
    return { resolvedParams: params, presetMeta: null };
  }
  const presetName = rawModel.slice(1).trim();
  if (!presetName) {
    throw new BridgeError("INVALID_ARGUMENTS", `Empty model preset reference "@". Specify a preset name such as "@fast".`);
  }
  const loadedCfg = cfg || loadBridgeConfig();
  const presets = loadedCfg.presets && typeof loadedCfg.presets === "object" ? loadedCfg.presets : {};
  if (!Object.prototype.hasOwnProperty.call(presets, presetName)) {
    const available = Object.keys(presets);
    const hint = available.length > 0
      ? `Configured presets: ${available.map((k) => `@${k}`).join(", ")}.`
      : "No presets configured yet under `presets` in bridge.config.json.";
    throw new BridgeError("INVALID_ARGUMENTS", `Unknown model preset "@${presetName}". ${hint}`);
  }
  const preset = presets[presetName];
  if (!preset || typeof preset !== "object") {
    throw new BridgeError("INVALID_ARGUMENTS", `Preset "@${presetName}" is invalid.`);
  }
  if (preset.target !== target) {
    throw new BridgeError(
      "INVALID_ARGUMENTS",
      `Preset "@${presetName}" targets "${preset.target}", not "${target}". Call "${preset.target}" instead.`
    );
  }
  if (typeof preset.model === "string" && preset.model.trim().startsWith("@")) {
    throw new BridgeError(
      "INVALID_ARGUMENTS",
      `Preset "@${presetName}" references nested alias "${preset.model}", which is forbidden.`
    );
  }

  const next = { ...params };
  if (preset.model !== undefined) next.model = preset.model;
  else delete next.model;

  if (preset.provider !== undefined && next.provider === undefined) {
    next.provider = preset.provider;
  }
  if (preset.reasoning_effort !== undefined && next.reasoning_effort === undefined) {
    next.reasoning_effort = preset.reasoning_effort;
  }
  if (preset.effort !== undefined && next.effort === undefined) {
    next.effort = preset.effort;
  }

  return {
    resolvedParams: next,
    presetMeta: {
      name: presetName,
      target: preset.target,
      label: preset.label || presetName,
      provider: preset.provider || null,
      model: preset.model || null,
      reasoning_effort: preset.reasoning_effort || null,
      effort: preset.effort || null,
    },
  };
}

export async function discoverModelsCatalog({
  registry,
  adapter: adapterFilter = null,
  capability = null,
  refresh = false,
  refreshQuota = false,
  include_unavailable = false,
  detail = "compact",
  configPath = null,
  projectKey = null,
  signal = null,
  nowFn = Date.now,
} = {}) {
  const now = nowFn();
  const cfg = loadBridgeConfig(configPath);
  const corruptConfig = Boolean(cfg._meta?.corruptConfig);
  const configRevision = cfg._meta?.configRevision || "none";
  const cacheScopePrefix = `${cfg._meta?.configPath || "default"}:${configRevision}`;
  const { caller, depth, maxDepth } = getCallerInfo();

  // P1-R01: Intersect registry enabled state with LIVE bridge.config.json enabled state!
  // Skip calling `adapter.probe()` on disabled adapters or when config is corrupt to prevent side effects.
  const registeredAdapters = registry.listAdapters({ includeDisabled: true });
  const probed = [];
  for (const rec of registeredAdapters) {
    const adapter = rec.adapter;
    const liveAdapterCfg = getAdapterConfig(adapter.id, configPath);
    const liveEnabled =
      Boolean(rec.enabled) &&
      !corruptConfig &&
      liveAdapterCfg?.enabled !== false &&
      isAdapterEnabledInConfig(adapter.id, cfg, { pluginEntry: rec.pluginEntry });
    let probe;
    if (!liveEnabled || corruptConfig) {
      probe = { ok: false, code: corruptConfig ? "CORRUPT_CONFIG" : "DISABLED" };
    } else {
      try {
        probe = adapter.probe(liveAdapterCfg);
      } catch (err) {
        probe = { ok: false, code: "PROBE_ERROR", error: err?.message || String(err) };
      }
    }
    probed.push({
      id: adapter.id,
      agentName: adapter.agentName,
      displayName: adapter.displayName,
      kind: adapter.kind,
      version: adapter.version || "1.13.0",
      enabled: liveEnabled,
      capabilities: adapter.capabilities,
      tools: adapter.tools.map((t) => t.name),
      probe,
    });
  }

  const recentMap = queryRecentSuccessfulModels({ projectKey });
  const favoritesSet = new Set(
    (Array.isArray(cfg.favorites) ? cfg.favorites : []).map((f) => String(f).trim())
  );
  const presetsObj = !corruptConfig && cfg.presets && typeof cfg.presets === "object" ? cfg.presets : {};

  const refreshDeadlineMs = now + TOTAL_REFRESH_BUDGET_MS;
  const remainingRefreshMs = (capMs) => Math.max(0, Math.min(capMs, refreshDeadlineMs - nowFn()));

  const models = [];
  const adapterSummaries = [];
  const warnings = [];
  let anyProviderTruncated = false;

  if (corruptConfig) {
    warnings.push("bridge.config.json is corrupt (fail-closed); external discovery skipped and all models marked unavailable.");
  }

  const probedById = new Map(probed.map((p) => [p.id, p]));
  const openAiProviderState = new Map();
  const dshDisabledProviders = new Set();
  const adapterCapsById = new Map();

  const isFavorite = (canonicalId, presetNames = []) => {
    if (favoritesSet.has(canonicalId)) return true;
    for (const pn of presetNames) {
      if (favoritesSet.has(pn) || favoritesSet.has(`@${pn}`) || presetsObj[pn]?.favorite) {
        return true;
      }
    }
    return false;
  };

  const presetsByRoute = new Map();
  for (const [pName, pDef] of Object.entries(presetsObj)) {
    const rk = `${pDef.target}::${pDef.provider || ""}::${pDef.model || ""}`;
    if (!presetsByRoute.has(rk)) presetsByRoute.set(rk, []);
    presetsByRoute.get(rk).push(pName);
  }

  const lookupRecent = (target, provider, model) => {
    return (
      recentMap.get(`${target}::${provider || ""}::${model}`) ||
      recentMap.get(`${target}::::${model}`) ||
      null
    );
  };

  for (const item of probed) {
    const baseCaps = {
      repoRead: item.kind !== "model-provider",
      fileEditing: Boolean(item.capabilities?.fileEditing),
      worktree: Boolean(item.capabilities?.worktree),
      sessionResume: Boolean(item.capabilities?.sessionResume),
      streaming: Boolean(item.capabilities?.streaming),
    };
    adapterCapsById.set(item.id, baseCaps);

    if (adapterFilter && item.id !== adapterFilter && item.agentName !== adapterFilter) {
      continue;
    }

    const allowExternalProbe =
      Boolean(refresh) &&
      !corruptConfig &&
      Boolean(item.enabled) &&
      depth < maxDepth &&
      !(item.agentName && caller === item.agentName);

    if (item.id === "dsh") {
      const defaults =
        item.probe?.defaults ||
        (item.enabled && !corruptConfig ? inspectDshModelDefaults(getAdapterConfig("dsh", configPath)) : { catalog: [], disabledProviders: [], parseStatus: "skipped", warnings: [] });
      for (const dp of defaults.disabledProviders || []) dshDisabledProviders.add(dp);
      if (Array.isArray(defaults.warnings) && defaults.warnings.length > 0) {
        warnings.push(...defaults.warnings);
      }
      const avail = computeCallerAvailability({
        corruptConfig,
        enabled: item.enabled,
        probeOk: Boolean(item.probe?.ok),
        agentName: item.agentName,
        caller,
        depth,
        maxDepth,
        lastProbeStatus: item.probe?.ok ? "configured" : "entry_not_found",
      });
      // P2-05: Flatten ALL declared DSH providers (including disabled providers with `disabled: true`)
      // so `model_list(include_unavailable: true)` surfaces disabled provider models as `callable: false, availability: "disabled"`,
      // while `defaults.catalog` & execution routing stay strictly enabled-only!
      const providerModels = Array.isArray(defaults.providers)
        ? defaults.providers.flatMap((p) => (Array.isArray(p.models) ? p.models : []))
        : [];
      const rawCatalogEntries =
        providerModels.length > 0
          ? providerModels
          : Array.isArray(defaults.catalog)
            ? defaults.catalog
            : [];
      const defaultIsDisabled = Boolean(defaults.provider && dshDisabledProviders.has(defaults.provider));
      // P2-01: Merge out-of-catalog default model BEFORE enforcing MAX_MODELS_PER_PROVIDER per DSH provider
      // so default-model fallback can NEVER exceed 100 entries or miss `truncated: true`!
      const byDshProvider = new Map();
      for (const m of rawCatalogEntries) {
        const provKey = m.provider || "default";
        if (!byDshProvider.has(provKey)) byDshProvider.set(provKey, []);
        byDshProvider.get(provKey).push({ ...m, source: "dsh-profile" });
      }
      if (
        defaults.model &&
        !rawCatalogEntries.some((m) => m.id === defaults.model && (!defaults.provider || m.provider === defaults.provider))
      ) {
        const provKey = defaults.provider || "default";
        if (!byDshProvider.has(provKey)) byDshProvider.set(provKey, []);
        byDshProvider.get(provKey).unshift({
          id: defaults.model,
          name: defaults.model,
          provider: defaults.provider || null,
          providerDisplayName: defaults.provider || "DSH Default",
          contextWindow: null,
          input: [],
          reasoningEfforts: defaults.reasoningEffort ? [defaults.reasoningEffort] : [],
          isDefault: !defaultIsDisabled,
          disabled: defaultIsDisabled,
          source: "dsh-default",
        });
      }
      const catalogEntries = [];
      for (const [provKey, list] of byDshProvider.entries()) {
        if (list.length <= MAX_MODELS_PER_PROVIDER) {
          catalogEntries.push(...list);
        } else {
          anyProviderTruncated = true;
          warnings.push(
            `DSH provider "${provKey}" catalog truncated at ${MAX_MODELS_PER_PROVIDER} models (${list.length} configured).`
          );
          const defaultsFirst = [
            ...list.filter((m) => m.isDefault),
            ...list.filter((m) => !m.isDefault),
          ];
          catalogEntries.push(...defaultsFirst.slice(0, MAX_MODELS_PER_PROVIDER));
        }
      }

      adapterSummaries.push({
        id: item.id,
        displayName: item.displayName,
        kind: item.kind,
        enabled: item.enabled,
        callable: avail.callable,
        availability: avail.availability,
        reason: avail.reason,
        parseStatus: defaults.parseStatus || "unknown",
        modelCount: catalogEntries.length,
      });

      for (const m of catalogEntries) {
        const provSegment = m.provider || "default";
        const canonicalId = `dsh/${provSegment}/${m.id}`;
        const recent = lookupRecent("dsh_run", m.provider, m.id);
        const linkedPresets = presetsByRoute.get(`dsh_run::${m.provider || ""}::${m.id}`) || [];
        const entryAvail = m.disabled
          ? {
              callable: false,
              availability: "disabled",
              reason:
                m.source === "dsh-default"
                  ? `DSH default provider "${m.provider}" is disabled.`
                  : `DSH provider "${m.provider}" is disabled.`,
            }
          : avail;

        models.push({
          canonicalId,
          adapter: "dsh",
          target: "dsh_run",
          provider: m.provider || null,
          providerDisplayName: m.providerDisplayName || m.provider || "DSH Default",
          model: m.id,
          displayName: m.name || m.id,
          source: m.source || "dsh-profile",
          isDefault: Boolean(m.isDefault),
          favorite: isFavorite(canonicalId, linkedPresets),
          presets: linkedPresets,
          callable: entryAvail.callable,
          availability: entryAvail.availability,
          reason: entryAvail.reason,
          capabilities: baseCaps,
          contextWindow: m.contextWindow ?? null,
          input: m.input || [],
          reasoningEfforts: m.reasoningEfforts || [],
          lastSucceededAt: recent?.lastSucceededAt || null,
          successCount: recent?.successCount || 0,
        });
      }
      continue;
    }

    if (item.id === "openai-compatible") {
      const providers = !corruptConfig && cfg.providers ? cfg.providers : {};
      let totalModels = 0;

      for (const [provName, provCfg] of Object.entries(providers)) {
        const allowGlobalFallback = shouldAllowGlobalLlmKeyFallback(provName);
        const { apiKey, hasCredentials: hasCreds } = resolveProviderApiKey(provCfg, { allowGlobalFallback });
        // P1-R05: Apply unified HTTP policy (including global AGENT_BRIDGE_LLM_API_KEY) on BOTH static reads AND refresh=true!
        const policy = validateProviderHttpPolicy({ baseUrl: provCfg?.baseUrl, apiKey });
        const isLocal = policy.ok && policy.isLocal;
        const cacheKey = `${cacheScopePrefix}:openai:${provName}`;

        let cachedModels = [];
        let lastProbeStatus = "unprobed";
        let stale = false;
        let providerTruncated = false;

        if (!hasCreds) {
          lastProbeStatus = "missing_credentials";
        } else if (!policy.ok) {
          lastProbeStatus = "invalid_config";
        } else {
          const cached = getCached(cacheKey, now);
          if (allowExternalProbe) {
            const totalLeftMs = Math.max(0, refreshDeadlineMs - nowFn());
            const budgetMs = Math.min(HTTP_DISCOVERY_TIMEOUT_MS, totalLeftMs);
            const timeoutErrorCode =
              totalLeftMs < HTTP_DISCOVERY_TIMEOUT_MS ? "REFRESH_BUDGET_EXCEEDED" : "HTTP_TIMEOUT";
            // R5-03: Shared probe runs with independent standard HTTP_DISCOVERY_TIMEOUT_MS so a short-budget
            // first caller NEVER prematurely aborts a concurrent long-budget sibling waiter; each waiter
            // enforces its own `budgetMs` & `timeoutErrorCode` independently!
            const live = await runSingleFlightIsolated(
              cacheKey,
              (sharedSignal) =>
                fetchOpenAiModels(provName, provCfg, {
                  signal: sharedSignal,
                  timeoutMs: HTTP_DISCOVERY_TIMEOUT_MS,
                  timeoutErrorCode: "HTTP_TIMEOUT",
                  allowGlobalFallback,
                }),
              { signal, timeoutMs: budgetMs, timeoutErrorCode }
            );
            const probeTime = nowFn();
            if (live.status === "catalog_reachable") {
              setCached(
                cacheKey,
                {
                  models: live.models,
                  truncated: Boolean(live.truncated),
                  catalogFetchedAt: probeTime,
                  lastProbeStatus: "catalog_reachable",
                  lastProbeAt: probeTime,
                  lastErrorCode: null,
                },
                DEFAULT_CACHE_TTL_MS,
                probeTime
              );
              cachedModels = live.models;
              lastProbeStatus = "catalog_reachable";
              stale = false;
              providerTruncated = Boolean(live.truncated);
            } else if (
              live.errorCode === "REQUEST_ABORTED" ||
              live.errorCode === "REFRESH_BUDGET_EXCEEDED"
            ) {
              // P1-R07: Caller abort or refresh-budget exhaustion did not prove endpoint unreachable;
              // NEVER clobber valid cached state (`catalog_reachable` / `auth_failed`) in shared cache!
              if (cached) {
                cachedModels = cached.value.models || [];
                lastProbeStatus = cached.value.lastProbeStatus || "catalog_reachable";
                providerTruncated = Boolean(cached.value.truncated);
                stale =
                  lastProbeStatus !== "catalog_reachable"
                    ? cachedModels.length > 0
                    : cached.expired;
              } else {
                cachedModels = [];
                lastProbeStatus = "unprobed";
                providerTruncated = false;
                stale = false;
              }
              warnings.push(
                `Provider "${provName}" refresh skipped (${live.errorCode}); shared discovery cache preserved.`
              );
            } else {
              // P1-R02: Persist failure status (401/403/unreachable) into cache while preserving last known models!
              const priorModels = cached?.value?.models || [];
              const priorFetchedAt = cached?.value?.catalogFetchedAt ?? null;
              const priorTruncated = Boolean(cached?.value?.truncated);
              setCached(
                cacheKey,
                {
                  models: priorModels,
                  truncated: priorTruncated,
                  catalogFetchedAt: priorFetchedAt,
                  lastProbeStatus: live.status,
                  lastProbeAt: probeTime,
                  lastErrorCode: live.errorCode || live.status,
                },
                DEFAULT_CACHE_TTL_MS,
                probeTime
              );
              cachedModels = priorModels;
              lastProbeStatus = live.status;
              providerTruncated = priorTruncated;
              stale = priorModels.length > 0;
              warnings.push(
                priorModels.length > 0
                  ? `Provider "${provName}" refresh failed (${live.errorCode || live.status}); showing stale cached catalog.`
                  : `Provider "${provName}" refresh failed (${live.errorCode || live.status}).`
              );
            }
          } else if (cached) {
            // P1-R02: Inherit persisted failure status on subsequent non-refresh reads!
            cachedModels = cached.value.models || [];
            lastProbeStatus = cached.value.lastProbeStatus || "catalog_reachable";
            providerTruncated = Boolean(cached.value.truncated);
            stale =
              lastProbeStatus !== "catalog_reachable"
                ? cachedModels.length > 0
                : cached.expired;
          } else {
            lastProbeStatus = "unprobed";
          }
        }

        const avail = computeCallerAvailability({
          corruptConfig,
          enabled: item.enabled,
          probeOk: policy.ok,
          agentName: item.agentName,
          caller,
          depth,
          maxDepth,
          lastProbeStatus,
        });
        openAiProviderState.set(provName, { avail, lastProbeStatus, stale });

        const defaultModel = sanitizeShortString(provCfg?.defaultModel, 128);
        const merged = [];
        const seenIds = new Set();
        // Keep defaultModel prioritized so enforcing MAX_MODELS_PER_PROVIDER never drops the default
        if (defaultModel) {
          seenIds.add(defaultModel);
          const inDiscovered = cachedModels.find((dm) => dm.id === defaultModel);
          merged.push({
            id: defaultModel,
            name: inDiscovered?.name || defaultModel,
            source: inDiscovered ? "openai-models-api" : "config-default",
          });
        }
        for (const dm of cachedModels) {
          if (seenIds.has(dm.id)) continue;
          if (merged.length >= MAX_MODELS_PER_PROVIDER) {
            // P2-R01: Enforce cap AFTER merging defaultModel and propagate truncation!
            providerTruncated = true;
            break;
          }
          seenIds.add(dm.id);
          merged.push({ id: dm.id, name: dm.name || dm.id, source: "openai-models-api" });
        }

        if (providerTruncated) {
          anyProviderTruncated = true;
          warnings.push(`Provider "${provName}" catalog truncated at ${MAX_MODELS_PER_PROVIDER} models.`);
        }

        for (const m of merged) {
          totalModels++;
          const canonicalId = `llm/${provName}/${m.id}`;
          const recent = lookupRecent("llm_run", provName, m.id);
          const linkedPresets = presetsByRoute.get(`llm_run::${provName}::${m.id}`) || [];
          models.push({
            canonicalId,
            adapter: "openai-compatible",
            target: "llm_run",
            provider: provName,
            providerDisplayName: isLocal ? `${provName} (local)` : provName,
            model: m.id,
            displayName: m.name,
            source: m.source,
            isDefault: Boolean(defaultModel && m.id === defaultModel),
            favorite: isFavorite(canonicalId, linkedPresets),
            presets: linkedPresets,
            callable: avail.callable,
            availability: avail.availability,
            healthStatus: lastProbeStatus,
            lastProbeStatus,
            stale,
            reason: avail.reason,
            capabilities: baseCaps,
            contextWindow: null,
            input: [],
            reasoningEfforts: [],
            lastSucceededAt: recent?.lastSucceededAt || null,
            successCount: recent?.successCount || 0,
          });
        }
      }

      const oaAvail = computeCallerAvailability({
        corruptConfig,
        enabled: item.enabled,
        probeOk: Boolean(item.probe?.ok),
        agentName: item.agentName,
        caller,
        depth,
        maxDepth,
        lastProbeStatus: "configured",
      });
      adapterSummaries.push({
        id: item.id,
        displayName: item.displayName,
        kind: item.kind,
        enabled: item.enabled,
        callable: oaAvail.callable,
        availability: oaAvail.availability,
        reason: oaAvail.reason,
        modelCount: totalModels,
      });
      continue;
    }

    if (item.id === "codex") {
      const avail = computeCallerAvailability({
        corruptConfig,
        enabled: item.enabled,
        probeOk: Boolean(item.probe?.ok),
        agentName: item.agentName,
        caller,
        depth,
        maxDepth,
        lastProbeStatus: item.probe?.ok ? "configured" : "entry_not_found",
      });
      const localDef = readCodexLocalDefaults();
      const seenCodex = new Set();
      const codexModels = [];
      if (localDef.model) {
        seenCodex.add(localDef.model);
        codexModels.push({ id: localDef.model, source: "codex-config", isDefault: true });
      }
      for (const rec of recentMap.values()) {
        if ((rec.target === "codex_run" || rec.target === "codex_review") && rec.model && !seenCodex.has(rec.model)) {
          seenCodex.add(rec.model);
          codexModels.push({ id: rec.model, source: "recent-history", isDefault: false });
        }
      }
      for (const pDef of Object.values(presetsObj)) {
        if ((pDef.target === "codex_run" || pDef.target === "codex_review") && pDef.model && !seenCodex.has(pDef.model)) {
          seenCodex.add(pDef.model);
          codexModels.push({ id: pDef.model, source: "preset-config", isDefault: false });
        }
      }
      if (codexModels.length === 0) {
        codexModels.push({ id: "(default)", source: "codex-cli-default", isDefault: true });
      }

      for (const cm of codexModels) {
        const canonicalId = `codex/${cm.id}`;
        const recent = cm.id === "(default)" ? null : lookupRecent("codex_run", null, cm.id);
        const linkedPresets = [
          ...(presetsByRoute.get(`codex_run::::${cm.id}`) || []),
          ...(presetsByRoute.get(`codex_review::::${cm.id}`) || []),
        ];
        models.push({
          canonicalId,
          adapter: "codex",
          target: "codex_run",
          additionalTargets: ["codex_review"],
          provider: "openai-codex",
          providerDisplayName: "Codex CLI",
          model: cm.id === "(default)" ? null : cm.id,
          displayName: cm.id === "(default)" ? "Codex Default" : cm.id,
          source: cm.source,
          isDefault: cm.isDefault,
          favorite: isFavorite(canonicalId, linkedPresets),
          presets: linkedPresets,
          callable: avail.callable,
          availability: avail.availability,
          reason: avail.reason,
          capabilities: baseCaps,
          contextWindow: null,
          input: [],
          reasoningEfforts: ["low", "medium", "high", "xhigh"],
          lastSucceededAt: recent?.lastSucceededAt || null,
          successCount: recent?.successCount || 0,
        });
      }
      adapterSummaries.push({
        id: item.id,
        displayName: item.displayName,
        kind: item.kind,
        enabled: item.enabled,
        callable: avail.callable,
        availability: avail.availability,
        reason: avail.reason,
        modelCount: codexModels.length,
      });
      continue;
    }

    if (item.id === "antigravity") {
      const cacheKey = `${cacheScopePrefix}:agy:models`;
      const cached = getCached(cacheKey, now);
      let agyModels = [];
      let agyStale = false;
      let agyProbeStatus = item.probe?.ok ? "configured" : "entry_not_found";

      if (allowExternalProbe && item.probe?.ok) {
        const totalLeftMs = Math.max(0, refreshDeadlineMs - nowFn());
        const budgetMs = Math.min(AGY_MODELS_TIMEOUT_MS, totalLeftMs);
        const timeoutErrorCode =
          totalLeftMs < AGY_MODELS_TIMEOUT_MS ? "REFRESH_BUDGET_EXCEEDED" : "CLI_TIMEOUT";
        // R5-03: Shared CLI probe runs with independent AGY_MODELS_TIMEOUT_MS; per-caller budget is enforced per waiter!
        const probedCli = await runSingleFlightIsolated(
          cacheKey,
          (sharedSignal) =>
            probeAgyModelsCliAsync(item.probe, {
              signal: sharedSignal,
              timeoutMs: AGY_MODELS_TIMEOUT_MS,
              timeoutErrorCode: "CLI_TIMEOUT",
            }),
          { signal, timeoutMs: budgetMs, timeoutErrorCode }
        );
        const probeTime = nowFn();
        if (probedCli.status === "catalog_reachable") {
          setCached(
            cacheKey,
            {
              models: probedCli.models,
              truncated: Boolean(probedCli.truncated),
              catalogFetchedAt: probeTime,
              lastProbeStatus: "catalog_reachable",
              lastProbeAt: probeTime,
              lastErrorCode: null,
            },
            DEFAULT_CACHE_TTL_MS,
            probeTime
          );
          agyModels = probedCli.models;
          agyProbeStatus = "catalog_reachable";
          agyStale = false;
          if (probedCli.truncated) anyProviderTruncated = true;
        } else if (
          probedCli.errorCode === "REQUEST_ABORTED" ||
          probedCli.errorCode === "REFRESH_BUDGET_EXCEEDED"
        ) {
          // P1-R07 + P1-02 + P2-03: Do not overwrite shared discovery cache on caller abort or budget exhaustion,
          // and preserve any cached truncation flag!
          if (cached) {
            agyModels = cached.value.models || [];
            agyProbeStatus = cached.value.lastProbeStatus || "catalog_reachable";
            agyStale = agyProbeStatus !== "catalog_reachable" ? agyModels.length > 0 : cached.expired;
            if (cached.value.truncated) anyProviderTruncated = true;
          } else {
            agyModels = [];
            agyProbeStatus = "unprobed";
            agyStale = false;
          }
          warnings.push(
            `Antigravity models refresh skipped (${probedCli.errorCode}); shared discovery cache preserved.`
          );
        } else {
          const priorModels = cached?.value?.models || [];
          const priorFetchedAt = cached?.value?.catalogFetchedAt ?? null;
          const priorTruncated = Boolean(cached?.value?.truncated);
          setCached(
            cacheKey,
            {
              models: priorModels,
              truncated: priorTruncated,
              catalogFetchedAt: priorFetchedAt,
              lastProbeStatus: probedCli.status,
              lastProbeAt: probeTime,
              lastErrorCode: probedCli.errorCode || probedCli.status,
            },
            DEFAULT_CACHE_TTL_MS,
            probeTime
          );
          agyModels = priorModels;
          agyProbeStatus = probedCli.status;
          agyStale = priorModels.length > 0;
          if (priorTruncated) anyProviderTruncated = true;
          warnings.push(
            priorModels.length > 0
              ? `Antigravity models refresh failed (${probedCli.errorCode || probedCli.status}); showing stale cached catalog.`
              : `Antigravity models refresh failed (${probedCli.errorCode || probedCli.status}).`
          );
        }
      } else if (cached) {
        agyModels = cached.value.models || [];
        agyProbeStatus = cached.value.lastProbeStatus || "catalog_reachable";
        agyStale = agyProbeStatus !== "catalog_reachable" ? agyModels.length > 0 : cached.expired;
        if (cached.value.truncated) anyProviderTruncated = true;
      }

      const avail = computeCallerAvailability({
        corruptConfig,
        enabled: item.enabled,
        probeOk: Boolean(item.probe?.ok),
        agentName: item.agentName,
        caller,
        depth,
        maxDepth,
        lastProbeStatus: agyProbeStatus,
      });

      if (agyModels.length === 0) {
        agyModels = [{ id: "(default)", name: "Antigravity Default" }];
      }
      for (const am of agyModels) {
        const canonicalId = `antigravity/${am.id}`;
        const recent = am.id === "(default)" ? null : lookupRecent("agy_run", null, am.id);
        const linkedPresets = presetsByRoute.get(`agy_run::::${am.id}`) || [];
        models.push({
          canonicalId,
          adapter: "antigravity",
          target: "agy_run",
          provider: "google-antigravity",
          providerDisplayName: "Antigravity CLI",
          model: am.id === "(default)" ? null : am.id,
          displayName: am.name || am.id,
          source: am.id === "(default)" ? "agy-cli-default" : "agy-models-cli",
          isDefault: am.id === "(default)",
          favorite: isFavorite(canonicalId, linkedPresets),
          presets: linkedPresets,
          callable: avail.callable,
          availability: avail.availability,
          lastProbeStatus: agyProbeStatus,
          stale: agyStale,
          reason: avail.reason,
          capabilities: baseCaps,
          contextWindow: null,
          input: [],
          reasoningEfforts: ["none", "low", "medium", "high", "xhigh", "max"],
          lastSucceededAt: recent?.lastSucceededAt || null,
          successCount: recent?.successCount || 0,
        });
      }
      adapterSummaries.push({
        id: item.id,
        displayName: item.displayName,
        kind: item.kind,
        enabled: item.enabled,
        callable: avail.callable,
        availability: avail.availability,
        reason: avail.reason,
        modelCount: agyModels.length,
      });
      continue;
    }

    // Claude Code and any external plugin adapters
    const avail = computeCallerAvailability({
      corruptConfig,
      enabled: item.enabled,
      probeOk: Boolean(item.probe?.ok),
      agentName: item.agentName,
      caller,
      depth,
      maxDepth,
      lastProbeStatus: item.probe?.ok ? "configured" : "entry_not_found",
    });
    const primaryTarget = item.tools[0] || item.id;
    const seenOther = new Set();
    const otherModels = [];
    for (const rec of recentMap.values()) {
      if (item.tools.includes(rec.target) && rec.model && !seenOther.has(rec.model)) {
        seenOther.add(rec.model);
        otherModels.push({ id: rec.model, source: "recent-history" });
      }
    }
    for (const pDef of Object.values(presetsObj)) {
      if (item.tools.includes(pDef.target) && pDef.model && !seenOther.has(pDef.model)) {
        seenOther.add(pDef.model);
        otherModels.push({ id: pDef.model, source: "preset-config" });
      }
    }
    if (otherModels.length === 0) {
      otherModels.push({ id: "(default)", source: "adapter-default" });
    }
    for (const om of otherModels) {
      const canonicalId = `${item.id}/${om.id}`;
      const recent = om.id === "(default)" ? null : lookupRecent(primaryTarget, null, om.id);
      const linkedPresets = presetsByRoute.get(`${primaryTarget}::::${om.id}`) || [];
      models.push({
        canonicalId,
        adapter: item.id,
        target: primaryTarget,
        provider: item.id,
        providerDisplayName: item.displayName,
        model: om.id === "(default)" ? null : om.id,
        displayName: om.id === "(default)" ? `${item.displayName} Default` : om.id,
        source: om.source,
        isDefault: om.id === "(default)",
        favorite: isFavorite(canonicalId, linkedPresets),
        presets: linkedPresets,
        callable: avail.callable,
        availability: avail.availability,
        reason: avail.reason,
        capabilities: baseCaps,
        contextWindow: null,
        input: [],
        reasoningEfforts: [],
        lastSucceededAt: recent?.lastSucceededAt || null,
        successCount: recent?.successCount || 0,
      });
    }
    adapterSummaries.push({
      id: item.id,
      displayName: item.displayName,
      kind: item.kind,
      enabled: item.enabled,
      callable: avail.callable,
      availability: avail.availability,
      reason: avail.reason,
      modelCount: otherModels.length,
    });
  }

  // P1-R04: Validate preset callability using the EXACT same side-effect-free route resolution as execution!
  const modelByRouteKey = new Map();
  for (const m of models) {
    modelByRouteKey.set(`${m.target}::${m.provider || ""}::${m.model || ""}`, m);
    if (Array.isArray(m.additionalTargets)) {
      for (const at of m.additionalTargets) {
        modelByRouteKey.set(`${at}::${m.provider || ""}::${m.model || ""}`, m);
      }
    }
  }

  const allPresets = Object.entries(presetsObj).map(([name, def]) => {
    const entry = registry.getToolEntry(def.target);
    const adpId = entry?.adapter?.id || null;
    const adpAgent = entry?.adapter?.agentName || null;
    const probedItem = adpId ? probedById.get(adpId) : null;

    let matchedModel = null;
    let avail = null;

    if (!probedItem) {
      avail = { callable: false, availability: "unknown_target", reason: `Target "${def.target}" is not registered.` };
    } else if (def.target === "dsh_run") {
      const baseDshAvail = computeCallerAvailability({
        corruptConfig,
        enabled: probedItem.enabled,
        probeOk: Boolean(probedItem.probe?.ok),
        agentName: probedItem.agentName,
        caller,
        depth,
        maxDepth,
        lastProbeStatus: probedItem.probe?.ok ? "configured" : "entry_not_found",
      });
      if (!baseDshAvail.callable) {
        avail = baseDshAvail;
      } else {
        try {
          const sel = resolveDshModelSelection(
            { provider: def.provider, model: def.model },
            getAdapterConfig("dsh", configPath)
          );
          matchedModel =
            modelByRouteKey.get(`dsh_run::${sel.resolvedProvider || ""}::${sel.resolvedModel || ""}`) || null;
          avail = matchedModel
            ? { callable: matchedModel.callable, availability: matchedModel.availability, reason: matchedModel.reason }
            : baseDshAvail;
        } catch (err) {
          avail = {
            callable: false,
            availability: err?.code ? String(err.code).toLowerCase() : "invalid_route",
            reason: err?.message || "Preset DSH route cannot be resolved.",
          };
        }
      }
    } else if (def.target === "llm_run") {
      const targetProvider = def.provider || process.env.AGENT_BRIDGE_LLM_PROVIDER || "ollama";
      const targetProvCfg = !corruptConfig && cfg.providers ? cfg.providers[targetProvider] : null;
      const effectiveModel =
        def.model ||
        sanitizeShortString(targetProvCfg?.defaultModel, 128) ||
        sanitizeShortString(process.env.AGENT_BRIDGE_LLM_MODEL, 128) ||
        null;
      if (!openAiProviderState.has(targetProvider)) {
        avail = {
          callable: false,
          availability: "unknown_provider",
          reason: `OpenAI-compatible provider "${targetProvider}" is not configured in bridge.config.json.`,
        };
      } else {
        const provAvail = openAiProviderState.get(targetProvider).avail;
        if (!provAvail.callable) {
          avail = provAvail;
        } else if (!effectiveModel) {
          avail = {
            callable: false,
            availability: "missing_model",
            reason: `No model specified in preset "@${name}" and no defaultModel configured for provider "${targetProvider}".`,
          };
        } else {
          avail = provAvail;
          matchedModel =
            modelByRouteKey.get(`llm_run::${targetProvider}::${effectiveModel}`) || null;
        }
      }
    } else {
      matchedModel =
        modelByRouteKey.get(`${def.target}::${def.provider || ""}::${def.model || ""}`) ||
        modelByRouteKey.get(`${def.target}::::${def.model || ""}`) ||
        null;
      avail = matchedModel
        ? { callable: matchedModel.callable, availability: matchedModel.availability, reason: matchedModel.reason }
        : computeCallerAvailability({
            corruptConfig,
            enabled: probedItem.enabled,
            probeOk: Boolean(probedItem.probe?.ok),
            agentName: probedItem.agentName,
            caller,
            depth,
            maxDepth,
            lastProbeStatus: probedItem.probe?.ok ? "configured" : "entry_not_found",
          });
    }

    const caps = matchedModel?.capabilities || (adpId ? adapterCapsById.get(adpId) : null) || {};
    return {
      alias: `@${name}`,
      name,
      adapter: adpId,
      agentName: adpAgent,
      label: def.label || name,
      description: def.description || null,
      target: def.target,
      provider: def.provider || null,
      model: def.model || null,
      reasoning_effort: def.reasoning_effort || null,
      effort: def.effort || null,
      reasoningControl: getReasoningControlForTarget(def.target),
      favorite: Boolean(def.favorite || favoritesSet.has(name) || favoritesSet.has(`@${name}`)),
      callable: avail.callable,
      availability: avail.availability,
      ...(avail.reason ? { reason: avail.reason } : {}),
      _capabilities: caps,
      _input: matchedModel?.input || [],
      _reasoningEfforts:
        matchedModel?.reasoningEfforts ||
        (def.reasoning_effort || def.effort ? [def.reasoning_effort || def.effort] : []),
    };
  });

  const filteredPresets = allPresets
    .filter((p) => {
      if (adapterFilter && p.adapter !== adapterFilter && p.agentName !== adapterFilter) return false;
      if (
        !matchesCapabilityFilter(
          { capabilities: p._capabilities, input: p._input, reasoningEfforts: p._reasoningEfforts },
          capability
        )
      ) {
        return false;
      }
      if (!include_unavailable && !p.callable) return false;
      return true;
    })
    .map(({ _capabilities, _input, _reasoningEfforts, agentName, ...pub }) => pub);

  const filtered = models.filter((m) => {
    if (!matchesCapabilityFilter(m, capability)) return false;
    if (!include_unavailable && !m.callable) return false;
    return true;
  });

  filtered.sort((a, b) => {
    if (a.favorite !== b.favorite) return a.favorite ? -1 : 1;
    const aPre = a.presets.length > 0 ? 1 : 0;
    const bPre = b.presets.length > 0 ? 1 : 0;
    if (aPre !== bPre) return bPre - aPre;
    const aRec = a.lastSucceededAt || "";
    const bRec = b.lastSucceededAt || "";
    if (aRec !== bRec) return bRec.localeCompare(aRec);
    if (a.callable !== b.callable) return a.callable ? -1 : 1;
    if (a.isDefault !== b.isDefault) return a.isDefault ? -1 : 1;
    return a.canonicalId.localeCompare(b.canonicalId);
  });

  const globalTruncated = filtered.length > MAX_TOTAL_RETURNED_MODELS;
  const truncated = anyProviderTruncated || globalTruncated;
  const boundedModels = globalTruncated ? filtered.slice(0, MAX_TOTAL_RETURNED_MODELS) : filtered;
  if (globalTruncated) {
    warnings.push(
      `Model list truncated to ${MAX_TOTAL_RETURNED_MODELS} of ${filtered.length} matching entries. Pass \`adapter\` or \`capability\` to narrow results.`
    );
  }

  const enrichedBoundedModels = boundedModels.map((m) => {
    const directFavorite = favoritesSet.has(m.canonicalId);
    const inheritedFavoriteFrom = (m.presets || [])
      .filter((pn) => favoritesSet.has(pn) || favoritesSet.has(`@${pn}`) || Boolean(presetsObj[pn]?.favorite))
      .map((pn) => `@${pn}`);
    return {
      ...m,
      directFavorite,
      inheritedFavoriteFrom,
      reasoningControl: getReasoningControlForTarget(m.target),
      trustLevel: deriveModelTrustLevel(m),
    };
  });

  const compactModels =
    detail === "full"
      ? enrichedBoundedModels
      : enrichedBoundedModels.map((m) => ({
          canonicalId: m.canonicalId,
          adapter: m.adapter,
          target: m.target,
          provider: m.provider,
          providerDisplayName: m.providerDisplayName,
          model: m.model,
          displayName: m.displayName,
          ...(m.isDefault ? { isDefault: true } : {}),
          ...(m.favorite ? { favorite: true } : {}),
          ...(m.directFavorite ? { directFavorite: true } : {}),
          ...(m.inheritedFavoriteFrom?.length > 0 ? { inheritedFavoriteFrom: m.inheritedFavoriteFrom } : {}),
          ...(m.presets.length > 0 ? { presets: m.presets.map((p) => `@${p}`) } : {}),
          callable: m.callable,
          availability: m.availability,
          trustLevel: m.trustLevel,
          ...(m.stale ? { stale: true } : {}),
          ...(m.lastProbeStatus && m.lastProbeStatus !== "configured" && m.lastProbeStatus !== "unprobed"
            ? { lastProbeStatus: m.lastProbeStatus }
            : {}),
          ...(m.reason ? { reason: m.reason } : {}),
          capabilities: m.capabilities,
          reasoningControl: m.reasoningControl,
          ...(m.contextWindow ? { contextWindow: m.contextWindow } : {}),
          ...(m.reasoningEfforts.length > 0 ? { reasoningEfforts: m.reasoningEfforts } : {}),
          ...(m.lastSucceededAt ? { lastSucceededAt: m.lastSucceededAt } : {}),
        }));

  return {
    ok: true,
    caller: { caller, depth, maxDepth },
    configRevision,
    corruptConfig,
    refreshed: Boolean(refresh && !corruptConfig),
    orchestration: cfg.orchestration,
    quotas: await quotaSnapshot(probed.filter(a => !adapterFilter || a.id === adapterFilter || a.agentName === adapterFilter), cfg, refreshQuota, signal),
    totalDiscovered: models.length,
    totalMatched: filtered.length,
    returnedCount: compactModels.length,
    truncated,
    presets: filteredPresets,
    models: compactModels,
    ...(detail === "full" ? { adapters: adapterSummaries } : {}),
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}
