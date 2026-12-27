/**
 * Zero-Port Terminal Live Job Watcher (`agent-bridge jobs --watch`, v1.15 Step 3: V15-11).
 *
 * Uses the exact same zero-Git, zero-JSONL `buildOverviewSnapshot` fast path as Monitor v2
 * so Codex CLI / DSH / terminal users can watch all agents live with near-zero CPU overhead.
 * Hardening (P1-01, P2-05):
 * - Explicit blank/whitespace `--project` is rejected instead of silently widening to global scope.
 * - All external strings (titles, activity labels, errors, group IDs) are stripped of ANSI escape sequences,
 *   C0/C1 control characters, newlines, and Unicode BiDi controls before terminal output.
 */

import { buildOverviewSnapshot } from "./queries.mjs";
import { normalizeWorkspaceKey, resolveProjectKeys } from "../paths.mjs";
import { BridgeError } from "../errors.mjs";

const ANSI_ESCAPE_RE = /\x1B(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1B]*(?:\x07|\x1B\\)|[@-Z\\-_])/g;
const UNSAFE_TERM_CHARS_RE = /[\u0000-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069\u200E\u200F\u061C]+/g;

export function sanitizeTerminalText(raw, maxLen = 160) {
  const cleaned = String(raw ?? "")
    .replace(ANSI_ESCAPE_RE, " ")
    .replace(UNSAFE_TERM_CHARS_RE, " ")
    .replace(/\s+/g, " ")
    .trim();
  const chars = Array.from(cleaned);
  return chars.length > maxLen ? chars.slice(0, maxLen - 1).join("") + "…" : cleaned;
}

function fmtDur(ms) {
  const n = Number(ms || 0);
  if (!Number.isFinite(n) || n <= 0) return "0s";
  const s = Math.floor(n / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const remS = s % 60;
  if (m < 60) return `${m}m${String(remS).padStart(2, "0")}s`;
  const h = Math.floor(m / 60);
  return `${h}h${String(m % 60).padStart(2, "0")}m`;
}

function pad(str, width) {
  const s = sanitizeTerminalText(str, width);
  return s.length >= width ? s : s.padEnd(width);
}

function statusBadge(status) {
  switch (status) {
    case "running":
      return "[RUN ]";
    case "queued":
      return "[WAIT]";
    case "cancelling":
      return "[STOP]";
    case "cancel_failed":
      return "[CFL!]";
    case "succeeded":
      return "[OK  ]";
    case "failed":
      return "[FAIL]";
    case "timed_out":
      return "[TIME]";
    case "cancelled":
      return "[CANC]";
    case "interrupted":
      return "[INTR]";
    default:
      return `[${sanitizeTerminalText(status || "?", 4).toUpperCase().padEnd(4)}]`;
  }
}

export function resolveWatchProjectKey(projectPath) {
  if (projectPath === null || projectPath === undefined) return null;
  if (typeof projectPath !== "string" || !projectPath.trim()) {
    throw new BridgeError("INVALID_ARGUMENTS", "Explicit `--project` path must be a non-empty string.");
  }
  const trimmed = projectPath.trim();
  let key = "";
  try {
    const keys = resolveProjectKeys(trimmed);
    key = keys.repoRootKey || keys.workspaceKey || normalizeWorkspaceKey(trimmed);
  } catch {
    key = normalizeWorkspaceKey(trimmed);
  }
  if (!key) {
    throw new BridgeError("INVALID_ARGUMENTS", `Unable to resolve project key from "${trimmed}".`);
  }
  return key;
}

export function captureJobsWatchSnapshot({
  groupId = null,
  project = null,
  limit = 15,
  registry = null,
  serverInfo = null,
} = {}) {
  const projectKey = resolveWatchProjectKey(project);
  return buildOverviewSnapshot(
    {
      mode: "overview",
      ...(groupId ? { group_id: groupId } : {}),
      ...(projectKey ? { project_key: projectKey } : {}),
      limit: Math.max(1, Math.min(100, Number(limit) || 15)),
    },
    { registry, serverInfo, strictProjectIsolation: Boolean(projectKey) }
  );
}

export function formatJobsWatchFrame(snap, { watch = false, intervalMs = 2000 } = {}) {
  const lines = [];
  const ts = snap.generatedAt ? snap.generatedAt.replace("T", " ").slice(0, 19) + "Z" : new Date().toISOString();
  const active = Array.isArray(snap.activeJobs) ? snap.activeJobs : [];
  const allJobs = Array.isArray(snap.jobs) ? snap.jobs : [];
  const recent = allJobs.filter((j) => !["queued", "running", "cancelling", "cancel_failed"].includes(j.status));
  const actions = Array.isArray(snap.actionQueue) ? snap.actionQueue : [];
  const gs = snap.globalSummary || { activeCount: active.length, maxConcurrent: 8, total: allJobs.length };
  const res = snap.resources;

  const scopeBits = [];
  if (snap.scope?.groupId) scopeBits.push(`group=${sanitizeTerminalText(snap.scope.groupId, 64)}`);
  if (snap.scope?.projectKey) scopeBits.push(`project=${sanitizeTerminalText(snap.scope.projectKey, 80)}`);
  const scopeStr = scopeBits.length > 0 ? ` [${scopeBits.join(" | ")}]` : "";

  lines.push(
    `Agent Bridge Jobs${scopeStr} · ${ts}${watch ? ` (watch ${intervalMs}ms, Ctrl+C to exit)` : ""}`
  );
  lines.push(
    `Concurrency: ${gs.activeCount ?? active.length}/${gs.maxConcurrent ?? 8}  |  Active: ${active.length}  |  Pending Delivery: ${snap.deliverySummary?.reviewPending ?? 0}${
      res ? `  |  CLI RSS: ${res.serverRssMB} MiB${res.workers.reportedCount > 0 ? `  |  Workers: ${res.workers.totalRssMB} MiB` : ""}` : ""
    }`
  );
  if (snap.policy?.corruptConfig) {
    lines.push("!! WARNING: bridge.config.json is corrupt (Fail-Closed mode active)");
  }

  lines.push("");
  if (active.length === 0) {
    lines.push("Active Agents: (none)");
  } else {
    lines.push(`Active Agents (${active.length}):`);
    for (const j of active) {
      const ep = j.executionProfile;
      const modelTag = sanitizeTerminalText(ep?.displayModel || j.target, 32);
      const effortTag = ep?.reasoning?.supported && ep.reasoning.value ? `:${sanitizeTerminalText(ep.reasoning.value, 12)}` : "";
      const sbTag =
        ep?.sandbox === "workspace-write" || ep?.sandbox === "danger-full-access"
          ? ep.worktree
            ? "wt-write"
            : sanitizeTerminalText(ep.sandbox, 18)
          : ep?.worktree
            ? "wt-read"
            : "read-only";
      const actLabel = sanitizeTerminalText(j.activity?.label || j.progress?.lastEventTitle || j.status, 120);
      const recentAct = j.activity?.recentAction ? sanitizeTerminalText(j.activity.recentAction, 80) : "";
      const hb = j.heartbeatAgeMs != null ? `hb ${Math.round(j.heartbeatAgeMs / 1000)}s` : "hb -";
      lines.push(
        `  ${statusBadge(j.status)} ${pad(j.agentDisplayName || j.target, 12)} ${pad(j.displayTitle || j.jobId, 34)} ${pad(`${modelTag}${effortTag}`, 22)} [${sbTag}] ${fmtDur(j.elapsedMs)} (${hb})`
      );
      lines.push(`         -> ${actLabel}${recentAct ? ` | last: ${recentAct}` : ""}`);
    }
  }

  if (actions.length > 0) {
    lines.push("");
    lines.push(`Needs Attention (${actions.length}):`);
    for (const a of actions.slice(0, 6)) {
      const sev = sanitizeTerminalText(a.severity || "medium", 6).toUpperCase().padEnd(6);
      lines.push(`  [${sev}] ${sanitizeTerminalText(a.title, 90)} — ${sanitizeTerminalText(a.detail, 120)}`);
    }
  }

  lines.push("");
  if (recent.length === 0) {
    lines.push("Recent Completed: (none)");
  } else {
    lines.push(`Recent Completed (${recent.length}):`);
    for (const j of recent.slice(0, 12)) {
      const ep = j.executionProfile;
      const modelTag = sanitizeTerminalText(ep?.displayModel || "-", 32);
      const effortTag = ep?.reasoning?.supported && ep.reasoning.value ? `:${sanitizeTerminalText(ep.reasoning.value, 12)}` : "";
      const files = j.summary?.changedFiles != null ? ` · ${j.summary.changedFiles} files` : "";
      lines.push(
        `  ${statusBadge(j.status)} ${pad(j.displayTitle || j.jobId, 38)} ${pad(`${modelTag}${effortTag}`, 22)} ${fmtDur(j.elapsedMs)}${files}`
      );
    }
  }

  return lines.join("\n");
}
