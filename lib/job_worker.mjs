import fs from "node:fs";
import crypto from "node:crypto";
import { getDb, runInTransaction, closeAllDbs } from "./db.mjs";
import {
  getJobPayloadFilePath,
  getJobResultFilePath,
  getJobEventsFilePath,
  TERMINAL_JOB_STATUSES,
  transitionJobStatus,
  materializeTerminalEventIfNeeded,
} from "./jobs.mjs";
import { budgetTimeoutError } from "../core/execution.mjs";
import {
  loadBridgeConfig,
  isAdapterEnabledInConfig,
  normalizeComparablePath,
} from "../core/config.mjs";
import { BridgeError } from "./errors.mjs";
import { startJobBudgetTx } from "./job_budget.mjs";
import { classifyEventActivity } from "./monitor/activity.mjs";
import { getDefaultRegistry } from "../adapters/index.mjs";
import { insertBoardItemTx, updateBoardItemForJobTx } from "./board.mjs";
import { redactSecrets, redactDeep } from "./paths.mjs";
import { queryProcessIdentity, killProcessTreeRaw, isPidAlive } from "./proc.mjs";

const MAX_RESULT_FILE_CHARS = 8 * 1024 * 1024;
const MAX_EVENTS_FILE_BYTES = 4 * 1024 * 1024;
const PROGRESS_FLUSH_INTERVAL_MS = 650;

const jobId = process.argv[2];
if (!jobId) {
  process.exit(1);
}

const payloadFile = getJobPayloadFilePath(jobId);

function destroyPayload() {
  try {
    if (fs.existsSync(payloadFile)) fs.unlinkSync(payloadFile);
  } catch {}
}

function writeFileAtomic(filePath, content) {
  const tmp = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
  fs.writeFileSync(tmp, content, "utf8");
  fs.renameSync(tmp, filePath);
}

function createEventRecorder(jobId, eventsFile, { onSessionConflict = null } = {}) {
  let seq = 0;
  let persistedEventCount = 0;
  let droppedEventCount = 0;
  let bytesWritten = 0;
  let overflowed = false;
  let lastFlushAt = 0;
  let flushTimer = null;
  let dirty = false;

  const observedPaths = new Set();
  const progress = {
    sessionId: null,
    resumable: null,
    resumeTarget: null,
    model: null,
    usage: null,
    lastEventKind: null,
    lastEventTitle: null,
    lastEventStatus: null,
    lastEventAt: null,
    eventCount: 0,
    persistedEventCount: 0,
    droppedEventCount: 0,
    overflowed: false,
    stepCount: 0,
    recentSteps: [],
  };

  const flushToDb = (force = false) => {
    if (!dirty && !force) return;
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    try {
      const now = new Date().toISOString();
      // P2-A01: Guard non-final flushes with active status + worker PID ownership so late flushes
      // never clobber terminal progress, and keep dirty=true on write failure for retry!
      if (force) {
        getDb()
          .prepare(`
            UPDATE jobs
            SET progress_json = ?, event_count = ?, last_event_at = ?, updated_at = ?
            WHERE job_id = ? AND (worker_pid IS NULL OR worker_pid = ?)
          `)
          .run(JSON.stringify(progress), progress.eventCount, progress.lastEventAt, now, jobId, process.pid);
      } else {
        getDb()
          .prepare(`
            UPDATE jobs
            SET progress_json = ?, event_count = ?, last_event_at = ?, updated_at = ?
            WHERE job_id = ? AND status IN ('queued', 'running', 'cancelling') AND (worker_pid IS NULL OR worker_pid = ?)
          `)
          .run(JSON.stringify(progress), progress.eventCount, progress.lastEventAt, now, jobId, process.pid);
      }
      dirty = false;
      lastFlushAt = Date.now();
    } catch {
      dirty = true;
    }
  };

  const scheduleFlush = (urgent = false) => {
    dirty = true;
    const elapsed = Date.now() - lastFlushAt;
    if (urgent || elapsed >= PROGRESS_FLUSH_INTERVAL_MS) {
      flushToDb(false);
    } else if (!flushTimer) {
      flushTimer = setTimeout(() => {
        flushTimer = null;
        flushToDb(false);
      }, PROGRESS_FLUSH_INTERVAL_MS - elapsed);
    }
  };

  // P1-04 / P0-03 / I11: Persist `session_key` in SQLite FIRST before publishing in progress!
  // Check UNIQUE conflicts, `r.changes === 0` (job already bound to different session_key),
  // AND fail-closed on repeated DB errors instead of silently continuing unclaimed!
  const setSessionId = (sid, { resumable = true, resumeTarget = null, adapterId = null } = {}) => {
    const clean = sid ? String(sid).trim() : "";
    if (!clean) return;
    if (adapterId) {
      const sessionKey = `${adapterId}:${clean}`;
      let claimedOk = false;
      let lastErrMsg = null;
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const r = getDb()
            .prepare(
              `UPDATE jobs SET session_key = ? WHERE job_id = ? AND (session_key IS NULL OR session_key = ?)`
            )
            .run(sessionKey, jobId, sessionKey);
          if (r.changes === 0) {
            const cur = getDb().prepare(`SELECT session_key FROM jobs WHERE job_id = ?`).get(jobId);
            const conflictMsg = `SESSION_ALREADY_ACTIVE: Job "${jobId}" is already bound to session "${
              cur?.session_key || "unknown"
            }" and cannot switch to "${sessionKey}"; aborting worker.`;
            if (typeof onSessionConflict === "function") {
              onSessionConflict(conflictMsg);
            }
            return;
          }
          claimedOk = true;
          break;
        } catch (err) {
          const msg = err?.message || String(err);
          lastErrMsg = msg;
          if (/idx_jobs_active_session|UNIQUE constraint failed: jobs\.session_key/i.test(msg)) {
            const conflictMsg = `SESSION_ALREADY_ACTIVE: Discovered session "${clean}" (${adapterId}) is already owned by another active job; aborting worker.`;
            if (typeof onSessionConflict === "function") {
              onSessionConflict(conflictMsg);
            }
            return;
          }
        }
      }
      if (!claimedOk) {
        const failMsg = `SESSION_CLAIM_FAILED: Unable to register session_key "${sessionKey}" for job "${jobId}" after retries (${lastErrMsg || "unknown DB error"}); aborting worker.`;
        if (typeof onSessionConflict === "function") {
          onSessionConflict(failMsg);
        }
        return;
      }
    }

    let changed = false;
    if (!progress.sessionId) {
      progress.sessionId = clean;
      changed = true;
    }
    if (progress.resumable === null) {
      progress.resumable = Boolean(resumable);
      changed = true;
    }
    if (resumeTarget && !progress.resumeTarget) {
      progress.resumeTarget = String(resumeTarget);
      changed = true;
    }
    if (changed) scheduleFlush(true);
  };

  const OVERFLOW_MARKER_RESERVE_BYTES = 256;
  const TERMINAL_EVENT_RESERVE_BYTES = 512;
  const STREAM_SOFT_LIMIT_BYTES =
    MAX_EVENTS_FILE_BYTES - OVERFLOW_MARKER_RESERVE_BYTES - TERMINAL_EVENT_RESERVE_BYTES;

  const fitTerminalEventToReserve = (safeEvt) => {
    const serialize = (obj) => JSON.stringify(obj) + "\n";
    let candidate = { ...safeEvt };
    if (Buffer.byteLength(serialize(candidate), "utf8") <= TERMINAL_EVENT_RESERVE_BYTES) {
      return candidate;
    }
    if (candidate.text !== undefined) {
      candidate.text = String(candidate.text).slice(0, 140) + "…";
      if (Buffer.byteLength(serialize(candidate), "utf8") <= TERMINAL_EVENT_RESERVE_BYTES) {
        return candidate;
      }
      delete candidate.text;
    }
    if (candidate.data !== undefined) {
      delete candidate.data;
      if (Buffer.byteLength(serialize(candidate), "utf8") <= TERMINAL_EVENT_RESERVE_BYTES) {
        return candidate;
      }
    }
    candidate.title = String(candidate.title || "Finished").slice(0, 80);
    return candidate;
  };

  const appendEventLine = (safeEvt, { allowOverflowReserve = false } = {}) => {
    if (!eventsFile) return false;
    if (allowOverflowReserve) {
      try {
        const boundedEvt = fitTerminalEventToReserve(safeEvt);
        const line = JSON.stringify(boundedEvt) + "\n";
        if (bytesWritten + Buffer.byteLength(line, "utf8") <= MAX_EVENTS_FILE_BYTES) {
          fs.appendFileSync(eventsFile, line, "utf8");
          bytesWritten += Buffer.byteLength(line, "utf8");
          persistedEventCount++;
          return true;
        } else {
          droppedEventCount++;
          return false;
        }
      } catch {
        droppedEventCount++;
        return false;
      }
    }
    if (overflowed) {
      droppedEventCount++;
      return false;
    }
    try {
      const line = JSON.stringify(safeEvt) + "\n";
      const lineBytes = Buffer.byteLength(line, "utf8");
      if (bytesWritten + lineBytes <= STREAM_SOFT_LIMIT_BYTES) {
        fs.appendFileSync(eventsFile, line, "utf8");
        bytesWritten += lineBytes;
        persistedEventCount++;
        return true;
      } else {
        overflowed = true;
        const marker =
          JSON.stringify({
            seq,
            ts: safeEvt.ts,
            source: "bridge",
            kind: "status",
            title: "Event log size limit reached; further intermediate events omitted from file",
            data: { overflowed: true, maxBytes: MAX_EVENTS_FILE_BYTES },
          }) + "\n";
        try {
          fs.appendFileSync(eventsFile, marker, "utf8");
          bytesWritten += Buffer.byteLength(marker, "utf8");
          persistedEventCount++;
        } catch {}
        droppedEventCount++;
        return false;
      }
    } catch {
      droppedEventCount++;
      return false;
    }
  };

  const recordInternal = (evt, { isTerminal = false, presetSeq = null, presetTs = null } = {}) => {
    if (!evt || typeof evt !== "object") return false;
    const ts = presetTs || new Date().toISOString();
    seq = presetSeq !== null && Number.isInteger(presetSeq) && presetSeq > seq ? presetSeq : seq + 1;
    const safeEvt = redactDeep({
      seq,
      ts,
      source: evt.source || "bridge",
      kind: evt.kind || "status",
      title: evt.title || evt.kind || "event",
      ...(evt.status ? { status: evt.status } : {}),
      ...(evt.itemId ? { itemId: evt.itemId } : {}),
      ...(evt.text !== undefined ? { text: evt.text } : {}),
      ...(evt.data !== undefined ? { data: evt.data } : {}),
    });

    const isBaseline = safeEvt.source === "bridge" && safeEvt.kind === "worktree_baseline";
    if (isBaseline) progress.baseline = safeEvt.data;
    const urgent = seq === 1 || isTerminal || isBaseline;
    if (safeEvt.source !== "bridge" && safeEvt.kind === "status" && safeEvt.data?.model && !progress.model) {
      progress.model = String(safeEvt.data.model);
    }
    if (safeEvt.data?.truncated || /\u2026\[\+\d+ chars\]$/.test(safeEvt.text || "")) progress.truncated = true;
    if (safeEvt.kind === "file_change" && Array.isArray(safeEvt.data?.paths)) {
      for (const file of safeEvt.data.paths) {
        if (typeof file === "string" && file) observedPaths.add(file);
      }
      if (observedPaths.size) progress.changedFileCount = observedPaths.size;
    }
    if (safeEvt.kind === "usage" && safeEvt.data) {
      progress.usage = safeEvt.data;
    }

    progress.eventCount = seq;
    progress.lastEventKind = safeEvt.kind;
    progress.lastEventTitle = safeEvt.title;
    progress.lastEventStatus = safeEvt.status || null;
    progress.lastEventAt = ts;

    // v1.14 P0-09: Derive truthful business activity phase/label & separate lastBusinessEventAt
    const classified = classifyEventActivity(safeEvt);
    if (classified) {
      if (classified.activityPhase) progress.activityPhase = classified.activityPhase;
      if (classified.activityLabel) progress.activityLabel = classified.activityLabel;
      if (classified.activitySource) progress.activitySource = classified.activitySource;
      if (classified.isBusinessEvent) progress.lastBusinessEventAt = ts;
    }

    if (["reasoning", "tool_call", "tool_result", "command", "file_change"].includes(safeEvt.kind)) {
      progress.stepCount++;
      progress.recentSteps.push({
        seq,
        kind: safeEvt.kind,
        title: String(safeEvt.title || "").slice(0, 140),
        status: safeEvt.status || null,
        ts,
      });
      if (progress.recentSteps.length > 8) {
        progress.recentSteps.shift();
      }
    }

    const persisted = appendEventLine(safeEvt, { allowOverflowReserve: isTerminal });

    progress.persistedEventCount = persistedEventCount;
    progress.droppedEventCount = droppedEventCount;
    progress.overflowed = overflowed;
    scheduleFlush(urgent);
    return persisted;
  };

  return {
    record: (evt) => recordInternal(evt, { isTerminal: false }),
    // P1-06 / P0-07 / I12: Always persists post-COMMIT terminal event using reserved space even after 4 MiB overflow,
    // and marks `terminal_event_persisted = 1` in SQLite once confirmed written to JSONL!
    recordTerminal: (evt) => {
      const persisted = recordInternal(evt, {
        isTerminal: true,
        presetSeq: Number.isInteger(evt?.seq) ? evt.seq : null,
        presetTs: evt?.ts || null,
      });
      flushToDb(true);
      if (persisted) {
        try {
          getDb()
            .prepare(`UPDATE jobs SET terminal_event_persisted = 1 WHERE job_id = ?`)
            .run(jobId);
        } catch {}
      }
      return persisted;
    },
    setSessionId,
    setWorkerMetrics: ({ workerRssMB, workerCpuTimeMs, workerMetricsAt }) => {
      progress.workerRssMB = workerRssMB;
      progress.workerCpuTimeMs = workerCpuTimeMs;
      progress.workerMetricsAt = workerMetricsAt;
    },
    flush: () => flushToDb(true),
    markClean: () => {
      dirty = false;
      if (flushTimer) {
        clearTimeout(flushTimer);
        flushTimer = null;
      }
    },
    getProgress: () => ({ ...progress }),
    getEventCount: () => progress.eventCount,
    getSessionId: () => progress.sessionId,
    dispose: () => {
      if (flushTimer) {
        clearTimeout(flushTimer);
        flushTimer = null;
      }
      flushToDb(false);
    },
  };
}

/**
 * Unified failure finalizer (REL-03 / P0-05 / Invariant I2, I3, I8, I11):
 * - Guarantees NO terminal state ever leaves `notify_status = 'pending'`.
 * - NEVER commits `failed`/`cancelled` while a child process is still alive (holds `cancel_failed` instead!).
 */
function finalizeJobFailureTx(
  errMsg,
  targetName = "unknown",
  callerName = "agent-bridge",
  recorder = null,
  { observedChildPid = null, timedOut = false } = {}
) {
  const finishedAt = new Date().toISOString();
  const safeErr = redactSecrets(String(errMsg || "Unknown worker error"));
  const progressSnap = recorder ? recorder.getProgress() : null;
  let committedFinalStatus = null;
  let committedTerminalEvt = null;
  runInTransaction((db) => {
    const current = db
      .prepare(
        `SELECT status, target, caller, notify_board, notify_to, meta_json, child_pid, event_count, worktree_id, board_linked_item_id, board_on_failure FROM jobs WHERE job_id = ?`
      )
      .get(jobId);
    if (!current || !["queued", "running", "cancelling"].includes(current.status)) return;

    const trackedChildPid = Number(current.child_pid || observedChildPid || 0);
    const childStillAlive = trackedChildPid > 0 && isPidAlive(trackedChildPid);

    // P0-02: If external cancelJob() is arbitrating `cancelling` while child process is still alive,
    // DO NOT prematurely commit `cancelled` and release quota/session occupancy!
    if (current.status === "cancelling" && childStillAlive) {
      return;
    }

    // P0-05: Even on thrown exceptions (e.g. SESSION_LEASE_LOST / sessionConflictError) while status='running',
    // if child process is STILL alive, MUST enter `cancel_failed` instead of `failed` so active slot & session_key stay held!
    const finalStatus =
      current.status === "running" && childStillAlive
        ? "cancel_failed"
        : current.status === "cancelling"
          ? "cancelled"
          : timedOut && current.status === "running" ? "timed_out" : "failed";
    const isTerminalFinal = TERMINAL_JOB_STATUSES.has(finalStatus);
    const resolvedTarget = current.target || targetName;
    const resolvedCaller = current.caller || callerName;

    let existingMeta = {};
    try {
      existingMeta = JSON.parse(current.meta_json || "{}");
    } catch {}
    if (progressSnap?.sessionId && !existingMeta.sessionId) {
      existingMeta.sessionId = progressSnap.sessionId;
    }
    if (finalStatus === "cancel_failed") {
      existingMeta.executionStatus = "failed";
      existingMeta.terminationStatus = "unconfirmed";
      existingMeta.childExitConfirmed = false;
    }

    const effectiveError =
      finalStatus === "cancel_failed"
        ? `TERMINATION_UNCONFIRMED: Child process (pid=${trackedChildPid}) remained alive after failure (${safeErr}); holding active slot & session lock until verified stopped.`
        : safeErr;

    let notifyStatus =
      current.notify_board === 1 ? (isTerminalFinal ? "failed" : "pending") : "none";
    let boardItemId = null;

    if (current.notify_board === 1 && isTerminalFinal) {
      try {
        const posted = insertBoardItemTx(db, {
          title: `[Job ${finalStatus}] ${resolvedTarget} (${jobId})`,
          content: `**Job ID**: \`${jobId}\` (${resolvedTarget} -> **${finalStatus}**)\n\n**Error**: ${effectiveError}`,
          to: current.notify_to || "antigravity",
          kind: "report",
          workspace: existingMeta.worktree?.repoRoot || existingMeta.cwd || "",
          worktreePath: existingMeta.worktree?.path || null,
          linkedJobId: jobId,
          tags: ["async-job", resolvedTarget, finalStatus],
          senderOverride: resolvedCaller,
        });
        notifyStatus = "sent";
        boardItemId = posted.id;
      } catch {}
    }

    if (current.board_linked_item_id && isTerminalFinal) {
      try {
        const nextBoardStatus = current.board_on_failure === "mark_blocked" ? "blocked" : undefined;
        updateBoardItemForJobTx(db, {
          boardItemId: current.board_linked_item_id,
          jobId,
          desiredStatus: nextBoardStatus,
          comment: `[Job ${finalStatus}] \`${jobId}\` (${resolvedTarget}) failed: ${effectiveError}`,
          worktreePath: existingMeta.worktree?.path || undefined,
          authorOverride: resolvedCaller,
        });
        if (!boardItemId) boardItemId = current.board_linked_item_id;
        if (notifyStatus === "none") notifyStatus = "sent";
      } catch {}
    }

    const terminalSeq = Math.max(Number(progressSnap?.eventCount || 0), Number(current.event_count || 0)) + 1;
    const terminalEvt = isTerminalFinal
      ? redactDeep({
          seq: terminalSeq,
          ts: finishedAt,
          source: "bridge",
          kind: "error",
          title: `Finished (${finalStatus})`,
          status: finalStatus,
          text: effectiveError,
        })
      : null;

    const setClauses = [
      `updated_at = ?`,
      `error = ?`,
      `meta_json = ?`,
      `notify_status = ?`,
      `board_item_id = ?`,
    ];
    const setBinds = [
      finishedAt,
      effectiveError,
      JSON.stringify(existingMeta),
      notifyStatus,
      boardItemId,
    ];
    if (isTerminalFinal) {
      setClauses.push(`finished_at = ?`, `terminal_event_json = ?`, `terminal_event_persisted = 0`);
      setBinds.push(finishedAt, JSON.stringify(terminalEvt));
    }
    if (progressSnap) {
      setClauses.push(`progress_json = ?`, `event_count = ?`, `last_event_at = ?`);
      setBinds.push(
        JSON.stringify(progressSnap),
        progressSnap.eventCount || 0,
        progressSnap.lastEventAt || finishedAt
      );
    }

    const txRes = transitionJobStatus(db, {
      jobId,
      fromStatuses: [current.status],
      toStatus: finalStatus,
      setClauses,
      setBinds,
    });
    if (txRes.changed) {
      committedFinalStatus = finalStatus;
      committedTerminalEvt = terminalEvt;
      // Worktree convergence is now atomically handled inside `transitionJobStatus` (P1-N10).
    }
  });
  if (committedFinalStatus && committedTerminalEvt) {
    try {
      materializeTerminalEventIfNeeded(jobId);
    } catch {}
  } else if (committedFinalStatus === "cancel_failed" && recorder) {
    recorder.record({
      source: "bridge",
      kind: "error",
      title: "Termination unconfirmed (cancel_failed)",
      status: "cancel_failed",
      text: safeErr,
    });
  }
}

async function run() {
  const workerIdentity = await queryProcessIdentity(process.pid);

  // Atomically claim job ONLY if still `queued`
  const claimed = runInTransaction((db) => {
    const startedAt = new Date().toISOString();
    const res = transitionJobStatus(db, {
      jobId,
      fromStatuses: ["queued"],
      toStatus: "running",
      setClauses: [
        `worker_pid = ?`,
        `worker_identity = ?`,
        `started_at = ?`,
        `last_heartbeat_at = ?`,
        `updated_at = ?`,
      ],
      setBinds: [process.pid, workerIdentity, startedAt, startedAt, startedAt],
    });
    if (!res.changed) return null;
    const job = db.prepare("SELECT * FROM jobs WHERE job_id = ?").get(jobId);
    startJobBudgetTx(db, job, Date.parse(startedAt));
    return job;
  });

  if (!claimed) {
    destroyPayload();
    return;
  }

  // P1-06 / I12: Create recorder IMMEDIATELY after claim so even early payload load failures emit a terminal event!
  const eventsFile = claimed.events_file || getJobEventsFilePath(jobId);
  const abortController = new AbortController();
  let sessionConflictError = null;
  const recorder = createEventRecorder(jobId, eventsFile, {
    onSessionConflict: (msg) => {
      sessionConflictError = msg;
      abortController.abort(new Error(msg));
    },
  });

  let payload;
  try {
    if (!fs.existsSync(payloadFile)) {
      throw new Error("Job payload file missing (job may have been cancelled before claim).");
    }
    payload = JSON.parse(fs.readFileSync(payloadFile, "utf8"));
  } catch (err) {
    finalizeJobFailureTx(err.message, claimed.target, claimed.caller, recorder);
    recorder.dispose();
    closeAllDbs();
    return;
  } finally {
    destroyPayload();
  }

  const preCheck = getDb().prepare(`SELECT status FROM jobs WHERE job_id = ?`).get(jobId);
  if (!preCheck || preCheck.status !== "running") {
    recorder.dispose();
    closeAllDbs();
    return;
  }
  // Absolute worker-owned timer also covers lease waits, setup and HTTP.
  // A disconnect on the MCP side cannot disarm it.
  let deadlineMs = claimed.deadline_ms;
  let deadlineTimer;
  let deadlineExpired = false;
  function expireDeadline() {
    deadlineExpired = true;
    abortController.abort(budgetTimeoutError());
  }
  function armDeadline() {
    clearTimeout(deadlineTimer);
    if (deadlineMs === null) return;
    const remaining = deadlineMs - Date.now();
    if (remaining <= 0) expireDeadline();
    else deadlineTimer = setTimeout(expireDeadline, remaining);
  }
  armDeadline();
  const cancelPoll = setInterval(() => {
    try {
      const row = getDb().prepare("SELECT status, deadline_ms FROM jobs WHERE job_id = ?").get(jobId);
      if (row?.deadline_ms != null && row.deadline_ms < deadlineMs) {
        deadlineMs = row.deadline_ms;
        armDeadline();
      }
      if (
        !row ||
        row.status === "cancelling" ||
        row.status === "cancel_failed" ||
        TERMINAL_JOB_STATUSES.has(row.status)
      ) {
        abortController.abort();
      }
    } catch {}
  }, claimed.group_id ? 200 : 1000);

  // v1.8 + v1.14 P0-11: Lightweight worker heartbeat (every 15s) piggybacking own RSS/CPU metrics
  // into progress_json so Monitor never needs external PowerShell probes to inspect Worker memory!
  const writeHeartbeat = () => {
    try {
      const hb = new Date().toISOString();
      const rssMB = Math.round((process.memoryUsage().rss / (1024 * 1024)) * 10) / 10;
      const cpu = process.cpuUsage();
      const cpuTimeMs = Math.round((cpu.user + cpu.system) / 1000);
      recorder.setWorkerMetrics({ workerRssMB: rssMB, workerCpuTimeMs: cpuTimeMs, workerMetricsAt: hb });
      getDb()
        .prepare(
          `UPDATE jobs
           SET last_heartbeat_at = ?,
               progress_json = json_set(
                 CASE WHEN json_valid(progress_json) THEN progress_json ELSE '{}' END,
                 '$.workerRssMB', ?,
                 '$.workerCpuTimeMs', ?,
                 '$.workerMetricsAt', ?
               )
           WHERE job_id = ? AND status IN ('running', 'cancelling')`
        )
        .run(hb, rssMB, cpuTimeMs, hb, jobId);
    } catch {}
  };
  writeHeartbeat();
  const heartbeatTimer = setInterval(writeHeartbeat, 15_000);
  if (typeof heartbeatTimer.unref === "function") heartbeatTimer.unref();

  const registry = await getDefaultRegistry();
  const liveToolEntry = registry.getToolEntry(claimed.target);
  const targetAdapterId = liveToolEntry?.adapter?.id || claimed.target;
  const liveAdapterRec = liveToolEntry?.adapter?.id
    ? registry.getAdapterRecord(liveToolEntry.adapter.id)
    : null;
  let lastSpawnedChildPid = null;
  const pendingChildKills = [];

  const runtimeOpts = {
    allowLongTimeout: true,
    deadlineMs,
    defaultTimeoutSec: 600,
    noTruncate: true,
    signal: abortController.signal,
    jobId,
    onEvent: (evt) => recorder.record(evt),
    onSessionId: (sid, opts) =>
      recorder.setSessionId(sid, { ...opts, adapterId: targetAdapterId }),
    onSpawn: (childPid) => {
      lastSpawnedChildPid = childPid;
      // FIX-05 (AB16-004): ONLY register child_pid while job is strictly `running`!
      // If cancelJob already moved job to `cancelling`, immediately abort & kill the newly spawned child.
      let registered = false;
      try {
        const now = new Date().toISOString();
        registered = runInTransaction((db) => {
          const r = db
            .prepare(`
              UPDATE jobs
              SET child_pid = ?, updated_at = ?, revision = revision + 1
              WHERE job_id = ? AND status = 'running'
            `)
            .run(childPid, now, jobId);
          return r.changes > 0;
        });
      } catch {}

      if (!registered) {
        abortController.abort();
        pendingChildKills.push(killProcessTreeRaw(childPid).catch(() => false));
        return;
      }

      queryProcessIdentity(childPid)
        .then((childIdentity) => {
          if (!childIdentity) return;
          const now = new Date().toISOString();
          runInTransaction((db) => {
            db.prepare(`
              UPDATE jobs
              SET child_identity = ?, updated_at = ?, revision = revision + 1
              WHERE job_id = ? AND child_pid = ? AND status = 'running'
            `).run(childIdentity, now, jobId, childPid);
          });
        })
        .catch(() => {});
    },
  };

  // Preserve exact validated params without injecting unknown keys like `timeout_sec` (AB16-006)!
  const params = payload.params && typeof payload.params === "object" ? payload.params : {};
  if (payload.modelIdentity && typeof payload.modelIdentity === "object") {
    runtimeOpts.frozenModelIdentity = payload.modelIdentity;
  }

  try {
    recorder.record({
      source: "bridge",
      kind: "status",
      title: `Started ${claimed.target}`,
      status: "in_progress",
      data: {
        target: claimed.target,
        cwd: params.cwd || null,
        sandbox: params.sandbox || params.permission_mode || "read-only",
        model: params.model || null,
        session_id: params.session_id || null,
      },
    });
    if (deadlineMs !== null && Date.now() >= deadlineMs) expireDeadline();
    if (!deadlineExpired) {
      // P1-01 + P1-02: Verify live adapter identity, plugin path, and live enabled status before dispatch!
      const liveCfg = loadBridgeConfig();
      if (liveCfg._meta?.corruptConfig) {
        throw new BridgeError(
          "CONFIG_CORRUPT",
          `Refusing execution while bridge config "${liveCfg._meta.configPath}" is invalid (${liveCfg._meta.loadError}).`
        );
      }
      if (!liveToolEntry || !liveAdapterRec) {
        throw new BridgeError(
          "ADAPTER_CHANGED",
          `Target "${claimed.target}" is no longer registered at worker execution time.`
        );
      }
      if (payload.adapterId && liveToolEntry.adapter.id !== payload.adapterId) {
        throw new BridgeError(
          "ADAPTER_CHANGED",
          `Target "${claimed.target}" resolved to adapter "${liveToolEntry.adapter.id}" at execution time, but job was submitted for adapter "${payload.adapterId}".`
        );
      }
      if (payload.pluginEntry) {
        const expectedEntry = normalizeComparablePath(payload.pluginEntry);
        const actualEntry = liveAdapterRec.pluginEntry
          ? normalizeComparablePath(liveAdapterRec.pluginEntry)
          : null;
        if (!actualEntry || actualEntry !== expectedEntry) {
          throw new BridgeError(
            "ADAPTER_CHANGED",
            `Plugin implementation for target "${claimed.target}" changed between submit and worker execution.`
          );
        }
      }
      if (
        !liveAdapterRec.enabled ||
        !isAdapterEnabledInConfig(liveToolEntry.adapter.id, liveCfg, {
          pluginEntry: liveAdapterRec.pluginEntry || null,
        })
      ) {
        throw new BridgeError(
          "ADAPTER_DISABLED",
          `Adapter "${liveToolEntry.adapter.id}" is disabled in bridge.config.json.`
        );
      }
    }
    const res = deadlineExpired
      ? { ok: false, timedOut: true, response: "", stderrTail: "Execution budget expired before dispatch." }
      : await registry.dispatchTool(claimed.target, params, runtimeOpts);
    if (sessionConflictError) {
      throw new Error(sessionConflictError);
    }

    const responseField =
      typeof res.response === "string"
        ? "response"
        : typeof res.review === "string"
          ? "review"
          : "response";
    const fullText =
      typeof res.response === "string"
        ? res.response
        : typeof res.review === "string"
          ? res.review
          : JSON.stringify(res, null, 2);

    let safeText = redactSecrets(fullText);
    const resultTruncated = safeText.length > MAX_RESULT_FILE_CHARS;
    if (resultTruncated) {
      safeText =
        safeText.slice(0, MAX_RESULT_FILE_CHARS) +
        `\n...[result truncated at ${MAX_RESULT_FILE_CHARS} chars]...`;
    }
    const resultDigest = crypto.createHash("sha256").update(safeText, "utf8").digest("hex");
    const resultSizeBytes = Buffer.byteLength(safeText, "utf8");
    const resultFile = claimed.result_file || getJobResultFilePath(jobId);

    // Step 1: Atomically commit result file FIRST so readers never see partial content
    writeFileAtomic(resultFile, safeText);

    let candidateStatus = "failed";
    if (deadlineExpired || (deadlineMs !== null && Date.now() >= deadlineMs)) candidateStatus = "timed_out";
    else if (res.cancelled || abortController.signal.aborted) candidateStatus = "cancelled";
    else if (res.timedOut) candidateStatus = "timed_out";
    else if (res.ok) candidateStatus = "succeeded";

    const cleanParamSid =
      typeof params.session_id === "string" && params.session_id.trim()
        ? params.session_id.trim()
        : null;
    const cleanResSid =
      typeof res.sessionId === "string" && res.sessionId.trim()
        ? res.sessionId.trim()
        : null;
    // P1-06: Enforce strict consistency between claimed session_key and final returned sessionId!
    if (cleanResSid) {
      recorder.setSessionId(cleanResSid, {
        resumable: res.resumable !== false,
        resumeTarget: res.resumeTarget || claimed.target,
        adapterId: targetAdapterId,
      });
      if (sessionConflictError) {
        throw new Error(sessionConflictError);
      }
    }
    const resolvedSessionId = recorder.getSessionId() || cleanResSid || cleanParamSid || null;
    const preProgress = recorder.getProgress();
    const resolvedResumable =
      typeof res.resumable === "boolean"
        ? res.resumable
        : typeof preProgress.resumable === "boolean"
          ? preProgress.resumable
          : Boolean(resolvedSessionId);
    const resolvedResumeTarget =
      res.resumeTarget ||
      preProgress.resumeTarget ||
      (claimed.target === "codex_review" ? "codex_run" : claimed.target);

    // P2-09 + P1-05: Preserve ALL adapter/plugin fields (e.g. finishReason, custom plugin fields),
    // redacted deeply, without dropping non-whitelisted fields!
    const rawExtra = {};
    if (res && typeof res === "object") {
      for (const [k, v] of Object.entries(res)) {
        if (k === "response" || k === "review" || v === undefined) continue;
        rawExtra[k] = v;
      }
    }
    const baseMeta = redactDeep({
      ...rawExtra,
      _responseField: responseField,
      resultTruncated,
      budgetExpired: deadlineExpired || (deadlineMs !== null && Date.now() >= deadlineMs),
      exitCode: res.exitCode,
      durationMs: res.durationMs,
      cwd: res.cwd,
      sandbox: res.sandbox || res.effectiveSandbox || null,
      effectiveSandbox: res.effectiveSandbox || res.sandbox || null,
      model: res.model || preProgress.model || null,
      sessionId: resolvedSessionId,
      resumable: resolvedResumable,
      resumeTarget: resolvedResumeTarget,
      usage: res.usage || preProgress.usage || null,
      worktree: res.worktree || null,
      baseline: preProgress.baseline,
      logFile: res.logFile || null,
    });
    for (const k of Object.keys(baseMeta)) {
      if (baseMeta[k] === undefined) delete baseMeta[k];
    }

    const finishedAt = new Date().toISOString();
    const errorText = deadlineExpired ? "Execution budget deadline exceeded." : res.ok
      ? null
      : redactSecrets(res.stderrTail || `Exited with code ${res.exitCode}`);

    // Step 2 & 3 (P0-01 / P0-02 / P0-07 / I1, I2, I6, I12):
    // - If child exit is unconfirmed after timeout/cancel, transition to `cancel_failed` (keeping active quota & session occupancy!)
    // - If status is `cancelling` and child is still alive, defer final arbitration to `cancelJob()`
    // - Persist authoritative terminal event in SQLite Outbox (`terminal_event_json`) atomically with status COMMIT!
    let committedFinalStatus = null;
    let committedTerminalEvt = null;
    const preCommitProgress = recorder.getProgress();
    recorder.markClean();

    runInTransaction((db) => {
      const current = db
        .prepare(
          `SELECT status, notify_board, notify_to, child_pid, event_count, worktree_id, board_linked_item_id, board_on_success, board_on_failure FROM jobs WHERE job_id = ?`
        )
        .get(jobId);
      if (!current || !["running", "cancelling"].includes(current.status)) {
        return;
      }

      const childStillAlive = Boolean(current.child_pid) && isPidAlive(Number(current.child_pid));
      const exitUnconfirmed =
        Boolean(res.terminationUnconfirmed) ||
        (res.childExitConfirmed === false && (candidateStatus === "timed_out" || candidateStatus === "cancelled" || current.status === "cancelling")) ||
        ((candidateStatus === "timed_out" || candidateStatus === "cancelled" || current.status === "cancelling") && childStillAlive);

      // P0-02: Never let Worker commit `cancelled` while external `cancelJob()` is still terminating a live child!
      if (current.status === "cancelling" && exitUnconfirmed && !res.treeUnconfirmed) {
        return;
      }

      const finalStatus = exitUnconfirmed
        ? "cancel_failed"
        : current.status === "cancelling"
          ? "cancelled"
          : candidateStatus;
      const isTerminalFinal = TERMINAL_JOB_STATUSES.has(finalStatus);

      const meta = {
        ...baseMeta,
        ...(baseMeta.status !== undefined ? { adapterStatus: baseMeta.status } : {}),
        ...(baseMeta.executionStatus !== undefined
          ? { adapterExecutionStatus: baseMeta.executionStatus }
          : {}),
        ok: finalStatus === "succeeded",
        cancelled: finalStatus === "cancelled",
        timedOut: finalStatus === "timed_out" || (finalStatus === "cancel_failed" && candidateStatus === "timed_out"),
        ...(exitUnconfirmed
          ? {
              executionStatus: candidateStatus,
              terminationStatus: "unconfirmed",
              childExitConfirmed: false,
            }
          : baseMeta.executionStatus !== undefined
            ? { executionStatus: finalStatus }
            : {}),
        ...(baseMeta.status !== undefined
          ? { status: finalStatus === "succeeded" ? "SUCCESS" : finalStatus.toUpperCase() }
          : {}),
      };
      if (finalStatus === "cancelled" && !meta.stderrTail) {
        meta.stderrTail = "Cancelled while finishing (output preserved in result file).";
      }

      const finalError =
        finalStatus === "succeeded"
          ? null
          : finalStatus === "cancel_failed"
            ? `TERMINATION_UNCONFIRMED: Child process tree did not confirm exit after ${candidateStatus}; holding active slot & session lock until verified stopped.`
            : finalStatus === "cancelled"
              ? errorText || "Cancelled while finishing (output preserved in result file)."
              : errorText;

      let notifyStatus = current.notify_board === 1 && !isTerminalFinal ? "pending" : "none";
      let boardItemId = null;

      const canonicalWorkspace = meta.worktree?.repoRoot || meta.cwd || "";
      const worktreePathForBoard = meta.worktree?.cleaned ? null : meta.worktree?.path || null;

      if (current.notify_board === 1 && isTerminalFinal) {
        try {
          const preview =
            safeText.length > 2000
              ? safeText.slice(0, 2000) + "\n...(use job_result for full text)"
              : safeText;
          const lines = [
            `**Job ID**: \`${jobId}\` (${claimed.target} -> **${finalStatus}**)`,
            meta.model ? `**Model**: \`${meta.model}\`` : "",
            canonicalWorkspace ? `**Workspace**: \`${canonicalWorkspace}\`` : "",
            meta.worktree?.branch
              ? `**Worktree**: \`${meta.worktree.branch}\` (\`${meta.worktree.path}\`)`
              : "",
            meta.sessionId ? `**Session ID**: \`${meta.sessionId}\`` : "",
            "",
            "### Output Preview",
            preview || "(empty output)",
          ].filter(Boolean);

          const posted = insertBoardItemTx(db, {
            title: `[Job ${finalStatus}] ${claimed.target} (${jobId})`,
            content: lines.join("\n"),
            to: current.notify_to || "antigravity",
            kind: "report",
            workspace: canonicalWorkspace,
            worktreePath: worktreePathForBoard,
            linkedJobId: jobId,
            tags: ["async-job", claimed.target, finalStatus],
            senderOverride: claimed.caller || "agent-bridge",
          });
          notifyStatus = "sent";
          boardItemId = posted.id;
        } catch (notifyErr) {
          notifyStatus = "failed";
          process.stderr.write(
            `[agent-bridge-worker] Transactional board notify failed for ${jobId}: ${notifyErr.message}\n`
          );
        }
      }

      if (current.board_linked_item_id && isTerminalFinal) {
        try {
          const preview =
            safeText.length > 1500
              ? safeText.slice(0, 1500) + "\n...(use job_result for full output)"
              : safeText;
          const linkedLines = [
            `**Linked Job \`${jobId}\`** (${claimed.target} -> **${finalStatus}**)`,
            meta.worktree?.branch ? `**Worktree**: \`${meta.worktree.branch}\` (\`${meta.worktree.path}\`)` : "",
            meta.sessionId ? `**Session ID**: \`${meta.sessionId}\`` : "",
            finalError ? `**Error**: ${finalError}` : "",
            preview ? `\n${preview}` : "",
          ].filter(Boolean);

          const nextBoardStatus =
            finalStatus === "succeeded"
              ? current.board_on_success === "mark_done"
                ? "done"
                : undefined
              : current.board_on_failure === "mark_blocked"
                ? "blocked"
                : undefined;

          // P1-09 + P1-06: Use supersede-safe & claim-safe Board updater!
          updateBoardItemForJobTx(db, {
            boardItemId: current.board_linked_item_id,
            jobId,
            desiredStatus: nextBoardStatus,
            comment: linkedLines.join("\n"),
            worktreePath: worktreePathForBoard || undefined,
            authorOverride: claimed.caller || "agent-bridge",
            targetAgent: liveToolEntry?.adapter?.agentName || null,
          });
          if (!boardItemId) boardItemId = current.board_linked_item_id;
          if (notifyStatus === "none") notifyStatus = "sent";
        } catch (linkErr) {
          process.stderr.write(
            `[agent-bridge-worker] Linked board update failed for ${jobId}: ${linkErr.message}\n`
          );
        }
      }

      const terminalSeq = Math.max(Number(preCommitProgress.eventCount || 0), Number(current.event_count || 0)) + 1;
      const terminalEvt = isTerminalFinal
        ? redactDeep({
            seq: terminalSeq,
            ts: finishedAt,
            source: "bridge",
            kind: finalStatus === "succeeded" ? "status" : "error",
            title: `Finished (${finalStatus})`,
            status: finalStatus,
            data: {
              exitCode: res.exitCode ?? null,
              durationMs: res.durationMs ?? null,
              sessionId: resolvedSessionId,
              resumable: resolvedResumable,
            },
          })
        : null;

      const setClauses = [
        `updated_at = ?`,
        `duration_ms = ?`,
        `result_state = 'committed'`,
        `result_digest = ?`,
        `result_size_bytes = ?`,
        `total_chars = ?`,
        `meta_json = ?`,
        `progress_json = ?`,
        `event_count = ?`,
        `last_event_at = ?`,
        `error = ?`,
        `notify_status = ?`,
        `board_item_id = ?`,
      ];
      const setBinds = [
        finishedAt,
        res.durationMs ?? null,
        resultDigest,
        resultSizeBytes,
        safeText.length,
        JSON.stringify(meta),
        JSON.stringify(preCommitProgress),
        preCommitProgress.eventCount || 0,
        preCommitProgress.lastEventAt || finishedAt,
        finalError,
        notifyStatus,
        boardItemId,
      ];
      if (isTerminalFinal) {
        setClauses.push(`finished_at = ?`, `terminal_event_json = ?`, `terminal_event_persisted = 0`);
        setBinds.push(finishedAt, JSON.stringify(terminalEvt));
      }

      const txRes = transitionJobStatus(db, {
        jobId,
        fromStatuses: [current.status],
        toStatus: finalStatus,
        setClauses,
        setBinds,
      });
      if (txRes.changed) {
        committedFinalStatus = finalStatus;
        committedTerminalEvt = terminalEvt;
        // Worktree convergence is atomically handled inside `transitionJobStatus` (P1-N10).
      }
    });

    // Post-COMMIT JSONL terminal event via single authoritative idempotent Outbox materializer (P0-07 / I12)!
    if (committedFinalStatus && committedTerminalEvt) {
      try {
        materializeTerminalEventIfNeeded(jobId);
      } catch {}
    } else if (committedFinalStatus === "cancel_failed") {
      recorder.record({
        source: "bridge",
        kind: "error",
        title: "Termination unconfirmed (cancel_failed)",
        status: "cancel_failed",
        text: "Child process did not confirm exit; active slot & session lock held until verified stopped.",
      });
    }
  } catch (err) {
    if (pendingChildKills.length > 0) {
      await Promise.allSettled(pendingChildKills);
    }
    finalizeJobFailureTx(err?.message || String(err), claimed.target, claimed.caller, recorder, {
      observedChildPid: lastSpawnedChildPid,
      timedOut: deadlineExpired || err?.code === "BUDGET_TIMEOUT",
    });
    process.exitCode = 1;
  } finally {
    clearTimeout(deadlineTimer);
    clearInterval(cancelPoll);
    clearInterval(heartbeatTimer);
    if (pendingChildKills.length > 0) {
      await Promise.allSettled(pendingChildKills);
    }
    recorder.dispose();
    destroyPayload();
    closeAllDbs();
  }
}

run().catch((err) => {
  try {
    finalizeJobFailureTx(err?.message || String(err));
  } catch {}
  destroyPayload();
  closeAllDbs();
  process.exit(1);
});
