import fs from "node:fs";
import crypto from "node:crypto";
import { getDb, runInTransaction, closeAllDbs } from "./db.mjs";
import {
  getJobPayloadFilePath,
  getJobResultFilePath,
  TERMINAL_JOB_STATUSES,
  transitionJobStatus,
} from "./jobs.mjs";
import { getDefaultRegistry } from "../adapters/index.mjs";
import { insertBoardItemTx } from "./board.mjs";
import { redactSecrets } from "./paths.mjs";
import { queryProcessIdentity, killProcessTreeRaw } from "./proc.mjs";

const MAX_RESULT_FILE_CHARS = 8 * 1024 * 1024;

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

/**
 * Unified failure finalizer (REL-03 / Invariant I2):
 * Guarantees NO terminal state ever leaves `notify_status = 'pending'`.
 */
function finalizeJobFailureTx(errMsg, targetName = "unknown", callerName = "agent-bridge") {
  const finishedAt = new Date().toISOString();
  const safeErr = redactSecrets(String(errMsg || "Unknown worker error"));
  runInTransaction((db) => {
    const current = db
      .prepare(`SELECT status, target, caller, notify_board, notify_to FROM jobs WHERE job_id = ?`)
      .get(jobId);
    if (!current || !["queued", "running", "cancelling"].includes(current.status)) return;

    const finalStatus = current.status === "cancelling" ? "cancelled" : "failed";
    const resolvedTarget = current.target || targetName;
    const resolvedCaller = current.caller || callerName;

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

    transitionJobStatus(db, {
      jobId,
      fromStatuses: [current.status],
      toStatus: finalStatus,
      setClauses: [
        `finished_at = ?`,
        `updated_at = ?`,
        `error = ?`,
        `notify_status = ?`,
        `board_item_id = ?`,
      ],
      setBinds: [finishedAt, finishedAt, safeErr, notifyStatus, boardItemId],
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

  const abortController = new AbortController();
  const cancelPoll = setInterval(() => {
    try {
      const row = getDb().prepare(`SELECT status FROM jobs WHERE job_id = ?`).get(jobId);
      if (!row || row.status === "cancelling" || TERMINAL_JOB_STATUSES.has(row.status)) {
        abortController.abort();
      }
    } catch {}
  }, 1000);

  const runtimeOpts = {
    allowLongTimeout: true,
    defaultTimeoutSec: 600,
    noTruncate: true,
    signal: abortController.signal,
    jobId,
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
    const registry = await getDefaultRegistry();
    const res = await registry.dispatchTool(claimed.target, params, runtimeOpts);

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

    const meta = {
      exitCode: res.exitCode,
      cwd: res.cwd,
      effectiveSandbox: res.effectiveSandbox || res.sandbox || null,
      isolation: res.isolation || null,
      executionStatus: res.executionStatus || null,
      verificationStatus: res.verificationStatus || null,
      model: res.model || null,
      sessionId: res.sessionId || null,
      tokensUsed: res.tokensUsed || null,
      usage: res.usage || null,
      worktree: res.worktree || null,
      mode: res.mode || null,
      coverage: res.coverage || null,
      deniedActions: res.deniedActions || null,
      structuredOutput: res.structuredOutput ?? null,
      logFile: res.logFile || null,
    };

    const finishedAt = new Date().toISOString();
    const errorText = res.ok
      ? null
      : redactSecrets(res.stderrTail || `Exited with code ${res.exitCode}`);

    // Step 2 & 3: Single atomic SQLite transaction commits result_state='committed',
    // terminal status, AND Board notification together (I1, I2, I6)!
    runInTransaction((db) => {
      const current = db
        .prepare(`SELECT status, notify_board, notify_to FROM jobs WHERE job_id = ?`)
        .get(jobId);
      if (!current || !["running", "cancelling"].includes(current.status)) {
        return;
      }

      const finalStatus = current.status === "cancelling" ? "cancelled" : candidateStatus;
      const finalError =
        finalStatus === "cancelled"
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

      transitionJobStatus(db, {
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
          finalError,
          notifyStatus,
          boardItemId,
        ],
      });
    });
  } catch (err) {
    finalizeJobFailureTx(err?.message || String(err), claimed.target, claimed.caller);
    process.exitCode = 1;
  } finally {
    clearInterval(cancelPoll);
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
