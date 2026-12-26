/**
 * Unified agent event stream (v1.7).
 *
 * Adapters forward every parsed JSONL event from their child CLI through
 * `emitAgentEvent(runtimeOpts, source, rawEvt)`. The event is normalized into a
 * compact, UI-friendly shape and delivered to `runtimeOpts.onEvent` (the job worker
 * appends it to `jobs/<jobId>.events.jsonl`). Raw events are optionally exposed via
 * `runtimeOpts.onRawEvent` for diagnostics.
 *
 * Normalized event shape:
 *   { kind, title, text?, status?, data? }
 *   kind ∈ status | reasoning | message | tool_call | tool_result | command | file_change
 *          | usage | error | raw
 */

import { redactDeep, redactSecrets } from "../lib/paths.mjs";

export const MAX_EVENT_TEXT_CHARS = 8000;
export const MAX_EVENT_DATA_CHARS = 4000;

export function clipText(val, max = MAX_EVENT_TEXT_CHARS) {
  if (val === undefined || val === null) return undefined;
  const safeVal = typeof val === "string" ? redactSecrets(val) : redactDeep(val);
  const s = typeof safeVal === "string" ? safeVal : JSON.stringify(safeVal);
  if (s.length <= max) return s;
  return s.slice(0, max) + `\n…[+${s.length - max} chars]`;
}

function clipData(val) {
  if (val === undefined || val === null) return undefined;
  try {
    const safeVal = redactDeep(val);
    const s = JSON.stringify(safeVal);
    if (s.length <= MAX_EVENT_DATA_CHARS) return safeVal;
    return { truncated: true, preview: s.slice(0, MAX_EVENT_DATA_CHARS) };
  } catch {
    return undefined;
  }
}

function ev(kind, title, extra = {}) {
  const out = { kind, title: clipText(title, 300) || kind };
  if (extra.text !== undefined) out.text = clipText(extra.text);
  if (extra.status !== undefined) out.status = String(extra.status);
  if (extra.data !== undefined) out.data = clipData(extra.data);
  if (extra.itemId !== undefined) out.itemId = String(extra.itemId);
  return out;
}

// ---------------------------------------------------------------- Codex (`codex exec --json`)
function normalizeCodex(e) {
  const t = e?.type;
  if (t === "thread.started") return [ev("status", "Session started", { data: { sessionId: e.thread_id } })];
  if (t === "turn.started") return [ev("status", "Turn started")];
  if (t === "turn.completed") {
    return [ev("usage", "Turn completed", { data: e.usage })];
  }
  if (t === "turn.failed") return [ev("error", "Turn failed", { text: e.error?.message || e.error })];
  if (t === "error") return [ev("error", "Error", { text: e.message || e.error })];
  if (t === "item.started" || t === "item.updated" || t === "item.completed") {
    const it = e.item || {};
    const phase = t.split(".")[1];
    const status = it.status || (phase === "completed" ? "completed" : "in_progress");
    switch (it.type || it.item_type) {
      case "reasoning":
        if (phase !== "completed") return [];
        return [ev("reasoning", "Thinking", { text: it.text, itemId: it.id })];
      case "agent_message":
      case "assistant_message":
        if (phase !== "completed") return [];
        return [ev("message", "Response", { text: it.text, itemId: it.id })];
      case "command_execution": {
        const title = `$ ${it.command || ""}`;
        if (phase === "started") return [ev("command", title, { status: "in_progress", itemId: it.id })];
        if (phase === "updated") return [];
        return [
          ev("command", title, {
            status: it.exit_code === 0 || it.status === "completed" ? "completed" : status,
            text: it.aggregated_output,
            data: { exitCode: it.exit_code ?? null },
            itemId: it.id,
          }),
        ];
      }
      case "file_change":
        if (phase !== "completed") return [];
        return [
          ev("file_change", `Files changed (${(it.changes || []).length})`, {
            status,
            data: { paths: (it.changes || []).map(c => c.path) },
            text: (it.changes || []).map((c) => `${c.kind || "update"} ${c.path}`).join("\n"),
            itemId: it.id,
          }),
        ];
      case "mcp_tool_call": {
        const title = `${it.server || "mcp"}.${it.tool || "tool"}`;
        if (phase === "started") {
          return [ev("tool_call", title, { status: "in_progress", data: it.arguments, itemId: it.id })];
        }
        if (phase === "updated") return [];
        return [
          ev("tool_result", title, {
            status,
            text: it.error?.message || it.result,
            itemId: it.id,
          }),
        ];
      }
      case "web_search":
        if (phase === "updated") return [];
        return [ev("tool_call", `Web search: ${it.query || ""}`, { status, itemId: it.id })];
      case "todo_list":
        return [
          ev("status", "Plan", {
            text: (it.items || []).map((x) => `${x.completed ? "[x]" : "[ ]"} ${x.text}`).join("\n"),
            itemId: it.id,
          }),
        ];
      case "error":
        return [ev("error", "Error", { text: it.message, itemId: it.id })];
      default:
        if (phase !== "completed") return [];
        return [ev("raw", it.type || "item", { data: it, itemId: it.id })];
    }
  }
  return [ev("raw", String(t || "event"), { data: e })];
}

// ---------------------------------------------------------------- DSH (`dsh --json`)
function normalizeDsh(e) {
  const t = e?.type;
  if (t === "text") return []; // streamed deltas; final text arrives via `final`
  if (t === "final") {
    return [
      ev("message", "Response", {
        text: e.text,
        data: { reason: e.reason || null, ...(e.sessionId ? { sessionId: e.sessionId } : {}) },
      }),
    ];
  }
  if (t === "error") return [ev("error", "Error", { text: e.message })];
  if (t === "status") {
    if (e.phase === "step_end" && e.usage) return [ev("usage", "Step finished", { data: e.usage })];
    return [ev("status", e.phase || "status", { data: e })];
  }
  if (t === "reasoning" || t === "thinking") {
    return [ev("reasoning", "Thinking", { text: e.text || e.content })];
  }
  if (t === "tool_call" || t === "tool-call" || t === "tool_use") {
    return [
      ev("tool_call", e.name || e.tool || e.toolName || "tool", {
        status: "in_progress",
        data: e.args || e.input || e.arguments,
      }),
    ];
  }
  if (t === "tool_result" || t === "tool-result") {
    return [
      ev("tool_result", e.name || e.tool || e.toolName || "tool", {
        status: e.isError || e.is_error ? "failed" : "completed",
        text: e.result ?? e.output ?? e.content,
      }),
    ];
  }
  return [ev("raw", String(t || "event"), { data: e })];
}

// ---------------------------------------------------------------- Antigravity (`agy --output-format stream-json`)
function normalizeAgy(e) {
  const kind = e?.event;
  if (kind === "init") {
    const cid = e.conversation_id || e.init?.conversation_id || null;
    return [
      ev("status", "Session started", {
        data: {
          model: e.init?.model,
          mode: e.init?.permission_mode,
          ...(cid ? { sessionId: String(cid) } : {}),
        },
      }),
    ];
  }
  if (kind === "result") {
    const r = e.result || {};
    const out = [];
    if (r.usage) out.push(ev("usage", "Usage", { data: r.usage }));
    if (r.error) out.push(ev("error", "Error", { text: r.error }));
    out.push(ev("status", `Finished: ${r.status || "unknown"}`, { status: r.status }));
    return out;
  }
  if (kind === "step_update") {
    const su = e.step_update || {};
    const st = su.step_type || "step";
    if (st === "agent_response") {
      // Only surface completed responses (deltas would flood the stream)
      if (typeof su.text === "string" && su.text) return [ev("message", "Response", { text: su.text })];
      return [];
    }
    if (/think|reason|plan/i.test(st)) {
      const txt = su.text || su.text_delta || su.thinking;
      if (!txt) return [];
      return [ev("reasoning", "Thinking", { text: txt })];
    }
    const title = su.tool_name || su.title || su.name || st;
    const status = su.status || su.state;
    const text = su.output || su.result || su.command || su.text;
    const isResult = /result|output|complete|done/i.test(String(status || ""));
    return [ev(isResult ? "tool_result" : "tool_call", title, { status, text, data: su.args || su.input })];
  }
  return [ev("raw", String(kind || "event"), { data: e })];
}

// ---------------------------------------------------------------- Claude Code (`claude -p --output-format stream-json`)
function normalizeClaude(e) {
  const t = e?.type;
  if (t === "system" && e.subtype === "init") {
    return [ev("status", "Session started", { data: { model: e.model, sessionId: e.session_id } })];
  }
  if (t === "assistant" && Array.isArray(e.message?.content)) {
    const out = [];
    for (const b of e.message.content) {
      if (b?.type === "thinking") out.push(ev("reasoning", "Thinking", { text: b.thinking }));
      else if (b?.type === "text") out.push(ev("message", "Response", { text: b.text }));
      else if (b?.type === "tool_use") {
        out.push(ev("tool_call", b.name || "tool", { status: "in_progress", data: b.input, itemId: b.id }));
      }
    }
    return out;
  }
  if (t === "user" && Array.isArray(e.message?.content)) {
    const out = [];
    for (const b of e.message.content) {
      if (b?.type === "tool_result") {
        const txt = Array.isArray(b.content)
          ? b.content.map((c) => c?.text || "").join("\n")
          : b.content;
        out.push(
          ev("tool_result", "Tool result", {
            status: b.is_error ? "failed" : "completed",
            text: txt,
            itemId: b.tool_use_id,
          })
        );
      }
    }
    return out;
  }
  if (t === "result") {
    return [
      ev("usage", `Finished: ${e.subtype || "result"}`, {
        data: { usage: e.usage, totalCostUsd: e.total_cost_usd, numTurns: e.num_turns },
      }),
    ];
  }
  return [ev("raw", String(t || "event"), { data: e })];
}

const NORMALIZERS = {
  codex: normalizeCodex,
  dsh: normalizeDsh,
  antigravity: normalizeAgy,
  claude: normalizeClaude,
};

export function normalizeAgentEvent(source, rawEvt) {
  const fn = NORMALIZERS[source];
  try {
    return fn ? fn(rawEvt) : [ev("raw", "event", { data: rawEvt })];
  } catch {
    return [ev("raw", "unparsed", { data: rawEvt })];
  }
}

/** Forward a raw child-CLI event to runtime hooks. Never throws. */
export function emitAgentEvent(runtimeOpts, source, rawEvt) {
  if (!runtimeOpts) return;
  try {
    runtimeOpts.onRawEvent?.(rawEvt, source);
  } catch {}
  if (typeof runtimeOpts.onEvent !== "function") return;
  try {
    for (const n of normalizeAgentEvent(source, rawEvt)) {
      runtimeOpts.onEvent({ source, ...n });
    }
  } catch {}
}

/** Emit a bridge-level lifecycle event (not from the child CLI). */
export function emitBridgeEvent(runtimeOpts, kind, title, extra = {}) {
  if (!runtimeOpts || typeof runtimeOpts.onEvent !== "function") return;
  try {
    runtimeOpts.onEvent({ source: "bridge", ...ev(kind, title, extra) });
  } catch {}
}
