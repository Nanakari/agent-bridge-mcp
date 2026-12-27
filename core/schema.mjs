/**
 * Shared JSON-Schema argument validator, provider HTTP policy & display-title sanitizer (v1.13).
 * Used by MCP server ingress, post-preset-expansion validation (`lib/jobs.mjs`),
 * model discovery (`core/models.mjs`), and OpenAI-compatible execution (`adapters/openai-compatible.mjs`).
 */

import { redactSecrets, redactUrlCredentials } from "../lib/paths.mjs";

export { redactUrlCredentials };

// Covers all C0/C1 control chars AND all Unicode Bidi_Control chars (including U+061C, U+200E/F, U+202A-E, U+2066-9)
const CONTROL_AND_BIDI_RE = /[\p{Cc}\p{Bidi_Control}]+/gu;

/**
 * Shared OpenAI-compatible provider API key resolver (P1-R05 + P1-04).
 * Ensures identical credential resolution (including global `AGENT_BRIDGE_LLM_API_KEY_ENV`
 * and `AGENT_BRIDGE_LLM_API_KEY` fallbacks) across static discovery, live refresh, probe, and execution,
 * while preventing implicit default `ollama` from inheriting global cloud Bearer keys (`allowGlobalFallback: false`).
 */
export function resolveProviderApiKey(providerCfg, { allowGlobalFallback = true } = {}) {
  const explicitEnv = providerCfg?.apiKeyEnv ? String(providerCfg.apiKeyEnv).trim() : "";
  const globalEnv =
    allowGlobalFallback && process.env.AGENT_BRIDGE_LLM_API_KEY_ENV
      ? String(process.env.AGENT_BRIDGE_LLM_API_KEY_ENV).trim()
      : "";
  const apiKeyEnv = explicitEnv || globalEnv;
  const apiKey = apiKeyEnv
    ? process.env[apiKeyEnv] || ""
    : allowGlobalFallback
      ? process.env.AGENT_BRIDGE_LLM_API_KEY || ""
      : "";
  // Provider-declared `apiKeyEnv` requires that env var to be populated; local keyless providers without explicit env remain ready.
  const hasCredentials = explicitEnv ? Boolean(apiKey) : true;
  return {
    apiKeyEnv: apiKeyEnv || null,
    apiKey,
    hasCredentials,
  };
}

export function sanitizeJobTitle(raw, maxCodePoints = 120) {
  if (typeof raw !== "string") return null;
  const redacted = redactUrlCredentials(redactSecrets(raw));
  const cleaned = redacted
    .replace(/\r?\n/g, " ")
    .replace(CONTROL_AND_BIDI_RE, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return null;
  const chars = Array.from(cleaned);
  return chars.length > maxCodePoints ? chars.slice(0, maxCodePoints).join("") : cleaned;
}

/**
 * Shared provider HTTP URL & credential safety validator (P1-R05).
 * Enforces identical rules across static catalog status, `model_list(refresh=true)`, and `llm_run`.
 */
export function validateProviderHttpPolicy({
  baseUrl,
  apiKey = "",
  allowInsecureHttpAuth = process.env.AGENT_BRIDGE_ALLOW_INSECURE_HTTP_AUTH === "1",
} = {}) {
  let u;
  try {
    u = new URL(String(baseUrl || "").trim());
  } catch {
    return { ok: false, errorCode: "INVALID_PROVIDER_URL", message: "Invalid provider base URL." };
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    return {
      ok: false,
      errorCode: "INVALID_URL_SCHEME",
      message: `Unsupported URL scheme "${u.protocol}". Expected http: or https:.`,
    };
  }
  if (u.username || u.password) {
    return {
      ok: false,
      errorCode: "URL_USERINFO_FORBIDDEN",
      message: "Embedded URL userinfo credentials are forbidden. Use `apiKeyEnv` instead.",
    };
  }
  const isLocal = ["localhost", "127.0.0.1", "::1", "[::1]"].includes(u.hostname.toLowerCase());
  const cleanBase = `${u.origin}${u.pathname}`.replace(/\/+$/, "");
  if (apiKey && u.protocol === "http:" && !isLocal && !allowInsecureHttpAuth) {
    return {
      ok: false,
      errorCode: "INSECURE_HTTP_CREDENTIALS",
      message:
        "Refusing to send Bearer credentials over non-local plaintext HTTP. Use HTTPS or set AGENT_BRIDGE_ALLOW_INSECURE_HTTP_AUTH=1 explicitly.",
    };
  }
  return {
    ok: true,
    origin: u.origin,
    cleanBase,
    protocol: u.protocol,
    isLocal,
  };
}

function validateValueAgainstDef(toolName, keyPath, def, val, makeErr, depth = 0) {
  if (!def || typeof def !== "object" || depth > 8) return;
  if (def.type === "string") {
    if (typeof val !== "string") {
      throw makeErr(`Argument "${keyPath}" must be a string.`);
    }
    if (def.maxLength !== undefined && Array.from(val).length > def.maxLength) {
      throw makeErr(`Argument "${keyPath}" exceeds maximum length of ${def.maxLength} characters.`);
    }
    if (def.minLength !== undefined && Array.from(val).length < def.minLength) {
      throw makeErr(`Argument "${keyPath}" must be at least ${def.minLength} characters.`);
    }
    // P2-01: Enforce declared `pattern` on strings (preserving `group_id` business-layer BridgeError contract).
    if (def.pattern && keyPath !== "group_id") {
      try {
        const re = new RegExp(def.pattern);
        if (!re.test(val)) {
          throw makeErr(`Argument "${keyPath}" does not match required pattern.`);
        }
      } catch (err) {
        if (err && String(err.message || "").startsWith(`Argument "${keyPath}"`)) throw err;
      }
    }
  } else if (def.type === "integer") {
    if (typeof val !== "number" || !Number.isFinite(val) || !Number.isInteger(val)) {
      throw makeErr(`Argument "${keyPath}" must be an integer.`);
    }
    if (def.minimum !== undefined && val < def.minimum) {
      throw makeErr(`Argument "${keyPath}" must be >= ${def.minimum}.`);
    }
    if (def.maximum !== undefined && val > def.maximum) {
      throw makeErr(`Argument "${keyPath}" must be <= ${def.maximum}.`);
    }
  } else if (def.type === "number") {
    if (typeof val !== "number" || !Number.isFinite(val)) {
      throw makeErr(`Argument "${keyPath}" must be a finite number.`);
    }
    if (def.minimum !== undefined && val < def.minimum) {
      throw makeErr(`Argument "${keyPath}" must be >= ${def.minimum}.`);
    }
    if (def.maximum !== undefined && val > def.maximum) {
      throw makeErr(`Argument "${keyPath}" must be <= ${def.maximum}.`);
    }
  } else if (def.type === "boolean") {
    if (typeof val !== "boolean") {
      throw makeErr(`Argument "${keyPath}" must be a boolean.`);
    }
  } else if (def.type === "array") {
    if (!Array.isArray(val)) {
      throw makeErr(`Argument "${keyPath}" must be an array.`);
    }
    if (
      def.minItems !== undefined &&
      val.length < def.minItems &&
      !(toolName === "job_wait" && keyPath === "job_ids")
    ) {
      throw makeErr(`Argument "${keyPath}" must contain at least ${def.minItems} item(s).`);
    }
    if (def.maxItems !== undefined && val.length > def.maxItems) {
      throw makeErr(`Argument "${keyPath}" must contain at most ${def.maxItems} item(s).`);
    }
    if (def.items && typeof def.items === "object") {
      for (let i = 0; i < val.length; i++) {
        validateValueAgainstDef(toolName, `${keyPath}[${i}]`, def.items, val[i], makeErr, depth + 1);
      }
    }
  } else if (def.type === "object") {
    if (val === null || typeof val !== "object" || Array.isArray(val)) {
      throw makeErr(`Argument "${keyPath}" must be an object.`);
    }
    // P2-01: Recursively enforce nested `required`, `additionalProperties: false`, and nested `properties`!
    const nestedProps = def.properties && typeof def.properties === "object" ? def.properties : {};
    if (Array.isArray(def.required)) {
      for (const req of def.required) {
        if (val[req] === undefined || val[req] === null) {
          throw makeErr(`Missing required argument "${keyPath}.${req}".`);
        }
      }
    }
    if (def.additionalProperties === false) {
      for (const nk of Object.keys(val)) {
        if (!Object.prototype.hasOwnProperty.call(nestedProps, nk)) {
          throw makeErr(`Unknown argument "${keyPath}.${nk}".`);
        }
      }
    }
    for (const [nk, nv] of Object.entries(val)) {
      if (nv === undefined) continue;
      if (Object.prototype.hasOwnProperty.call(nestedProps, nk)) {
        validateValueAgainstDef(toolName, `${keyPath}.${nk}`, nestedProps[nk], nv, makeErr, depth + 1);
      }
    }
  }
  if (def.enum && !def.enum.includes(val)) {
    throw makeErr(`Argument "${keyPath}" must be one of: ${def.enum.join(", ")}.`);
  }
}

export function validateArgsAgainstSchema(tool, args, ErrorCtor = null) {
  const makeErr = (msg) => {
    if (typeof ErrorCtor === "function") return ErrorCtor(msg);
    return new Error(msg);
  };
  if (args === null || typeof args !== "object" || Array.isArray(args)) {
    throw makeErr(`Invalid arguments for ${tool.name}: expected JSON object.`);
  }
  const schema = tool.inputSchema || {};
  const props = schema.properties || {};
  const required = schema.required || [];

  for (const req of required) {
    if (args[req] === undefined || args[req] === null) {
      throw makeErr(`Missing required argument "${req}" for ${tool.name}.`);
    }
  }
  if (schema.additionalProperties === false) {
    for (const key of Object.keys(args)) {
      if (!Object.prototype.hasOwnProperty.call(props, key)) {
        throw makeErr(`Unknown argument "${key}" for ${tool.name}.`);
      }
    }
  }
  for (const [key, val] of Object.entries(args)) {
    if (val === undefined) continue;
    const def = props[key];
    if (!def) continue;
    validateValueAgainstDef(tool.name, key, def, val, makeErr, 0);
  }
}
