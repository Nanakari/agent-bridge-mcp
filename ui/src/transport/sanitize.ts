const ALLOWED_ERROR_CODE_RE = /^[A-Z][A-Z0-9_]{1,48}$/;

export function sanitizeErrorCode(rawCode: unknown, extraSecrets: Iterable<string> = []): string {
  const s = typeof rawCode === "string" ? rawCode.trim() : "";
  if (!s || !ALLOWED_ERROR_CODE_RE.test(s)) return "TOOL_ERROR";
  for (const sec of extraSecrets) {
    if (sec && s.includes(sec)) return "TOOL_ERROR";
  }
  if (/^[0-9A-F]{32,}$/.test(s)) return "TOOL_ERROR";
  return s;
}

export function sanitizeSensitiveText(text: string, extraSecrets: Iterable<string> = []): string {
  let out = String(text || "");
  for (const sec of extraSecrets) {
    if (sec && out.includes(sec)) {
      out = out.replaceAll(sec, "[REDACTED_TOKEN]");
    }
  }
  // Defensive pattern scrubbing for high-entropy hex tokens (48+ hex) & common secret prefixes
  out = out
    .replace(/\b[0-9a-f]{48,}\b/gi, "[REDACTED_TOKEN]")
    .replace(/\b(sk-[A-Za-z0-9_-]{16,})\b/g, "sk-***REDACTED***")
    .replace(/(approval[_-]?token\s*[:=]\s*["']?)[^\s"',;}\]]+/gi, "$1[REDACTED_TOKEN]")
    .replace(/(Bearer\s+)[A-Za-z0-9._+/=-]{8,}/gi, "$1***REDACTED***");
  return out;
}

// P2-R02: Use WeakMap to return the sanitized clone for shared/cyclic object references (never raw original!)
export function redactSecretDeep(
  val: unknown,
  extraSecrets: Iterable<string> = [],
  seen = new WeakMap<object, unknown>()
): unknown {
  const secrets = [...extraSecrets].filter((s) => typeof s === "string" && s.length > 0);
  if (val == null) return val;
  if (typeof val === "string") {
    return sanitizeSensitiveText(val, secrets);
  }
  if (typeof val !== "object") return val;
  if (seen.has(val as object)) return seen.get(val as object);
  if (Array.isArray(val)) {
    const arr: unknown[] = [];
    seen.set(val, arr);
    for (let i = 0; i < val.length; i++) {
      arr[i] = redactSecretDeep(val[i], secrets, seen);
    }
    return arr;
  }
  const out: Record<string, unknown> = {};
  seen.set(val as object, out);
  for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
    const safeKey = sanitizeSensitiveText(k, secrets);
    if (/approval[_-]?token/i.test(safeKey) && v !== null && v !== undefined && v !== "") {
      out[safeKey] = "[REDACTED_TOKEN]";
    } else {
      out[safeKey] = redactSecretDeep(v, secrets, seen);
    }
  }
  return out;
}
