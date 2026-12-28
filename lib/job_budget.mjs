import { BridgeError } from "./errors.mjs";

export const GROUP_PATTERN = "^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$";
const groupPattern = new RegExp(GROUP_PATTERN);

export function validateGroupId(value) {
  if (typeof value !== "string" || !groupPattern.test(value)) {
    throw new BridgeError("INVALID_ARGUMENTS", "Invalid group_id. Use 1-64 ASCII letters, digits, _ or -, starting with a letter or digit.");
  }
  return value;
}

function exceeded(code, metric, used, limit, scope) {
  throw new BridgeError(code, `${metric} exhausted (${used}/${limit}). Stop and ask the operator to review usage and limits.`, {
    retryable: false, details: { metric, used, limit, ...scope },
  });
}

// Keep the recovery view and admission in agreement on legacy resumes and logical retries.
export const RESUME_ATTEMPTS_SQL = `COUNT(*) FILTER (
  WHERE resume_of IS NOT NULL
     OR (j.root_job_id <> j.job_id AND COALESCE(origin, '') NOT IN ('monitor_retry', 'monitor_redirect_relaunch', 'monitor_handoff'))
)`;

// Same BEGIN IMMEDIATE as job insertion, after idempotency. Inferred parents
// must stay out of the fingerprint: the latest session row changes on replay.
export function reserveJobBudgetTx(db, {
  jobId, sessionKey, resumeOf, parentJobId = null, groupId, caller, limits, timeoutSec, budgetSupported, explicitBudget,
  replacingJobId = null,
}) {
  const resumeParent = resumeOf
    ? db.prepare("SELECT * FROM jobs WHERE job_id = ?").get(resumeOf)
    : sessionKey && db.prepare(`
        SELECT * FROM jobs WHERE session_key = ?
        ORDER BY created_at DESC, rowid DESC LIMIT 1
      `).get(sessionKey);
  if (resumeOf && !resumeParent) throw new BridgeError("JOB_NOT_FOUND", `Job not found: ${resumeOf}`);

  // P1-04: Support explicit logical parentJobId (for monitor retry / redirect relaunch / handoff)
  // inside the same BEGIN IMMEDIATE tx, while keeping `resumeOf` strictly for actual session resumes!
  const logicalParent =
    !resumeParent && parentJobId
      ? db.prepare("SELECT * FROM jobs WHERE job_id = ?").get(parentJobId)
      : null;
  if (!resumeParent && parentJobId && !logicalParent) {
    throw new BridgeError("JOB_NOT_FOUND", `Parent job not found: ${parentJobId}`);
  }
  const parent = resumeParent || logicalParent;
  const isSessionResume = Boolean(resumeParent);

  if (parent) {
    if (groupId !== undefined && groupId !== parent.group_id) {
      throw new BridgeError(
        "INVALID_ARGUMENTS",
        isSessionResume
          ? "Cannot change group_id when resuming a job or session."
          : "Cannot change group_id when spawning a child job from parentJobId.",
        { jobId: parent.job_id, details: { groupId: parent.group_id } }
      );
    }
    groupId = parent.group_id;
  }
  if (!budgetSupported && (groupId != null || explicitBudget)) {
    throw new BridgeError("UNSUPPORTED_OPERATION",
      "Grouped or budgeted jobs require an adapter declaring capabilities.budgetEnforced=true.",
      { retryable: false });
  }
  const rootJobId = parent?.root_job_id || parent?.job_id || jobId;
  const now = Date.now();
  const group = groupId && db.prepare("SELECT * FROM job_groups WHERE group_id = ?").get(groupId);
  if (group) {
    const previous = JSON.parse(group.budget_json);
    for (const key of Object.keys(limits)) limits[key] = Math.min(limits[key], previous[key]);
  }

  let resumeLimit = limits.maxResumeAttempts;
  if (isSessionResume && parent) {
    // v9 could store several independent roots for one adapter session.
    // Pool their descendants (including rows without a session key) and caps.
    // Each original root remains a baseline, never a synthetic resume.
    // R2-P1-05: Count genuine session resumes (`resume_of IS NOT NULL`, or legacy `root_job_id <> job_id` rows
    // that are NOT explicit logical derived origins `monitor_retry`/`monitor_redirect_relaunch`/`monitor_handoff`).
    const lineage = db.prepare(`
      WITH roots(id) AS (
        SELECT ? UNION SELECT COALESCE(root_job_id, job_id) FROM jobs WHERE session_key = ?
      )
      SELECT ${RESUME_ATTEMPTS_SQL} AS attempts,
             MIN(resume_limit) AS cap
      FROM jobs j WHERE root_job_id IN roots OR job_id IN roots
    `).get(rootJobId, parent.session_key || sessionKey);
    resumeLimit = Math.min(resumeLimit, lineage.cap ?? Infinity);
    if (lineage.attempts >= resumeLimit) {
      exceeded("RESUME_LIMIT_EXCEEDED", "maxResumeAttempts", lineage.attempts, resumeLimit, { rootJobId });
    }
  }

  const admission = {
    groupId: groupId ?? null,
    rootJobId,
    resumeLimit,
    parentJobId: parent?.job_id ?? null,
    resumeOf: isSessionResume ? parent?.job_id ?? null : null,
    attempt: (parent?.attempt ?? 0) + 1,
    reservedMs: null,
    deadlineMs: null,
  };
  if (!groupId) return admission;

  // Active rows hold at least their reservation, even on unconfirmed exit.
  // Terminal rows pay measured execution time and release unused capacity.
  const usage = measureGroupBudgetUsage(db, groupId, now, replacingJobId);
  if (usage.jobs >= limits.maxGroupJobs) {
    exceeded("GROUP_JOB_LIMIT_EXCEEDED", "maxGroupJobs", usage.jobs, limits.maxGroupJobs, { groupId });
  }
  const wallMs = limits.maxGroupWallClockSec * 1000;
  const wallEnd = group?.first_started_ms == null ? null : group.first_started_ms + wallMs;
  if (wallEnd !== null && now >= wallEnd) {
    exceeded("BUDGET_EXCEEDED", "maxGroupWallClockSec", (now - group.first_started_ms) / 1000, wallMs / 1000, { groupId });
  }
  const remainingMs = limits.maxCumulativeExecutionSec * 1000 - usage.charged;
  if (remainingMs <= 0) {
    exceeded("BUDGET_EXCEEDED", "maxCumulativeExecutionSec", usage.charged / 1000, limits.maxCumulativeExecutionSec, { groupId });
  }

  if (replacingJobId) return admission;
  db.prepare(`
    INSERT INTO job_groups(group_id, created_at, creator, budget_json) VALUES (?, ?, ?, ?)
    ON CONFLICT(group_id) DO UPDATE SET budget_json = excluded.budget_json
  `).run(groupId, new Date(now).toISOString(), caller, JSON.stringify(limits));
  if (wallEnd !== null) {
    db.prepare(`
      UPDATE jobs SET deadline_ms = ?
      WHERE group_id = ? AND status IN ('queued','running','cancelling','cancel_failed')
        AND (deadline_ms IS NULL OR deadline_ms > ?)
    `).run(wallEnd, groupId, wallEnd);
  }
  admission.reservedMs = Math.min(Math.floor(timeoutSec * 1000), remainingMs, wallEnd === null ? wallMs : wallEnd - now);
  admission.deadlineMs = wallEnd;
  return admission;
}

// Share the charge calculation between admission, group summaries and recovery.
export function groupChargeSql(replacing = false) {
  const reserved = replacing
    ? "CASE WHEN job_id = ? THEN 0 ELSE COALESCE(reserved_ms, 0) END"
    : "COALESCE(reserved_ms, 0)";
  return `COALESCE(SUM(CASE WHEN status IN ('queued','running','cancelling','cancel_failed')
    THEN MAX(${reserved}, COALESCE(? - ROUND(unixepoch(started_at, 'subsec') * 1000), 0))
    ELSE COALESCE(duration_ms, ROUND((unixepoch(finished_at, 'subsec') - unixepoch(started_at, 'subsec')) * 1000), 0)
  END), 0)`;
}

export function measureGroupBudgetUsage(db, groupId, now = Date.now(), replacingJobId = null) {
  const row = db.prepare(`
    SELECT COUNT(*) AS jobs,
      ${groupChargeSql(true)} AS charged
    FROM jobs WHERE group_id = ?
  `).get(replacingJobId, now, groupId);
  return {
    jobs: Number(row?.jobs || 0),
    charged: Math.max(0, Number(row?.charged || 0)),
  };
}

export function batchGetGroupBudgetUsage(db, groupIds, { now = Date.now(), fallbackLimits = null, policyLimits = null } = {}) {
  const result = new Map();
  const unique = [...new Set((groupIds || []).filter((id) => typeof id === "string" && id.length > 0))];
  if (unique.length === 0) return result;
  const placeholders = unique.map(() => "?").join(",");

  const groupRows = db
    .prepare(`SELECT group_id, first_started_ms, budget_json FROM job_groups WHERE group_id IN (${placeholders})`)
    .all(...unique);
  const groupMap = new Map(groupRows.map((g) => [g.group_id, g]));

  const usageRows = db
    .prepare(`
      SELECT group_id,
        COUNT(*) AS jobs,
        ${groupChargeSql()} AS charged
      FROM jobs
      WHERE group_id IN (${placeholders})
      GROUP BY group_id
    `)
    .all(now, ...unique);
  const usageMap = new Map(
    usageRows.map((r) => [
      r.group_id,
      { jobs: Number(r.jobs || 0), charged: Math.max(0, Number(r.charged || 0)) },
    ])
  );

  for (const gid of unique) {
    const group = groupMap.get(gid) || null;
    let parsed = null;
    if (group?.budget_json) {
      try { parsed = JSON.parse(group.budget_json); } catch {}
    }
    const stored = parsed && typeof parsed === "object" ? parsed : fallbackLimits;
    const limits = policyLimits
      ? Object.fromEntries(Object.entries(policyLimits).map(([key, limit]) => [key, Math.min(limit, stored?.[key] ?? limit)]))
      : stored;
    const usage = usageMap.get(gid) || { jobs: 0, charged: 0 };
    const firstStartedMs = group?.first_started_ms != null ? Number(group.first_started_ms) : null;
    const maxCumMs = limits?.maxCumulativeExecutionSec != null ? Number(limits.maxCumulativeExecutionSec) * 1000 : null;
    const maxWallMs = limits?.maxGroupWallClockSec != null ? Number(limits.maxGroupWallClockSec) * 1000 : null;
    const wallDeadlineMs = firstStartedMs != null && maxWallMs != null ? firstStartedMs + maxWallMs : null;
    const remainingExecutionMs = maxCumMs != null ? Math.max(0, maxCumMs - usage.charged) : null;
    const remainingWallMs = wallDeadlineMs != null ? Math.max(0, wallDeadlineMs - now) : null;
    result.set(gid, {
      groupId: gid,
      limits,
      jobCount: usage.jobs,
      chargedExecutionMs: usage.charged,
      firstStartedMs,
      wallDeadlineMs,
      remainingExecutionMs,
      remainingWallMs,
    });
  }
  return result;
}

export function getGroupBudgetUsage(db, groupId, { now = Date.now(), fallbackLimits = null } = {}) {
  const group = db.prepare("SELECT group_id, first_started_ms, budget_json FROM job_groups WHERE group_id = ?").get(groupId);
  let parsed = null;
  if (group?.budget_json) {
    try { parsed = JSON.parse(group.budget_json); } catch {}
  }
  const limits = parsed && typeof parsed === "object" ? parsed : fallbackLimits || null;
  const usage = measureGroupBudgetUsage(db, groupId, now);
  const firstStartedMs = group?.first_started_ms != null ? Number(group.first_started_ms) : null;
  const maxCumMs = limits?.maxCumulativeExecutionSec != null ? Number(limits.maxCumulativeExecutionSec) * 1000 : null;
  const maxWallMs = limits?.maxGroupWallClockSec != null ? Number(limits.maxGroupWallClockSec) * 1000 : null;
  const wallDeadlineMs = firstStartedMs != null && maxWallMs != null ? firstStartedMs + maxWallMs : null;
  const remainingExecutionMs = maxCumMs != null ? Math.max(0, maxCumMs - usage.charged) : null;
  const remainingWallMs = wallDeadlineMs != null ? Math.max(0, wallDeadlineMs - now) : null;
  return {
    groupId,
    limits,
    jobCount: usage.jobs,
    chargedExecutionMs: usage.charged,
    firstStartedMs,
    wallDeadlineMs,
    remainingExecutionMs,
    remainingWallMs,
  };
}

// Queue time uses wall budget only after the first claim, never execution budget.
export function startJobBudgetTx(db, job, startedMs) {
  if (!job.group_id) return;
  const group = db.prepare(`
    UPDATE job_groups SET first_started_ms = COALESCE(first_started_ms, ?)
    WHERE group_id = ? RETURNING first_started_ms, budget_json
  `).get(startedMs, job.group_id);
  const wallEnd = group.first_started_ms + JSON.parse(group.budget_json).maxGroupWallClockSec * 1000;
  job.deadline_ms = Math.min(startedMs + job.reserved_ms, wallEnd);
  db.prepare("UPDATE jobs SET deadline_ms = ?, reserved_ms = ? WHERE job_id = ?")
    .run(job.deadline_ms, Math.max(0, job.deadline_ms - startedMs), job.job_id);
}
