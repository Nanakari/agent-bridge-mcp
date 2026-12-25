import fs from "node:fs";
import crypto from "node:crypto";
import { getDb, runInTransaction, closeAllDbs } from "./db.mjs";
import {
  getJobPayloadFilePath,
  getJobResultFilePath,
  getJobEventsFilePath,
  TERMINAL_JOB_STATUSES,
  transitionJobStatus,
} from "./jobs.mjs";
import { getDefaultRegistry } from "../adapters/index.mjs";
import { insertBoardItemTx } from "./board.mjs";
import { redactSecrets, redactDeep } from "./paths.mjs";
import { queryProcessIdentity, killProcessTreeRaw } from "./proc.mjs";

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

function createEventRecorder(jobId, eventsFile) {
  let seq = 0;
  let persistedEventCount = 0;
  let droppedEventCount = 0;
  let bytesWritten = 0;
  let overflowed = false;
  let lastFlushAt = 0;
  let flushTimer = null;
  let dirty = false;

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
    dirty = false;
    lastFlushAt = Date.now();
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    try {
      const now = new Date().toISOString();
      getDb()
        .prepare(`
          UPDATE jobs
          SET progress_json = ?, event_count = ?, last_event_at = ?, updated_at = ?
          WHERE job_id = ?
        `)
        .run(JSON.stringify(progress), progress.eventCount, progress.lastEventAt, now, jobId);
    } catch {}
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

  // P1-06 + I11: Only trusted adapter protocol callbacks may set the job's sessionId,
  // and immediately claim `session_key` in SQLite so concurrent resumes are blocked atomically!
  const setSessionId = (sid, { resumable = true, resumeTarget = null, adapterId = null } = {}) => {
    const clean = sid ? String(sid).trim() : "";
    if (!clean) return;
    let changed = false;
    if (!progress.sessionId) {
      progress.sessionId = clean;
      changed = true;
      if (adapterId) {
        try {
          getDb()
            .prepare(`UPDATE jobs SET session_key = ? WHERE job_id = ? AND session_key IS NULL`)
            .run(`${adapterId}:${clean}`, jobId);
        } catch {}
      }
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

  const record = (evt) => {
    if (!evt || typeof evt !== "object") return;
    const ts = new Date().toISOString();
    seq++;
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

    const urgent = seq === 1;
    if (safeEvt.source !== "bridge" && safeEvt.kind === "status" && safeEvt.data?.model && !progress.model) {
      progress.model = String(safeEvt.data.model);
    }
    if (safeEvt.kind === "usage" && safeEvt.data) {
      progress.usage = safeEvt.data;
    }

    progress.eventCount = seq;
    progress.lastEventKind = safeEvt.kind;
    progress.lastEventTitle = safeEvt.title;
    progress.lastEventStatus = safeEvt.status || null;
    progress.lastEventAt = ts;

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

    if (eventsFile) {
      if (overflowed) {
        droppedEventCount++;
      } else {
        try {
          const line = JSON.stringify(safeEvt) + "\n";
          const lineBytes = Buffer.byteLength(line, "utf8");
          if (bytesWritten + lineBytes <= MAX_EVENTS_FILE_BYTES - OVERFLOW_MARKER_RESERVE_BYTES) {
            fs.appendFileSync(eventsFile, line, "utf8");
            bytesWritten += lineBytes;
            persistedEventCount++;
          } else {
            overflowed = true;
            // P2-R04: Increment droppedEventCount ONCE even if writing the marker fails
            const marker =
              JSON.stringify({
                seq,
                ts,
                source: "bridge",
                kind: "status",
                title: "Event log size limit reached; further events omitted from file",
                data: { overflowed: true, maxBytes: MAX_EVENTS_FILE_BYTES },
              }) + "\n";
            try {
              fs.appendFileSync(eventsFile, marker, "utf8");
              bytesWritten += Buffer.byteLength(marker, "utf8");
              persistedEventCount++;
            } catch {}
            droppedEventCount++;
          }
        } catch {
          droppedEventCount++;
        }
      }
    }

    progress.persistedEventCount = persistedEventCount;
    progress.droppedEventCount = droppedEventCount;
    progress.overflowed = overflowed;
    scheduleFlush(urgent);
  };

  return {
    record,
    setSessionId,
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
 * Unified failure finalizer (REL-03 / Invariant I2):
 * Guarantees NO terminal state ever leaves `notify_status = 'pending'`.
 */
function finalizeJobFailureTx(
  errMsg,
  targetName = "unknown",
  callerName = "agent-bridge",
  recorder = null
) {
  const finishedAt = new Date().toISOString();
  const safeErr = redactSecrets(String(errMsg || "Unknown worker error"));
  const progressSnap = recorder ? recorder.getProgress() : null;
  runInTransaction((db) => {
    const current = db
      .prepare(
        `SELECT status, target, caller, notify_board, notify_to, meta_json FROM jobs WHERE job_id = ?`
      )
      .get(jobId);
    if (!current || !["queued", "running", "cancelling"].includes(current.status)) return;

    const finalStatus = current.status === "cancelling" ? "cancelled" : "failed";
    const resolvedTarget = current.target || targetName;
    const resolvedCaller = current.caller || callerName;

    let existingMeta = {};
    try {
      existingMeta = JSON.parse(current.meta_json || "{}");
    } catch {}
    if (progressSnap?.sessionId && !existingMeta.sessionId) {
      existingMeta.sessionId = progressSnap.sessionId;
    }

    let notifyStatus = current.notify_board === 1 ? "failed" : "none";
    let boardItemId = null;

    if (current.notify_board === 1) {
      try {
        const posted = insertBoardItemTx(db, {
          title: `[Job ${finalStatus}] ${resolvedTarget} (${jobId})`,
          content: `**Job ID**: \`${jobId}\` (${resolvedTarget} -> **${finalStatus}**)\n\n**Error**: ${safeErr}`,
          to: current.notify_to || "antigravity",
          kind: "report",
          tags: ["async-job", resolvedTarget, finalStatus],
          senderOverride: resolvedCaller,
        });
        notifyStatus = "sent";
        boardItemId = posted.id;
      } catch {}
    }

    const setClauses = [
      `finished_at = ?`,
      `updated_at = ?`,
      `error = ?`,
      `meta_json = ?`,
      `notify_status = ?`,
      `board_item_id = ?`,
    ];
    const setBinds = [
      finishedAt,
      finishedAt,
      safeErr,
      JSON.stringify(existingMeta),
      notifyStatus,
      boardItemId,
    ];
    if (progressSnap) {
      setClauses.push(`progress_json = ?`, `event_count = ?`, `last_event_at = ?`);
      setBinds.push(
        JSON.stringify(progressSnap),
        progressSnap.eventCount || 0,
        progressSnap.lastEventAt || finishedAt
      );
    }

    transitionJobStatus(db, {
      jobId,
      fromStatuses: [current.status],
      toStatus: finalStatus,
      setClauses,
      setBinds,
    });
  });
}

async function run() {
  const workerIdentity = await queryProcessIdentity(process.pid);
  const startedAt = new Date().toISOString();

  // Atomically claim job ONLY if still `queued`
  const claimed = runInTransaction((db) => {
    const res = transitionJobStatus(db, {
      jobId,
      fromStatuses: ["queued"],
      toStatus: "running",
      setClauses: [`worker_pid = ?`, `worker_identity = ?`, `started_at = ?`, `updated_at = ?`],
      setBinds: [process.pid, workerIdentity, startedAt, startedAt],
    });
    if (!res.changed) return null;
    return db.prepare(`SELECT * FROM jobs WHERE job_id = ?`).get(jobId);
  });

  if (!claimed) {
    destroyPayload();
    return;
  }

  let payload;
  try {
    if (!fs.existsSync(payloadFile)) {
      throw new Error("Job payload file missing (job may have been cancelled before claim).");
    }
    payload = JSON.parse(fs.readFileSync(payloadFile, "utf8"));
  } catch (err) {
    finalizeJobFailureTx(err.message, claimed.target, claimed.caller);
    return;
  } finally {
    destroyPayload();
  }

  const preCheck = getDb().prepare(`SELECT status FROM jobs WHERE job_id = ?`).get(jobId);
  if (!preCheck || preCheck.status !== "running") {
    return;
  }

  const eventsFile = claimed.events_file || getJobEventsFilePath(jobId);
  const recorder = createEventRecorder(jobId, eventsFile);

  const abortController = new AbortController();
  const cancelPoll = setInterval(() => {
    try {
      const row = getDb().prepare(`SELECT status FROM jobs WHERE job_id = ?`).get(jobId);
      if (!row || row.status === "cancelling" || TERMINAL_JOB_STATUSES.has(row.status)) {
        abortController.abort();
      }
    } catch {}
  }, 1000);

  const registry = await getDefaultRegistry();
  const targetAdapterId = registry.getToolEntry(claimed.target)?.adapter?.id || claimed.target;

  const runtimeOpts = {
    allowLongTimeout: true,
    defaultTimeoutSec: 600,
    noTruncate: true,
    signal: abortController.signal,
    jobId,
    onEvent: (evt) => recorder.record(evt),
    onSessionId: (sid, opts) =>
      recorder.setSessionId(sid, { ...opts, adapterId: targetAdapterId }),
    onSpawn: (childPid) => {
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
        killProcessTreeRaw(childPid).catch(() => {});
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
    const res = await registry.dispatchTool(claimed.target, params, runtimeOpts);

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
    if (safeText.length > MAX_RESULT_FILE_CHARS) {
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
    if (res.cancelled || abortController.signal.aborted) candidateStatus = "cancelled";
    else if (res.timedOut) candidateStatus = "timed_out";
    else if (res.ok) candidateStatus = "succeeded";

    const resolvedSessionId = res.sessionId || recorder.getSessionId() || params.session_id || null;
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
      logFile: res.logFile || null,
    });
    for (const k of Object.keys(baseMeta)) {
      if (baseMeta[k] === undefined) delete baseMeta[k];
    }

    const finishedAt = new Date().toISOString();
    const errorText = res.ok
      ? null
      : redactSecrets(res.stderrTail || `Exited with code ${res.exitCode}`);

    // Step 2 & 3 (P1-03 / P1-REM-02 / I1, I2, I6, I12):
    // Resolve authoritative `finalStatus` inside atomic SQLite transaction FIRST, reconcile
    // ok/cancelled/timedOut/executionStatus/status with finalStatus, and write the JSONL
    // `Finished` event ONLY AFTER SQLite COMMIT succeeds!
    let committedFinalStatus = null;
    const preCommitProgress = recorder.getProgress();
    recorder.markClean();

    runInTransaction((db) => {
      const current = db
        .prepare(`SELECT status, notify_board, notify_to FROM jobs WHERE job_id = ?`)
        .get(jobId);
      if (!current || !["running", "cancelling"].includes(current.status)) {
        return;
      }

      const finalStatus = current.status === "cancelling" ? "cancelled" : candidateStatus;

      const meta = {
        ...baseMeta,
        ...(baseMeta.status !== undefined ? { adapterStatus: baseMeta.status } : {}),
        ...(baseMeta.executionStatus !== undefined
          ? { adapterExecutionStatus: baseMeta.executionStatus }
          : {}),
        ok: finalStatus === "succeeded",
        cancelled: finalStatus === "cancelled",
        timedOut: finalStatus === "timed_out",
        ...(baseMeta.executionStatus !== undefined ? { executionStatus: finalStatus } : {}),
        ...(baseMeta.status !== undefined && finalStatus !== "succeeded"
          ? { status: finalStatus.toUpperCase() }
          : {}),
      };
      if (finalStatus === "cancelled" && !meta.stderrTail) {
        meta.stderrTail = "Cancelled while finishing (output preserved in result file).";
      }

      const finalError =
        finalStatus === "succeeded"
          ? null
          : finalStatus === "cancelled"
            ? errorText || "Cancelled while finishing (output preserved in result file)."
            : errorText;

      let notifyStatus = "none";
      let boardItemId = null;

      if (current.notify_board === 1) {
        try {
          const preview =
            safeText.length > 2000
              ? safeText.slice(0, 2000) + "\n...(use job_result for full text)"
              : safeText;
          const lines = [
            `**Job ID**: \`${jobId}\` (${claimed.target} -> **${finalStatus}**)`,
            meta.model ? `**Model**: \`${meta.model}\`` : "",
            meta.cwd ? `**Workspace**: \`${meta.cwd}\`` : "",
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
            workspace: meta.cwd || "",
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

      const txRes = transitionJobStatus(db, {
        jobId,
        fromStatuses: [current.status],
        toStatus: finalStatus,
        setClauses: [
          `finished_at = ?`,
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
        ],
        setBinds: [
          finishedAt,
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
        ],
      });
      if (txRes.changed) {
        committedFinalStatus = finalStatus;
      }
    });

    // Post-COMMIT JSONL terminal event (never written if SQLite transaction rolled back!)
    if (committedFinalStatus) {
      recorder.record({
        source: "bridge",
        kind: committedFinalStatus === "succeeded" ? "status" : "error",
        title: `Finished (${committedFinalStatus})`,
        status: committedFinalStatus,
        data: {
          exitCode: res.exitCode ?? null,
          durationMs: res.durationMs ?? null,
          sessionId: resolvedSessionId,
          resumable: resolvedResumable,
        },
      });
      recorder.flush();
    }
  } catch (err) {
    recorder.record({
      source: "bridge",
      kind: "error",
      title: "Worker error",
      text: err?.message || String(err),
    });
    finalizeJobFailureTx(err?.message || String(err), claimed.target, claimed.caller, recorder);
    process.exitCode = 1;
  } finally {
    clearInterval(cancelPoll);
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
