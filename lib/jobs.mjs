import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  getJobsDir,
  getPayloadsDir,
  getWorktreesDir,
  redactSecrets,
  parsePositiveIntEnv,
} from "./paths.mjs";
import { getDb, runInTransaction } from "./db.mjs";
import {
  getCallerInfo,
  assertConfigHealthyForExecution,
  computeDeadline,
  truncateIfNeeded,
  runGitAsync,
  MAX_SYNC_TIMEOUT_SEC,
} from "../core/execution.mjs";
import { loadBridgeConfig } from "../core/config.mjs";
import { getDefaultRegistry } from "../adapters/index.mjs";
import {
  PROCESS_LIVENESS,
  isPidAlive,
  verifyProcessLiveness,
  safeKillVerifiedProcessTree,
} from "./proc.mjs";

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

// Explicit legal transition graph (REL-01 / Invariant I1: terminal states NEVER revert to active!)
export const ALLOWED_JOB_TRANSITIONS = Object.freeze({
  queued: new Set(["running", "cancelling", "failed", "interrupted"]),
  running: new Set(["succeeded", "failed", "timed_out", "cancelling", "interrupted"]),
  cancelling: new Set(["cancelled", "cancel_failed", "cancelling"]),
  cancel_failed: new Set(["cancelling", "cancelled"]),
  succeeded: new Set([]),
  failed: new Set([]),
  timed_out: new Set([]),
  cancelled: new Set([]),
  interrupted: new Set([]),
});

function getMaxConcurrentJobs() {
  if (process.env.AGENT_BRIDGE_MAX_CONCURRENT_JOBS !== undefined) {
    return parsePositiveIntEnv("AGENT_BRIDGE_MAX_CONCURRENT_JOBS", 8, { min: 1, max: 32 });
  }
  const cfg = loadBridgeConfig();
  const n = Number(cfg.policy?.maxConcurrentJobs);
  if (Number.isInteger(n) && n >= 1 && n <= 32) return n;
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
  if (!jobId || !/^job-[0-9]{8}-[0-9a-f]{10,16}$/.test(String(jobId))) {
    throw new Error(`Invalid job_id format: "${jobId}".`);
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

function computeFingerprint(target, params, notifyBoard = false, notifyTo = "antigravity") {
  return crypto
    .createHash("sha256")
    .update(
      canonicalStringify({
        target,
        params,
        notify_board: Boolean(notifyBoard),
        notify_to: Boolean(notifyBoard) ? String(notifyTo || "antigravity") : null,
      })
    )
    .digest("hex");
}

function buildRedactedParamsSummary(target, params) {
  const { clampedTimeoutSec } = computeDeadline(params?.timeout_sec, true);
  return {
    target,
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
    ephemeral: Boolean(params?.ephemeral),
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
  } = {}
) {
  let meta = {};
  let paramsSummary = {};
  let progress = {};
  try {
    meta = JSON.parse(row.meta_json || "{}");
  } catch {}
  try {
    paramsSummary = JSON.parse(row.params_summary_json || "{}");
  } catch {}
  try {
    progress = JSON.parse(row.progress_json || "{}");
  } catch {}

  if (compact && meta && typeof meta === "object") {
    const { structuredOutput: _s, deniedActions: _d, ...lightMeta } = meta;
    meta = lightMeta;
  }

  const elapsedMs =
    row.duration_ms !== null && row.duration_ms !== undefined
      ? Number(row.duration_ms)
      : Date.now() - (Date.parse(row.started_at || row.created_at || "") || Date.now());

  const sessionId = meta.sessionId || progress.sessionId || paramsSummary.session_id || null;
  const resumable =
    paramsSummary.ephemeral === true || row.target === "codex_review"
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

  return {
    jobId: row.job_id,
    revision: row.revision,
    cancelEpoch: Number(row.cancel_epoch || 0),
    target: row.target,
    status: row.status,
    origin: row.origin || "async",
    caller: row.caller,
    configRevision: row.config_revision || null,
    workerPid: row.worker_pid,
    workerAlive: workerAlive ?? isPidAlive(row.worker_pid),
    ...(workerLivenessState ? { workerLivenessState } : {}),
    childPid: row.child_pid,
    childAlive: childAlive ?? isPidAlive(row.child_pid),
    ...(childLivenessState ? { childLivenessState } : {}),
    ...(livenessUncertain ? { livenessUncertain: true } : {}),
    createdAt: row.created_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    updatedAt: row.updated_at,
    elapsedMs,
    sessionId,
    sessionKey: row.session_key || null,
    resumable,
    resumeTarget,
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
    error: row.error ? redactSecrets(String(row.error)) : null,
  };
}

export async function reconcileStaleActiveJob(row, livenessOpts = {}) {
  if (!row || !ACTIVE_CONCURRENCY_STATUSES.has(row.status)) {
    return { row, livenessMeta: {} };
  }
  const ageMs = Date.now() - (Date.parse(row.created_at || "") || 0);
  if (ageMs <= STALE_RECONCILE_GRACE_MS && !livenessOpts.ignoreGracePeriod) {
    return { row, livenessMeta: {} };
  }

  const workerCheck = await verifyProcessLiveness(
    row.worker_pid,
    row.worker_identity,
    livenessOpts
  );
  const childCheck = await verifyProcessLiveness(
    row.child_pid,
    row.child_identity,
    livenessOpts
  );

  const workerConfirmedGone =
    workerCheck.state === PROCESS_LIVENESS.EXITED_VERIFIED ||
    workerCheck.state === PROCESS_LIVENESS.IDENTITY_MISMATCH;
  const childConfirmedGone =
    childCheck.state === PROCESS_LIVENESS.EXITED_VERIFIED ||
    childCheck.state === PROCESS_LIVENESS.IDENTITY_MISMATCH;

  const livenessUncertain =
    workerCheck.state === PROCESS_LIVENESS.UNKNOWN ||
    childCheck.state === PROCESS_LIVENESS.UNKNOWN;

  const livenessMeta = {
    workerAlive: workerCheck.alive,
    childAlive: childCheck.alive,
    workerLivenessState: workerCheck.state,
    childLivenessState: childCheck.state,
    livenessUncertain,
  };

  if (workerConfirmedGone && childConfirmedGone) {
    const now = new Date().toISOString();
    const isCancelling = row.status === "cancelling" || row.status === "cancel_failed";
    const targetStatus = isCancelling ? "cancelled" : "interrupted";
    const errMsg = isCancelling
      ? "Cancelled (processes confirmed exited)."
      : "Worker process exited unexpectedly before finalizing job.";

    const transitioned = runInTransaction((db) =>
      transitionJobStatus(db, {
        jobId: row.job_id,
        fromStatuses: [row.status],
        toStatus: targetStatus,
        expectedRevision: row.revision,
        setClauses: [
          `finished_at = COALESCE(finished_at, ?)`,
          `updated_at = ?`,
          `error = COALESCE(error, ?)`,
          `notify_status = CASE WHEN notify_status = 'pending' THEN 'failed' ELSE notify_status END`,
        ],
        setBinds: [now, now, errMsg],
      })
    );
    if (transitioned.changed) {
      try {
        const p = getJobPayloadFilePath(row.job_id);
        if (fs.existsSync(p)) fs.unlinkSync(p);
      } catch {}
    }
    const latest = getDb().prepare(`SELECT * FROM jobs WHERE job_id = ?`).get(row.job_id);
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
  let reconciledCount = 0;
  for (const r of activeRows) {
    const before = r.status;
    const { row: after } = await reconcileStaleActiveJob(r, livenessOpts);
    if (after && after.status !== before) reconciledCount++;
  }
  return { checked: activeRows.length, reconciledCount };
}

export async function submitJob({
  target,
  params = {},
  idempotency_key,
  notify_board = false,
  notify_to = "antigravity",
  origin = "async",
}) {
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
  const cleanKey =
    idempotency_key && typeof idempotency_key === "string" && idempotency_key.trim()
      ? idempotency_key.trim().slice(0, 128)
      : null;
  const fingerprint = computeFingerprint(target, params, notify_board, notify_to);
  const paramsSummary = buildRedactedParamsSummary(target, params);
  const maxConcurrent = getMaxConcurrentJobs();

  const preActive = getDb()
    .prepare(
      `SELECT COUNT(*) AS cnt FROM jobs WHERE status IN ('queued', 'running', 'cancelling', 'cancel_failed')`
    )
    .get();
  if (Number(preActive?.cnt || 0) >= maxConcurrent) {
    await reconcileAllStaleActiveJobs();
  }

  const jobId = generateJobId();
  const resultFile = getJobResultFilePath(jobId);
  const eventsFile = getJobEventsFilePath(jobId);
  const payloadFile = getJobPayloadFilePath(jobId);
  const now = new Date().toISOString();
  const safeOrigin = ["sync", "async", "resume"].includes(String(origin)) ? String(origin) : "async";
  const adapterId = registry.getToolEntry(target)?.adapter?.id || target;
  const cleanSessionId =
    params?.session_id !== undefined && params?.session_id !== null
      ? String(params.session_id).trim()
      : "";
  const sessionKey = cleanSessionId ? `${adapterId}:${cleanSessionId}` : null;

  let payloadWritten = false;
  let txResult;
  try {
    txResult = runInTransaction((db) => {
      if (cleanKey) {
        const existing = db
          .prepare(`
            SELECT * FROM jobs
            WHERE caller = ? AND target = ? AND idempotency_key = ?
              AND status IN ('queued', 'running', 'cancelling', 'cancel_failed', 'succeeded')
            ORDER BY created_at DESC LIMIT 1
          `)
          .get(caller, target, cleanKey);

        if (existing) {
          if (existing.request_fingerprint && existing.request_fingerprint !== fingerprint) {
            throw new Error(
              `Idempotency key conflict for "${cleanKey}": parameters or notification options differ from existing job ${existing.job_id}. Use a new idempotency_key.`
            );
          }
          return { deduplicated: true, row: existing };
        }
      }

      // P1-REM-01 / I11: Atomically enforce single active job per (adapterId, canonicalSessionId)
      // inside BEGIN IMMEDIATE + partial unique index idx_jobs_active_session!
      if (sessionKey) {
        const activeSess = db
          .prepare(`
            SELECT job_id, status FROM jobs
            WHERE session_key = ?
              AND status IN ('queued', 'running', 'cancelling', 'cancel_failed')
            LIMIT 1
          `)
          .get(sessionKey);
        if (activeSess) {
          throw new Error(
            `SESSION_ALREADY_ACTIVE: Session "${cleanSessionId}" (${adapterId}) is already in use by active job "${activeSess.job_id}" (status="${activeSess.status}"). Wait for it to finish or cancel it first.`
          );
        }
      }

      const activeRow = db
        .prepare(
          `SELECT COUNT(*) AS cnt FROM jobs WHERE status IN ('queued', 'running', 'cancelling', 'cancel_failed')`
        )
        .get();
      if (Number(activeRow?.cnt || 0) >= maxConcurrent) {
        throw new Error(
          `Concurrent job limit reached (${activeRow.cnt}/${maxConcurrent}). Wait for active jobs to finish or cancel unused ones via job_list / job_cancel.`
        );
      }

      fs.writeFileSync(
        payloadFile,
        JSON.stringify({ jobId, target, params, configRevision }, null, 2),
        "utf8"
      );
      payloadWritten = true;

      db.prepare(`
        INSERT INTO jobs (
          job_id, revision, cancel_epoch, target, status, caller, depth,
          idempotency_key, request_fingerprint, params_summary_json, config_revision,
          notify_board, notify_to, notify_status,
          result_file, result_state, total_chars, meta_json,
          progress_json, event_count, events_file, origin, session_key,
          created_at, updated_at
        ) VALUES (?, 1, 0, ?, 'queued', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'none', 0, '{}', '{}', 0, ?, ?, ?, ?, ?)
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
        now,
        now
      );

      const row = db.prepare(`SELECT * FROM jobs WHERE job_id = ?`).get(jobId);
      return { deduplicated: false, row };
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

  if (txResult.deduplicated) {
    return {
      deduplicated: true,
      jobId: txResult.row.job_id,
      status: txResult.row.status,
      target: txResult.row.target,
      ...(txResult.row.result_state === "expired" ? { artifactsExpired: true } : {}),
      createdAt: txResult.row.created_at,
      updatedAt: txResult.row.updated_at,
    };
  }

  const markSpawnFailed = (errMsg) => {
    try {
      const failAt = new Date().toISOString();
      runInTransaction((db) => {
        transitionJobStatus(db, {
          jobId,
          fromStatuses: ["queued"],
          toStatus: "failed",
          setClauses: [
            `finished_at = ?`,
            `updated_at = ?`,
            `error = ?`,
            `notify_status = CASE WHEN notify_board = 1 THEN 'failed' ELSE 'none' END`,
          ],
          setBinds: [failAt, failAt, errMsg],
        });
      });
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
      jobId,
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
  const { row: reconciled, livenessMeta } = await reconcileStaleActiveJob(row, livenessOpts);
  return rowToJobView(reconciled, livenessMeta);
}

/**
 * Unified SHA-256 verified result reader (P1-04 / P1-REM-04 / Invariant I6).
 * Direct read avoids existsSync TOCTOU; explicitly flags expired, missing, tampered, or legacy_unverified.
 */
export function readVerifiedJobResultFile(statusView) {
  if (statusView.resultState === "expired") {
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
  let fullText;
  try {
    fullText = fs.readFileSync(resultFile, "utf8");
  } catch (err) {
    if (err?.code === "ENOENT") {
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
      content: fullText,
      missing: false,
      digestMismatch: false,
      legacyUnverified: true,
    };
  }
  const actualDigest = crypto.createHash("sha256").update(fullText, "utf8").digest("hex");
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
    content: fullText,
    missing: false,
    digestMismatch: false,
    legacyUnverified: false,
  };
}

export async function getJobResult(jobId, { offset = 0, limit = 16000 } = {}) {
  validateJobId(jobId);
  const statusView = await getJobStatus(jobId);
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

  const registry = await getDefaultRegistry();
  const killableNames = registry.getKillableProcessNames();
  const cancelEpoch = Number(transition.row.cancel_epoch);

  let snap = transition.row;
  let childKill = { status: "no_pid", exited: true };
  let workerKill = { status: "no_pid", exited: true };
  let committed = false;

  // Step 2 & 3 (FIX-05): Up to 2 passes — if child_pid or revision changed mid-kill, re-kill before committing `cancelled`!
  for (let pass = 0; pass < 2; pass++) {
    childKill = await safeKillVerifiedProcessTree(snap.child_pid, snap.child_identity, {
      allowMissingIdentityForNames: killableNames,
      ...killOpts,
    });
    workerKill = await safeKillVerifiedProcessTree(snap.worker_pid, snap.worker_identity, {
      allowMissingIdentityForNames: ["node"],
      ...killOpts,
    });

    const allConfirmedStopped = childKill.exited && workerKill.exited;
    const finalStatus = allConfirmedStopped ? "cancelled" : "cancel_failed";
    const finalAt = new Date().toISOString();
    const detailErr = allConfirmedStopped
      ? "Cancelled by caller via job_cancel."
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

      const res = transitionJobStatus(db, {
        jobId,
        fromStatuses: ["cancelling"],
        toStatus: finalStatus,
        expectedRevision: allConfirmedStopped ? snap.revision : null,
        expectedCancelEpoch: cancelEpoch,
        setClauses: [
          `finished_at = CASE WHEN ? = 'cancelled' THEN ? ELSE finished_at END`,
          `updated_at = ?`,
          `error = ?`,
          `notify_status = CASE WHEN ? = 'cancelled' AND notify_status = 'pending' THEN 'failed' ELSE notify_status END`,
        ],
        setBinds: [finalStatus, finalAt, finalAt, detailErr, finalStatus],
      });
      return { done: res.changed, retryRow: db.prepare(`SELECT * FROM jobs WHERE job_id = ?`).get(jobId) };
    });

    if (commitRes.done) {
      committed = true;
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

export async function listJobs({ status, target, limit = 20, compact = false } = {}) {
  const db = getDb();
  const where = [];
  const binds = [];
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

  const results = [];
  for (const r of rows) {
    // P0-NEW-01 / I8: Display list polls may use short read cache; cancel/kill NEVER uses cache.
    const { row: reconciled, livenessMeta } = await reconcileStaleActiveJob(r, {
      useCache: Boolean(compact),
    });
    results.push(rowToJobView(reconciled, { ...livenessMeta, compact }));
  }
  return results;
}

export function getJobsSummary() {
  const db = getDb();
  const rows = db.prepare(`SELECT status, COUNT(*) AS cnt FROM jobs GROUP BY status`).all();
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
  return {
    storage: "sqlite-wal",
    maxConcurrent: getMaxConcurrentJobs(),
    total,
    counts,
  };
}

export async function getJobEvents(jobId, { after_seq = 0, limit = 100 } = {}) {
  validateJobId(jobId);
  const statusView = await getJobStatus(jobId);
  const safeAfter = Math.max(0, Math.floor(Number(after_seq) || 0));
  const safeLimit = Math.max(1, Math.min(500, Math.floor(Number(limit) || 100)));
  const eventsFile = statusView.eventsFile || getJobEventsFilePath(jobId);

  const matched = [];
  let totalEvents = 0;
  let hasMore = false;

  if (fs.existsSync(eventsFile)) {
    const raw = fs.readFileSync(eventsFile, "utf8");
    const lines = raw.split(/\r?\n/);
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let parsed;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        continue;
      }
      totalEvents++;
      const seq = Number(parsed.seq || totalEvents);
      if (seq <= safeAfter) continue;
      if (matched.length < safeLimit) {
        matched.push(parsed);
      } else {
        hasMore = true;
      }
    }
  }

  const persistedEventCount = totalEvents;
  const droppedEventCount = Number(statusView.progress?.droppedEventCount || 0);
  const overflowed = Boolean(statusView.progress?.overflowed);
  const nextSeq = matched.length > 0 ? Number(matched[matched.length - 1].seq || safeAfter) : safeAfter;

  return {
    jobId: statusView.jobId,
    target: statusView.target,
    status: statusView.status,
    origin: statusView.origin,
    elapsedMs: statusView.elapsedMs,
    sessionId: statusView.sessionId,
    resumable: statusView.resumable,
    progress: statusView.progress,
    totalEvents: Math.max(persistedEventCount, statusView.eventCount),
    persistedEventCount,
    droppedEventCount,
    overflowed,
    afterSeq: safeAfter,
    nextSeq,
    hasMore,
    events: matched,
  };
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

export async function getJobWorktreeDiff(jobId) {
  validateJobId(jobId);
  const statusView = await getJobStatus(jobId);
  let wt = statusView.meta?.worktree;
  if (!wt || !wt.path) {
    // Fallback to worktrees table if worker crashed before finalizing meta_json
    const wtRow = getDb()
      .prepare(`SELECT * FROM worktrees WHERE owner_job_id = ? ORDER BY created_at DESC LIMIT 1`)
      .get(jobId);
    if (wtRow) {
      wt = {
        path: wtRow.path,
        branch: wtRow.branch,
        repoRoot: wtRow.repo_root,
        baseCommit: wtRow.base_commit,
        cleaned: wtRow.status === "cleaned",
      };
    }
  }
  if (!wt || !wt.path || wt.cleaned) {
    return {
      jobId,
      available: false,
      reason: wt?.cleaned ? "worktree_cleaned" : "no_worktree",
      worktree: wt || null,
    };
  }
  let realWt;
  let realBase;
  try {
    realWt = fs.realpathSync.native(path.resolve(wt.path));
    realBase = fs.realpathSync.native(getWorktreesDir());
  } catch {
    return { jobId, available: false, reason: "worktree_missing", worktree: wt };
  }
  const ci = process.platform === "win32";
  const normWt = ci ? realWt.toLowerCase() : realWt;
  const normBase = ci ? realBase.toLowerCase() : realBase;
  if (!normWt.startsWith(normBase + path.sep)) {
    return { jobId, available: false, reason: "worktree_outside_managed_dir" };
  }

  // P2-R07: Support both 40-char SHA-1 and 64-char SHA-256 Git commit hashes
  const diffBase =
    wt.baseCommit && /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i.test(String(wt.baseCommit))
      ? String(wt.baseCommit)
      : "HEAD";

  const [statusRes, nameStatusRes, statRes, diffRes] = await Promise.all([
    runGitAsync(["status", "--porcelain=v1", "-z"], realWt),
    runGitAsync(["diff", "--name-status", "-z", diffBase], realWt),
    runGitAsync(["diff", diffBase, "--stat"], realWt),
    runGitAsync(["diff", diffBase], realWt),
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
      branch: wt.branch || null,
      path: realWt,
      baseCommit: wt.baseCommit || null,
      errors: gitErrors,
    };
  }

  // P2-R05 / P2-R06: Merge committed diff files + working-tree/untracked files without duplicates
  const byRel = new Map();
  for (const f of parseNameStatusZ(nameStatusRes.stdout, realWt)) {
    byRel.set(f.relPath, { ...f, source: "diff" });
  }
  for (const f of parsePorcelainZ(statusRes.stdout, realWt)) {
    const isUntracked = f.code === "??";
    byRel.set(f.relPath, {
      ...f,
      untracked: isUntracked,
      source: isUntracked ? "untracked" : "working-tree",
    });
  }
  const allFiles = [...byRel.values()];
  const filesTruncated = allFiles.length > 100 || Boolean(statusRes.stdoutOverflow || nameStatusRes.stdoutOverflow);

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
    files: allFiles.slice(0, 100),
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
  { signal = null, onProgress = null, idempotencyKey = null } = {}
) {
  const workerParams = { ...(args && typeof args === "object" ? args : {}) };
  const requestedWaitSec =
    typeof workerParams.wait_sec === "number" ? workerParams.wait_sec : null;
  delete workerParams.wait_sec;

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
    idempotency_key: idempotencyKey || undefined,
    origin: "sync",
  });

  const waited = await waitForJob(submitted.jobId, {
    waitMs: waitSec * 1000,
    signal,
    onProgress,
  });

  if (!waited.completed) {
    const jv = waited.jobView;
    return {
      ok: true,
      promoted: true,
      ...(waited.detached ? { detached: true } : {}),
      jobId: jv.jobId,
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
  // If adapter threw before producing a structured result (e.g. validation / policy error), rethrow!
  if (jv.resultState === "none" && jv.status === "failed") {
    throw new Error(jv.error || `Tool ${target} failed.`);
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
    ok,
    cancelled,
    timedOut,
    ...(meta.executionStatus !== undefined ? { executionStatus: jv.status } : {}),
    jobId: jv.jobId,
    eventsFile: jv.eventsFile,
    eventCount: jv.eventCount,
    resumable,
    ...(sessionId ? { sessionId } : {}),
    truncated: clipped.truncated,
    totalChars: clipped.totalChars,
    [responseField]: clipped.text,
  };

  if (timedOut && resumable && sessionId) {
    reconstructed.resumeHint = `Task timed out before finishing, but session_id="${sessionId}" was captured. Re-invoke ${resumeTarget} with session_id="${sessionId}" (or click Resume in Agent Bridge Monitor) to continue without losing progress.`;
  }

  return reconstructed;
}

export async function resumeJobSession(jobId, { prompt, timeout_sec } = {}) {
  validateJobId(jobId);
  const jv = await getJobStatus(jobId);
  // P1-02: Refuse resuming a job that is still active!
  if (!TERMINAL_JOB_STATUSES.has(jv.status)) {
    throw new Error(
      `SESSION_ALREADY_ACTIVE: Job "${jobId}" is still active (status="${jv.status}"). Wait for it to finish or cancel it before resuming its session.`
    );
  }
  const sessionId = jv.sessionId ? String(jv.sessionId).trim() : "";
  if (!sessionId) {
    throw new Error(
      `SESSION_NOT_RESUMABLE: Job "${jobId}" (${jv.target}) has no captured session_id and cannot be resumed.`
    );
  }
  // P2-02: Refuse resuming ephemeral / non-resumable sessions
  if (jv.resumable === false) {
    throw new Error(
      `SESSION_NOT_RESUMABLE: Job "${jobId}" (${jv.target}) ran as a non-resumable/ephemeral session and cannot be resumed.`
    );
  }

  const registry = await getDefaultRegistry();
  let resumeTarget = jv.resumeTarget || jv.target;
  if (resumeTarget === "codex_review") resumeTarget = "codex_run";
  const entry = registry.getToolEntry(resumeTarget);
  if (!entry) {
    throw new Error(`Adapter tool "${resumeTarget}" is not registered.`);
  }
  if (!entry.adapter.capabilities?.sessionResume || !entry.tool.inputSchema?.properties?.session_id) {
    throw new Error(
      `SESSION_NOT_RESUMABLE: Adapter "${entry.adapter.id}" (${resumeTarget}) does not support session resume.`
    );
  }

  // P1-NEW-02 / I10: If original job used an isolated worktree, resolve it from meta OR SQLite worktrees table
  // and REFUSE to fall back to the main repository if the isolated worktree is missing or cleaned!
  let resolvedCwd = null;
  if (jv.paramsSummary?.worktree === true) {
    let wtPath = jv.meta?.worktree?.cleaned ? null : jv.meta?.worktree?.path || null;
    if (!wtPath) {
      const wtRow = getDb()
        .prepare(`SELECT path, status FROM worktrees WHERE owner_job_id = ? ORDER BY created_at DESC LIMIT 1`)
        .get(jobId);
      if (wtRow && wtRow.status !== "cleaned") {
        wtPath = wtRow.path;
      }
    }
    if (!wtPath || !fs.existsSync(wtPath)) {
      throw new Error(
        `WORKTREE_MISSING: Original job "${jobId}" ran with worktree=true, but its isolated worktree cannot be verified on disk. Refusing to resume in main repository.`
      );
    }
    const realWt = fs.realpathSync.native(path.resolve(wtPath));
    const realBase = fs.realpathSync.native(getWorktreesDir());
    const ci = process.platform === "win32";
    const normWt = ci ? realWt.toLowerCase() : realWt;
    const normBase = ci ? realBase.toLowerCase() : realBase;
    if (!normWt.startsWith(normBase + path.sep)) {
      throw new Error(
        `WORKTREE_MISSING: Resolved worktree "${realWt}" for job "${jobId}" is outside managed worktrees directory.`
      );
    }
    resolvedCwd = realWt;
  } else {
    const originalCwd = jv.meta?.cwd || jv.paramsSummary?.cwd;
    if (originalCwd && !fs.existsSync(originalCwd)) {
      throw new Error(
        `Original working directory "${originalCwd}" for job "${jobId}" no longer exists. Refusing silent fallback to Bridge cwd.`
      );
    }
    resolvedCwd = originalCwd || null;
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
  }
  const props = entry.tool.inputSchema?.properties || {};
  if (props.provider && jv.paramsSummary?.provider) nextParams.provider = jv.paramsSummary.provider;
  if (props.model && jv.paramsSummary?.model) nextParams.model = jv.paramsSummary.model;
  if (props.reasoning_effort && jv.paramsSummary?.reasoning_effort) {
    nextParams.reasoning_effort = jv.paramsSummary.reasoning_effort;
  }
  if (props.effort && jv.paramsSummary?.effort) nextParams.effort = jv.paramsSummary.effort;
  if (props.capabilities && Array.isArray(jv.paramsSummary?.capabilities) && jv.paramsSummary.capabilities.length > 0) {
    nextParams.capabilities = jv.paramsSummary.capabilities;
  }
  if (props.add_dirs && Array.isArray(jv.paramsSummary?.add_dirs) && jv.paramsSummary.add_dirs.length > 0) {
    nextParams.add_dirs = jv.paramsSummary.add_dirs;
  }
  if (props.max_turns && typeof jv.paramsSummary?.max_turns === "number") {
    nextParams.max_turns = jv.paramsSummary.max_turns;
  }
  const { clampedTimeoutSec } = computeDeadline(
    timeout_sec !== undefined ? timeout_sec : jv.paramsSummary?.timeout_sec,
    true
  );
  nextParams.timeout_sec = clampedTimeoutSec;

  // Atomic session occupancy check happens inside submitJob's BEGIN IMMEDIATE transaction (I11)!
  const sub = await submitJob({
    target: resumeTarget,
    params: nextParams,
    origin: "resume",
  });
  return {
    resumedFromJobId: jobId,
    sessionId,
    ...sub,
  };
}

/**
 * SQLite-driven safe GC for old terminal job artifacts (P1-NEW-01 / Invariant I9).
 * Permanently excludes active jobs (queued/running/cancelling/cancel_failed), honors both
 * keepRecent and minAgeHours, and atomically marks `result_state='expired'` BEFORE deleting files!
 */
export function gcOldJobArtifacts({
  keepRecent = 200,
  minAgeHours = 24,
  dryRun = false,
} = {}) {
  const safeKeep = Math.max(0, Math.floor(Number(keepRecent) || 0));
  const safeMinAgeMs = Math.max(0, Number(minAgeHours) || 0) * 3_600_000;
  const cutoffIso = new Date(Date.now() - safeMinAgeMs).toISOString();
  const db = getDb();

  const terminalRows = db
    .prepare(`
      SELECT job_id, status, result_state, result_file, events_file, finished_at, updated_at, artifacts_expired_at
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
    if (safeMinAgeMs > 0 && finishedTs > cutoffIso) continue;
    candidates.push(r);
  }

  if (dryRun) {
    return {
      dryRun: true,
      keepRecent: safeKeep,
      minAgeHours: Number(minAgeHours) || 0,
      eligibleCount: candidates.length,
      eligibleJobIds: candidates.map((c) => c.job_id),
    };
  }

  const expiredAt = new Date().toISOString();
  const expiredJobIds = [];
  if (candidates.length > 0) {
    runInTransaction((txDb) => {
      const stmt = txDb.prepare(`
        UPDATE jobs
        SET artifacts_expired_at = ?,
            result_state = CASE WHEN result_state = 'committed' THEN 'expired' ELSE result_state END,
            updated_at = ?
        WHERE job_id = ?
          AND status IN ('succeeded', 'failed', 'timed_out', 'cancelled', 'interrupted')
          AND artifacts_expired_at IS NULL
      `);
      for (const c of candidates) {
        const res = stmt.run(expiredAt, expiredAt, c.job_id);
        if (res.changes > 0) expiredJobIds.push(c.job_id);
      }
    });
  }

  let deletedFiles = 0;
  for (const c of candidates) {
    if (!expiredJobIds.includes(c.job_id)) continue;
    for (const filePath of [
      c.result_file || getJobResultFilePath(c.job_id),
      c.events_file || getJobEventsFilePath(c.job_id),
    ]) {
      if (!filePath) continue;
      try {
        if (fs.existsSync(filePath)) {
          fs.unlinkSync(filePath);
          deletedFiles++;
        }
      } catch {}
    }
  }

  return {
    dryRun: false,
    keepRecent: safeKeep,
    minAgeHours: Number(minAgeHours) || 0,
    expiredCount: expiredJobIds.length,
    deletedFiles,
    expiredJobIds,
  };
}
