import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  getJobsDir,
  getPayloadsDir,
  redactSecrets,
  parsePositiveIntEnv,
} from "./paths.mjs";
import { getDb, runInTransaction } from "./db.mjs";
import { getCallerInfo, assertConfigHealthyForExecution } from "../core/execution.mjs";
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
    return parsePositiveIntEnv("AGENT_BRIDGE_MAX_CONCURRENT_JOBS", 4, { min: 1, max: 32 });
  }
  const cfg = loadBridgeConfig();
  const n = Number(cfg.policy?.maxConcurrentJobs);
  if (Number.isInteger(n) && n >= 1 && n <= 32) return n;
  return 4;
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
  return {
    target,
    cwd: params?.cwd ? String(params.cwd) : null,
    sandbox: params?.sandbox || params?.permission_mode || "read-only",
    model: params?.model ? String(params.model) : null,
    reasoning_effort: params?.reasoning_effort ? String(params.reasoning_effort) : null,
    effort: params?.effort ? String(params.effort) : null,
    capabilities: Array.isArray(params?.capabilities) ? params.capabilities.map(String) : null,
    worktree: Boolean(params?.worktree),
    session_id: params?.session_id ? String(params.session_id) : null,
    timeout_sec: params?.timeout_sec ? Number(params.timeout_sec) : 600,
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
  { workerAlive, childAlive, workerLivenessState, childLivenessState, livenessUncertain } = {}
) {
  let meta = {};
  let paramsSummary = {};
  try {
    meta = JSON.parse(row.meta_json || "{}");
  } catch {}
  try {
    paramsSummary = JSON.parse(row.params_summary_json || "{}");
  } catch {}

  const elapsedMs =
    row.duration_ms !== null && row.duration_ms !== undefined
      ? Number(row.duration_ms)
      : Date.now() - (Date.parse(row.started_at || row.created_at || "") || Date.now());

  return {
    jobId: row.job_id,
    revision: row.revision,
    cancelEpoch: Number(row.cancel_epoch || 0),
    target: row.target,
    status: row.status,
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
    resultState: row.result_state || "none",
    resultDigest: row.result_digest || null,
    totalChars: Number(row.total_chars || 0),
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
  const payloadFile = getJobPayloadFilePath(jobId);
  const now = new Date().toISOString();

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
          created_at, updated_at
        ) VALUES (?, 1, 0, ?, 'queued', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'none', 0, '{}', ?, ?)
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
    throw err;
  }

  if (txResult.deduplicated) {
    return {
      deduplicated: true,
      jobId: txResult.row.job_id,
      status: txResult.row.status,
      target: txResult.row.target,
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
      target,
      workerPid: worker.pid || null,
      createdAt: now,
      hint: "Poll with `job_status(job_id)` and read full/paginated output via `job_result(job_id)` once finished.",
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

export async function getJobResult(jobId, { offset = 0, limit = 16000 } = {}) {
  validateJobId(jobId);
  const statusView = await getJobStatus(jobId);
  const safeOffset = Math.max(0, Math.floor(Number(offset) || 0));
  const safeLimit = Math.max(100, Math.min(48_000, Math.floor(Number(limit) || 16_000)));
  const resultFile = getJobResultFilePath(jobId);

  // Invariant I6: NEVER serve uncommitted result files!
  const resultCommitted = statusView.resultState === "committed";
  let fullText = "";
  let digestMismatch = false;
  if (resultCommitted && fs.existsSync(resultFile)) {
    fullText = fs.readFileSync(resultFile, "utf8");
    if (statusView.resultDigest) {
      const actualDigest = crypto.createHash("sha256").update(fullText, "utf8").digest("hex");
      if (actualDigest !== statusView.resultDigest) {
        digestMismatch = true;
      }
    }
  }

  const totalChars = fullText.length;
  const slice = fullText.slice(safeOffset, safeOffset + safeLimit);
  const nextOffset = safeOffset + slice.length;
  const hasMore = nextOffset < totalChars;

  return {
    jobId: statusView.jobId,
    target: statusView.target,
    status: statusView.status,
    resultState: statusView.resultState,
    resultCommitted,
    ...(digestMismatch ? { digestMismatch: true } : {}),
    meta: statusView.meta,
    notifyStatus: statusView.notifyStatus,
    boardItemId: statusView.boardItemId,
    error: statusView.error,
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

export async function listJobs({ status, target, limit = 20 } = {}) {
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
    const { row: reconciled, livenessMeta } = await reconcileStaleActiveJob(r);
    results.push(rowToJobView(reconciled, livenessMeta));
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
