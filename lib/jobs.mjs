import { setTimeout as sleep } from "node:timers/promises";
import { aggregateJobs, chainStats, resultSummary, usageSnapshot } from "./job_observation.mjs";
import { reserveJobBudgetTx, validateGroupId } from "./job_budget.mjs";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  getJobsDir,
  getPayloadsDir,
  getWorktreesDir,
  normalizeWorkspaceKey,
  redactSecrets,
  parsePositiveIntEnv,
  resolveProjectKeys,
} from "./paths.mjs";
import { getDb, runInTransaction } from "./db.mjs";
import {
  getCallerInfo,
  getBudgetPolicy,
  enforceSandboxPolicy,
  assertConfigHealthyForExecution,
  computeDeadline,
  truncateIfNeeded,
  runGitAsync,
  readWorktreeBaseline,
  resolveWorkingDir,
  assertPathWithinAllowedRoots,
  MAX_SYNC_TIMEOUT_SEC,
} from "../core/execution.mjs";
import { loadBridgeConfig, getAdapterConfig, isAdapterEnabledInConfig } from "../core/config.mjs";
import { resolveLlmRoute, resolvePresetInParams } from "../core/models.mjs";
import { sanitizeJobTitle, validateArgsAgainstSchema } from "../core/schema.mjs";
import { inspectDshModelDefaults, resolveDshModelSelection } from "../adapters/dsh.mjs";
import { resolveProviderConfig } from "../adapters/openai-compatible.mjs";
import { BUILTIN_ADAPTERS, getDefaultRegistry } from "../adapters/index.mjs";
import {
  PROCESS_LIVENESS,
  isPidAlive,
  queryProcessIdentity,
  queryProcessIdentitiesBatch,
  verifyProcessLiveness,
  safeKillVerifiedProcessTree,
} from "./proc.mjs";
import { BridgeError } from "./errors.mjs";
import { deriveLiveActivityView } from "./monitor/activity.mjs";
import { buildJobDiagnostic } from "./monitor/diagnostics.mjs";
import { appendBoardEventTx, updateBoardItemForJobTx, updateBoardItemTx } from "./board.mjs";
import {
  reserveWorktreeForJobTx,
  reconcileWorktreeAfterTerminalTx,
  authorizeManagedWorktree,
  authorizeOpenableWorktreeFile,
  findManagedWorktreeForPath,
  getActiveJobsUsingWorktree,
} from "./worktrees.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WORKER_SCRIPT = path.join(__dirname, "job_worker.mjs");

export const TERMINAL_JOB_STATUSES = new Set([
  "succeeded",
  "failed",
  "timed_out",
  "cancelled",
  "interrupted",
]);
export const CANCELLABLE_JOB_STATUSES = new Set([
  "queued",
  "running",
  "cancelling",
  "cancel_failed",
]);
// Invariant I3: unconfirmed-exited jobs (`cancel_failed`) keep occupying active quota & idempotency!
export const ACTIVE_CONCURRENCY_STATUSES = new Set([
  "queued",
  "running",
  "cancelling",
  "cancel_failed",
]);
const STALE_RECONCILE_GRACE_MS = 6500;
export const HEARTBEAT_HEALTHY_MS = 40_000;

// Explicit legal transition graph (REL-01 / P0-01 / Invariant I1: terminal states NEVER revert to active!)
export const ALLOWED_JOB_TRANSITIONS = Object.freeze({
  queued: new Set(["running", "cancelling", "failed", "interrupted"]),
  running: new Set(["succeeded", "failed", "timed_out", "cancelling", "cancel_failed", "interrupted"]),
  cancelling: new Set(["cancelled", "cancel_failed", "cancelling", "timed_out"]),
  cancel_failed: new Set(["cancelling", "cancelled", "timed_out"]),
  succeeded: new Set([]),
  failed: new Set([]),
  timed_out: new Set([]),
  cancelled: new Set([]),
  interrupted: new Set([]),
});

function getMaxConcurrentJobs() {
  const cfg = loadBridgeConfig();
  const cfgNum = Number(cfg.policy?.maxConcurrentJobs);
  const hasFileVal =
    Boolean(cfg._meta?.filePolicyPresent) &&
    Number.isInteger(cfgNum) &&
    cfgNum >= 1 &&
    cfgNum <= 32;
  const hasEnvVal =
    process.env.AGENT_BRIDGE_MAX_CONCURRENT_JOBS !== undefined &&
    String(process.env.AGENT_BRIDGE_MAX_CONCURRENT_JOBS).trim() !== "";
  const envNum = hasEnvVal
    ? parsePositiveIntEnv("AGENT_BRIDGE_MAX_CONCURRENT_JOBS", 8, { min: 1, max: 32 })
    : null;

  // P0-04: Strict intersection — env var can tighten maxConcurrentJobs, NEVER widen file policy!
  if (hasFileVal && envNum !== null) return Math.min(cfgNum, envNum);
  if (hasFileVal) return cfgNum;
  if (envNum !== null) return envNum;
  if (Number.isInteger(cfgNum) && cfgNum >= 1 && cfgNum <= 32) return cfgNum;
  return 8;
}

export function getDefaultSyncWaitSec() {
  if (process.env.AGENT_BRIDGE_SYNC_WAIT_SEC !== undefined) {
    return parsePositiveIntEnv("AGENT_BRIDGE_SYNC_WAIT_SEC", 110, { min: 1, max: 300 });
  }
  const cfg = loadBridgeConfig();
  const n = Number(cfg.policy?.syncWaitSec);
  if (Number.isInteger(n) && n >= 1 && n <= 300) return n;
  return 110;
}

function validateJobId(jobId) {
  if (typeof jobId !== "string" || !/^job-[0-9]{8}-[0-9a-f]{10,16}$/.test(jobId)) {
    throw new BridgeError("INVALID_ARGUMENTS", `Invalid job_id format: "${jobId}".`);
  }
  return String(jobId);
}

export function getJobResultFilePath(jobId) {
  validateJobId(jobId);
  return path.join(getJobsDir(), `${jobId}.result.txt`);
}

export function getJobEventsFilePath(jobId) {
  validateJobId(jobId);
  return path.join(getJobsDir(), `${jobId}.events.jsonl`);
}

export function getJobPayloadFilePath(jobId) {
  validateJobId(jobId);
  return path.join(getPayloadsDir(), `${jobId}.payload.json`);
}

function canonicalStringify(val) {
  if (val === null || typeof val !== "object") return JSON.stringify(val);
  if (Array.isArray(val)) return "[" + val.map(canonicalStringify).join(",") + "]";
  const keys = Object.keys(val).sort();
  return "{" + keys.map((k) => `${JSON.stringify(k)}:${canonicalStringify(val[k])}`).join(",") + "}";
}

function computeFingerprint(
  target,
  params,
  {
    groupId,
    jobTitle = null,
    budget,
    notifyBoard = false,
    notifyTo = "antigravity",
    boardItemId = null,
    onSuccess = "append_report",
    onFailure = "append_report",
    resumeOf = null,
    parentJobId = null,
    inheritedWorktreePath = null,
    returnOp = null,
  } = {}
) {
  // P1-05: Versioned fingerprint covering ALL persisted side-effect & lineage dimensions!
  return crypto
    .createHash("sha256")
    .update(
      canonicalStringify({
        v: 2,
        ...(groupId !== undefined ? { group_id: groupId } : {}),
        ...(jobTitle ? { job_title: jobTitle } : {}),
        ...(budget !== undefined ? { budget } : {}),
        target,
        params,
        notify_board: Boolean(notifyBoard),
        notify_to: Boolean(notifyBoard) ? String(notifyTo || "antigravity") : null,
        board_item_id: boardItemId ? String(boardItemId) : null,
        on_success: boardItemId ? String(onSuccess || "append_report") : null,
        on_failure: boardItemId ? String(onFailure || "append_report") : null,
        resume_of: resumeOf ? String(resumeOf) : null,
        parent_job_id: parentJobId ? String(parentJobId) : null,
        inherited_worktree_path: inheritedWorktreePath ? String(inheritedWorktreePath) : null,
        ...(returnOp ? { return_op: returnOp } : {}),
      })
    )
    .digest("hex");
}

function buildRedactedParamsSummary(
  target,
  params,
  inheritedWorktreePath = null,
  adapterId = null,
  { jobTitle = null, modelIdentity = null, executionFingerprint = null } = {}
) {
  const { clampedTimeoutSec } = computeDeadline(params?.timeout_sec, true);
  // P1-07 + P1-11: Use sanitized `job_title` (never swallow adapter business `title` like `codex_review.title`),
  // falling back to sanitized adapter title only for display summary when `job_title` is absent.
  const cleanTitle = sanitizeJobTitle(jobTitle) || sanitizeJobTitle(params?.title);
  return {
    target,
    ...(adapterId ? { adapterId: String(adapterId) } : {}),
    ...(cleanTitle ? { title: cleanTitle } : {}),
    ...(modelIdentity ? { modelIdentity } : {}),
    ...(executionFingerprint ? { executionFingerprint } : {}),
    cwd: params?.cwd ? String(params.cwd) : null,
    sandbox: params?.sandbox || params?.permission_mode || "read-only",
    provider: params?.provider ? String(params.provider) : null,
    model: params?.model ? String(params.model) : null,
    reasoning_effort: params?.reasoning_effort ? String(params.reasoning_effort) : null,
    effort: params?.effort ? String(params.effort) : null,
    capabilities: Array.isArray(params?.capabilities) ? params.capabilities.map(String) : null,
    add_dirs: Array.isArray(params?.add_dirs) ? params.add_dirs.map(String) : null,
    max_turns: typeof params?.max_turns === "number" ? params.max_turns : null,
    worktree: Boolean(params?.worktree),
    ...(inheritedWorktreePath ? { worktree_path: String(inheritedWorktreePath) } : {}),
    ephemeral: Boolean(params?.ephemeral),
    ...(typeof params?.enable_bridge_mcp === "boolean"
      ? { enable_bridge_mcp: params.enable_bridge_mcp }
      : {}),
    ...(typeof params?.skip_git_repo_check === "boolean"
      ? { skip_git_repo_check: params.skip_git_repo_check }
      : {}),
    session_id: params?.session_id ? String(params.session_id).trim() : null,
    timeout_sec: clampedTimeoutSec,
    promptChars: typeof params?.prompt === "string" ? params.prompt.length : 0,
  };
}

/**
 * Centralized atomic job status transition helper (REL-01 / I1).
 * Strictly enforces ALLOWED_JOB_TRANSITIONS and optional expectedRevision / cancelEpoch guards.
 */
export function transitionJobStatus(
  db,
  {
    jobId,
    fromStatuses,
    toStatus,
    isReconcile = false,
    expectedRevision = null,
    expectedCancelEpoch = null,
    setClauses = [],
    setBinds = [],
  }
) {
  for (const src of fromStatuses) {
    const allowed = ALLOWED_JOB_TRANSITIONS[src];
    if (!allowed || !allowed.has(toStatus)) {
      throw new Error(`Illegal job state transition: "${src}" -> "${toStatus}".`);
    }
  }
  const placeholders = fromStatuses.map(() => "?").join(", ");
  const whereParts = [`job_id = ?`, `status IN (${placeholders})`];
  const whereBinds = [jobId, ...fromStatuses];
  if (expectedRevision !== null && expectedRevision !== undefined) {
    whereParts.push(`revision = ?`);
    whereBinds.push(expectedRevision);
  }
  if (expectedCancelEpoch !== null && expectedCancelEpoch !== undefined) {
    whereParts.push(`cancel_epoch = ?`);
    whereBinds.push(expectedCancelEpoch);
  }
  const updates = [`status = ?`, ...setClauses, `revision = revision + 1`];
  const sql = `UPDATE jobs SET ${updates.join(", ")} WHERE ${whereParts.join(" AND ")}`;
  const res = db.prepare(sql).run(toStatus, ...setBinds, ...whereBinds);
  if (res.changes && TERMINAL_JOB_STATUSES.has(toStatus)) {
    // Cover success, failure, cancellation, spawn failure and crash reconciliation
    // for ALL terminal jobs (grouped and ungrouped, P2-04) so elapsedMs never keeps growing after termination!
    db.prepare(`
      UPDATE jobs SET reserved_ms = 0, duration_ms = MAX(0, COALESCE(
        CASE WHEN ? AND deadline_ms IS NOT NULL
          THEN MIN(ROUND(unixepoch(finished_at,'subsec') * 1000),
                   MAX(deadline_ms, COALESCE(ROUND(unixepoch(last_heartbeat_at,'subsec') * 1000), 0)))
          ELSE ROUND(unixepoch(finished_at,'subsec') * 1000) END
        - ROUND(unixepoch(started_at,'subsec') * 1000), 0))
      WHERE job_id = ?
    `).run(isReconcile ? 1 : 0, jobId);

    // P1-N10 / P1-R05: Unified atomic terminal-state worktree convergence inside the SAME transaction!
    // Never swallow SQLite failures here so job terminal state and worktree status commit or roll back together.
    const wtInfo = db.prepare(`SELECT worktree_id FROM jobs WHERE job_id = ?`).get(jobId);
    const wtPaths = new Set();
    if (wtInfo?.worktree_id) wtPaths.add(wtInfo.worktree_id);
    const ownedWts = db.prepare(`SELECT path FROM worktrees WHERE owner_job_id = ? AND status = 'active'`).all(jobId);
    for (const ow of ownedWts) {
      if (ow?.path) wtPaths.add(ow.path);
    }
    const convergeNow = new Date().toISOString();
    for (const wtp of wtPaths) {
      reconcileWorktreeAfterTerminalTx(db, wtp, convergeNow);
    }
  }
  return { changed: res.changes > 0, changes: res.changes };
}

function generateJobId() {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  const rand = crypto.randomBytes(6).toString("hex");
  return `job-${y}${m}${d}-${rand}`;
}

function rowToJobView(
  row,
  {
    workerAlive,
    childAlive,
    workerLivenessState,
    childLivenessState,
    livenessUncertain,
    compact = false,
    skipLiveness = false,
    worktreeRecord,
  } = {}
) {
  let meta = {};
  let paramsSummary = {};
  let progress = {};
  try {
    const parsed = JSON.parse(row.meta_json || "{}");
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) meta = parsed;
  } catch {}
  try {
    const parsed = JSON.parse(row.params_summary_json || "{}");
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) paramsSummary = parsed;
  } catch {}
  try {
    const parsed = JSON.parse(row.progress_json || "{}");
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) progress = parsed;
  } catch {}

  if (compact && meta && typeof meta === "object") {
    const { structuredOutput: _s, deniedActions: _d, ...lightMeta } = meta;
    meta = lightMeta;
  }

  // P2-04: Never keep advancing elapsedMs via Date.now() once a job has terminated!
  const isTerminalRow = TERMINAL_JOB_STATUSES.has(row.status) || Boolean(row.finished_at);
  let elapsedMs;
  if (row.duration_ms !== null && row.duration_ms !== undefined) {
    elapsedMs = Math.max(0, Number(row.duration_ms));
  } else if (isTerminalRow) {
    if (!row.started_at) {
      elapsedMs = 0;
    } else {
      const sMs = Date.parse(row.started_at);
      const eMs = Date.parse(row.finished_at || row.updated_at || row.started_at);
      elapsedMs = Number.isFinite(sMs) && Number.isFinite(eMs) ? Math.max(0, eMs - sMs) : 0;
    }
  } else {
    elapsedMs = Math.max(0, Date.now() - (Date.parse(row.started_at || row.created_at || "") || Date.now()));
  }

  const worktreeWasCleaned =
    (paramsSummary.worktree === true || Boolean(paramsSummary.worktree_path)) &&
    meta?.worktree?.cleaned === true;
  // P1-4-01: Pick the FIRST non-whitespace string across (meta.sessionId, progress.sessionId, paramsSummary.session_id)
  // so whitespace-only meta.sessionId="  " falls back cleanly to a valid progress.sessionId and matches Recovery SQL 100%!
  const sessionId =
    [meta.sessionId, progress.sessionId, paramsSummary.session_id].find(
      (s) => typeof s === "string" && s.trim().length > 0
    ) || null;
  const resumable =
    paramsSummary.ephemeral === true || row.target === "codex_review" || worktreeWasCleaned
      ? false
      : typeof meta.resumable === "boolean"
        ? meta.resumable
        : typeof progress.resumable === "boolean"
          ? progress.resumable
          : Boolean(sessionId);
  const resumeTarget =
    meta.resumeTarget ||
    progress.resumeTarget ||
    (row.target === "codex_review" ? "codex_run" : row.target);

  const hasWorktree = Boolean(
    (meta?.worktree?.path && !meta.worktree.cleaned) ||
      paramsSummary.worktree === true ||
      paramsSummary.worktree_path
  );

  const lastHeartbeatAt = row.last_heartbeat_at || null;
  const heartbeatAgeMs =
    lastHeartbeatAt && !TERMINAL_JOB_STATUSES.has(row.status)
      ? Math.max(0, Date.now() - (Date.parse(lastHeartbeatAt) || Date.now()))
      : null;

  return {
    jobId: row.job_id,
    groupId: row.group_id ?? null,
    deadlineMs: row.deadline_ms ?? null,
    rootJobId: row.root_job_id || row.job_id,
    parentJobId: row.parent_job_id || null,
    resumeOf: row.resume_of || null,
    attempt: Number(row.attempt || 1),
    revision: row.revision,
    cancelEpoch: Number(row.cancel_epoch || 0),
    target: row.target,
    status: row.status,
    origin: row.origin || "async",
    caller: row.caller,
    configRevision: row.config_revision || null,
    workerPid: row.worker_pid,
    workerAlive: workerAlive !== undefined ? workerAlive : skipLiveness ? null : isPidAlive(row.worker_pid),
    ...(workerLivenessState ? { workerLivenessState } : {}),
    childPid: row.child_pid,
    childAlive: childAlive !== undefined ? childAlive : skipLiveness ? null : isPidAlive(row.child_pid),
    ...(childLivenessState ? { childLivenessState } : {}),
    ...(livenessUncertain ? { livenessUncertain: true } : {}),
    createdAt: row.created_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    updatedAt: row.updated_at,
    lastHeartbeatAt,
    ...(heartbeatAgeMs !== null ? { heartbeatAgeMs } : {}),
    elapsedMs,
    sessionId,
    sessionKey: row.session_key || null,
    resumable,
    resumeTarget,
    hasWorktree,
    ...resultSummary(
      row,
      meta,
      progress,
      paramsSummary,
      resumable,
      ACTIVE_CONCURRENCY_STATUSES.has(row.status),
      worktreeRecord !== undefined ? { worktreeRecord } : {}
    ),
    usage: usageSnapshot(meta, progress),
    resultState: row.result_state || "none",
    resultDigest: row.result_digest || null,
    artifactsExpiredAt: row.artifacts_expired_at || null,
    totalChars: Number(row.total_chars || 0),
    eventCount: Number(row.event_count || 0),
    lastEventAt: row.last_event_at || null,
    eventsFile: row.events_file || null,
    progress,
    paramsSummary,
    meta,
    notifyStatus: row.notify_status,
    boardItemId: row.board_item_id || null,
    boardLinkedItemId: row.board_linked_item_id || null,
    workspaceKey: row.workspace_key || "",
    repoRootKey: row.repo_root_key || "",
    error: row.error ? redactSecrets(String(row.error)) : null,
  };
}

export function projectJobRow(row, opts = {}) {
  return rowToJobView(row, opts);
}

// A launcher disappearing after a failed tree kill cannot prove its
// descendants stopped. Do not release that hold on a later PID-only check.
function treeUnconfirmed(row) {
  try { return JSON.parse(row.meta_json || "{}").treeUnconfirmed === true; }
  catch { return false; }
}

/**
 * Fast/slow liveness probe classifier (v1.14 P0-01).
 * Fast path ONLY skips spawning OS identity probes when worker heartbeat is fresh AND
 * zero-cost `isPidAlive(worker_pid)` is true. Fast path NEVER decides terminal state;
 * any missing/stale heartbeat, dead worker PID, overdue deadline, or cancelling state
 * escalates to the full verified slow path.
 */
export function needsFullLivenessProbe(
  row,
  now = Date.now(),
  { isAliveFn = isPidAlive, forceFullProbe = false, ignoreGracePeriod = false } = {}
) {
  if (!row || !ACTIVE_CONCURRENCY_STATUSES.has(row.status)) return false;
  if (forceFullProbe) return true;
  if (row.status === "cancelling" || row.status === "cancel_failed") return true;
  const expired = row.deadline_ms != null && now >= row.deadline_ms;
  if (expired) return true;
  const ageMs = now - (Date.parse(row.created_at || "") || 0);
  if (!ignoreGracePeriod && ageMs <= STALE_RECONCILE_GRACE_MS) return false;
  if (!row.worker_pid || !isAliveFn(row.worker_pid)) return true;
  const lastBeatMs = row.last_heartbeat_at ? Date.parse(row.last_heartbeat_at) : NaN;
  if (Number.isFinite(lastBeatMs) && now - lastBeatMs < HEARTBEAT_HEALTHY_MS) {
    return false;
  }
  return true;
}

export async function reconcileStaleActiveJob(row, livenessOpts = {}) {
  if (!row || !ACTIVE_CONCURRENCY_STATUSES.has(row.status)) {
    return { row, livenessMeta: {} };
  }
  const now = Date.now();
  const isAliveFn = livenessOpts.isAliveFn || isPidAlive;
  const ageMs = now - (Date.parse(row.created_at || "") || 0);
  const expired = row.deadline_ms != null && now >= row.deadline_ms;
  const isCancelState = row.status === "cancelling" || row.status === "cancel_failed";
  // P1-A01: Grace period ONLY applies to ordinary queued/running startup; NEVER bypasses cancelling, cancel_failed, expired, or forceFullProbe!
  if (
    !expired &&
    !isCancelState &&
    !livenessOpts.forceFullProbe &&
    !livenessOpts.ignoreGracePeriod &&
    ageMs <= STALE_RECONCILE_GRACE_MS
  ) {
    return { row, livenessMeta: {} };
  }

  // P0-01 fast path: healthy heartbeat + live worker PID -> zero PowerShell/ps spawns!
  if (
    livenessOpts.fastPath === true &&
    !needsFullLivenessProbe(row, now, {
      isAliveFn,
      forceFullProbe: Boolean(livenessOpts.forceFullProbe),
      ignoreGracePeriod: Boolean(livenessOpts.ignoreGracePeriod),
    })
  ) {
    return {
      row,
      livenessMeta: {
        workerAlive: row.worker_pid ? isAliveFn(row.worker_pid) : false,
        childAlive: row.child_pid ? isAliveFn(row.child_pid) : false,
        livenessFastPath: true,
      },
    };
  }

  // A cached PID mismatch must never authorize killing a child or committing terminal state (P0-A01 / I3 / I8).
  const probeOpts = expired ? { ...livenessOpts, useCache: false } : { ...livenessOpts };
  let usedCachedOrPrefetched = Boolean(probeOpts.useCache);
  let verifyOpts = probeOpts;
  if (!probeOpts.queryIdentityFn) {
    if (!expired && probeOpts.prefetchedIdentities instanceof Map) {
      const pre = probeOpts.prefetchedIdentities;
      usedCachedOrPrefetched = true;
      verifyOpts = {
        ...probeOpts,
        // P1-A02 / P1-N04: On prefetch miss (e.g. heartbeat crossed threshold mid-loop), ALWAYS perform a live uncached fallback query!
        queryIdentityFn: async (pid) =>
          pre.has(pid) ? pre.get(pid) : queryProcessIdentity(pid, { useCache: false }),
      };
    } else {
      const pidsToProbe = [];
      if (Number.isInteger(row.worker_pid) && row.worker_pid > 0) pidsToProbe.push(row.worker_pid);
      if (Number.isInteger(row.child_pid) && row.child_pid > 0) pidsToProbe.push(row.child_pid);
      if (pidsToProbe.length > 0) {
        const batchMap = await queryProcessIdentitiesBatch(pidsToProbe, {
          useCache: Boolean(probeOpts.useCache),
          isAliveFn,
        });
        verifyOpts = {
          ...probeOpts,
          queryIdentityFn: async (pid) =>
            batchMap.has(pid) ? batchMap.get(pid) : queryProcessIdentity(pid, { useCache: false }),
        };
      }
    }
  }

  const workerCheck = await verifyProcessLiveness(
    row.worker_pid,
    row.worker_identity,
    verifyOpts
  );
  const childCheck = await verifyProcessLiveness(
    row.child_pid,
    row.child_identity,
    verifyOpts
  );

  let workerConfirmedGone =
    workerCheck.state === PROCESS_LIVENESS.EXITED_VERIFIED ||
    workerCheck.state === PROCESS_LIVENESS.IDENTITY_MISMATCH;
  let childConfirmedGone =
    childCheck.state === PROCESS_LIVENESS.EXITED_VERIFIED ||
    childCheck.state === PROCESS_LIVENESS.IDENTITY_MISMATCH;

  let livenessUncertain =
    workerCheck.state === PROCESS_LIVENESS.UNKNOWN ||
    childCheck.state === PROCESS_LIVENESS.UNKNOWN;

  const livenessMeta = {
    workerAlive: workerCheck.alive,
    childAlive: childCheck.alive,
    workerLivenessState: workerCheck.state,
    childLivenessState: childCheck.state,
    livenessUncertain,
  };

  let orphanKilled = false;
  if (expired && workerConfirmedGone && !childConfirmedGone) {
    // Recheck the snapshot and the live identity after the asynchronous probes.
    const current = getDb().prepare("SELECT * FROM jobs WHERE job_id = ?").get(row.job_id);
    if (!current || current.revision !== row.revision || current.child_pid !== row.child_pid ||
        current.status !== row.status || current.child_identity !== row.child_identity) {
      return { row: current, livenessMeta };
    }
    const kill = await safeKillVerifiedProcessTree(row.child_pid, row.child_identity, probeOpts);
    if (!kill.exited) {
      if (row.status !== "cancel_failed" || (kill.treeUnconfirmed && !treeUnconfirmed(row))) {
        runInTransaction((db) => {
          const message = `TERMINATION_UNCONFIRMED: Worker exited and deadline expired. Child tree: ${kill.status}. Inspect manually.`;
          const setClauses = ["updated_at = ?", "error = ?"];
          if (kill.treeUnconfirmed) setClauses.push("meta_json = json_set(meta_json, '$.treeUnconfirmed', json('true'))");
          if (row.status === "cancel_failed") {
            db.prepare(`UPDATE jobs SET ${setClauses.join(", ")}, revision = revision + 1
              WHERE job_id = ? AND status = 'cancel_failed' AND revision = ?`)
              .run(new Date().toISOString(), message, row.job_id, row.revision);
          } else {
            transitionJobStatus(db, {
              jobId: row.job_id, fromStatuses: [row.status], toStatus: "cancel_failed",
              expectedRevision: row.revision, setClauses, setBinds: [new Date().toISOString(), message],
            });
          }
        });
      }
      return { row: getDb().prepare("SELECT * FROM jobs WHERE job_id = ?").get(row.job_id), livenessMeta };
    }
    orphanKilled = kill.status === "killed";
    livenessMeta.childAlive = false;
    livenessMeta.childLivenessState = PROCESS_LIVENESS.EXITED_VERIFIED;
  }

  if (workerConfirmedGone && (childConfirmedGone || expired) && (!treeUnconfirmed(row) || orphanKilled)) {
    // P0-A01 / I3 / I8: NEVER commit terminal state from cached or prefetched identity!
    // Perform an independent, live, uncached verification against the latest DB snapshot first.
    let targetRow = row;
    if (usedCachedOrPrefetched) {
      const freshRow = getDb().prepare("SELECT * FROM jobs WHERE job_id = ?").get(row.job_id);
      if (
        !freshRow ||
        !ACTIVE_CONCURRENCY_STATUSES.has(freshRow.status) ||
        freshRow.revision !== row.revision ||
        freshRow.cancel_epoch !== row.cancel_epoch ||
        freshRow.worker_pid !== row.worker_pid ||
        freshRow.child_pid !== row.child_pid ||
        freshRow.worker_identity !== row.worker_identity ||
        freshRow.child_identity !== row.child_identity
      ) {
        return { row: freshRow || row, livenessMeta };
      }
      const liveOpts = {
        isAliveFn,
        useCache: false,
        ...(livenessOpts.queryIdentityFn ? { queryIdentityFn: livenessOpts.queryIdentityFn } : {}),
      };
      const liveWorker = await verifyProcessLiveness(freshRow.worker_pid, freshRow.worker_identity, liveOpts);
      const liveChild = orphanKilled
        ? { state: PROCESS_LIVENESS.EXITED_VERIFIED, alive: false }
        : await verifyProcessLiveness(freshRow.child_pid, freshRow.child_identity, liveOpts);

      livenessMeta.workerAlive = liveWorker.alive;
      livenessMeta.childAlive = liveChild.alive;
      livenessMeta.workerLivenessState = liveWorker.state;
      livenessMeta.childLivenessState = liveChild.state;
      livenessMeta.livenessUncertain =
        liveWorker.state === PROCESS_LIVENESS.UNKNOWN || liveChild.state === PROCESS_LIVENESS.UNKNOWN;

      workerConfirmedGone =
        liveWorker.state === PROCESS_LIVENESS.EXITED_VERIFIED ||
        liveWorker.state === PROCESS_LIVENESS.IDENTITY_MISMATCH;
      childConfirmedGone =
        liveChild.state === PROCESS_LIVENESS.EXITED_VERIFIED ||
        liveChild.state === PROCESS_LIVENESS.IDENTITY_MISMATCH;

      if (!workerConfirmedGone || (!childConfirmedGone && !expired)) {
        return { row: freshRow, livenessMeta };
      }
      targetRow = freshRow;
    }

    const nowIso = new Date().toISOString();
    const isCancelling = targetRow.status === "cancelling" || targetRow.status === "cancel_failed";
    const targetStatus = orphanKilled ? "timed_out" : isCancelling ? "cancelled" : "interrupted";
    const errMsg = orphanKilled
      ? "Execution deadline exceeded. Orphan child tree terminated after worker exit."
      : isCancelling
      ? "Cancelled (processes confirmed exited)."
      : "Worker process exited unexpectedly before finalizing job.";
    const terminalEvt = {
      seq: Math.max(Number(targetRow.event_count || 0), 0) + 1,
      ts: nowIso,
      source: "bridge",
      kind: "error",
      title: `Finished (${targetStatus})`,
      status: targetStatus,
      text: errMsg,
    };

    const transitioned = runInTransaction((db) => {
      const txRes = transitionJobStatus(db, {
        jobId: targetRow.job_id,
        fromStatuses: [targetRow.status],
        toStatus: targetStatus,
        // A just-killed live orphan is positive evidence of execution past
        // the deadline. Cap only delayed discovery of already-dead processes.
        isReconcile: !orphanKilled,
        expectedRevision: targetRow.revision,
        expectedCancelEpoch: targetRow.cancel_epoch,
        setClauses: [
          `finished_at = COALESCE(finished_at, ?)`,
          `updated_at = ?`,
          orphanKilled ? `error = ?` : `error = COALESCE(error, ?)`,
          `notify_status = CASE WHEN notify_status = 'pending' THEN 'failed' ELSE notify_status END`,
          `terminal_event_json = COALESCE(terminal_event_json, ?)`,
          `terminal_event_persisted = CASE WHEN terminal_event_json IS NULL THEN 0 ELSE terminal_event_persisted END`,
        ],
        setBinds: [nowIso, nowIso, errMsg, JSON.stringify(terminalEvt)],
      });
      if (txRes.changed && targetRow.board_linked_item_id) {
        try {
          updateBoardItemForJobTx(db, {
            boardItemId: targetRow.board_linked_item_id,
            jobId: targetRow.job_id,
            desiredStatus: targetRow.board_on_failure === "mark_blocked" ? "blocked" : undefined,
            comment: `[Job ${targetStatus}] \`${targetRow.job_id}\` (${targetRow.target}): ${errMsg}`,
            authorOverride: targetRow.caller || "agent-bridge",
          });
        } catch {}
      }
      return txRes;
    });
    if (transitioned.changed) {
      try {
        const p = getJobPayloadFilePath(targetRow.job_id);
        if (fs.existsSync(p)) fs.unlinkSync(p);
      } catch {}
      try {
        materializeTerminalEventIfNeeded(targetRow.job_id);
      } catch {}
    }
    const latest = getDb().prepare(`SELECT * FROM jobs WHERE job_id = ?`).get(targetRow.job_id);
    return { row: latest, livenessMeta };
  }

  return { row, livenessMeta };
}

export async function reconcileAllStaleActiveJobs(livenessOpts = {}) {
  const db = getDb();
  const activeRows = db
    .prepare(
      `SELECT * FROM jobs WHERE status IN ('queued', 'running', 'cancelling', 'cancel_failed')`
    )
    .all();

  const isAliveFn = livenessOpts.isAliveFn || isPidAlive;
  const effectiveFastPath =
    livenessOpts.fastPath !== undefined ? Boolean(livenessOpts.fastPath) : !livenessOpts.forceFullProbe;
  const effectiveOpts = { ...livenessOpts, fastPath: effectiveFastPath };
  const now = Date.now();
  let prefetchedIdentities = null;
  if (!effectiveOpts.queryIdentityFn && activeRows.length > 0) {
    const pids = [];
    for (const r of activeRows) {
      const expired = r.deadline_ms != null && now >= r.deadline_ms && r.status !== "queued";
      if (expired) continue;
      if (
        effectiveFastPath &&
        !needsFullLivenessProbe(r, now, {
          isAliveFn,
          forceFullProbe: Boolean(effectiveOpts.forceFullProbe),
          ignoreGracePeriod: Boolean(effectiveOpts.ignoreGracePeriod),
        })
      ) {
        continue;
      }
      if (Number.isInteger(r.worker_pid) && r.worker_pid > 0) pids.push(r.worker_pid);
      if (Number.isInteger(r.child_pid) && r.child_pid > 0) pids.push(r.child_pid);
    }
    if (pids.length > 0) {
      prefetchedIdentities = await queryProcessIdentitiesBatch(pids, {
        useCache: Boolean(effectiveOpts.useCache),
        isAliveFn,
      });
    }
  }

  let reconciledCount = 0;
  for (const r of activeRows) {
    const before = r.status;
    const { row: after } = await reconcileStaleActiveJob(
      r,
      prefetchedIdentities ? { ...effectiveOpts, prefetchedIdentities } : effectiveOpts
    );
    if (after && after.status !== before) reconciledCount++;
  }
  return { checked: activeRows.length, reconciledCount };
}

export function isWriteCapableJob({ target, params = {}, effectiveSandbox, inheritedWorktreePath }) {
  const mode = effectiveSandbox || params.sandbox || (target === "dsh_run" && params.permission_mode);
  return mode === "workspace-write" || mode === "danger-full-access" ||
    params.worktree === true || Boolean(inheritedWorktreePath);
}

export async function submitJob({
  target,
  params = {},
  group_id,
  job_title,
  budget,
  idempotency_key,
  notify_board = false,
  notify_to = "antigravity",
  board_item_id = null,
  allow_write_mark_done = false, on_success = "append_report",
  on_failure = "append_report",
  origin = "async",
  inheritedWorktreePath = null,
  parentJobId = null,
  resumeOf = null,
  _returnBoardComment = null,
  _isWorktreeReturn = false,
  _skipPresetResolution = false,
  _expectedRoute = null,
  _bindWorkflowTx = null,
}, _preflightReplacing = null) {
  assertConfigHealthyForExecution();
  const registry = await getDefaultRegistry();
  const validTargets = new Set(registry.getAsyncTargetNames());
  if (!validTargets.has(target)) {
    throw new Error(
      `Invalid target "${target}". Expected one of: ${[...validTargets].join(", ")}.`
    );
  }
  if (!params || typeof params !== "object" || Array.isArray(params)) {
    throw new Error("`params` must be an object.");
  }

  // P1-05: Reject ambiguous `params.request_key` in direct `job_submit` (use top-level `idempotency_key`!)
  if (origin === "async" && params.request_key !== undefined) {
    throw new BridgeError(
      "INVALID_ARGUMENTS",
      "Do not pass `params.request_key` inside `job_submit`; use top-level `idempotency_key` instead."
    );
  }
  // P1-U02: Strip foreground-only `wait_sec` and `request_key` from async params before fingerprinting
  if (group_id !== undefined) validateGroupId(group_id);
  const normalizedParams = { ...params };
  delete normalizedParams.wait_sec;
  delete normalizedParams.request_key;

  const { caller, depth, maxDepth } = getCallerInfo();
  if (depth >= maxDepth) {
    throw new Error(
      `Recursive agent call blocked: current AGENT_BRIDGE_CALL_DEPTH=${depth} reached limit (${maxDepth}).`
    );
  }
  const targetAgent = registry.getTargetAgentName(target);
  if (targetAgent && caller === targetAgent) {
    throw new Error(
      `Self-call blocked: caller "${caller}" is not allowed to submit "${target}".`
    );
  }

  const cfg = loadBridgeConfig();
  const configRevision = cfg._meta?.configRevision || null;
  const sanitizedJobTitle = sanitizeJobTitle(job_title);

  let cleanKey = null;
  if (idempotency_key !== undefined && idempotency_key !== null) {
    const trimmedKey = String(idempotency_key).trim();
    if (trimmedKey.length > 128) {
      throw new BridgeError(
        "INVALID_ARGUMENTS",
        `idempotency_key/request_key exceeds maximum length of 128 characters (got ${trimmedKey.length}).`
      );
    }
    cleanKey = trimmedKey || null;
  }
  const cleanBoardItemId =
    board_item_id && typeof board_item_id === "string" && board_item_id.trim()
      ? board_item_id.trim()
      : null;
  const safeOnSuccess = on_success === "mark_done" ? "mark_done" : "append_report";
  if (safeOnSuccess === "mark_done" && allow_write_mark_done !== true &&
      isWriteCapableJob({ target, params: normalizedParams, inheritedWorktreePath })) {
    throw new BridgeError("INVALID_ARGUMENTS",
      "Write-capable jobs should use append_report until verification and delivery. Explicitly set allow_write_mark_done=true to override.");
  }
  const safeOnFailure = on_failure === "mark_blocked" ? "mark_blocked" : "append_report";
  const toolEntry = registry.getToolEntry(target);
  const adapterId = toolEntry?.adapter?.id || target;
  const adapterRecord = registry.getAdapterRecord(adapterId);
  {
    const liveCfg = loadBridgeConfig();
    if (
      adapterRecord &&
      (!adapterRecord.enabled ||
        !isAdapterEnabledInConfig(adapterId, liveCfg, {
          pluginEntry: adapterRecord.pluginEntry || null,
        }))
    ) {
      throw new BridgeError(
        "ADAPTER_DISABLED",
        `Adapter "${adapterId}" is disabled in bridge.config.json.`
      );
    }
  }
  const isWorktreeReturnOp = Boolean(_isWorktreeReturn || _returnBoardComment);
  const returnOpFingerprint = isWorktreeReturnOp
    ? {
        op: "worktree_return",
        boardItemId: _returnBoardComment?.boardItemId ? String(_returnBoardComment.boardItemId) : null,
        expectedJobId: _returnBoardComment?.expectedJobId ? String(_returnBoardComment.expectedJobId) : null,
        comment: _returnBoardComment?.comment ? String(_returnBoardComment.comment) : null,
      }
    : null;

  // P1-09: Compute requestFingerprint from the normalized RAW caller request BEFORE resolving live defaults or presets,
  // so verbatim retries after a desktop default change replay cleanly instead of triggering IDEMPOTENCY_CONFLICT!
  const fingerprint = computeFingerprint(target, normalizedParams, {
    groupId: group_id,
    jobTitle: sanitizedJobTitle,
    budget,
    notifyBoard: notify_board,
    notifyTo: notify_to,
    boardItemId: cleanBoardItemId,
    onSuccess: safeOnSuccess,
    onFailure: safeOnFailure,
    resumeOf,
    parentJobId,
    inheritedWorktreePath,
    returnOp: returnOpFingerprint,
  });
  function findReplay(db) {
    if (!cleanKey) return null;
    const existing = db
      .prepare(`
        SELECT * FROM jobs
        WHERE caller = ? AND target = ? AND idempotency_key = ?
          AND status IN ('queued', 'running', 'cancelling', 'cancel_failed', 'succeeded')
        ORDER BY created_at DESC LIMIT 1
      `)
      .get(caller, target, cleanKey);

    if (existing?.request_fingerprint && existing.request_fingerprint !== fingerprint) {
      throw new BridgeError(
        "IDEMPOTENCY_CONFLICT",
        `Idempotency key conflict for "${cleanKey}": parameters, board linkage, or lineage options differ from existing job ${existing.job_id}. Use a new idempotency_key.`,
        { jobId: existing.job_id }
      );
    }
    return existing;
  }

  function replayJob(row) {
    const parsedSummary = JSON.parse(row.params_summary_json || "{}");
    const { baselinePrecheck, returnBoardCommentRecorded } = parsedSummary;
    const route = parsedSummary.modelIdentity?.resolvedRoute;
    return {
      deduplicated: true,
      ...(origin === "monitor_dispatch" || origin === "monitor_retry" ? {
        resolvedRoute: {
          provider: route?.provider ?? parsedSummary.provider ?? null,
          model: route?.model ?? parsedSummary.model ?? null,
        },
      } : {}),
      ...(baselinePrecheck ? { baselinePrecheck } : {}),
      ...(returnBoardCommentRecorded !== undefined
        ? { boardCommentRecorded: Boolean(returnBoardCommentRecorded) }
        : {}),
      jobId: row.job_id,
      groupId: row.group_id,
      rootJobId: row.root_job_id || row.job_id,
      parentJobId: row.parent_job_id || null,
      resumeOf: row.resume_of || null,
      attempt: Number(row.attempt || 1),
      boardLinkedItemId: row.board_linked_item_id || null,
      status: row.status,
      target: row.target,
      ...(row.result_state === "expired" ? { artifactsExpired: true } : {}),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  // Replay must survive a renamed/deleted cwd OR a changed desktop default model. Recheck under BEGIN IMMEDIATE on a miss.
  const replay = findReplay(getDb());
  if (replay) return replayJob(replay);

  // v1.13 (P1-06, P1-08): Resolve static `@preset` alias (unless already resolved by resumeJobSession)
  // and freeze model identity + re-validate effective worker params against target tool schema!
  const rawRequestedModel = typeof normalizedParams.model === "string" ? normalizedParams.model.trim() : null;
  const rawRequestedProvider = typeof normalizedParams.provider === "string" ? normalizedParams.provider.trim() : null;
  const { resolvedParams, presetMeta } = _skipPresetResolution
    ? { resolvedParams: { ...normalizedParams }, presetMeta: null }
    : resolvePresetInParams(target, normalizedParams, cfg);
  let effectiveParams = resolvedParams;
  let modelIdentity = null;

  if (target === "dsh_run") {
    // P1-08: When directly resuming via `dsh_run({ session_id })` without explicit model/provider,
    // reuse the historical frozen route for that session if recorded in SQLite.
    let priorRoute = null;
    const directSid =
      typeof effectiveParams.session_id === "string" && effectiveParams.session_id.trim()
        ? effectiveParams.session_id.trim()
        : "";
    if (directSid && !effectiveParams.model && !effectiveParams.provider) {
      try {
        const priorRow = getDb()
          .prepare(
            `SELECT params_summary_json, meta_json FROM jobs
             WHERE session_key = ? ORDER BY created_at DESC LIMIT 1`
          )
          .get(`${adapterId}:${directSid}`);
        if (priorRow) {
          const ps = JSON.parse(priorRow.params_summary_json || "{}");
          const pm = JSON.parse(priorRow.meta_json || "{}");
          const rr = ps.modelIdentity?.resolvedRoute || pm.modelIdentity?.resolvedRoute || null;
          const pProv = rr?.provider || pm.provider || ps.provider || null;
          const pMod = rr?.model || pm.model || ps.model || null;
          if (pProv || pMod) priorRoute = { provider: pProv, model: pMod };
        }
      } catch {}
    }

    if (priorRoute) {
      // P1-R03: Re-check live DSH disabled policy before allowing a historical session route!
      if (priorRoute.provider) {
        const currentDsh = inspectDshModelDefaults(getAdapterConfig("dsh"));
        if ((currentDsh.disabledProviders || []).includes(priorRoute.provider)) {
          throw new BridgeError(
            "INVALID_ARGUMENTS",
            `DSH provider "${priorRoute.provider}" from session history is now disabled in cordis.patch.yml.`
          );
        }
      }
      effectiveParams = {
        ...effectiveParams,
        ...(priorRoute.provider ? { provider: priorRoute.provider } : {}),
        ...(priorRoute.model ? { model: priorRoute.model } : {}),
      };
      modelIdentity = {
        requestedModel: rawRequestedModel,
        requestedProvider: rawRequestedProvider,
        resolvedRoute: {
          target,
          provider: priorRoute.provider,
          model: priorRoute.model,
        },
        observedModel: null,
        modelSource: "session_history",
      };
    } else {
      const sel = resolveDshModelSelection(
        { provider: effectiveParams.provider, model: effectiveParams.model },
        getAdapterConfig("dsh")
      );
      effectiveParams = {
        ...effectiveParams,
        ...(sel.resolvedProvider ? { provider: sel.resolvedProvider } : {}),
        ...(sel.resolvedModel ? { model: sel.resolvedModel } : {}),
      };
      modelIdentity = {
        requestedModel: rawRequestedModel,
        requestedProvider: rawRequestedProvider,
        ...(presetMeta ? { preset: presetMeta.name } : {}),
        resolvedRoute: {
          target,
          provider: sel.resolvedProvider,
          model: sel.resolvedModel,
        },
        observedModel: null,
        modelSource: presetMeta ? `preset:${sel.modelSource}` : sel.modelSource,
      };
    }
  } else if (target === "llm_run") {
    // P1-R06 + P2-02: Freeze resolved OpenAI-compatible provider & defaultModel at submit time
    // so editing bridge.config.json before worker execution cannot cause model drift, and normalize
    // empty/blank `model` consistently so payload params never carry a stale `""` alongside frozen `null`.
    const { provider: resolvedProvider, model: resolvedModel, explicitModel } = resolveLlmRoute(effectiveParams, cfg);
    const modelSource = presetMeta
      ? explicitModel
        ? "preset"
        : resolvedModel
          ? "preset:provider_default"
          : "preset:unresolved"
      : explicitModel
        ? "explicit_arg"
        : resolvedModel
          ? "provider_default"
          : "unresolved";
    effectiveParams = {
      ...effectiveParams,
      provider: resolvedProvider,
    };
    if (resolvedModel) {
      effectiveParams.model = resolvedModel;
    } else {
      delete effectiveParams.model;
    }
    modelIdentity = {
      requestedModel: rawRequestedModel,
      requestedProvider: rawRequestedProvider,
      ...(presetMeta ? { preset: presetMeta.name } : {}),
      resolvedRoute: {
        target,
        provider: resolvedProvider,
        model: resolvedModel,
      },
      observedModel: null,
      modelSource,
    };
  } else if (presetMeta || rawRequestedModel || rawRequestedProvider) {
    modelIdentity = {
      requestedModel: rawRequestedModel,
      requestedProvider: rawRequestedProvider,
      ...(presetMeta ? { preset: presetMeta.name } : {}),
      resolvedRoute: {
        target,
        provider: effectiveParams.provider ? String(effectiveParams.provider) : null,
        model: effectiveParams.model ? String(effectiveParams.model) : null,
        ...(effectiveParams.reasoning_effort ? { reasoning_effort: String(effectiveParams.reasoning_effort) } : {}),
        ...(effectiveParams.effort ? { effort: String(effectiveParams.effort) } : {}),
      },
      observedModel: null,
      modelSource: presetMeta ? "preset" : "explicit_arg",
    };
  }

  // Check the preview after idempotent replay and before admission. The same resolved
  // identity is persisted in the worker payload, even if defaults change later.
  if (_expectedRoute && (modelIdentity?.resolvedRoute?.provider !== _expectedRoute.provider ||
      modelIdentity?.resolvedRoute?.model !== _expectedRoute.model)) {
    throw new BridgeError("DISPATCH_PLAN_CHANGED", "The provider or model changed since preview. Refresh and retry.", {
      retryable: true,
    });
  }

  // P1-06: Re-validate expanded effectiveParams against target tool schema BEFORE persisting payload!
  if (toolEntry?.tool) {
    validateArgsAgainstSchema(toolEntry.tool, effectiveParams, (msg) => new BridgeError("INVALID_ARGUMENTS", msg));
  }

  // Sync normalizedParams to effectiveParams for execution/payload while keeping requestFingerprint based on raw request
  for (const k of Object.keys(normalizedParams)) {
    if (!Object.prototype.hasOwnProperty.call(effectiveParams, k)) delete normalizedParams[k];
  }
  Object.assign(normalizedParams, effectiveParams);

  const executionFingerprint = computeFingerprint(target, normalizedParams, {
    groupId: group_id,
    jobTitle: sanitizedJobTitle,
    budget,
    notifyBoard: notify_board,
    notifyTo: notify_to,
    boardItemId: cleanBoardItemId,
    onSuccess: safeOnSuccess,
    onFailure: safeOnFailure,
    resumeOf,
    parentJobId,
    inheritedWorktreePath,
    returnOp: returnOpFingerprint,
  });

  const paramsSummary = buildRedactedParamsSummary(
    target,
    normalizedParams,
    inheritedWorktreePath,
    adapterId,
    { jobTitle: sanitizedJobTitle, modelIdentity, executionFingerprint }
  );
  if (isWorktreeReturnOp) {
    paramsSummary.returnBoardCommentRecorded = Boolean(_returnBoardComment);
  }
  if (normalizedParams.worktree === true) {
    const cwd = resolveWorkingDir(normalizedParams.cwd);
    const top = await runGitAsync(["rev-parse", "--show-toplevel"], cwd).catch(() => null);
    if (top?.exitCode === 0) assertPathWithinAllowedRoots(fs.realpathSync.native(top.stdout.trim()), "Worktree precheck");
    paramsSummary.baselinePrecheck = await readWorktreeBaseline(cwd);
  }
  const maxConcurrent = getMaxConcurrentJobs();

  const preActive = getDb()
    .prepare(
      `SELECT COUNT(*) AS cnt FROM jobs WHERE status IN ('queued', 'running', 'cancelling', 'cancel_failed')`
    )
    .get();
  if (!_preflightReplacing && Number(preActive?.cnt || 0) >= maxConcurrent) {
    await reconcileAllStaleActiveJobs();
  }

  const jobId = generateJobId();
  const resultFile = getJobResultFilePath(jobId);
  const eventsFile = getJobEventsFilePath(jobId);
  const payloadFile = getJobPayloadFilePath(jobId);
  const now = new Date().toISOString();
  const ALLOWED_JOB_ORIGINS = new Set([
    "sync",
    "async",
    "resume",
    "monitor_dispatch",
    "monitor_retry",
    "monitor_redirect_relaunch",
    "monitor_handoff",
  ]);
  const safeOrigin = ALLOWED_JOB_ORIGINS.has(String(origin)) ? String(origin) : "async";
  const cleanSessionId =
    normalizedParams?.session_id !== undefined && normalizedParams?.session_id !== null
      ? String(normalizedParams.session_id).trim()
      : "";
  const sessionKey = cleanSessionId ? `${adapterId}:${cleanSessionId}` : null;

  // Project release of the source job during redirect preflight. Repeat all
  // admission checks inside BEGIN IMMEDIATE when actually submitting.
  const admit = (db, replacingJobId = null) => {
  let linkedBoardClaimedByOther = false;
  if (cleanBoardItemId) {
    const bRow = db
      .prepare(`SELECT id, status, archived_at, sender, claimed_by, claimed_at FROM board_items WHERE id = ?`)
      .get(cleanBoardItemId);
    if (!bRow) {
      throw new BridgeError("BOARD_ITEM_NOT_FOUND", `Linked board item not found: ${cleanBoardItemId}`);
    }
    if (bRow.archived_at) {
      throw new BridgeError("BOARD_ITEM_ARCHIVED", `Linked board item "${cleanBoardItemId}" is archived.`);
    }
    // P1-06: Enforce Board claim-holder protection at job-submit time!
    // Authorized actors: the claim holder itself, OR the item's delegating sender dispatching
    // directly to the claim holder's own agent. All rival callers/agents cannot bind status-mutating callbacks!
    const targetAgentName = toolEntry?.adapter?.agentName || null;
    const authorizedForClaim =
      !bRow.claimed_by ||
      bRow.status !== "in_progress" ||
      bRow.claimed_by === caller ||
      (bRow.sender === caller && Boolean(targetAgentName) && targetAgentName === bRow.claimed_by);
    linkedBoardClaimedByOther = !authorizedForClaim;
    if (
      linkedBoardClaimedByOther &&
      !isWorktreeReturnOp &&
      (safeOnSuccess === "mark_done" || safeOnFailure === "mark_blocked")
    ) {
      throw new BridgeError(
        "BOARD_ALREADY_CLAIMED",
        `Board item "${cleanBoardItemId}" is actively claimed by "${bRow.claimed_by}" (since ${bRow.claimed_at || "unknown"}). Only the claim holder can bind status-changing callbacks (on_success=${safeOnSuccess}, on_failure=${safeOnFailure}).`
      );
    }
  }

  const existing = findReplay(db);
  if (existing) return { deduplicated: true, row: existing };

  // P1-REM-01 / I11: Atomically enforce single active job per (adapterId, canonicalSessionId)
  // inside BEGIN IMMEDIATE + partial unique index idx_jobs_active_session!
  if (sessionKey) {
    const activeSess = db
      .prepare(`
        SELECT job_id, status FROM jobs
        WHERE session_key = ?
          AND status IN ('queued', 'running', 'cancelling', 'cancel_failed') AND job_id <> ?
        LIMIT 1
      `)
      .get(sessionKey, replacingJobId || "");
    if (activeSess) {
      throw new BridgeError(
        "SESSION_ALREADY_ACTIVE",
        `Session "${cleanSessionId}" (${adapterId}) is already in use by active job "${activeSess.job_id}" (status="${activeSess.status}"). Wait for it to finish or cancel it first.`,
        { retryable: true, retryAfterMs: 5000, details: { activeJobId: activeSess.job_id } }
      );
    }
  }

  const activeRow = db
    .prepare(
      `SELECT COUNT(*) AS cnt FROM jobs WHERE status IN ('queued', 'running', 'cancelling', 'cancel_failed') AND job_id <> ?`
    )
    .get(replacingJobId || "");
  if (Number(activeRow?.cnt || 0) >= maxConcurrent) {
    throw new BridgeError(
      "CONCURRENCY_LIMIT",
      `Concurrent job limit reached (${activeRow.cnt}/${maxConcurrent}). Wait for active jobs to finish or cancel unused ones via job_list / job_cancel.`,
      {
        retryable: true,
        retryAfterMs: 5000,
        details: { active: Number(activeRow.cnt), limit: maxConcurrent },
      }
    );
  }

  const adapter = registry.getToolEntry(target).adapter;
  const admission = reserveJobBudgetTx(db, {
    budgetSupported: BUILTIN_ADAPTERS.includes(adapter) || adapter.capabilities.budgetEnforced === true,
    explicitBudget: budget !== undefined, replacingJobId,
    jobId, sessionKey, resumeOf, parentJobId, groupId: group_id, caller,
    limits: getBudgetPolicy(budget, cfg), timeoutSec: paramsSummary.timeout_sec,
  });

  // P0-03 / P0-04 / BLOCK-02 / P1-N11: Reserve managed worktree atomically inside BEGIN IMMEDIATE tx
  // whether entered via `inheritedWorktreePath` OR direct `params.cwd` pointing inside a managed worktree!
  let boundWorktreeId = inheritedWorktreePath || null;
  if (!boundWorktreeId && normalizedParams?.cwd) {
    const matchedWt = findManagedWorktreeForPath(db, normalizedParams.cwd);
    if (matchedWt) {
      boundWorktreeId = matchedWt.path;
    }
  }
  if (boundWorktreeId) {
    if (isWorktreeReturnOp && resumeOf) {
      const wtRow = db.prepare(`SELECT path, current_job_id, owner_job_id FROM worktrees WHERE path = ?`).get(boundWorktreeId);
      const effectiveCurrentJobId = wtRow?.current_job_id || wtRow?.owner_job_id || null;
      if (effectiveCurrentJobId && effectiveCurrentJobId !== resumeOf) {
        throw new BridgeError(
          "BOARD_SUPERSEDED",
          `Worktree "${boundWorktreeId}" has moved to newer job "${effectiveCurrentJobId}" and cannot be returned from superseded job "${resumeOf}".`
        );
      }
    }
    const incomingIsWrite = isWriteCapableJob({
      target,
      params: normalizedParams,
      inheritedWorktreePath,
    });
    reserveWorktreeForJobTx(db, boundWorktreeId, jobId, { isWrite: incomingIsWrite, replacingJobId });
  }
    return { admission, boundWorktreeId, linkedBoardClaimedByOther };
  };

  if (_preflightReplacing) {
    if (target === "llm_run") {
      if (!normalizedParams.model) {
        throw new BridgeError("INVALID_ARGUMENTS", "Choose a model or configure a default model before redirecting.");
      }
      resolveProviderConfig(normalizedParams.provider, normalizedParams.base_url);
    } else if (BUILTIN_ADAPTERS.includes(toolEntry.adapter)) {
      const probe = toolEntry.adapter.probe(getAdapterConfig(adapterId));
      if (!probe.ok) throw new BridgeError("ADAPTER_UNAVAILABLE", probe.error || "Adapter is unavailable.");
    }
    if (normalizedParams.cwd) resolveWorkingDir(normalizedParams.cwd);
    if (normalizedParams.sandbox) enforceSandboxPolicy(normalizedParams.sandbox);
    return admit(getDb(), _preflightReplacing);
  }

  let payloadWritten = false;
  let txResult;
  try {
    txResult = runInTransaction((db) => {
      const result = admit(db);
      if (result.deduplicated) return result;
      const { admission, boundWorktreeId, linkedBoardClaimedByOther } = result;

      fs.writeFileSync(
        payloadFile,
        JSON.stringify(
          {
            jobId,
            target,
            adapterId,
            ...(adapterRecord?.pluginEntry ? { pluginEntry: adapterRecord.pluginEntry } : {}),
            params: normalizedParams,
            ...(modelIdentity ? { modelIdentity } : {}),
            configRevision,
          },
          null,
          2
        ),
        "utf8"
      );
      payloadWritten = true;

      const projectKeys = resolveProjectKeys(normalizedParams.cwd || null, {
        db,
        worktreePath: boundWorktreeId,
      });

      db.prepare(`
        INSERT INTO jobs (
          job_id, revision, cancel_epoch, target, status, caller, depth,
          idempotency_key, request_fingerprint, params_summary_json, config_revision,
          notify_board, notify_to, notify_status,
          result_file, result_state, total_chars, meta_json,
          progress_json, event_count, events_file, origin, session_key,
          worktree_id, root_job_id, parent_job_id, resume_of, attempt,
          group_id, resume_limit, reserved_ms, deadline_ms,
          board_linked_item_id, board_on_success, board_on_failure,
          created_at, updated_at, workspace_key, repo_root_key
        ) VALUES (?, 1, 0, ?, 'queued', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'none', 0, '{}', '{}', 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        jobId,
        target,
        caller,
        depth,
        cleanKey,
        fingerprint,
        JSON.stringify(paramsSummary),
        configRevision,
        notify_board ? 1 : 0,
        notify_to || "antigravity",
        notify_board ? "pending" : "none",
        resultFile,
        eventsFile,
        safeOrigin,
        sessionKey,
        boundWorktreeId,
        admission.rootJobId,
        admission.parentJobId,
        admission.resumeOf,
        admission.attempt,
        admission.groupId,
        admission.resumeLimit,
        admission.reservedMs,
        admission.deadlineMs,
        cleanBoardItemId,
        cleanBoardItemId ? safeOnSuccess : null,
        cleanBoardItemId ? safeOnFailure : null,
        now,
        now,
        projectKeys.workspaceKey,
        projectKeys.repoRootKey
      );

      if (cleanBoardItemId) {
        if (_returnBoardComment && _returnBoardComment.boardItemId === cleanBoardItemId) {
          const curBoard = db
            .prepare(`SELECT id, revision, archived_at, linked_job_id FROM board_items WHERE id = ?`)
            .get(cleanBoardItemId);
          if (!curBoard || curBoard.archived_at) {
            throw new BridgeError("BOARD_ITEM_NOT_FOUND", `Linked board item "${cleanBoardItemId}" is missing or archived.`);
          }
          if (
            _returnBoardComment.expectedRevision !== undefined &&
            Number(curBoard.revision) !== Number(_returnBoardComment.expectedRevision)
          ) {
            throw new BridgeError(
              "REVISION_CONFLICT",
              `Revision conflict on ${cleanBoardItemId}: expected ${_returnBoardComment.expectedRevision}, current is ${curBoard.revision}.`
            );
          }
          if (
            _returnBoardComment.expectedJobId &&
            curBoard.linked_job_id &&
            curBoard.linked_job_id !== _returnBoardComment.expectedJobId
          ) {
            throw new BridgeError(
              "BOARD_SUPERSEDED",
              `Board item "${cleanBoardItemId}" is already linked to newer job "${curBoard.linked_job_id}" and cannot be overwritten by "${_returnBoardComment.expectedJobId}".`
            );
          }
          updateBoardItemTx(db, {
            id: cleanBoardItemId,
            expected_revision: Number(curBoard.revision),
            comment: _returnBoardComment.comment,
            linkedJobId: jobId,
            authorOverride: _returnBoardComment.author || caller,
            bypassClaimGuard: true,
          });
        } else if (!linkedBoardClaimedByOther) {
          // P1-06 + P1-09: Only update board_items.linked_job_id when not actively claimed by another agent!
          db.prepare(
            `UPDATE board_items SET linked_job_id = ?, revision = revision + 1, updated_at = ? WHERE id = ?`
          ).run(jobId, now, cleanBoardItemId);
          const bound = db
            .prepare(`SELECT revision, recipient, status FROM board_items WHERE id = ?`)
            .get(cleanBoardItemId);
          if (bound) {
            appendBoardEventTx(db, {
              itemId: cleanBoardItemId,
              itemRevision: Number(bound.revision || 1),
              eventKind: "job_linked",
              actor: caller,
              recipient: bound.recipient,
              itemStatus: bound.status,
              linkedJobId: jobId,
              createdAt: now,
            });
          }
        }
      }

      const row = db.prepare(`SELECT * FROM jobs WHERE job_id = ?`).get(jobId);
      // Join workflow admission to the same transaction as Job, budget and worktree.
      if (_bindWorkflowTx) _bindWorkflowTx(db, jobId);
      return { deduplicated: false, row, boundWorktreeId };
    });
  } catch (err) {
    if (payloadWritten) {
      try {
        if (fs.existsSync(payloadFile)) fs.unlinkSync(payloadFile);
      } catch {}
    }
    if (err?.message && /idx_jobs_active_session|UNIQUE constraint failed: jobs\.session_key/.test(err.message)) {
      throw new Error(
        `SESSION_ALREADY_ACTIVE: Session "${cleanSessionId}" (${adapterId}) is already in use by another active job.`
      );
    }
    throw err;
  }

  if (txResult.deduplicated) return replayJob(txResult.row);

  const markSpawnFailed = (errMsg) => {
    try {
      const failAt = new Date().toISOString();
      const termEvt = {
        seq: 1,
        ts: failAt,
        source: "bridge",
        kind: "error",
        title: "Finished (failed)",
        status: "failed",
        text: errMsg,
      };
      let changed = false;
      runInTransaction((db) => {
        const res = transitionJobStatus(db, {
          jobId,
          fromStatuses: ["queued"],
          toStatus: "failed",
          setClauses: [
            `finished_at = ?`,
            `updated_at = ?`,
            `error = ?`,
            `notify_status = CASE WHEN notify_board = 1 THEN 'failed' ELSE 'none' END`,
            `terminal_event_json = COALESCE(terminal_event_json, ?)`,
            `terminal_event_persisted = CASE WHEN terminal_event_json IS NULL THEN 0 ELSE terminal_event_persisted END`,
          ],
          setBinds: [failAt, failAt, errMsg, JSON.stringify(termEvt)],
        });
        changed = res.changed;
        if (changed && cleanBoardItemId) {
          try {
            updateBoardItemForJobTx(db, {
              boardItemId: cleanBoardItemId,
              jobId,
              desiredStatus: safeOnFailure === "mark_blocked" ? "blocked" : undefined,
              comment: `[Job failed] \`${jobId}\` (${target}): ${errMsg}`,
              authorOverride: caller || "agent-bridge",
            });
          } catch {}
        }
        // Worktree convergence is atomically handled inside `transitionJobStatus` (P1-N10 / P1-R05).
      });
      if (changed) {
        try {
          materializeTerminalEventIfNeeded(jobId);
        } catch {}
      }
      if (fs.existsSync(payloadFile)) fs.unlinkSync(payloadFile);
    } catch {}
  };

  try {
    const worker = spawn(process.execPath, [WORKER_SCRIPT, jobId], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      env: { ...process.env },
    });
    worker.on("error", (err) => {
      markSpawnFailed(`Worker spawn failed: ${err.message}`);
    });
    worker.unref();
    return {
      deduplicated: false,
      ...(paramsSummary.baselinePrecheck ? { baselinePrecheck: paramsSummary.baselinePrecheck } : {}),
      ...(paramsSummary.returnBoardCommentRecorded !== undefined
        ? { boardCommentRecorded: Boolean(paramsSummary.returnBoardCommentRecorded) }
        : {}),
      jobId,
      groupId: txResult.row.group_id,
      status: "queued",
      origin: safeOrigin,
      target,
      workerPid: worker.pid || null,
      eventsFile,
      createdAt: now,
      hint: "Poll with `job_status(job_id)` or `job_events(job_id)`, and read full/paginated output via `job_result(job_id)` once finished.",
    };
  } catch (err) {
    markSpawnFailed(`Worker spawn failed: ${err.message}`);
    throw err;
  }
}

export async function getJobStatus(jobId, livenessOpts = {}) {
  validateJobId(jobId);
  const db = getDb();
  const row = db.prepare(`SELECT * FROM jobs WHERE job_id = ?`).get(jobId);
  if (!row) {
    throw new Error(`Job not found: ${jobId}`);
  }
  let reconciled = row;
  let livenessMeta = { skipLiveness: true };
  if (!livenessOpts?.observeOnly) {
    const effectiveOpts = {
      ...livenessOpts,
      fastPath: livenessOpts.fastPath !== undefined ? Boolean(livenessOpts.fastPath) : !livenessOpts.forceFullProbe,
    };
    const rec = await reconcileStaleActiveJob(row, effectiveOpts);
    reconciled = rec.row;
    livenessMeta = rec.livenessMeta;
  }
  const view = rowToJobView(reconciled, livenessMeta);
  const activity = deriveLiveActivityView(view);
  const diagnostic = buildJobDiagnostic(view);
  return {
    ...view,
    activity,
    diagnostic: diagnostic || null,
    stats: aggregateJobs([reconciled]),
    chain: chainStats(view.rootJobId),
  };
}

/**
 * Unified SHA-256 verified result reader (P1-04 / P1-REM-04 / P2-09 / Invariant I6).
 * Computes SHA-256 on raw file bytes before UTF-8 decode, handles concurrent GC expiration
 * cleanly on ENOENT, and explicitly flags expired, missing, tampered, or legacyUnverified.
 */
export function readVerifiedJobResultFile(statusView) {
  if (statusView.resultState === "expired" || statusView.resultState === "expiring") {
    return {
      ok: false,
      resultCommitted: false,
      expired: true,
      content: "",
      missing: false,
      digestMismatch: false,
      legacyUnverified: false,
      error: `RESULT_EXPIRED: Result artifact for ${statusView.jobId} was expired by GC${
        statusView.artifactsExpiredAt ? ` at ${statusView.artifactsExpiredAt}` : ""
      }.`,
    };
  }
  const resultCommitted = statusView.resultState === "committed";
  if (!resultCommitted) {
    return {
      ok: true,
      resultCommitted: false,
      expired: false,
      content: "",
      missing: false,
      digestMismatch: false,
      legacyUnverified: false,
    };
  }
  const resultFile = getJobResultFilePath(statusView.jobId);
  let rawBytes;
  try {
    rawBytes = fs.readFileSync(resultFile);
  } catch (err) {
    if (err?.code === "ENOENT") {
      // P2-09: Re-check DB in case concurrent GC expired this job right after statusView snapshot
      try {
        const fresh = getDb()
          .prepare(`SELECT result_state, artifacts_expired_at FROM jobs WHERE job_id = ?`)
          .get(statusView.jobId);
        if (fresh && (fresh.result_state === "expired" || fresh.result_state === "expiring")) {
          return {
            ok: false,
            resultCommitted: false,
            expired: true,
            content: "",
            missing: false,
            digestMismatch: false,
            legacyUnverified: false,
            error: `RESULT_EXPIRED: Result artifact for ${statusView.jobId} was expired by GC${
              fresh.artifacts_expired_at ? ` at ${fresh.artifacts_expired_at}` : ""
            }.`,
          };
        }
      } catch {}
      return {
        ok: false,
        resultCommitted: true,
        expired: false,
        content: "",
        missing: true,
        digestMismatch: false,
        legacyUnverified: false,
        error: `RESULT_FILE_MISSING: Committed result file for ${statusView.jobId} is missing from disk.`,
      };
    }
    return {
      ok: false,
      resultCommitted: true,
      expired: false,
      content: "",
      missing: false,
      digestMismatch: false,
      legacyUnverified: false,
      error: `RESULT_READ_ERROR: Failed to read result file for ${statusView.jobId}: ${err?.message || String(err)}`,
    };
  }
  if (!statusView.resultDigest) {
    return {
      ok: true,
      resultCommitted: true,
      expired: false,
      content: rawBytes.toString("utf8"),
      missing: false,
      digestMismatch: false,
      legacyUnverified: true,
    };
  }
  const actualDigest = crypto.createHash("sha256").update(rawBytes).digest("hex");
  if (actualDigest !== statusView.resultDigest) {
    return {
      ok: false,
      resultCommitted: true,
      expired: false,
      content: "",
      missing: false,
      digestMismatch: true,
      legacyUnverified: false,
      error: `RESULT_DIGEST_MISMATCH: Result file for ${statusView.jobId} failed SHA-256 verification.`,
    };
  }
  return {
    ok: true,
    resultCommitted: true,
    expired: false,
    content: rawBytes.toString("utf8"),
    missing: false,
    digestMismatch: false,
    legacyUnverified: false,
  };
}

export async function getJobResult(jobId, { offset = 0, limit = 16000, observeOnly = false } = {}) {
  validateJobId(jobId);
  const statusView = await getJobStatus(jobId, { observeOnly });
  const safeOffset = Math.max(0, Math.floor(Number(offset) || 0));
  const safeLimit = Math.max(100, Math.min(48_000, Math.floor(Number(limit) || 16_000)));

  const verified = readVerifiedJobResultFile(statusView);
  const fullText = verified.ok ? verified.content : "";
  const totalChars = fullText.length;
  const slice = fullText.slice(safeOffset, safeOffset + safeLimit);
  const nextOffset = safeOffset + slice.length;
  const hasMore = nextOffset < totalChars;

  return {
    ...(verified.ok ? {} : { ok: false }),
    jobId: statusView.jobId,
    target: statusView.target,
    status: statusView.status,
    resultState: statusView.resultState,
    resultCommitted: verified.resultCommitted,
    ...(verified.expired ? { resultExpired: true } : {}),
    ...(verified.missing ? { resultMissing: true } : {}),
    ...(verified.digestMismatch ? { digestMismatch: true } : {}),
    ...(verified.legacyUnverified ? { legacyUnverified: true } : {}),
    meta: statusView.meta,
    notifyStatus: statusView.notifyStatus,
    boardItemId: statusView.boardItemId,
    error: verified.ok ? statusView.error : verified.error,
    offset: safeOffset,
    limit: safeLimit,
    returnedChars: slice.length,
    totalChars,
    hasMore,
    nextOffset: hasMore ? nextOffset : null,
    content: slice,
  };
}

export async function cancelJob(jobId, killOpts = {}) {
  validateJobId(jobId);
  const now = new Date().toISOString();

  // Step 1: Atomically transition -> cancelling and bump cancel_epoch (FIX-05 / AB16-004)
  const transition = runInTransaction((db) => {
    const row = db.prepare(`SELECT * FROM jobs WHERE job_id = ?`).get(jobId);
    if (!row) {
      throw new Error(`Job not found: ${jobId}`);
    }
    if (TERMINAL_JOB_STATUSES.has(row.status)) {
      return { alreadyTerminal: true, row };
    }
    transitionJobStatus(db, {
      jobId,
      fromStatuses: ["queued", "running", "cancelling", "cancel_failed"],
      toStatus: "cancelling",
      setClauses: [`cancel_epoch = cancel_epoch + 1`, `updated_at = ?`],
      setBinds: [now],
    });
    const updated = db.prepare(`SELECT * FROM jobs WHERE job_id = ?`).get(jobId);
    return { alreadyTerminal: false, row: updated };
  });

  if (transition.alreadyTerminal) {
    return {
      jobId,
      status: transition.row.status,
      alreadyTerminal: true,
    };
  }

  try {
    const p = getJobPayloadFilePath(jobId);
    if (fs.existsSync(p)) fs.unlinkSync(p);
  } catch {}

  const cancelEpoch = Number(transition.row.cancel_epoch);

  let snap = transition.row;
  let childKill = { status: "no_pid", exited: true };
  let workerKill = { status: "no_pid", exited: true };
  let committed = false;

  // Step 2 & 3 (FIX-05 / P0-02): Up to 2 passes — if child_pid or revision changed mid-kill, re-kill before committing `cancelled`!
  for (let pass = 0; pass < 2; pass++) {
    childKill = await safeKillVerifiedProcessTree(snap.child_pid, snap.child_identity, {
      ...killOpts,
    });
    workerKill = await safeKillVerifiedProcessTree(snap.worker_pid, snap.worker_identity, {
      ...killOpts,
    });

    const unresolvedTree = treeUnconfirmed(snap) && childKill.status !== "killed";
    const allConfirmedStopped = childKill.exited && workerKill.exited && !unresolvedTree;
    const finalStatus = allConfirmedStopped ? "cancelled" : "cancel_failed";
    const finalAt = new Date().toISOString();
    const detailErr = allConfirmedStopped
      ? "Cancelled by caller via job_cancel."
      : unresolvedTree ? "Tree termination unconfirmed. Inspect descendants manually."
      : `Cancel incomplete: child=${childKill.status}, worker=${workerKill.status}.`;

    const commitRes = runInTransaction((db) => {
      const cur = db.prepare(`SELECT * FROM jobs WHERE job_id = ?`).get(jobId);
      if (!cur || cur.status !== "cancelling" || Number(cur.cancel_epoch) !== cancelEpoch) {
        return { done: true, row: cur };
      }
      // If a delayed child_pid appeared after our snapshot, DO NOT mark cancelled yet!
      if (
        allConfirmedStopped &&
        (cur.revision !== snap.revision || cur.child_pid !== snap.child_pid)
      ) {
        return { done: false, retryRow: cur };
      }

      const terminalEvtJson =
        finalStatus === "cancelled"
          ? JSON.stringify({
              seq: Math.max(Number(cur.event_count || 0), 0) + 1,
              ts: finalAt,
              source: "bridge",
              kind: "error",
              title: "Finished (cancelled)",
              status: "cancelled",
              text: detailErr,
            })
          : null;

      const setClauses = [
        `finished_at = CASE WHEN ? = 'cancelled' THEN ? ELSE finished_at END`,
        `updated_at = ?`,
        `error = ?`,
        `notify_status = CASE WHEN ? = 'cancelled' AND notify_status = 'pending' THEN 'failed' ELSE notify_status END`,
      ];
      const setBinds = [finalStatus, finalAt, finalAt, detailErr, finalStatus];
      if (childKill.treeUnconfirmed || workerKill.treeUnconfirmed) {
        setClauses.push("meta_json = json_set(meta_json, '$.treeUnconfirmed', json('true'))");
      }
      if (terminalEvtJson) {
        setClauses.push(
          `terminal_event_json = COALESCE(terminal_event_json, ?)`,
          `terminal_event_persisted = CASE WHEN terminal_event_json IS NULL THEN 0 ELSE terminal_event_persisted END`
        );
        setBinds.push(terminalEvtJson);
      }

      const res = transitionJobStatus(db, {
        jobId,
        fromStatuses: ["cancelling"],
        toStatus: finalStatus,
        expectedRevision: allConfirmedStopped ? snap.revision : null,
        expectedCancelEpoch: cancelEpoch,
        setClauses,
        setBinds,
      });
      if (res.changed && finalStatus === "cancelled" && cur.board_linked_item_id) {
        try {
          updateBoardItemForJobTx(db, {
            boardItemId: cur.board_linked_item_id,
            jobId,
            desiredStatus: cur.board_on_failure === "mark_blocked" ? "blocked" : undefined,
            comment: `[Job cancelled] \`${jobId}\` (${cur.target}): ${detailErr}`,
            authorOverride: cur.caller || "agent-bridge",
          });
        } catch {}
      }
      return { done: res.changed, retryRow: db.prepare(`SELECT * FROM jobs WHERE job_id = ?`).get(jobId) };
    });

    if (commitRes.done) {
      committed = true;
      if (finalStatus === "cancelled") {
        try {
          materializeTerminalEventIfNeeded(jobId);
        } catch {}
      }
      break;
    }
    if (commitRes.retryRow) {
      snap = commitRes.retryRow;
    }
  }

  // If revision kept changing across both passes, fail safely as `cancel_failed` (never lie as cancelled!)
  if (!committed) {
    const finalAt = new Date().toISOString();
    runInTransaction((db) => {
      transitionJobStatus(db, {
        jobId,
        fromStatuses: ["cancelling"],
        toStatus: "cancel_failed",
        expectedCancelEpoch: cancelEpoch,
        setClauses: [`updated_at = ?`, `error = ?`],
        setBinds: [
          finalAt,
          "Cancel aborted: child process registration changed concurrently during termination.",
        ],
      });
    });
  }

  const latest = getDb().prepare(`SELECT * FROM jobs WHERE job_id = ?`).get(jobId);
  return {
    jobId,
    status: latest.status,
    cancelEpoch,
    childKill,
    workerKill,
    cancelledAt: latest.updated_at,
  };
}

function groupMembers(groupId) {
  const rows = getDb().prepare(`
    SELECT job_id FROM jobs WHERE group_id = ? ORDER BY created_at, rowid
  `).all(validateGroupId(groupId));
  if (!rows.length) throw new BridgeError("INVALID_ARGUMENTS", "Empty group: no jobs for this group_id.");
  return rows.map((r) => r.job_id);
}

export async function cancelJobs({ job_id, group_id }, killOpts = {}) {
  if ((job_id === undefined) === (group_id === undefined)) {
    throw new BridgeError("INVALID_ARGUMENTS", "Specify exactly one of job_id and group_id.");
  }
  if (job_id !== undefined) return cancelJob(job_id, killOpts);
  const ids = groupMembers(group_id);
  const results = [];
  for (const jobId of ids) {
    try {
      const result = await cancelJob(jobId, killOpts);
      if (!TERMINAL_JOB_STATUSES.has(result.status)) {
        result.error = "Termination not confirmed. Retry job_cancel or inspect processes manually.";
      }
      results.push(result);
    } catch (err) {
      results.push({ jobId, status: "error", error: redactSecrets(err.message) });
    }
  }
  const failures = results.filter((r) => r.error);
  const alreadyTerminal = results.filter((r) => r.alreadyTerminal).length;
  return {
    groupId: group_id, results, failures, partialFailure: failures.length > 0,
    summary: {
      total: ids.length, alreadyTerminal, failed: failures.length,
      cancelled: ids.length - alreadyTerminal - failures.length,
    },
  };
}

// Share probes across concurrent waits. A slow OS identity query must not
// delay wait expiry, cancellation or an already satisfied "any".
const waitProbes = new Map();
function checkWaitLiveness(row) {
  if (!ACTIVE_CONCURRENCY_STATUSES.has(row.status) || waitProbes.has(row.job_id)) return;
  const now = Date.now();
  const isCancelState = row.status === "cancelling" || row.status === "cancel_failed";
  const lastSeen = Date.parse(row.last_heartbeat_at || row.last_event_at || row.started_at || row.created_at);
  const overdue = row.deadline_ms != null && now >= row.deadline_ms;
  // P1-A02 / P1-N04: Never let heartbeat or startup grace bypass cancelling / cancel_failed / overdue jobs!
  if (!isCancelState && !overdue && now - lastSeen < 45_000 && isPidAlive(row.worker_pid)) return;
  if (!isCancelState && !overdue && now - Date.parse(row.created_at) <= STALE_RECONCILE_GRACE_MS) return;

  const probe = reconcileStaleActiveJob(row).catch((err) => {
    process.stderr.write(`[agent-bridge] Wait reconciliation failed for ${row.job_id}: ${err.message}\n`);
  });
  waitProbes.set(row.job_id, probe);
  probe.finally(() => {
    setTimeout(() => waitProbes.delete(row.job_id), 2000).unref();
  });
}

export async function waitForJobs(
  { job_ids, group_id, mode = "all", wait_sec = 90 } = {},
  { signal } = {}
) {
  if ((job_ids === undefined) === (group_id === undefined)) {
    throw new BridgeError("INVALID_ARGUMENTS", "Specify exactly one of job_ids and group_id.");
  }
  if (job_ids !== undefined && (!Array.isArray(job_ids) || !job_ids.length)) {
    throw new BridgeError("INVALID_ARGUMENTS", "job_ids must be a non-empty array.");
  }
  if (!["any", "all"].includes(mode) || !Number.isInteger(wait_sec) || wait_sec < 1 || wait_sec > 150) {
    throw new BridgeError("INVALID_ARGUMENTS", "Expected mode any/all and integer wait_sec in 1..150.");
  }
  const deadline = Date.now() + wait_sec * 1000;
  // Freeze membership before the first await. Never use the paginated job_list.
  const ids = job_ids ? [...new Set(job_ids.map(validateJobId))] : groupMembers(group_id);
  const read = getDb().prepare("SELECT * FROM jobs WHERE job_id = ?");
  const completed = new Map();
  while (true) {
    signal?.throwIfAborted();
    const finished = [], pending = [], missing = [];
    for (const id of ids) {
      if (completed.has(id)) {
        finished.push(completed.get(id));
        continue;
      }
      const row = read.get(id);
      if (!row) {
        missing.push(id);
        continue;
      }
      checkWaitLiveness(row);
      const { jobId, status, target, elapsedMs, sessionId, resumable, hasWorktree, error, groupId, summary: facts } =
        rowToJobView(row, { workerAlive: false, childAlive: false, compact: true });
      const summary = { jobId, status, target, elapsedMs, sessionId, resumable, hasWorktree, groupId, summary: facts,
        error: error?.slice(0, 512) ?? null };
      if (TERMINAL_JOB_STATUSES.has(status)) {
        completed.set(id, summary);
        finished.push(summary);
      } else {
        pending.push(summary);
      }
    }
    const conditionMet = mode === "all" ? finished.length === ids.length : finished.length > 0;
    const impossible = mode === "all" ? missing.length > 0 : missing.length === ids.length;
    const remaining = deadline - Date.now();
    if (conditionMet || impossible || remaining <= 0) {
      return {
        ok: true, mode, conditionMet, waitExpired: !conditionMet && !impossible && remaining <= 0,
        finished, pending, missing,
      };
    }
    await sleep(Math.min(200, remaining), undefined, { signal });
  }
}

export async function listJobs({ status, target, group_id, limit = 20, compact = false, detail = "full" } = {}) {
  const db = getDb();
  const where = [];
  const binds = [];
  if (group_id !== undefined) {
    where.push("group_id = ?");
    binds.push(validateGroupId(group_id));
  }
  if (status) {
    where.push("status = ?");
    binds.push(String(status));
  }
  if (target) {
    where.push("target = ?");
    binds.push(String(target));
  }
  const cap = Math.max(1, Math.min(100, Math.floor(Number(limit) || 20)));
  const rows = db
    .prepare(`
      SELECT * FROM jobs
      ${where.length ? "WHERE " + where.join(" AND ") : ""}
      ORDER BY created_at DESC
      LIMIT ?
    `)
    .all(...binds, cap);

  const effectiveDetail = detail === "minimal" || detail === "normal" ? detail : "full";
  const useCache = Boolean(compact || effectiveDetail === "minimal");
  const now = Date.now();
  const slowPids = [];
  for (const r of rows) {
    if (!ACTIVE_CONCURRENCY_STATUSES.has(r.status)) continue;
    const expired = r.deadline_ms != null && now >= r.deadline_ms && r.status !== "queued";
    if (expired) continue;
    if (!needsFullLivenessProbe(r, now)) continue;
    if (Number.isInteger(r.worker_pid) && r.worker_pid > 0) slowPids.push(r.worker_pid);
    if (Number.isInteger(r.child_pid) && r.child_pid > 0) slowPids.push(r.child_pid);
  }
  const prefetchedIdentities =
    slowPids.length > 0 ? await queryProcessIdentitiesBatch(slowPids, { useCache }) : null;

  const results = [];
  for (const r of rows) {
    // P0-01 / I8: Fast path skips OS probes for healthy heartbeats; slow path uses batched read prefetch; cancel/kill NEVER uses cache.
    const { row: reconciled, livenessMeta } = await reconcileStaleActiveJob(r, {
      fastPath: true,
      useCache,
      ...(prefetchedIdentities ? { prefetchedIdentities } : {}),
    });
    const view = rowToJobView(reconciled, {
      ...livenessMeta,
      compact: Boolean(compact || effectiveDetail !== "full"),
    });
    if (effectiveDetail === "minimal") {
      results.push({
        jobId: view.jobId,
        groupId: view.groupId,
        target: view.target,
        status: view.status,
        origin: view.origin,
        elapsedMs: view.elapsedMs,
        model: view.meta?.model || view.paramsSummary?.model || null,
        step: view.progress?.lastEventTitle || null,
        eventCount: view.eventCount,
        sessionId: view.sessionId,
        resumable: view.resumable,
        hasWorktree: view.hasWorktree,
        createdAt: view.createdAt,
        finishedAt: view.finishedAt,
        ...(view.error ? { error: view.error } : {}),
      });
    } else if (effectiveDetail === "normal") {
      const { progress: _p, meta: _m, ...rest } = view;
      results.push({
        ...rest,
        model: view.meta?.model || view.paramsSummary?.model || null,
        lastEventTitle: view.progress?.lastEventTitle || null,
        stepCount: view.progress?.stepCount || 0,
      });
    } else {
      results.push(view);
    }
  }
  return results;
}

export function getJobsSummary({ groupId = null, ungrouped = false, projectKey = null } = {}) {
  const db = getDb();
  const where = [];
  const binds = [];
  if (groupId) {
    where.push("group_id = ?");
    binds.push(String(groupId));
  } else if (ungrouped) {
    where.push("group_id IS NULL");
  }
  if (projectKey && typeof projectKey === "string" && projectKey.trim()) {
    const cleanKey = projectKey.trim();
    const sep = process.platform === "win32" ? "\\" : "/";
    const prefix = cleanKey.endsWith(sep) ? cleanKey : cleanKey + sep;
    // P0-A02 / P2-N03: LIKE-free exact prefix predicate using SQLite Unicode length(?) + strict repo_root_key priority
    where.push("(repo_root_key = ? OR (repo_root_key = '' AND (workspace_key = ? OR substr(workspace_key, 1, length(?)) = ?)))");
    binds.push(cleanKey, cleanKey, prefix, prefix);
  }
  const sql = `SELECT status, COUNT(*) AS cnt FROM jobs ${where.length ? "WHERE " + where.join(" AND ") : ""} GROUP BY status`;
  const rows = db.prepare(sql).all(...binds);
  const counts = {
    queued: 0,
    running: 0,
    cancelling: 0,
    succeeded: 0,
    failed: 0,
    timed_out: 0,
    cancelled: 0,
    cancel_failed: 0,
    interrupted: 0,
  };
  let total = 0;
  for (const r of rows) {
    if (counts[r.status] !== undefined) counts[r.status] = Number(r.cnt);
    total += Number(r.cnt);
  }
  const activeCount = counts.queued + counts.running + counts.cancelling + counts.cancel_failed;
  if (groupId || ungrouped || projectKey) {
    return {
      total,
      activeCount,
      counts,
    };
  }
  return {
    storage: "sqlite-wal",
    maxConcurrent: getMaxConcurrentJobs(),
    total,
    activeCount,
    counts,
  };
}

/**
 * P0-07 / I12: Single authoritative, concurrency-safe, idempotent Outbox materializer shared by Worker & Reader!
 * - Refuses to materialize when GC is expiring/expired (prevents zombie event file creation & infinite synthetic seqs)
 * - Uses atomic SQLite `terminal_event_claim_token` claim so Worker + concurrent Readers NEVER duplicate lines
 * - Inspects file tail for unterminated partial line and inserts `\n` before appending authoritative terminal JSON
 * - NEVER mutates terminal `seq` using client `after_seq`
 */
const OUTBOX_CLAIM_LEASE_MS = 30_000;

function isOutboxClaimReclaimable(token, nowMs = Date.now()) {
  if (!token || typeof token !== "string") return true;
  // Format: `outbox-<pid>-<epochMs>-<hex>` (new) or `outbox-<pid>-<hex>` (legacy)
  const newFmt = token.match(/^outbox-(\d+)-(\d{10,})-[0-9a-f]+$/i);
  if (newFmt) {
    const ownerPid = Number(newFmt[1]);
    const claimedAtMs = Number(newFmt[2]);
    if (!Number.isInteger(ownerPid) || ownerPid <= 0 || !isPidAlive(ownerPid)) return true;
    return nowMs - claimedAtMs >= OUTBOX_CLAIM_LEASE_MS;
  }
  const legacyFmt = token.match(/^outbox-(\d+)-/i);
  if (legacyFmt) {
    const ownerPid = Number(legacyFmt[1]);
    return !Number.isInteger(ownerPid) || ownerPid <= 0 || !isPidAlive(ownerPid);
  }
  // Unrecognized/corrupt stale claim token -> safely reclaimable via CAS
  return true;
}

export function materializeTerminalEventIfNeeded(jobId) {
  validateJobId(jobId);
  const preRow = getDb()
    .prepare(
      `SELECT status, result_state, artifacts_expired_at, terminal_event_json, terminal_event_persisted, events_file, event_count, finished_at, updated_at, error
       FROM jobs WHERE job_id = ?`
    )
    .get(jobId);
  if (!preRow || !TERMINAL_JOB_STATUSES.has(preRow.status)) {
    return { materialized: false, expired: false };
  }
  if (
    preRow.result_state === "expiring" ||
    preRow.result_state === "expired" ||
    Boolean(preRow.artifacts_expired_at)
  ) {
    return { materialized: false, expired: true };
  }
  if (preRow.terminal_event_persisted === 1) {
    return { materialized: false, expired: false, alreadyPersisted: true };
  }

  const claimNowMs = Date.now();
  const claimToken = `outbox-${process.pid}-${claimNowMs}-${crypto.randomBytes(6).toString("hex")}`;
  const claimed = runInTransaction((db) => {
    const cur = db
      .prepare(
        `SELECT status, result_state, artifacts_expired_at, terminal_event_json, terminal_event_persisted, terminal_event_claim_token, events_file, event_count, finished_at, updated_at, error
         FROM jobs WHERE job_id = ?`
      )
      .get(jobId);
    if (!cur || !TERMINAL_JOB_STATUSES.has(cur.status)) return { ok: false, expired: false };
    if (
      cur.result_state === "expiring" ||
      cur.result_state === "expired" ||
      Boolean(cur.artifacts_expired_at)
    ) {
      return { ok: false, expired: true };
    }
    if (cur.terminal_event_persisted === 1) {
      return { ok: false, expired: false, busyOrDone: true };
    }
    if (cur.terminal_event_claim_token) {
      // P1-07: Allow atomic CAS takeover when previous claimer crashed or lease expired!
      if (!isOutboxClaimReclaimable(cur.terminal_event_claim_token, claimNowMs)) {
        return { ok: false, expired: false, busyOrDone: true };
      }
      const takeover = db
        .prepare(
          `UPDATE jobs SET terminal_event_claim_token = ?
           WHERE job_id = ? AND terminal_event_persisted = 0 AND terminal_event_claim_token = ?
             AND result_state NOT IN ('expiring', 'expired') AND artifacts_expired_at IS NULL`
        )
        .run(claimToken, jobId, cur.terminal_event_claim_token);
      if (takeover.changes === 0) return { ok: false, expired: false, busyOrDone: true };
      return { ok: true, row: cur, reclaimed: true };
    }
    const r = db
      .prepare(
        `UPDATE jobs SET terminal_event_claim_token = ?
         WHERE job_id = ? AND terminal_event_persisted = 0 AND terminal_event_claim_token IS NULL
           AND result_state NOT IN ('expiring', 'expired') AND artifacts_expired_at IS NULL`
      )
      .run(claimToken, jobId);
    if (r.changes === 0) return { ok: false, expired: false, busyOrDone: true };
    return { ok: true, row: cur };
  });

  if (!claimed.ok) {
    return { materialized: false, expired: Boolean(claimed.expired) };
  }

  const row = claimed.row;
  const eventsFile = getJobEventsFilePath(jobId);
  let persistedNow = false;
  try {
    let outboxEvt = null;
    if (row.terminal_event_json) {
      try {
        outboxEvt = JSON.parse(row.terminal_event_json);
      } catch {}
    }
    if (!outboxEvt) {
      outboxEvt = {
        seq: Math.max(Number(row.event_count || 0), 0) + 1,
        ts: row.finished_at || row.updated_at || new Date().toISOString(),
        source: "bridge",
        kind: row.status === "succeeded" ? "status" : "error",
        title: `Finished (${row.status})`,
        status: row.status,
        ...(row.error ? { text: redactSecrets(String(row.error)) } : {}),
      };
    }

    fs.mkdirSync(path.dirname(eventsFile), { recursive: true });
    let alreadyInFile = false;
    let needsLeadingNewline = false;
    let maxFileSeq = 0;

    if (fs.existsSync(eventsFile)) {
      const buf = fs.readFileSync(eventsFile);
      if (buf.length > 0 && buf[buf.length - 1] !== 0x0a) {
        needsLeadingNewline = true;
      }
      // Scan complete lines by 0x0a boundary to check existing terminal event & max seq
      let lineStart = 0;
      for (let i = 0; i < buf.length; i++) {
        if (buf[i] === 0x0a) {
          const lineStr = buf.subarray(lineStart, i).toString("utf8").trim();
          lineStart = i + 1;
          if (!lineStr) continue;
          try {
            const p = JSON.parse(lineStr);
            if (!p || typeof p !== "object" || Array.isArray(p)) continue;
            const s = Number.isSafeInteger(p.seq) && p.seq > 0 ? p.seq : 0;
            if (s > maxFileSeq) maxFileSeq = s;
            if (
              p.source === "bridge" &&
              TERMINAL_JOB_STATUSES.has(p.status) &&
              String(p.title || "").startsWith("Finished (")
            ) {
              alreadyInFile = true;
            }
          } catch {}
        }
      }
    }

    if (!alreadyInFile) {
      // P1-07: Re-verify claim ownership and non-expired state right before touching disk
      // so concurrent GC cannot race with Outbox file creation!
      const stillValid = getDb()
        .prepare(
          `SELECT terminal_event_claim_token, result_state, artifacts_expired_at
           FROM jobs WHERE job_id = ?`
        )
        .get(jobId);
      if (
        !stillValid ||
        stillValid.terminal_event_claim_token !== claimToken ||
        stillValid.result_state === "expiring" ||
        stillValid.result_state === "expired" ||
        Boolean(stillValid.artifacts_expired_at)
      ) {
        return {
          materialized: false,
          expired: Boolean(
            stillValid &&
              (stillValid.result_state === "expiring" ||
                stillValid.result_state === "expired" ||
                stillValid.artifacts_expired_at)
          ),
        };
      }
      if (!Number.isInteger(outboxEvt.seq) || outboxEvt.seq <= maxFileSeq) {
        outboxEvt = { ...outboxEvt, seq: maxFileSeq + 1 };
      }
      const prefix = needsLeadingNewline ? "\n" : "";
      const serialized = prefix + JSON.stringify(outboxEvt) + "\n";
      fs.appendFileSync(eventsFile, serialized, "utf8");
    }

    runInTransaction((db) => {
      db.prepare(`
        UPDATE jobs
        SET terminal_event_json = COALESCE(terminal_event_json, ?),
            terminal_event_persisted = 1,
            terminal_event_claim_token = NULL
        WHERE job_id = ? AND terminal_event_claim_token = ?
      `).run(JSON.stringify(outboxEvt), jobId, claimToken);
    });
    persistedNow = true;
    return { materialized: !alreadyInFile, expired: false, event: outboxEvt };
  } finally {
    if (!persistedNow) {
      try {
        runInTransaction((db) => {
          db.prepare(
            `UPDATE jobs SET terminal_event_claim_token = NULL WHERE job_id = ? AND terminal_event_claim_token = ?`
          ).run(jobId, claimToken);
        });
      } catch {}
    }
  }
}

/**
 * P0-06 + P0-07 + Buffer-level 0x0A scanner:
 * 1. Materializes missing terminal Outbox FIRST (never post-pagination!)
 * 2. Opens a single fd + fstat snapshot and scans strictly by raw 0x0A byte boundaries
 * 3. Validates `byte_offset` falls on a line boundary (falling back to 0 + `after_seq` if invalid)
 * 4. Guarantees `nextByteOffset` NEVER advances past the first unreturned matching event!
 */
export async function getJobEvents(jobId, { after_seq = 0, byte_offset = 0, limit = 100 } = {}, livenessOpts = {}) {
  validateJobId(jobId);
  const db = getDb();
  const row = db.prepare(`SELECT * FROM jobs WHERE job_id = ?`).get(jobId);
  if (!row) {
    throw new Error(`Job not found: ${jobId}`);
  }
  const observeOnly = Boolean(livenessOpts?.observeOnly);
  let statusView;
  if (!observeOnly && ACTIVE_CONCURRENCY_STATUSES.has(row.status)) {
    // P0-01: Ordinary incremental timeline reads use fast-path heartbeat check (0 PowerShell spawns when healthy).
    const { row: reconciled, livenessMeta } = await reconcileStaleActiveJob(row, {
      ...livenessOpts,
      fastPath: livenessOpts.fastPath !== undefined ? Boolean(livenessOpts.fastPath) : !livenessOpts.forceFullProbe,
      useCache: livenessOpts.useCache !== undefined ? Boolean(livenessOpts.useCache) : true,
    });
    statusView = rowToJobView(reconciled, livenessMeta);
  } else {
    statusView = rowToJobView(row, { skipLiveness: true });
  }
  const safeAfter = Math.max(0, Math.floor(Number(after_seq) || 0));
  const requestedByteOffset = Math.max(0, Math.floor(Number(byte_offset) || 0));
  const safeLimit = Math.max(1, Math.min(500, Math.floor(Number(limit) || 100)));
  const eventsFile = getJobEventsFilePath(jobId);

  const isExpired =
    statusView.resultState === "expiring" ||
    statusView.resultState === "expired" ||
    Boolean(statusView.artifactsExpiredAt);

  // P0-04: In observeOnly mode, NEVER materialize outbox to disk or update SQLite!
  if (!observeOnly && TERMINAL_JOB_STATUSES.has(statusView.status) && !isExpired) {
    try {
      materializeTerminalEventIfNeeded(jobId);
    } catch {}
  }

  if (isExpired && !fs.existsSync(eventsFile)) {
    return {
      jobId: statusView.jobId,
      target: statusView.target,
      status: statusView.status,
      origin: statusView.origin,
      elapsedMs: statusView.elapsedMs,
      sessionId: statusView.sessionId,
      resumable: statusView.resumable,
      progress: statusView.progress,
      eventsExpired: true,
      totalEvents: Number(statusView.eventCount || 0),
      persistedEventCount: 0,
      droppedEventCount: Number(statusView.progress?.droppedEventCount || 0),
      overflowed: Boolean(statusView.progress?.overflowed),
      afterSeq: safeAfter,
      nextSeq: safeAfter,
      byteOffset: requestedByteOffset,
      nextByteOffset: requestedByteOffset,
      hasMore: false,
      events: [],
    };
  }

  const matched = [];
  let lastMatchedSeq = safeAfter;
  let maxPersistedSeqSeen = 0;
  let fileHasTerminalEvent = false;
  let hasMore = false;
  let effectiveStartOffset = 0;
  let nextByteOffset = 0;
  let cursorFallback = false;
  let filePersistedLines = 0;

  if (fs.existsSync(eventsFile)) {
    const fd = fs.openSync(eventsFile, "r");
    try {
      const fstat = fs.fstatSync(fd);
      const fileSize = fstat.size;

      // Validate client-supplied byte_offset starts cleanly on a 0x0A boundary
      if (requestedByteOffset > 0 && requestedByteOffset <= fileSize) {
        const prevByteBuf = Buffer.alloc(1);
        const gotPrev = fs.readSync(fd, prevByteBuf, 0, 1, requestedByteOffset - 1);
        if (gotPrev === 1 && prevByteBuf[0] === 0x0a) {
          effectiveStartOffset = requestedByteOffset;
        } else {
          effectiveStartOffset = 0;
          cursorFallback = true;
        }
      } else if (requestedByteOffset > fileSize) {
        effectiveStartOffset = 0;
        cursorFallback = true;
      }

      nextByteOffset = effectiveStartOffset;
      let pos = effectiveStartOffset;
      const CHUNK_SIZE = 65536;
      const MAX_EVENT_LINE_BYTES = 1024 * 1024;
      const chunkBuf = Buffer.allocUnsafe(Math.min(CHUNK_SIZE, Math.max(1, fileSize - effectiveStartOffset)));
      let carryParts = [];
      let carryBytes = 0;
      let carryOversized = false;

      while (pos < fileSize && !hasMore) {
        const toRead = Math.min(chunkBuf.length, fileSize - pos);
        const bytesRead = fs.readSync(fd, chunkBuf, 0, toRead, pos);
        if (bytesRead <= 0) break;
        const view = chunkBuf.subarray(0, bytesRead);
        let segStart = 0;

        for (let i = 0; i < bytesRead; i++) {
          if (view[i] !== 0x0a) continue;
          const lineEndOffset = pos + i + 1;
          const lineSeg = view.subarray(segStart, i);
          segStart = i + 1;

          let parsed = null;
          if (!carryOversized && carryBytes + lineSeg.length <= MAX_EVENT_LINE_BYTES) {
            const fullLineBuf =
              carryParts.length > 0 ? Buffer.concat([...carryParts, lineSeg], carryBytes + lineSeg.length) : lineSeg;
            parsed = parseValidJobEventLine(fullLineBuf.toString("utf8").trim());
          }
          carryParts = [];
          carryBytes = 0;
          carryOversized = false;

          if (!parsed) {
            if (!hasMore) nextByteOffset = lineEndOffset;
            continue;
          }
          filePersistedLines++;
          const seq = parsed.seq;
          if (seq > maxPersistedSeqSeen) maxPersistedSeqSeen = seq;
          if (parsed.kind === "status" && TERMINAL_JOB_STATUSES.has(String(parsed.status || ""))) {
            fileHasTerminalEvent = true;
          }
          if (seq <= safeAfter) {
            if (!hasMore) nextByteOffset = lineEndOffset;
            continue;
          }
          if (matched.length < safeLimit) {
            matched.push(parsed);
            lastMatchedSeq = seq;
            nextByteOffset = lineEndOffset;
          } else {
            // P0-06 invariant: STOP advancing nextByteOffset BEFORE the first unreturned matching event!
            hasMore = true;
            break;
          }
        }

        if (!hasMore && segStart < bytesRead) {
          const tailLen = bytesRead - segStart;
          if (carryOversized || carryBytes + tailLen > MAX_EVENT_LINE_BYTES) {
            carryParts = [];
            carryBytes = 0;
            carryOversized = true;
          } else {
            carryParts.push(Buffer.from(view.subarray(segStart, bytesRead)));
            carryBytes += tailLen;
          }
        }
        pos += bytesRead;
      }

      // R2-P1-04: If observeOnly started from a non-zero byte_offset and reached EOF without seeing any lines,
      // read the tail of the file to determine the true, cursor-independent max persisted seq!
      if (
        observeOnly &&
        effectiveStartOffset > 0 &&
        !hasMore &&
        maxPersistedSeqSeen === 0 &&
        fileSize > 0 &&
        TERMINAL_JOB_STATUSES.has(statusView.status) &&
        Number(row.terminal_event_persisted || 0) !== 1 &&
        row.terminal_event_json
      ) {
        const tailBytes = Math.min(fileSize, 65536);
        const tailBuf = Buffer.allocUnsafe(tailBytes);
        const gotTail = fs.readSync(fd, tailBuf, 0, tailBytes, fileSize - tailBytes);
        const tailLines = tailBuf.subarray(0, gotTail).toString("utf8").split("\n");
        for (let i = tailLines.length - 1; i >= 0; i--) {
          const p = parseValidJobEventLine(tailLines[i].trim());
          if (p) {
            maxPersistedSeqSeen = p.seq;
            if (p.kind === "status" && TERMINAL_JOB_STATUSES.has(String(p.status || ""))) {
              fileHasTerminalEvent = true;
            }
            break;
          }
        }
      }
    } finally {
      fs.closeSync(fd);
    }
  }

  // P0-04 / R2-P1-04: In observeOnly mode, synthesize unpersisted terminal outbox event in memory ONLY
  // with a DETERMINISTIC, cursor-independent `synthSeq` (NEVER derived from `safeAfter`/`lastMatchedSeq`!),
  // so repeated polling with `after_seq = nextSeq` NEVER duplicates the terminal event!
  if (observeOnly && TERMINAL_JOB_STATUSES.has(statusView.status) && !isExpired && !hasMore) {
    if (!fileHasTerminalEvent && Number(row.terminal_event_persisted || 0) !== 1 && row.terminal_event_json) {
      try {
        const rawOutbox = JSON.parse(row.terminal_event_json);
        if (rawOutbox && typeof rawOutbox === "object") {
          const stableBaseMax = Math.max(
            maxPersistedSeqSeen,
            effectiveStartOffset === 0 ? filePersistedLines : Number(statusView.progress?.persistedEventCount || 0)
          );
          const synthSeq = Math.max(
            Number.isInteger(rawOutbox.seq) && rawOutbox.seq > 0 ? rawOutbox.seq : 0,
            stableBaseMax + 1
          );
          if (synthSeq > safeAfter) {
            if (matched.length < safeLimit) {
              matched.push({ ...rawOutbox, seq: synthSeq });
              lastMatchedSeq = synthSeq;
            } else {
              hasMore = true;
            }
          }
        }
      } catch {}
    }
  }

  const droppedEventCount = Number(statusView.progress?.droppedEventCount || 0);
  const overflowed = Boolean(statusView.progress?.overflowed);
  const persistedEventCount =
    effectiveStartOffset === 0 && !hasMore
      ? filePersistedLines
      : Math.max(Number(statusView.progress?.persistedEventCount || 0), filePersistedLines);
  const nextSeq = matched.length > 0 ? lastMatchedSeq : safeAfter;

  return {
    jobId: statusView.jobId,
    target: statusView.target,
    status: statusView.status,
    origin: statusView.origin,
    elapsedMs: statusView.elapsedMs,
    sessionId: statusView.sessionId,
    resumable: statusView.resumable,
    progress: statusView.progress,
    totalEvents: Math.max(persistedEventCount, Number(statusView.eventCount || 0)),
    persistedEventCount,
    droppedEventCount,
    overflowed,
    afterSeq: safeAfter,
    nextSeq,
    byteOffset: effectiveStartOffset,
    nextByteOffset,
    ...(cursorFallback ? { cursorFallback: true } : {}),
    hasMore,
    events: matched,
  };
}

/**
 * P1-N13 / P2-N13: Shared strict event line validator and streaming reader for Timeline & Replay.
 * Rejects non-objects, arrays, missing/non-positive-integer seq (so `{}` NEVER consumes cursor slots),
 * and missing string `kind`.
 */
export function parseValidJobEventLine(trimmed) {
  if (typeof trimmed !== "string" || !trimmed) return null;
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  if (!Number.isSafeInteger(parsed.seq) || parsed.seq <= 0) return null;
  if (typeof parsed.kind !== "string" || !parsed.kind.trim()) return null;
  // P2-R03: Sanitize optional display fields so malformed nested objects never throw primitive conversion errors
  const out = { ...parsed, seq: parsed.seq, kind: parsed.kind.trim() };
  if (out.title !== undefined && typeof out.title !== "string") {
    out.title = out.title === null ? undefined : out.kind;
  }
  if (out.ts !== undefined && typeof out.ts !== "string") {
    out.ts = undefined;
  }
  if (out.text !== undefined && typeof out.text !== "string") {
    out.text = undefined;
  }
  if (out.status !== undefined && typeof out.status !== "string") {
    out.status = undefined;
  }
  return out;
}

export function streamValidJobEvents(filePath, { maxEvents = 60, kindFilter = null } = {}) {
  if (!filePath || !fs.existsSync(filePath)) return { events: [], truncated: false, droppedOversizedLines: 0 };
  const fd = fs.openSync(filePath, "r");
  const out = [];
  let reachedLimit = false;
  let droppedOversizedLines = 0;
  try {
    const stat = fs.fstatSync(fd);
    const fileSize = stat.size;
    if (fileSize <= 0) return { events: [], truncated: false, droppedOversizedLines: 0 };
    const CHUNK_SIZE = 65536;
    const MAX_EVENT_LINE_BYTES = 1024 * 1024;
    const chunkBuf = Buffer.allocUnsafe(Math.min(CHUNK_SIZE, fileSize));
    let pos = 0;
    let carryParts = [];
    let carryBytes = 0;
    let carryOversized = false;

    const handleLine = (buf) => {
      const parsed = parseValidJobEventLine(buf.toString("utf8").trim());
      if (!parsed) return false;
      if (kindFilter && !kindFilter.has(parsed.kind)) return false;
      if (out.length >= maxEvents) {
        reachedLimit = true;
        return true;
      }
      out.push(parsed);
      return false;
    };

    while (pos < fileSize && !reachedLimit) {
      const toRead = Math.min(chunkBuf.length, fileSize - pos);
      const bytesRead = fs.readSync(fd, chunkBuf, 0, toRead, pos);
      if (bytesRead <= 0) break;
      const view = chunkBuf.subarray(0, bytesRead);
      let segStart = 0;
      for (let i = 0; i < bytesRead; i++) {
        if (view[i] !== 0x0a) continue;
        const lineSeg = view.subarray(segStart, i);
        segStart = i + 1;
        let stop = false;
        if (!carryOversized && carryBytes + lineSeg.length <= MAX_EVENT_LINE_BYTES) {
          const fullLineBuf =
            carryParts.length > 0 ? Buffer.concat([...carryParts, lineSeg], carryBytes + lineSeg.length) : lineSeg;
          stop = handleLine(fullLineBuf);
        } else {
          // P2-R03: Dropped oversized (>1 MiB) line marks coverage truncated WITHOUT aborting subsequent valid events!
          droppedOversizedLines++;
        }
        carryParts = [];
        carryBytes = 0;
        carryOversized = false;
        if (stop) break;
      }
      if (!reachedLimit && segStart < bytesRead) {
        const tailLen = bytesRead - segStart;
        if (carryOversized || carryBytes + tailLen > MAX_EVENT_LINE_BYTES) {
          carryParts = [];
          carryBytes = 0;
          carryOversized = true;
        } else {
          carryParts.push(Buffer.from(view.subarray(segStart, bytesRead)));
          carryBytes += tailLen;
        }
      }
      pos += bytesRead;
    }
    if (!reachedLimit && carryOversized) {
      droppedOversizedLines++;
    } else if (!reachedLimit && carryParts.length > 0) {
      handleLine(Buffer.concat(carryParts, carryBytes));
    }
  } finally {
    fs.closeSync(fd);
  }
  return { events: out, truncated: reachedLimit || droppedOversizedLines > 0, droppedOversizedLines };
}

function parsePorcelainZ(rawStdout, rootDir) {
  const entries = [];
  const tokens = String(rawStdout || "").split("\0");
  for (let i = 0; i < tokens.length; i++) {
    const entry = tokens[i];
    if (!entry || entry.length < 4) continue;
    const code = entry.slice(0, 2);
    const relPath = entry.slice(3);
    let origPath = null;
    if (code[0] === "R" || code[0] === "C" || code[1] === "R" || code[1] === "C") {
      origPath = tokens[i + 1] || null;
      i++;
    }
    entries.push({
      code,
      relPath,
      ...(origPath ? { origPath } : {}),
      absPath: path.join(rootDir, relPath),
    });
  }
  return entries;
}

function parseNameStatusZ(rawStdout, rootDir) {
  const entries = [];
  const tokens = String(rawStdout || "").split("\0");
  for (let i = 0; i < tokens.length; i++) {
    const statusToken = tokens[i];
    if (!statusToken) continue;
    const code = statusToken[0];
    if (code === "R" || code === "C") {
      const origPath = tokens[i + 1] || "";
      const relPath = tokens[i + 2] || "";
      i += 2;
      if (relPath) {
        entries.push({ code: statusToken, relPath, origPath, absPath: path.join(rootDir, relPath) });
      }
    } else {
      const relPath = tokens[i + 1] || "";
      i += 1;
      if (relPath) {
        entries.push({ code: statusToken, relPath, absPath: path.join(rootDir, relPath) });
      }
    }
  }
  return entries;
}

export async function getJobWorktreeDiff(jobId, { observeOnly = false, requiredProjectKey = null } = {}) {
  validateJobId(jobId);
  const statusView = await getJobStatus(jobId, { observeOnly });

  // R2-P0-03: Enforce project scope BEFORE probing paths or returning worktree_missing metadata!
  if (requiredProjectKey) {
    const reqKey = normalizeWorkspaceKey(requiredProjectKey);
    const jobRepoKey = statusView.repoRootKey ? normalizeWorkspaceKey(statusView.repoRootKey) : "";
    const jobWsKey = statusView.workspaceKey ? normalizeWorkspaceKey(statusView.workspaceKey) : "";
    const sep = process.platform === "win32" ? "\\" : "/";
    const reqPrefix = reqKey.endsWith(sep) ? reqKey : reqKey + sep;
    const inScope =
      Boolean(reqKey) &&
      ((jobRepoKey && jobRepoKey === reqKey) ||
        (!jobRepoKey && jobWsKey && (jobWsKey === reqKey || jobWsKey.startsWith(reqPrefix))));
    if (!inScope) {
      throw new BridgeError("PROJECT_SCOPE_DENIED", `Worktree for job ${jobId} is outside pinned project scope.`);
    }
  }

  // Check if job has any worktree association at all before calling unified authorization
  const hasCandidateWorktree = Boolean(
    statusView.meta?.worktree?.path ||
      statusView.paramsSummary?.worktree_path ||
      getDb()
        .prepare(`SELECT 1 FROM worktrees WHERE owner_job_id = ? LIMIT 1`)
        .get(jobId) ||
      getDb()
        .prepare(`SELECT 1 FROM jobs WHERE job_id = ? AND worktree_id IS NOT NULL AND worktree_id <> '' LIMIT 1`)
        .get(jobId)
  );
  if (!hasCandidateWorktree) {
    return {
      jobId,
      available: false,
      reason: "no_worktree",
      worktree: null,
    };
  }

  // R2-P0-03: Single unified authorization using `job_id` + `requiredProjectKey`!
  // Never performs a second un-scoped path lookup or falls back to unverified job metadata.
  const { row, resolvedPath, realRepoRoot } = authorizeManagedWorktree({
    job_id: jobId,
    requireWrite: false,
    requiredProjectKey,
  });

  if (row.status === "cleaned") {
    return {
      jobId,
      available: false,
      reason: "worktree_cleaned",
      worktree: {
        path: resolvedPath,
        branch: row.branch || null,
        repoRoot: realRepoRoot,
        baseCommit: row.base_commit || null,
        cleaned: true,
      },
    };
  }

  if (!fs.existsSync(resolvedPath)) {
    return {
      jobId,
      available: false,
      reason: "worktree_missing",
      worktree: {
        path: resolvedPath,
        branch: row.branch || null,
        repoRoot: realRepoRoot,
        baseCommit: row.base_commit || null,
        cleaned: false,
      },
    };
  }

  // P2-R07: Support both 40-char SHA-1 and 64-char SHA-256 Git commit hashes
  const diffBase =
    row.base_commit && /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i.test(String(row.base_commit))
      ? String(row.base_commit)
      : "HEAD";

  const readonlyGitFlags = ["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "core.untrackedCache=false"];
  const [statusRes, nameStatusRes, statRes, diffRes] = await Promise.all([
    runGitAsync([...readonlyGitFlags, "status", "--porcelain=v1", "-z", "--untracked-files=all"], resolvedPath),
    runGitAsync([...readonlyGitFlags, "diff", "--name-status", "-z", diffBase], resolvedPath),
    runGitAsync([...readonlyGitFlags, "diff", diffBase, "--stat"], resolvedPath),
    runGitAsync([...readonlyGitFlags, "diff", diffBase], resolvedPath),
  ]);

  const gitErrors = [];
  for (const [label, r] of [
    ["git status", statusRes],
    ["git diff --name-status", nameStatusRes],
    ["git diff --stat", statRes],
    ["git diff", diffRes],
  ]) {
    if (r.exitCode !== 0 || r.timedOut || r.cancelled) {
      gitErrors.push(
        `${label} failed (code=${r.exitCode}, timedOut=${r.timedOut}): ${(r.stderrTail || "").trim().slice(0, 300)}`
      );
    }
  }
  if (gitErrors.length > 0) {
    return {
      jobId,
      available: false,
      reason: "git_command_failed",
      branch: row.branch || null,
      path: resolvedPath,
      baseCommit: row.base_commit || null,
      errors: gitErrors,
    };
  }

  // P2-R05 / P2-R06: Merge committed diff files + working-tree/untracked files without duplicates
  const byRel = new Map();
  for (const f of parseNameStatusZ(nameStatusRes.stdout, resolvedPath)) {
    byRel.set(f.relPath, { ...f, source: "diff" });
  }
  for (const f of parsePorcelainZ(statusRes.stdout, resolvedPath)) {
    const isUntracked = f.code === "??";
    byRel.set(f.relPath, {
      ...f,
      untracked: isUntracked,
      source: isUntracked ? "untracked" : "working-tree",
    });
  }
  const allFiles = [...byRel.values()];
  const wt = {
    path: resolvedPath,
    branch: row.branch || null,
    repoRoot: realRepoRoot,
    baseCommit: row.base_commit || null,
    cleaned: false,
  };
  const realWt = resolvedPath;
  const filesTruncated = allFiles.length > 100 || Boolean(statusRes.stdoutOverflow || nameStatusRes.stdoutOverflow);
  const authorizedFiles = allFiles.slice(0, 100).map((f) => {
    const fileCheck = authorizeOpenableWorktreeFile(f.relPath, realWt);
    return {
      ...f,
      openable: fileCheck.openable,
      absPath: fileCheck.absPath,
    };
  });

  const MAX_DIFF_CHARS = 48_000;
  const rawDiff = redactSecrets(diffRes.stdout || "");
  const truncated = rawDiff.length > MAX_DIFF_CHARS || Boolean(diffRes.stdoutOverflow);
  const diff =
    rawDiff.length > MAX_DIFF_CHARS
      ? rawDiff.slice(0, MAX_DIFF_CHARS) + `\n...[diff truncated at ${MAX_DIFF_CHARS} chars]...`
      : rawDiff;

  return {
    jobId,
    available: true,
    branch: wt.branch || null,
    path: realWt,
    baseCommit: wt.baseCommit || null,
    diffBase,
    diffStat: (statRes.stdout || "").trim(),
    totalFileCount: allFiles.length,
    filesTruncated,
    files: authorizedFiles,
    diff,
    truncated,
  };
}

export async function waitForJob(
  jobId,
  { waitMs = getDefaultSyncWaitSec() * 1000, signal = null, onProgress = null } = {}
) {
  validateJobId(jobId);
  const start = Date.now();
  const deadline = start + Math.max(200, Number(waitMs) || 110_000);
  let lastReportedEventCount = -1;

  while (true) {
    if (signal?.aborted) {
      const jobView = await getJobStatus(jobId);
      return { completed: false, promoted: true, detached: true, jobView };
    }

    const row = getDb().prepare(`SELECT * FROM jobs WHERE job_id = ?`).get(jobId);
    if (!row) {
      throw new Error(`Job not found: ${jobId}`);
    }

    if (TERMINAL_JOB_STATUSES.has(row.status)) {
      const jobView = rowToJobView(row);
      return { completed: true, promoted: false, detached: false, jobView };
    }

    const evtCount = Number(row.event_count || 0);
    if (typeof onProgress === "function" && evtCount !== lastReportedEventCount) {
      lastReportedEventCount = evtCount;
      let prog = {};
      try {
        prog = JSON.parse(row.progress_json || "{}");
      } catch {}
      try {
        const msg = prog.lastEventTitle
          ? `[${row.target}] ${prog.lastEventTitle}`
          : `[${row.target}] ${row.status}`;
        onProgress({ progress: evtCount, message: msg });
      } catch {}
    }

    if (Date.now() >= deadline) {
      const jobView = await getJobStatus(jobId);
      if (TERMINAL_JOB_STATUSES.has(jobView.status)) {
        return { completed: true, promoted: false, detached: false, jobView };
      }
      return { completed: false, promoted: true, detached: false, jobView };
    }

    const elapsed = Date.now() - start;
    const stepMs = elapsed < 2000 ? 60 : elapsed < 10_000 ? 200 : 450;
    const sleepMs = Math.min(stepMs, Math.max(10, deadline - Date.now()));
    await new Promise((resolve) => {
      if (signal?.aborted) return resolve();
      const t = setTimeout(() => {
        if (signal) signal.removeEventListener("abort", onAbort);
        resolve();
      }, sleepMs);
      const onAbort = () => {
        clearTimeout(t);
        resolve();
      };
      if (signal) signal.addEventListener("abort", onAbort, { once: true });
    });
  }
}

export async function runToolWithPromote(
  target,
  args = {},
  {
    signal = null,
    onProgress = null,
    idempotencyKey = null,
    group_id,
    job_title,
    budget,
    origin = "sync",
    inheritedWorktreePath = null,
    parentJobId = null,
    resumeOf = null,
    notify_board = false,
    notify_to = "antigravity",
    board_item_id = null,
    allow_write_mark_done = false, on_success = "append_report",
    on_failure = "append_report",
    _skipPresetResolution = false,
  } = {}
) {
  const workerParams = { ...(args && typeof args === "object" ? args : {}) };
  // External tools may have their own arguments named budget, group_id, or job_title.
  // P1-07: Never strip adapter business `title` (e.g. `codex_review.title`); only extract Bridge `job_title`.
  const registry = await getDefaultRegistry();
  const entry = registry.getToolEntry(target);
  if (BUILTIN_ADAPTERS.includes(entry?.adapter)) {
    if (workerParams.group_id !== undefined) group_id = workerParams.group_id;
    if (workerParams.job_title !== undefined) job_title = workerParams.job_title;
    if (workerParams.budget !== undefined) budget = workerParams.budget;
    delete workerParams.group_id;
    delete workerParams.job_title;
    delete workerParams.budget;
  } else {
    // A permissive plugin schema must not silently swallow Bridge options.
    // Only explicitly declared business arguments belong to the plugin.
    const props = entry?.tool.inputSchema?.properties || {};
    if (!Object.hasOwn(props, "group_id") && workerParams.group_id !== undefined) {
      group_id = workerParams.group_id;
      delete workerParams.group_id;
    }
    if (!Object.hasOwn(props, "job_title") && workerParams.job_title !== undefined) {
      job_title = workerParams.job_title;
      delete workerParams.job_title;
    }
    if (!Object.hasOwn(props, "budget") && workerParams.budget !== undefined) {
      budget = workerParams.budget;
      delete workerParams.budget;
    }
  }
  const requestedWaitSec =
    typeof workerParams.wait_sec === "number" ? workerParams.wait_sec : null;
  const requestedKey =
    typeof workerParams.request_key === "string" && workerParams.request_key.trim()
      ? workerParams.request_key.trim()
      : idempotencyKey;
  delete workerParams.wait_sec;
  delete workerParams.request_key;

  const defaultWaitSec = getDefaultSyncWaitSec();
  let waitSec;
  if (requestedWaitSec !== null) {
    waitSec = Math.max(1, Math.min(MAX_SYNC_TIMEOUT_SEC, requestedWaitSec));
  } else if (
    typeof workerParams.timeout_sec === "number" &&
    workerParams.timeout_sec > 0 &&
    workerParams.timeout_sec < defaultWaitSec
  ) {
    // Caller explicitly asked for a shorter timeout than wait window: wait long enough to return timeout result
    waitSec = Math.min(MAX_SYNC_TIMEOUT_SEC, workerParams.timeout_sec + 5);
  } else {
    waitSec = Math.min(MAX_SYNC_TIMEOUT_SEC, defaultWaitSec);
  }

  const submitted = await submitJob({
    target,
    params: workerParams,
    group_id,
    job_title,
    budget,
    idempotency_key: requestedKey || undefined,
    notify_board,
    notify_to,
    board_item_id,
    allow_write_mark_done, on_success,
    on_failure,
    origin,
    inheritedWorktreePath,
    parentJobId,
    resumeOf,
    _skipPresetResolution,
  });

  const waited = await waitForJob(submitted.jobId, {
    waitMs: waitSec * 1000,
    signal,
    onProgress,
  });

  const baselines = {
    ...(submitted.baselinePrecheck ? { baselinePrecheck: submitted.baselinePrecheck } : {}),
    ...(waited.jobView.baseline ? { baseline: waited.jobView.baseline } : {}),
  };
  if (!waited.completed) {
    const jv = waited.jobView;
    return {
      ok: true,
      promoted: true,
      ...baselines,
      ...(waited.detached ? { detached: true } : {}),
      jobId: jv.jobId,
      groupId: jv.groupId,
      target: jv.target,
      status: jv.status,
      elapsedMs: jv.elapsedMs,
      sessionId: jv.sessionId,
      eventCount: jv.eventCount,
      eventsFile: jv.eventsFile,
      progress: jv.progress,
      hint: waited.detached
        ? `Client detached while job ${jv.jobId} is still running in the background. Inspect via Agent Bridge Monitor or job_status/job_events, or cancel with job_cancel.`
        : `Task exceeded sync wait window (${waitSec}s) and was seamlessly promoted to background execution (Wait-then-Promote). Worker is still running — inspect live progress via Agent Bridge Monitor or job_events(job_id="${jv.jobId}"), and read full output via job_result(job_id="${jv.jobId}") once completed.`,
    };
  }

  const jv = waited.jobView;
  // P1-U05: Preserve jobId & structured error hint when worker fails before producing a result file!
  if (jv.resultState === "none" && jv.status === "timed_out") {
    return {
      ...baselines,
      ok: false, timedOut: true, cancelled: false, jobId: jv.jobId, groupId: jv.groupId,
      sessionId: jv.sessionId, resumable: jv.resumable, error: jv.error || "Execution timed out.",
    };
  }
  if (jv.resultState === "none" && jv.status === "failed") {
    const rawMsg = jv.error || `Tool ${target} failed.`;
    const codeMatch = rawMsg.match(/^([A-Z][A-Z0-9_]{2,}):/);
    const err = new Error(rawMsg);
    err.jobId = jv.jobId;
    err.errorCode = codeMatch ? codeMatch[1] : "JOB_FAILED";
    err.nextAction = { tool: "job_status", arguments: { job_id: jv.jobId } };
    throw err;
  }

  // P1-04 / Invariant I6: Verify committed result file exists AND matches SHA-256 digest!
  const verified = readVerifiedJobResultFile(jv);
  if (!verified.ok) {
    throw new Error(verified.error);
  }
  const fullText = verified.content;

  const meta = jv.meta && typeof jv.meta === "object" ? { ...jv.meta } : {};
  const responseField = meta._responseField || "response";
  delete meta._responseField;

  const clipped = truncateIfNeeded(fullText, meta.logFile || null);
  // P1-03: Authoritative DB terminal status ALWAYS wins over pre-transaction meta flags!
  const ok = jv.status === "succeeded" && meta.ok !== false;
  const cancelled = jv.status === "cancelled";
  const timedOut = jv.status === "timed_out";
  const sessionId = meta.sessionId || jv.sessionId || null;
  const resumable = jv.resumable !== false && Boolean(sessionId);
  const resumeTarget = jv.resumeTarget || (target === "codex_review" ? "codex_run" : target);

  const reconstructed = {
    ...meta,
    ...baselines,
    ok,
    cancelled,
    timedOut,
    ...(meta.executionStatus !== undefined ? { executionStatus: jv.status } : {}),
    ...(verified.legacyUnverified ? { legacyUnverified: true } : {}),
    jobId: jv.jobId,
    groupId: jv.groupId,
    eventsFile: jv.eventsFile,
    eventCount: jv.eventCount,
    resumable,
    ...(sessionId ? { sessionId } : {}),
    truncated: clipped.truncated,
    totalChars: clipped.totalChars,
    [responseField]: clipped.text,
  };

  if (timedOut && resumable && sessionId) {
    const wtHint =
      meta.worktree?.path || jv.paramsSummary?.worktree_path
        ? ` in isolated worktree cwd="${meta.worktree?.path || jv.paramsSummary?.worktree_path}"`
        : "";
    reconstructed.resumeHint = `Task timed out before finishing, but session_id="${sessionId}" was captured. Re-invoke ${resumeTarget} with session_id="${sessionId}"${wtHint} (or click Resume in Agent Bridge Monitor) to continue without losing progress.`;
  }

  return reconstructed;
}

export async function resumeJobSession(
  jobId,
  {
    prompt,
    group_id,
    job_title,
    budget,
    timeout_sec,
    wait_sec,
    async: asyncMode = true,
    notify_board = false,
    notify_to = "antigravity",
    board_item_id = null,
    allow_write_mark_done = false, on_success = "append_report",
    on_failure = "append_report",
    unlink_board = false,
    request_key = null,
    signal = null,
    onProgress = null,
    _returnBoardComment = null,
    _isWorktreeReturn = false,
    _bindWorkflowTx = null,
  } = {},
  _preflightReplacing = null
) {
  validateJobId(jobId);
  const jv = await getJobStatus(jobId);
  // P1-02: Refuse resuming a job that is still active!
  if (!TERMINAL_JOB_STATUSES.has(jv.status) && _preflightReplacing !== jobId) {
    throw new BridgeError(
      "SESSION_ALREADY_ACTIVE",
      `Job "${jobId}" is still active (status="${jv.status}"). Wait for it to finish or cancel it before resuming its session.`,
      { retryable: true, retryAfterMs: 5000, jobId, details: { activeJobId: jobId } }
    );
  }
  const sessionId = jv.sessionId ? String(jv.sessionId).trim() : "";
  if (!sessionId) {
    throw new BridgeError(
      "SESSION_NOT_RESUMABLE",
      `Job "${jobId}" (${jv.target}) has no captured session_id and cannot be resumed.`,
      { jobId }
    );
  }
  // P2-02: Refuse resuming ephemeral / non-resumable sessions
  if (jv.resumable === false) {
    throw new BridgeError(
      "SESSION_NOT_RESUMABLE",
      `Job "${jobId}" (${jv.target}) ran as a non-resumable/ephemeral session or its worktree was cleaned and cannot be resumed.`,
      { jobId }
    );
  }

  const registry = await getDefaultRegistry();
  let resumeTarget = jv.resumeTarget || jv.target;
  if (resumeTarget === "codex_review") resumeTarget = "codex_run";
  const entry = registry.getToolEntry(resumeTarget);
  if (!entry) {
    throw new BridgeError("ADAPTER_UNAVAILABLE", `Adapter tool "${resumeTarget}" is not registered.`, { jobId });
  }
  if (!entry.adapter.capabilities?.sessionResume || !entry.tool.inputSchema?.properties?.session_id) {
    throw new BridgeError(
      "SESSION_NOT_RESUMABLE",
      `Adapter "${entry.adapter.id}" (${resumeTarget}) does not support session resume.`,
      { jobId }
    );
  }

  const restoredFields = ["session_id", "target"];
  const missingFields = [];
  const warnings = [];

  // P1-NEW-02 / P1-07 / I10: Verify managed worktree DB record, disk existence, containment, AND Git branch identity!
  let resolvedCwd = null;
  let inheritedWorktreePath = null;
  const requiresWorktree =
    jv.paramsSummary?.worktree === true || Boolean(jv.paramsSummary?.worktree_path);
  if (requiresWorktree) {
    let wtPath =
      (jv.meta?.worktree?.cleaned ? null : jv.meta?.worktree?.path) ||
      jv.paramsSummary?.worktree_path ||
      null;
    let wtRow = null;
    if (wtPath) {
      const normCandidate = process.platform === "win32"
        ? path.resolve(wtPath).toLowerCase()
        : path.resolve(wtPath);
      wtRow =
        getDb()
          .prepare(`SELECT * FROM worktrees`)
          .all()
          .find((r) => {
            const p = process.platform === "win32"
              ? path.resolve(r.path).toLowerCase()
              : path.resolve(r.path);
            return p === normCandidate;
          }) || null;
    }
    if (!wtRow) {
      wtRow =
        getDb()
          .prepare(`SELECT * FROM worktrees WHERE owner_job_id = ? ORDER BY created_at DESC LIMIT 1`)
          .get(jobId) || null;
      if (wtRow && wtRow.status !== "cleaned") {
        wtPath = wtRow.path;
      }
    }
    if (!wtRow || wtRow.status === "cleaned" || !wtPath || !fs.existsSync(wtPath)) {
      throw new BridgeError(
        "WORKTREE_MISSING",
        `Original job "${jobId}" ran in an isolated worktree, but its managed worktree record or directory cannot be verified. Refusing to resume in main repository.`,
        { jobId }
      );
    }
    const realWt = fs.realpathSync.native(path.resolve(wtPath));
    const realBase = fs.realpathSync.native(getWorktreesDir());
    const ci = process.platform === "win32";
    const normWt = ci ? realWt.toLowerCase() : realWt;
    const normBase = ci ? realBase.toLowerCase() : realBase;
    if (!normWt.startsWith(normBase + path.sep)) {
      throw new BridgeError(
        "WORKTREE_MISSING",
        `Resolved worktree "${realWt}" for job "${jobId}" is outside managed worktrees directory.`,
        { jobId }
      );
    }
    // Verify live Git branch matches registered branch identity
    const brCheck = await runGitAsync(["rev-parse", "--abbrev-ref", "HEAD"], realWt);
    if (brCheck.exitCode !== 0 || (wtRow.branch && (brCheck.stdout || "").trim() !== wtRow.branch)) {
      throw new BridgeError(
        "WORKTREE_MISSING",
        `Managed worktree "${realWt}" failed Git branch identity verification (expected "${wtRow.branch}", got "${(brCheck.stdout || "").trim() || "unreadable"}").`,
        { jobId }
      );
    }
    resolvedCwd = realWt;
    inheritedWorktreePath = realWt;
    restoredFields.push("worktree", "cwd");
  } else {
    const originalCwd = jv.meta?.cwd || jv.paramsSummary?.cwd;
    if (originalCwd && !fs.existsSync(originalCwd)) {
      throw new BridgeError(
        "WORKSPACE_MISSING",
        `Original working directory "${originalCwd}" for job "${jobId}" no longer exists. Refusing silent fallback to Bridge cwd.`,
        { jobId }
      );
    }
    if (originalCwd) {
      resolvedCwd = originalCwd;
      restoredFields.push("cwd");
    } else {
      missingFields.push("cwd");
      warnings.push("Original job had no persisted cwd; execution will use current server working directory.");
    }
  }

  const nextParams = {
    prompt:
      typeof prompt === "string" && prompt.trim()
        ? prompt.trim()
        : "Continue from where you left off and complete the remaining work.",
    session_id: sessionId,
  };
  if (resolvedCwd) nextParams.cwd = resolvedCwd;
  const sandbox = jv.meta?.effectiveSandbox || jv.paramsSummary?.sandbox;
  if (sandbox && ["read-only", "workspace-write", "danger-full-access"].includes(sandbox)) {
    nextParams.sandbox = sandbox;
    restoredFields.push("sandbox");
  }
  const props = entry.tool.inputSchema?.properties || {};
  const restoredProvider =
    jv.paramsSummary?.modelIdentity?.resolvedRoute?.provider ||
    jv.meta?.provider ||
    jv.paramsSummary?.provider ||
    null;
  if (props.provider && restoredProvider) {
    nextParams.provider = restoredProvider;
    restoredFields.push("provider");
  }
  const effectiveModel =
    jv.paramsSummary?.modelIdentity?.resolvedRoute?.model ||
    jv.paramsSummary?.model ||
    jv.meta?.model ||
    null;
  if (props.model && effectiveModel) {
    nextParams.model = effectiveModel;
    restoredFields.push("model");
  }
  if (props.reasoning_effort && jv.paramsSummary?.reasoning_effort) {
    nextParams.reasoning_effort = jv.paramsSummary.reasoning_effort;
    restoredFields.push("reasoning_effort");
  }
  if (props.effort && jv.paramsSummary?.effort) {
    nextParams.effort = jv.paramsSummary.effort;
    restoredFields.push("effort");
  }
  if (props.capabilities && Array.isArray(jv.paramsSummary?.capabilities) && jv.paramsSummary.capabilities.length > 0) {
    nextParams.capabilities = jv.paramsSummary.capabilities;
    restoredFields.push("capabilities");
  }
  if (props.add_dirs) {
    const mergedAddDirs = Array.isArray(jv.paramsSummary?.add_dirs)
      ? [...jv.paramsSummary.add_dirs]
      : [];
    // P0-05 / P1-07: Preserve shared Git common dir access; surface failure instead of silently ignoring!
    if (inheritedWorktreePath) {
      const commonRes = await runGitAsync(
        ["rev-parse", "--git-common-dir"],
        inheritedWorktreePath
      );
      if (commonRes.exitCode !== 0 || !(commonRes.stdout || "").trim()) {
        throw new BridgeError(
          "WORKTREE_MISSING",
          `Failed to resolve Git common dir for managed worktree "${inheritedWorktreePath}" during resume.`,
          { jobId }
        );
      }
      const commonDir = fs.realpathSync.native(
        path.resolve(inheritedWorktreePath, commonRes.stdout.trim())
      );
      if (!mergedAddDirs.includes(commonDir)) {
        mergedAddDirs.push(commonDir);
      }
    }
    if (mergedAddDirs.length > 0) {
      nextParams.add_dirs = mergedAddDirs;
      restoredFields.push("add_dirs");
    }
  }
  if (props.enable_bridge_mcp && typeof jv.paramsSummary?.enable_bridge_mcp === "boolean") {
    nextParams.enable_bridge_mcp = jv.paramsSummary.enable_bridge_mcp;
    restoredFields.push("enable_bridge_mcp");
  }
  if (props.skip_git_repo_check && typeof jv.paramsSummary?.skip_git_repo_check === "boolean") {
    nextParams.skip_git_repo_check = jv.paramsSummary.skip_git_repo_check;
    restoredFields.push("skip_git_repo_check");
  }
  if (props.max_turns && typeof jv.paramsSummary?.max_turns === "number") {
    nextParams.max_turns = jv.paramsSummary.max_turns;
    restoredFields.push("max_turns");
  }

  // Smart timeout escalation for timed_out jobs when caller did not override timeout_sec
  const origTimeout = Number(jv.paramsSummary?.timeout_sec || 600);
  const recommendedTimeout =
    timeout_sec !== undefined
      ? timeout_sec
      : jv.status === "timed_out"
        ? Math.min(1800, Math.max(600, origTimeout * 2))
        : origTimeout;
  const { clampedTimeoutSec } = computeDeadline(recommendedTimeout, true);
  nextParams.timeout_sec = clampedTimeoutSec;

  const rootJobId = jv.rootJobId || jobId;
  const parentJobId = jobId;
  const attempt = Number(jv.attempt || 1) + 1;
  const resolvedBoardItemId = unlink_board
    ? null
    : board_item_id || jv.boardLinkedItemId || null;

  const contextRestored = missingFields.length === 0;
  // P2-03: Preserve explicit `job_title` or inherit original job display title on resume
  const effectiveJobTitle = sanitizeJobTitle(job_title) || sanitizeJobTitle(jv.paramsSummary?.title) || undefined;

  if (!asyncMode) {
    if (typeof wait_sec === "number") nextParams.wait_sec = wait_sec;
    const promotedOrDone = await runToolWithPromote(resumeTarget, nextParams, {
      signal,
      onProgress,
      idempotencyKey: request_key || undefined,
      group_id,
      job_title: effectiveJobTitle,
      budget,
      origin: "resume",
      inheritedWorktreePath,
      parentJobId,
      resumeOf: jobId,
      notify_board,
      notify_to,
      board_item_id: resolvedBoardItemId,
      allow_write_mark_done, on_success,
      on_failure,
      _skipPresetResolution: true,
    });
    return {
      resumedFromJobId: jobId,
      parentJobId: promotedOrDone.parentJobId ?? parentJobId,
      rootJobId: promotedOrDone.rootJobId ?? rootJobId,
      attempt: promotedOrDone.attempt ?? attempt,
      contextRestored,
      restoredFields,
      missingFields,
      ...(warnings.length > 0 ? { warnings } : {}),
      worktreeInherited: Boolean(inheritedWorktreePath),
      ...(inheritedWorktreePath ? { worktreePath: inheritedWorktreePath } : {}),
      ...promotedOrDone,
    };
  }

  // Atomic session occupancy check happens inside submitJob's BEGIN IMMEDIATE transaction (I11)!
  const sub = await submitJob({
    target: resumeTarget,
    params: nextParams,
    group_id,
    job_title: effectiveJobTitle,
    budget,
    idempotency_key: request_key || undefined,
    notify_board,
    notify_to,
    board_item_id: resolvedBoardItemId,
    allow_write_mark_done, on_success,
    on_failure,
    origin: "resume",
    inheritedWorktreePath,
    parentJobId,
    resumeOf: jobId,
    _returnBoardComment,
    _isWorktreeReturn,
    _bindWorkflowTx,
    _skipPresetResolution: true,
  }, _preflightReplacing);
  if (_preflightReplacing) return sub;
  return {
    resumedFromJobId: sub.resumeOf || jobId,
    parentJobId: sub.parentJobId ?? parentJobId,
    rootJobId: sub.rootJobId ?? rootJobId,
    attempt: sub.attempt ?? attempt,
    sessionId,
    contextRestored,
    restoredFields,
    missingFields,
    ...(warnings.length > 0 ? { warnings } : {}),
    worktreeInherited: Boolean(inheritedWorktreePath),
    ...(inheritedWorktreePath ? { worktreePath: inheritedWorktreePath } : {}),
    ...sub,
  };
}

/**
 * SQLite-driven safe, two-phase retryable GC for old terminal job artifacts (P1-01 / P1-02 / I9).
 * - Strictly validates keepRecent and minAgeHours (rejects negative/NaN).
 * - Permanently excludes active jobs (queued/running/cancelling/cancel_failed).
 * - NEVER trusts DB file path columns: derives canonical paths strictly from validated job_id inside getJobsDir().
 * - Marks `result_state='expiring'` before unlink, and ONLY sets `artifacts_expired_at` & `'expired'`
 *   once all files are confirmed removed; EPERM/EBUSY failures stay retryable on subsequent runs!
 */
export function gcOldJobArtifacts({
  keepRecent = 200,
  minAgeHours = 24,
  dryRun = false,
  unlinkFn = fs.unlinkSync,
} = {}) {
  if (
    typeof keepRecent !== "number" ||
    !Number.isInteger(keepRecent) ||
    keepRecent < 0
  ) {
    throw new Error(`Invalid keepRecent "${keepRecent}": expected a non-negative integer.`);
  }
  if (
    typeof minAgeHours !== "number" ||
    !Number.isFinite(minAgeHours) ||
    minAgeHours < 0
  ) {
    throw new Error(`Invalid minAgeHours "${minAgeHours}": expected a non-negative number.`);
  }

  const safeKeep = keepRecent;
  const safeMinAgeMs = minAgeHours * 3_600_000;
  const cutoffIso = new Date(Date.now() - safeMinAgeMs).toISOString();
  const db = getDb();

  const terminalRows = db
    .prepare(`
      SELECT job_id, status, result_state, finished_at, updated_at, artifacts_expired_at
      FROM jobs
      WHERE status IN ('succeeded', 'failed', 'timed_out', 'cancelled', 'interrupted')
      ORDER BY COALESCE(finished_at, updated_at, created_at) DESC
    `)
    .all();

  const candidates = [];
  for (let i = safeKeep; i < terminalRows.length; i++) {
    const r = terminalRows[i];
    if (r.artifacts_expired_at) continue;
    const finishedTs = r.finished_at || r.updated_at || "";
    if (safeMinAgeMs > 0 && finishedTs > cutoffIso && r.result_state !== "expiring") continue;
    candidates.push(r);
  }

  if (dryRun) {
    return {
      dryRun: true,
      keepRecent: safeKeep,
      minAgeHours,
      eligibleCount: candidates.length,
      eligibleJobIds: candidates.map((c) => c.job_id),
      failedCount: 0,
      errors: [],
    };
  }

  const nowIso = new Date().toISOString();
  const gcNowMs = Date.now();
  // Phase 1: Atomically mark candidates `expiring` ONLY when no live Outbox claim holds the job (P1-07)!
  const markedCandidates = [];
  if (candidates.length > 0) {
    runInTransaction((txDb) => {
      const readClaim = txDb.prepare(
        `SELECT terminal_event_claim_token FROM jobs WHERE job_id = ?`
      );
      const markExpiringNull = txDb.prepare(`
        UPDATE jobs
        SET result_state = CASE WHEN result_state = 'committed' THEN 'expiring' ELSE result_state END,
            updated_at = ?
        WHERE job_id = ?
          AND status IN ('succeeded', 'failed', 'timed_out', 'cancelled', 'interrupted')
          AND artifacts_expired_at IS NULL
          AND terminal_event_claim_token IS NULL
      `);
      const markExpiringStale = txDb.prepare(`
        UPDATE jobs
        SET result_state = CASE WHEN result_state = 'committed' THEN 'expiring' ELSE result_state END,
            terminal_event_claim_token = NULL,
            updated_at = ?
        WHERE job_id = ?
          AND status IN ('succeeded', 'failed', 'timed_out', 'cancelled', 'interrupted')
          AND artifacts_expired_at IS NULL
          AND terminal_event_claim_token = ?
      `);
      for (const c of candidates) {
        const curClaim = readClaim.get(c.job_id)?.terminal_event_claim_token || null;
        if (!curClaim) {
          const r = markExpiringNull.run(nowIso, c.job_id);
          if (r.changes > 0) markedCandidates.push(c);
        } else if (isOutboxClaimReclaimable(curClaim, gcNowMs)) {
          const r = markExpiringStale.run(nowIso, c.job_id, curClaim);
          if (r.changes > 0) markedCandidates.push(c);
        }
        // Live Outbox claim active -> skip this candidate in this GC pass to prevent post-GC file resurrection!
      }
    });
  }

  // Phase 2: Physically delete ONLY canonical paths derived from validated job_id inside getJobsDir()
  const jobsBaseDir = fs.realpathSync.native(getJobsDir());
  const ci = process.platform === "win32";
  const normBase = ci ? jobsBaseDir.toLowerCase() : jobsBaseDir;

  let deletedFiles = 0;
  const fullyDeletedIds = [];
  const errors = [];

  for (const c of markedCandidates) {
    let jobHadError = false;
    let canonicalPaths;
    try {
      canonicalPaths = [getJobResultFilePath(c.job_id), getJobEventsFilePath(c.job_id)];
    } catch (err) {
      errors.push({ jobId: c.job_id, error: err?.message || String(err) });
      continue;
    }

    for (const filePath of canonicalPaths) {
      const resolved = path.resolve(filePath);
      const normFile = ci ? resolved.toLowerCase() : resolved;
      if (!normFile.startsWith(normBase + path.sep)) {
        jobHadError = true;
        errors.push({ jobId: c.job_id, filePath, error: "Path outside managed jobs directory" });
        continue;
      }
      try {
        unlinkFn(resolved);
        deletedFiles++;
      } catch (err) {
        if (err?.code === "ENOENT") {
          continue; // Already absent -> deletion satisfied
        }
        jobHadError = true;
        errors.push({ jobId: c.job_id, filePath: resolved, error: err?.message || String(err) });
      }
    }

    if (!jobHadError) {
      fullyDeletedIds.push(c.job_id);
    }
  }

  // Phase 3: Commit `artifacts_expired_at` & `'expired'` ONLY for jobs whose files are confirmed gone!
  const expiredAt = new Date().toISOString();
  const expiredJobIds = [];
  if (fullyDeletedIds.length > 0) {
    runInTransaction((txDb) => {
      const finalizeStmt = txDb.prepare(`
        UPDATE jobs
        SET artifacts_expired_at = ?,
            result_state = CASE WHEN result_state IN ('committed', 'expiring') THEN 'expired' ELSE result_state END,
            updated_at = ?
        WHERE job_id = ?
          AND status IN ('succeeded', 'failed', 'timed_out', 'cancelled', 'interrupted')
          AND artifacts_expired_at IS NULL
      `);
      for (const jid of fullyDeletedIds) {
        const res = finalizeStmt.run(expiredAt, expiredAt, jid);
        if (res.changes > 0) expiredJobIds.push(jid);
      }
    });
  }

  return {
    dryRun: false,
    keepRecent: safeKeep,
    minAgeHours,
    expiredCount: expiredJobIds.length,
    deletedFiles,
    expiredJobIds,
    failedCount: errors.length,
    errors,
  };
}
