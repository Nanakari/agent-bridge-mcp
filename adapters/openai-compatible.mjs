import { redactSecrets } from "../lib/paths.mjs";
import { loadBridgeConfig, shouldAllowGlobalLlmKeyFallback } from "../core/config.mjs";
import { validateProviderHttpPolicy, resolveProviderApiKey } from "../core/schema.mjs";
import {
  DEFAULT_SYNC_TIMEOUT_SEC,
  assertCallGuard,
  computeDeadline,
  isBudgetTimeout,
  writeCallLog,
  truncateIfNeeded,
  getCallerInfo,
} from "../core/execution.mjs";

const MAX_HTTP_RESPONSE_BYTES = 4 * 1024 * 1024;

function parseOriginSafe(urlStr) {
  try {
    const u = new URL(urlStr);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    return u.origin.toLowerCase();
  } catch {
    return null;
  }
}

export function resolveProviderConfig(providerName, baseUrlOverride) {
  const cfg = loadBridgeConfig();
  const providers = cfg.providers || {};
  const chosenName = providerName || process.env.AGENT_BRIDGE_LLM_PROVIDER || "ollama";
  const hasDeclaredProvider = Object.prototype.hasOwnProperty.call(providers, chosenName);
  const prov = hasDeclaredProvider ? providers[chosenName] : null;

  // P0-02: A declared named provider MUST NOT fall back to global `AGENT_BRIDGE_LLM_BASE_URL`,
  // which would silently send that provider's dedicated `apiKeyEnv` to a foreign global endpoint!
  // Only undeclared env-only providers may read `AGENT_BRIDGE_LLM_BASE_URL` (paired only with global creds).
  const configuredBaseUrl = (
    hasDeclaredProvider ? prov?.baseUrl || "" : process.env.AGENT_BRIDGE_LLM_BASE_URL || ""
  )
    .trim()
    .replace(/\/+$/, "");

  // FIX-02 (AB16-001): Free-form base_url override is blocked unless admin explicitly opts in,
  // AND credentials from a configured provider are NEVER sent to a foreign Origin!
  let effectiveBaseUrl = configuredBaseUrl;
  let customUrlUsed = false;
  if (baseUrlOverride && String(baseUrlOverride).trim()) {
    if (process.env.AGENT_BRIDGE_ALLOW_CUSTOM_LLM_URL !== "1") {
      throw new Error(
        `CUSTOM_URL_DENIED: Free-form \`base_url\` override is disabled by Bridge policy (AB16-001). Register the endpoint under \`providers\` in bridge.config.json or set AGENT_BRIDGE_ALLOW_CUSTOM_LLM_URL=1 explicitly.`
      );
    }
    effectiveBaseUrl = String(baseUrlOverride).trim().replace(/\/+$/, "");
    customUrlUsed = true;
  }

  const targetOrigin = parseOriginSafe(effectiveBaseUrl);
  if (!targetOrigin) {
    throw new Error(
      `INVALID_PROVIDER_URL: Invalid or unsupported base URL for provider "${chosenName}". Expected http(s)://...`
    );
  }

  const configuredOrigin = configuredBaseUrl ? parseOriginSafe(configuredBaseUrl) : null;
  const originMatchesConfigured = Boolean(configuredOrigin && targetOrigin === configuredOrigin);

  const { apiKeyEnv, apiKey: rawApiKey } = resolveProviderApiKey(prov, {
    allowGlobalFallback: shouldAllowGlobalLlmKeyFallback(chosenName),
  });

  // Strictly bind credentials to the authorized Origin (never leak Bearer token to foreign base_url!)
  const apiKey = !customUrlUsed || originMatchesConfigured ? rawApiKey : "";

  // P1-R05: Enforce unified URL userinfo & non-local plaintext HTTP Bearer policy across discovery AND execution!
  const policyCheck = validateProviderHttpPolicy({ baseUrl: effectiveBaseUrl, apiKey });
  if (!policyCheck.ok) {
    throw new Error(`${policyCheck.errorCode}: ${policyCheck.message}`);
  }

  return {
    providerName: chosenName,
    baseUrl: policyCheck.cleanBase,
    origin: policyCheck.origin,
    customUrlUsed,
    originMatchesConfigured,
    apiKeyEnv,
    hasApiKey: Boolean(apiKey),
    apiKey,
    defaultModel: prov?.defaultModel || process.env.AGENT_BRIDGE_LLM_MODEL || null,
  };
}

async function readBoundedResponseText(resp, maxBytes) {
  if (!resp.body || typeof resp.body.getReader !== "function") {
    const text = await resp.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      throw Object.assign(new Error(`HTTP response exceeded ${maxBytes} byte limit.`), {
        code: "RESPONSE_TOO_LARGE",
      });
    }
    return text;
  }
  const reader = resp.body.getReader();
  const chunks = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          try {
            await reader.cancel();
          } catch {}
          throw Object.assign(new Error(`HTTP response exceeded ${maxBytes} byte limit.`), {
            code: "RESPONSE_TOO_LARGE",
          });
        }
        chunks.push(Buffer.from(value));
      }
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {}
  }
  return Buffer.concat(chunks, totalBytes).toString("utf8");
}

export function probeOpenAiCompatible(adapterCfg = null) {
  const cfg = loadBridgeConfig(adapterCfg?._configPath || null);
  const providers = cfg.providers || {};
  const configured = Object.entries(providers).map(([name, p]) => {
    const rawUrl = p?.baseUrl || null;
    const { apiKeyEnv, apiKey: rawApiKey, hasCredentials: credentialsReady } = resolveProviderApiKey(p, {
      allowGlobalFallback: shouldAllowGlobalLlmKeyFallback(name),
    });
    const policy = rawUrl ? validateProviderHttpPolicy({ baseUrl: rawUrl, apiKey: rawApiKey }) : { ok: false, errorCode: "INVALID_PROVIDER_URL" };
    const validUrl = Boolean(policy.ok);
    const healthStatus = !validUrl
      ? "invalid_config"
      : !credentialsReady
        ? "missing_credentials"
        : "configured_unprobed";
    return {
      name,
      configured: validUrl,
      credentialsReady,
      healthStatus,
      // P0-01: Expose sanitized origin only (never raw URL with userinfo/query tokens!)
      origin: policy.ok ? policy.origin : null,
      ...(!policy.ok && policy.errorCode ? { policyError: policy.errorCode } : {}),
      defaultModel: p?.defaultModel || null,
      apiKeyEnv,
    };
  });
  return {
    ok: configured.some((p) => p.configured) || Boolean(process.env.AGENT_BRIDGE_LLM_BASE_URL),
    mode: "http-openai-compatible",
    customUrlAllowed: process.env.AGENT_BRIDGE_ALLOW_CUSTOM_LLM_URL === "1",
    providers: configured,
  };
}

export async function runOpenAiCompatibleLlm(
  {
    prompt,
    system_prompt,
    provider,
    base_url,
    model,
    temperature,
    max_tokens,
    json_mode = false,
    timeout_sec,
  },
  runtimeOpts = {}
) {
  assertCallGuard("llm");
  if (!prompt || typeof prompt !== "string" || !prompt.trim()) {
    throw new Error("`prompt` is required and must be a non-empty string.");
  }

  // P1-R06: Consume frozen provider/model from submit-time modelIdentity so edits to
  // bridge.config.json defaultModel before worker dispatch never cause silent model drift.
  const frozenRoute =
    runtimeOpts?.frozenModelIdentity?.resolvedRoute?.target === "llm_run"
      ? runtimeOpts.frozenModelIdentity.resolvedRoute
      : null;
  const effectiveProvider = frozenRoute?.provider ?? provider;
  const resolved = resolveProviderConfig(effectiveProvider, base_url);
  const effectiveModel = frozenRoute
    ? frozenRoute.model
    : model || resolved.defaultModel;
  if (!effectiveModel) {
    throw new Error(
      `No model specified and no defaultModel configured for provider "${resolved.providerName}".`
    );
  }

  const { clampedTimeoutSec } = computeDeadline(timeout_sec, Boolean(runtimeOpts.allowLongTimeout));
  const controller = new AbortController();
  let timedOut = false;
  let cancelled = false;

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error("LLM request timed out"));
  }, Math.min(clampedTimeoutSec * 1000, (runtimeOpts.deadlineMs ?? Infinity) - Date.now()));

  const onExternalAbort = () => {
    if (controller.signal.aborted) return;
    timedOut = isBudgetTimeout(runtimeOpts.signal);
    cancelled = !timedOut;
    controller.abort(runtimeOpts.signal.reason);
  };
  if (runtimeOpts.signal) {
    if (runtimeOpts.signal.aborted) onExternalAbort();
    else runtimeOpts.signal.addEventListener("abort", onExternalAbort, { once: true });
  }

  const start = Date.now();
  const endpoint = `${resolved.baseUrl}/chat/completions`;
  const messages = [];
  if (system_prompt && typeof system_prompt === "string" && system_prompt.trim()) {
    messages.push({ role: "system", content: system_prompt.trim() });
  }
  messages.push({ role: "user", content: prompt });

  const body = {
    model: String(effectiveModel),
    messages,
    ...(typeof temperature === "number" ? { temperature } : {}),
    ...(typeof max_tokens === "number" ? { max_tokens } : {}),
    ...(json_mode ? { response_format: { type: "json_object" } } : {}),
  };

  const headers = {
    "Content-Type": "application/json",
    ...(resolved.apiKey ? { Authorization: `Bearer ${resolved.apiKey}` } : {}),
  };

  let ok = false;
  let httpStatus = 0;
  let fullText = "";
  let structuredOutput = null;
  let finishReason = null;
  let observedModel = null;
  let errorCode = null;
  let usage = null;
  let errorDetail = "";

  try {
    const resp = await fetch(endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      redirect: "error", // Block SSRF redirect chains (FIX-02)
      signal: controller.signal,
    });
    httpStatus = resp.status;
    const rawText = await readBoundedResponseText(resp, MAX_HTTP_RESPONSE_BYTES);
    if (!resp.ok) {
      errorCode =
        resp.status === 401 || resp.status === 403
          ? "AUTH_FAILED"
          : resp.status === 429
            ? "RATE_LIMITED"
            : "PROVIDER_UNAVAILABLE";
      errorDetail = `${errorCode} (HTTP ${resp.status}): ${redactSecrets(rawText.slice(0, 400))}`;
    } else {
      let data;
      try {
        data = JSON.parse(rawText);
      } catch {
        errorCode = "INVALID_PROVIDER_RESPONSE";
        errorDetail = "INVALID_PROVIDER_RESPONSE: Provider returned non-JSON body.";
      }
      if (data) {
        const choice = Array.isArray(data.choices) && data.choices.length > 0 ? data.choices[0] : null;
        const content = choice?.message?.content;
        finishReason = choice?.finish_reason ? String(choice.finish_reason) : null;
        if (!choice || typeof content !== "string") {
          // FIX-08 (AB16-013): Reject empty `{}` or missing choices/message.content!
          errorCode = "INVALID_PROVIDER_RESPONSE";
          errorDetail = "INVALID_PROVIDER_RESPONSE: Missing valid choices[0].message.content.";
        } else {
          fullText = content.trim();
          observedModel = typeof data.model === "string" ? data.model.trim() || null : null;
          if (data.usage && typeof data.usage === "object") {
            usage = {
              inputTokens: data.usage.prompt_tokens ?? null,
              outputTokens: data.usage.completion_tokens ?? null,
              totalTokens: data.usage.total_tokens ?? null,
            };
          }
          if (finishReason === "length" || finishReason === "content_filter") {
            errorCode =
              finishReason === "length" ? "OUTPUT_TRUNCATED" : "CONTENT_FILTERED";
            errorDetail = `${errorCode}: Provider stopped early with finish_reason="${finishReason}".`;
          } else if (json_mode) {
            try {
              const parsedObj = JSON.parse(fullText);
              if (
                parsedObj === null ||
                typeof parsedObj !== "object" ||
                Array.isArray(parsedObj)
              ) {
                errorCode = "INVALID_STRUCTURED_OUTPUT";
                errorDetail =
                  "INVALID_STRUCTURED_OUTPUT: json_mode requires a JSON object (got primitive, null, or array).";
              } else {
                structuredOutput = parsedObj;
                ok = true;
              }
            } catch {
              errorCode = "INVALID_STRUCTURED_OUTPUT";
              errorDetail = "INVALID_STRUCTURED_OUTPUT: json_mode requested but model output was not valid JSON.";
            }
          } else {
            ok = true;
          }
        }
      }
    }
  } catch (err) {
    errorCode = timedOut
      ? "DEADLINE_EXCEEDED"
      : err?.code === "RESPONSE_TOO_LARGE"
        ? "RESPONSE_TOO_LARGE"
        : "PROVIDER_UNAVAILABLE";
    errorDetail = `${errorCode}: ${err?.message || String(err)}`;
  } finally {
    clearTimeout(timer);
    if (runtimeOpts.signal) {
      runtimeOpts.signal.removeEventListener("abort", onExternalAbort);
    }
  }

  const durationMs = Date.now() - start;
  const { caller, depth } = getCallerInfo();
  const logFile = writeCallLog({
    timestamp: new Date().toISOString(),
    caller,
    depth,
    tool: "llm_run",
    ok,
    exitCode: ok ? 0 : 1,
    httpStatus,
    timedOut,
    cancelled,
    durationMs,
    provider: resolved.providerName,
    model: effectiveModel,
    observedModel,
    effectiveSandbox: "read-only",
    usage,
    promptChars: prompt.length,
    promptPreview: prompt.slice(0, 500),
    fullText,
    stderrTail: errorDetail,
  });

  const clipped = runtimeOpts.noTruncate
    ? { text: fullText, truncated: false, totalChars: fullText.length }
    : truncateIfNeeded(fullText, logFile);

  return {
    ok,
    ...(errorCode ? { errorCode } : {}),
    ...(finishReason ? { finishReason } : {}),
    exitCode: ok ? 0 : 1,
    httpStatus,
    timedOut,
    cancelled,
    durationMs,
    provider: resolved.providerName,
    model: effectiveModel,
    observedModel,
    effectiveSandbox: "read-only",
    isolation: {
      policyVersion: "1.6",
      effectiveSandbox: "read-only",
      // Truthful: no filesystem/shell tools, network egress governed by provider allowlist
      isolationVerified: false,
      enforcement: {
        filesystem: "no-tools-pure-inference",
        commands: "no-tools-pure-inference",
        network: resolved.customUrlUsed ? "custom-url-explicit-opt-in" : "configured-provider-allowlist",
      },
    },
    usage,
    ...(structuredOutput !== null ? { structuredOutput } : {}),
    truncated: clipped.truncated,
    totalChars: clipped.totalChars,
    logFile,
    response: clipped.text,
    stderrTail: ok ? undefined : redactSecrets(errorDetail.slice(0, 1200)),
  };
}

export const openAiCompatibleAdapter = {
  id: "openai-compatible",
  agentName: "llm",
  displayName: "OpenAI-Compatible / Ollama Provider",
  kind: "model-provider",
  version: "1.6.3",
  processNames: ["node"],
  capabilities: {
    streaming: false,
    sessionResume: false,
    structuredOutput: true,
    fileEditing: false,
    worktree: false,
    usageReporting: true,
  },
  probe: () => probeOpenAiCompatible(),
  tools: [
    {
      name: "llm_run",
      description:
        "Invoke a pre-configured OpenAI-compatible HTTP model provider (OpenAI, DeepSeek API, Qwen/DashScope, OpenRouter, or local Ollama) in pure read-only inference mode (no filesystem/shell tools). Free-form `base_url` overrides are disabled by default; register endpoints under `providers` in bridge.config.json.",
      annotations: { readOnlyHint: true, openWorldHint: true },
      supportsAsyncJob: true,
      inputSchema: {
        type: "object",
        required: ["prompt"],
        properties: {
          prompt: { type: "string", description: "User prompt for the model." },
          system_prompt: { type: "string", description: "Optional system prompt." },
          provider: {
            type: "string",
            description: "Named provider from bridge.config.json (default: ollama).",
          },
          base_url: {
            type: "string",
            description:
              "Optional custom base URL (disabled by default; requires AGENT_BRIDGE_ALLOW_CUSTOM_LLM_URL=1; never receives credentials for a foreign origin).",
          },
          model: { type: "string", description: "Model ID (overrides provider defaultModel)." },
          temperature: {
            type: "number",
            minimum: 0,
            maximum: 2,
            description: "Sampling temperature (0..2).",
          },
          max_tokens: {
            type: "integer",
            minimum: 1,
            maximum: 128000,
            description: "Optional max output tokens.",
          },
          json_mode: {
            type: "boolean",
            description: "Request and strictly validate JSON object output (default: false).",
          },
          wait_sec: {
            type: "integer",
            minimum: 1,
            maximum: 150,
            description: "Foreground wait window in seconds before seamlessly promoting to background (Wait-then-Promote).",
          },
          request_key: {
            type: "string",
            description: "Optional idempotency key to prevent duplicate runs on client retry/disconnect.",
          },
          timeout_sec: {
            type: "integer",
            minimum: 5,
            maximum: 1800,
            description: "Total worker timeout in seconds (default: 600s, max: 1800s).",
          },
        },
        additionalProperties: false,
      },
      run: runOpenAiCompatibleLlm,
    },
  ],
};

export default openAiCompatibleAdapter;
