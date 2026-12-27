/**
 * Orchestrator-Side Structured Handoff Protocol (v1.14 P0-17).
 *
 * Pure deterministic formatter & parser for Board handoff posts.
 * - Embeds an explicit versioned marker `<!-- agent-bridge:handoff:v1 -->` followed by a JSON block
 *   inside standard Markdown so humans and all agents can read it cleanly without new MCP tools.
 * - NEVER guesses handoff fields from arbitrary prose (returns null if no explicit marker/block).
 * - Redacts secrets before formatting.
 */

import { redactDeep, redactSecrets } from "../paths.mjs";

export const HANDOFF_SCHEMA_VERSION = 1;
export const HANDOFF_MARKER = "<!-- agent-bridge:handoff:v1 -->";
export const MAX_HANDOFF_MARKDOWN_CHARS = 58_000;

const ALLOWED_VERIFICATION_STATUS = new Set(["unknown", "passed", "failed"]);

function cleanStringArray(arr, maxItems = 30, maxLen = 240) {
  if (!Array.isArray(arr)) return [];
  const out = [];
  for (const item of arr) {
    if (typeof item !== "string") continue;
    const trimmed = redactSecrets(item).trim();
    if (!trimmed) continue;
    out.push(trimmed.slice(0, maxLen));
    if (out.length >= maxItems) break;
  }
  return out;
}

export function normalizeStructuredHandoff(raw = {}) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Structured handoff payload must be an object.");
  }
  if (raw.schemaVersion !== undefined && raw.schemaVersion !== HANDOFF_SCHEMA_VERSION) {
    throw new Error(`Unsupported handoff schemaVersion: ${String(raw.schemaVersion)}.`);
  }
  const goal = typeof raw.goal === "string" ? redactSecrets(raw.goal).trim().slice(0, 400) : "";
  if (!goal) {
    throw new Error("Structured handoff requires a non-empty string `goal`.");
  }
  const completed = cleanStringArray(raw.completed);
  const changed_files = cleanStringArray(raw.changed_files, 100, 320);
  const remaining = cleanStringArray(raw.remaining);
  const source_job_ids = cleanStringArray(raw.source_job_ids, 20, 64);

  const rawVer = raw.verification && typeof raw.verification === "object" ? raw.verification : {};
  const verStatus = ALLOWED_VERIFICATION_STATUS.has(rawVer.status) ? rawVer.status : "unknown";
  const verification = {
    status: verStatus,
    ...(Array.isArray(rawVer.commands) && rawVer.commands.length > 0
      ? { commands: cleanStringArray(rawVer.commands, 10, 200) }
      : {}),
    ...(typeof rawVer.note === "string" && rawVer.note.trim()
      ? { note: redactSecrets(rawVer.note).trim().slice(0, 300) }
      : {}),
  };

  const suggested_next_agent =
    typeof raw.suggested_next_agent === "string" && raw.suggested_next_agent.trim()
      ? redactSecrets(raw.suggested_next_agent).trim().slice(0, 64)
      : "antigravity";

  const worktree_path =
    typeof raw.worktree_path === "string" && raw.worktree_path.trim()
      ? redactSecrets(raw.worktree_path).trim().slice(0, 400)
      : null;

  return redactDeep({
    schemaVersion: HANDOFF_SCHEMA_VERSION,
    goal,
    completed,
    changed_files,
    verification,
    remaining,
    suggested_next_agent,
    ...(worktree_path ? { worktree_path } : {}),
    ...(source_job_ids.length > 0 ? { source_job_ids } : {}),
  });
}

function renderMarkdownBody(payload, { maxListedFiles = payload.changed_files.length } = {}) {
  const lines = [`### 目标`, payload.goal, ""];
  if (payload.completed.length > 0) {
    lines.push("### 已完成");
    for (const item of payload.completed) lines.push(`- ${item}`);
    lines.push("");
  }
  if (payload.changed_files.length > 0) {
    lines.push("### 变更文件");
    const listed = payload.changed_files.slice(0, maxListedFiles);
    for (const f of listed) lines.push(`- \`${f}\``);
    if (payload.changed_files.length > listed.length) {
      lines.push(`- …及其他 ${payload.changed_files.length - listed.length} 个文件`);
    }
    lines.push("");
  }
  lines.push(
    `### 验证状态`,
    `- 状态：\`${payload.verification.status}\`${payload.verification.note ? `（${payload.verification.note}）` : ""}`
  );
  if (payload.verification.commands?.length) {
    for (const cmd of payload.verification.commands) lines.push(`- 命令：\`${cmd}\``);
  }
  lines.push("");
  if (payload.remaining.length > 0) {
    lines.push("### 剩余事项");
    for (const r of payload.remaining) lines.push(`- ${r}`);
    lines.push("");
  }
  lines.push(`### 建议交接`, `- 下一执行者：\`${payload.suggested_next_agent}\``);
  if (payload.worktree_path) lines.push(`- Worktree：\`${payload.worktree_path}\``);
  if (payload.source_job_ids?.length) {
    lines.push(`- 关联任务：${payload.source_job_ids.map((id) => `\`${id}\``).join(", ")}`);
  }
  return lines.join("\n");
}

function renderMarkdownWithPayload(payload, { maxListedFiles = 80, compact = false } = {}) {
  const body = renderMarkdownBody(payload, { maxListedFiles });
  const jsonText = compact ? JSON.stringify(payload) : JSON.stringify(payload, null, 2);
  return `${body}\n\n${HANDOFF_MARKER}\n\`\`\`json\n${jsonText}\n\`\`\``;
}

function fitHandoffPayloadToBudget(payload) {
  let current = { ...payload };
  const makeTail = (p) => `\n${HANDOFF_MARKER}\n\`\`\`json\n${JSON.stringify(p)}\n\`\`\``;
  const maxTailBudget = MAX_HANDOFF_MARKDOWN_CHARS - 64;

  // Step 1: Trim changed_files list if JSON tail alone is too large
  if (makeTail(current).length > maxTailBudget && current.changed_files.length > 0) {
    let keep = current.changed_files.length;
    while (keep > 0 && makeTail({ ...current, changed_files: current.changed_files.slice(0, keep), truncatedChangedFiles: current.changed_files.length - keep }).length > maxTailBudget) {
      keep = Math.floor(keep / 2);
    }
    current = {
      ...current,
      changed_files: current.changed_files.slice(0, keep),
      truncatedChangedFiles: (current.truncatedChangedFiles || 0) + (current.changed_files.length - keep),
    };
  }

  // Step 2: Trim completed / remaining / verification.commands arrays if still over budget
  for (const field of ["completed", "remaining"]) {
    if (makeTail(current).length > maxTailBudget && Array.isArray(current[field]) && current[field].length > 1) {
      let keep = current[field].length;
      while (keep > 1 && makeTail({ ...current, [field]: current[field].slice(0, keep) }).length > maxTailBudget) {
        keep = Math.max(1, Math.floor(keep / 2));
      }
      current = { ...current, [field]: current[field].slice(0, keep) };
    }
  }
  if (makeTail(current).length > maxTailBudget && current.verification?.commands?.length) {
    current = { ...current, verification: { ...current.verification, commands: current.verification.commands.slice(0, 3) } };
  }

  // Step 3: If heavily JSON-escaped strings (e.g. backslashes / control chars) STILL exceed budget,
  // shrink string fields iteratively until JSON.stringify(current) is GUARANTEED <= maxTailBudget!
  if (makeTail(current).length > maxTailBudget) {
    const shrinkStrings = (obj, charCap) => ({
      ...obj,
      goal: String(obj.goal || "").slice(0, charCap),
      completed: (obj.completed || []).slice(0, 5).map((s) => String(s).slice(0, charCap)),
      changed_files: (obj.changed_files || []).slice(0, 10).map((s) => String(s).slice(0, charCap)),
      remaining: (obj.remaining || []).slice(0, 5).map((s) => String(s).slice(0, charCap)),
      verification: {
        status: obj.verification?.status || "unknown",
        commands: (obj.verification?.commands || []).slice(0, 2).map((s) => String(s).slice(0, charCap)),
        ...(obj.verification?.note ? { note: String(obj.verification.note).slice(0, charCap) } : {}),
      },
    });
    for (const cap of [200, 80, 32, 12]) {
      current = shrinkStrings(current, cap);
      if (makeTail(current).length <= maxTailBudget) break;
    }
  }
  return current;
}

export function formatStructuredHandoffMarkdown(rawPayload) {
  let payload = normalizeStructuredHandoff(rawPayload);
  let rendered = renderMarkdownWithPayload(payload);
  // P2-A04 / P2-N01: Strictly enforce <= MAX_HANDOFF_MARKDOWN_CHARS (below Board's 64,000-char limit)
  // even under high JSON escaping (backslashes / control characters), while keeping JSON valid!
  if (rendered.length > MAX_HANDOFF_MARKDOWN_CHARS) {
    rendered = renderMarkdownWithPayload(payload, { maxListedFiles: 25 });
  }
  if (rendered.length > MAX_HANDOFF_MARKDOWN_CHARS && payload.changed_files.length > 40) {
    payload = {
      ...payload,
      changed_files: payload.changed_files.slice(0, 40),
      truncatedChangedFiles: payload.changed_files.length - 40,
    };
    rendered = renderMarkdownWithPayload(payload, { maxListedFiles: 25 });
  }
  if (rendered.length > MAX_HANDOFF_MARKDOWN_CHARS) {
    payload = fitHandoffPayloadToBudget(payload);
    const tail = `\n${HANDOFF_MARKER}\n\`\`\`json\n${JSON.stringify(payload)}\n\`\`\``;
    const suffix = `\n…(摘要已截断)${tail}`;
    const headBudget = Math.max(0, MAX_HANDOFF_MARKDOWN_CHARS - suffix.length);
    const head = renderMarkdownBody(payload, { maxListedFiles: 25 }).slice(0, headBudget).trimEnd();
    rendered = head ? `${head}${suffix}` : tail.trimStart();
  }
  return rendered;
}

/**
 * Parses an explicit trailing `<!-- agent-bridge:handoff:v1 -->` JSON block from Board Markdown content.
 * Matches the LAST standalone marker line immediately followed by a fenced ```json block anchored to the end
 * of content (tolerating trailing newlines/whitespace), so prose mentioning the marker (or JSON values
 * containing the marker) cannot break parsing.
 * Returns null when no valid structured block is present (never guesses from free-form text).
 */
export function parseStructuredHandoff(content) {
  if (typeof content !== "string" || !content.includes(HANDOFF_MARKER)) return null;
  const markerBlockRe = /(?:^|\r?\n)<!-- agent-bridge:handoff:v1 -->[ \t]*\r?\n```json[ \t]*\r?\n/g;
  let lastMatch = null;
  for (const m of content.matchAll(markerBlockRe)) {
    lastMatch = m;
  }
  if (!lastMatch || lastMatch.index == null) return null;
  const jsonStart = lastMatch.index + lastMatch[0].length;
  const tail = content.slice(jsonStart);
  const match = tail.match(/^([\s\S]*?)\r?\n```[ \t]*(?:\r?\n\s*)*$/);
  if (!match) return null;
  try {
    const parsed = JSON.parse(match[1]);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    if (parsed.schemaVersion !== HANDOFF_SCHEMA_VERSION) {
      return null;
    }
    return normalizeStructuredHandoff(parsed);
  } catch {
    return null;
  }
}
