// Read-only projections. Never parse the agent's prose as evidence.
import { getDb } from "./db.mjs";

function json(value) {
  try { return JSON.parse(value) || {}; } catch { return {}; }
}

function count(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function parseUsageObject(data) {
  const usage = data?.usage ?? data;
  if (!usage || typeof usage !== "object") return null;
  const inputTokens = count(usage.inputTokens ?? usage.input_tokens ?? usage.prompt_tokens);
  const outputTokens = count(usage.outputTokens ?? usage.output_tokens ?? usage.completion_tokens);
  const totalTokens = count(usage.totalTokens ?? usage.total_tokens);
  if (inputTokens === null && outputTokens === null && totalTokens === null) return null;
  const source = usage.source === "estimated" ? "estimated" : "reported";
  return { source, inputTokens, outputTokens, totalTokens };
}

export function usageSnapshot(meta, progress) {
  const parsed = parseUsageObject(meta?.usage) || parseUsageObject(progress?.usage);
  const cli = typeof meta?.tokensUsed === "string" && /^[0-9]{1,3}(,\d{3})+$|^\d+$/.test(meta.tokensUsed)
    ? Number(meta.tokensUsed.replaceAll(",", "")) : meta?.tokensUsed;
  const cliTotal = count(cli);
  const inputTokens = parsed?.inputTokens ?? null;
  const outputTokens = parsed?.outputTokens ?? null;
  const totalTokens = parsed?.totalTokens ?? cliTotal;
  const known = inputTokens !== null || outputTokens !== null || totalTokens !== null;
  const source = !known ? "unknown" : parsed?.source === "estimated" ? "estimated" : "reported";
  return { source, inputTokens, outputTokens, totalTokens };
}

export function resultSummary(row, meta, progress, params, resumable, active, opts = {}) {
  const wt = meta.worktree;
  const worktreePath = row.worktree_id || params.worktree_path || wt?.path || null;
  const record =
    opts.worktreeRecord !== undefined
      ? opts.worktreeRecord
      : worktreePath && getDb().prepare("SELECT status, baseline_json, applied_at FROM worktrees WHERE path = ?").get(worktreePath);
  const baseline = meta.baseline ?? progress.baseline ?? wt?.baseline ??
    (record?.baseline_json ? json(record.baseline_json) : undefined);
  const status = record?.status || (wt?.cleaned ? "cleaned" : wt?.preserved ? "preserved" : null);
  const delivery = {
    status: ["active", "preserved", "reviewing", "applied", "cleaned"].includes(status)
      ? status : worktreePath || params.worktree ? "unknown" : "none",
    worktreePath,
    ...(record?.applied_at ? { appliedAt: record.applied_at } : {}),
  };
  const warnings = [];
  if (baseline?.warning) warnings.push(baseline.warning);
  if (baseline?.truncated) warnings.push("BASELINE_TRUNCATED");
  if (wt?.stagedWorktreeDivergence) warnings.push("WORKTREE_STAGED_DIVERGENCE");
  if (record?.status === "cleanup_required") warnings.push("WORKTREE_CLEANUP_REQUIRED");
  if (progress.overflowed || progress.droppedEventCount) warnings.push("EVENTS_OVERFLOW");
  if (progress.truncated) warnings.push("EVENTS_TRUNCATED");
  if (meta.stdoutOverflow || meta.truncated || meta.resultTruncated) warnings.push("OUTPUT_TRUNCATED");
  if (row.status === "timed_out") warnings.push(meta.budgetExpired ||
    (row.deadline_ms != null && Date.parse(row.finished_at) >= row.deadline_ms) ? "BUDGET_TIMEOUT" : "TIMEOUT");
  const nextAction = row.status === "cancel_failed" ? "job_cancel"
    : active ? "job_wait"
    : worktreePath && ["active", "preserved", "reviewing"].includes(delivery.status) ? "worktree_inspect"
    : resumable && row.status !== "succeeded" && delivery.status !== "cleaned" ? "job_resume" : "job_result";
  return {
    ...(baseline ? { baseline } : {}),
    summary: {
      executionStatus: row.status,
      changedFiles: count(wt?.changedFileCount) ?? count(progress.changedFileCount),
      verification: { status: "unknown", source: "none" },
      delivery, warnings, nextAction,
    },
  };
}

function emptyTotals() {
  return { inputTokens: null, outputTokens: null, totalTokens: null };
}

function addTokens(totals, snapshot) {
  for (const key of Object.keys(totals)) {
    if (snapshot[key] !== null) totals[key] = (totals[key] ?? 0) + snapshot[key];
  }
}

export function aggregateJobs(rows, now = Date.now()) {
  const usage = {
    knownTotals: emptyTotals(), reportedTotals: emptyTotals(), estimatedTotals: emptyTotals(),
    reportedJobCount: 0, estimatedJobCount: 0, unknownJobCount: 0,
  };
  const statusCounts = {};
  let first = Infinity, last = 0, cumulativeMs = 0, activeCount = 0, resumeCount = 0;
  let partial = false;
  for (const row of rows) {
    statusCounts[row.status] = (statusCounts[row.status] || 0) + 1;
    const active = ["queued", "running", "cancelling", "cancel_failed"].includes(row.status);
    if (active) activeCount++;
    // R2-P1-05: Count genuine session resumes, excluding logical derived children (monitor_retry/redirect_relaunch/handoff)!
    const isDerivedOrigin =
      row.origin === "monitor_retry" ||
      row.origin === "monitor_redirect_relaunch" ||
      row.origin === "monitor_handoff";
    if (row.resume_of || (row.root_job_id && row.root_job_id !== row.job_id && !isDerivedOrigin)) {
      resumeCount++;
    }
    const start = Date.parse(row.started_at || row.created_at);
    const end = active ? now : Date.parse(row.finished_at || row.updated_at);
    first = Math.min(first, start);
    last = Math.max(last, end);
    cumulativeMs += row.duration_ms ?? (row.started_at ? Math.max(0, end - start) : 0);
    const snapshot = usageSnapshot(json(row.meta_json), json(row.progress_json));
    usage[snapshot.source + "JobCount"]++;
    if (snapshot.source !== "unknown") {
      addTokens(usage.knownTotals, snapshot);
      addTokens(usage[snapshot.source + "Totals"], snapshot);
      if (snapshot.totalTokens === null && (snapshot.inputTokens === null || snapshot.outputTokens === null)) partial = true;
    }
  }
  usage.completeness = usage.unknownJobCount === rows.length ? "unknown"
    : usage.unknownJobCount || partial ? "partial" : "complete";
  return {
    jobCount: rows.length, activeCount, completedCount: rows.length - activeCount, statusCounts,
    cumulativeMs, wallClockMs: Math.max(0, last - first), resumeCount,
    failureCount: (statusCounts.failed || 0) + (statusCounts.timed_out || 0) + (statusCounts.interrupted || 0),
    usage,
  };
}

const metrics = `SELECT job_id, root_job_id, resume_of, origin, status, created_at, started_at,
  finished_at, updated_at, duration_ms, meta_json, progress_json FROM jobs`;

export function chainStats(rootJobId) {
  const rows = getDb().prepare(metrics + " WHERE root_job_id = ? OR job_id = ?").all(rootJobId, rootJobId);
  return { rootJobId, ...aggregateJobs(rows) };
}

export function monitorStats(jobs) {
  const db = getDb();
  const members = db.prepare(metrics + " WHERE group_id = ?");
  const budget = db.prepare("SELECT budget_json FROM job_groups WHERE group_id = ?");
  // The sidebar is paginated. Statistics cover every member of each displayed group/chain.
  const groups = [...new Set(jobs.map(j => j.groupId).filter(Boolean))].map(groupId => ({
    groupId, budget: json(budget.get(groupId)?.budget_json), ...aggregateJobs(members.all(groupId)),
  }));
  const chains = [...new Set(jobs.map(j => j.rootJobId))].map(chainStats);
  return { groups, chains };
}
