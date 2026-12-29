import { enqueueNotification } from "./notify.mjs";
import { deliveryPhase, progressSnapshot } from "./progress.mjs";
import { createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { getDb, runInTransaction } from "../db.mjs";
import { redactSecrets, redactUrlCredentials, resolveProjectKeys } from "../paths.mjs";
import { getCallerInfo, resolveWorkingDir } from "../../core/execution.mjs";

export const finished = new Set(["succeeded", "blocked", "cancelled", "awaiting_delivery"]);
const sha = (data) => createHash("sha256").update(data).digest("hex");

export function requestIdentity(key, args) {
  if (key === undefined) return null;
  if (typeof key !== "string" || !/^[\w.-]{1,96}$/.test(key)) throw Error("Invalid request_key");
  const canonical = (v) =>
    Array.isArray(v)
      ? v.map(canonical)
      : v && typeof v === "object"
        ? Object.fromEntries(
            Object.keys(v)
              .sort()
              .map((k) => [k, canonical(v[k])]),
          )
        : v;
  return {
    key: sha(JSON.stringify([getCallerInfo().caller, key])),
    fingerprint: sha(JSON.stringify(canonical(args))),
  };
}

export function replay(db, request) {
  if (!request) return null;
  const hit = db
    .prepare(
      "SELECT run_id,fingerprint FROM workflow_receipts WHERE request_hash=? UNION ALL " +
        "SELECT run_id,fingerprint FROM workflow_continuations WHERE request_hash=? LIMIT 1",
    )
    .get(request.key, request.key);
  if (hit && hit.fingerprint !== request.fingerprint)
    throw Error("IDEMPOTENCY_CONFLICT: request_key used with different inputs");
  return hit?.run_id || null;
}

function brief(s, limit) {
  const clean = redactUrlCredentials(redactSecrets(s || "")).trim();
  return clean.length > limit ? clean.slice(0, limit) + "…" : clean;
}

export function resultExcerpt(s) {
  return brief(s, 2400);
}

// Called in the transaction that commits the terminal state. Never do Git,
// network access or model calls from this path.
export function sealReport(db, id) {
  const r = db.prepare("SELECT * FROM workflow_runs WHERE run_id=?").get(id);
  if (!finished.has(r.status)) return;
  const plan = JSON.parse(r.plan_json);
  const rows = db
    .prepare("SELECT node_id,status,job_id,evidence_json FROM workflow_nodes WHERE run_id=? ORDER BY rowid")
    .all(id);
  const defs = new Map(plan.nodes.map((n) => [n.id, n]));
  const report = {
    runId: id,
    kind: r.kind,
    status: r.status,
    elapsedMs: Math.max(0, r.updated_ms - r.created_ms),
    jobs: 0,
    completed: 0,
    skipped: 0,
    goal: brief(plan.goal || plan.task || plan.nodes[0]?.task, 140),
    assignments: [],
    results: [],
    reviews: [],
    checks: [],
    files: [],
    reworkAttempts: 0,
    reason: r.reason,
  };
  const attempts = db
    .prepare(
      "SELECT node_id AS node, job_id AS jobId, target, kind, detail FROM workflow_events WHERE run_id=? AND kind IN ('retry','fallback') ORDER BY seq",
    )
    .all(id);
  report.recoveryAttempts = attempts;
  report.jobs += attempts.length;
  report.partial =
    r.status === "blocked" && plan.kind === "research" && rows.some((n) => n.status === "succeeded");
  const files = new Set();
  for (const n of rows) {
    const def = defs.get(n.node_id);
    const ev = JSON.parse(n.evidence_json) || {};
    if (n.status === "succeeded") report.completed++;
    if (n.status === "skipped") report.skipped++;
    if (n.job_id) {
      report.jobs++;
      if (def.type === "repair" || def.type === "revision") report.reworkAttempts++;
      report.assignments.push({
        id: n.node_id,
        role: def.assignment?.role || def.type,
        target: db.prepare("SELECT target FROM jobs WHERE job_id=?").get(n.job_id)?.target || def.target,
        jobId: n.job_id,
        status: n.status,
      });
    }
    if (ev.excerpt && (report.partial || !plan.nodes.some((n) => n.deps.includes(def.id))))
      report.results.push({ node: n.node_id, jobId: n.job_id, text: ev.excerpt });
    if (def.type === "review" && n.status !== "skipped") {
      report.reviews.push({
        node: n.node_id,
        verdict: ev.verdict || "incomplete",
        findings: ev.findings?.length || 0,
      });
      for (const file of ev.paths || []) files.add(file);
    }
    if (def.type === "verify" && n.status !== "skipped")
      report.checks.push({
        node: n.node_id,
        result: ev.result || "unknown",
        exitCode: ev.exitCode ?? null,
        steps: ev.steps || [],
      });
  }
  report.results.sort((a, b) => Number(b.node === "summary") - Number(a.node === "summary"));
  report.files = [...files];
  report.verification = report.checks.at(-1)?.result || "unknown";
  report.review = report.reviews.at(-1)?.verdict || "unknown";
  report.headline = {
    succeeded: "调研完成",
    blocked: report.partial ? "部分完成，请检查缺失的结果" : "流程受阻，需要处理",
    cancelled: "流程已取消",
    awaiting_delivery: "评审和项目检查已通过，等待人工交付",
  }[r.status];
  report.nextAction = {
    succeeded: "read_results",
    blocked: r.reason?.includes("permission_denied") ? "inspect_permissions" : "inspect_failure",
    cancelled: "none",
    awaiting_delivery: "recheck_snapshot_and_review",
  }[r.status];
  if (report.nextAction === "inspect_permissions") {
    report.headline = (report.partial ? "部分完成" : "流程受阻") + "：读取或工具调用被拒，请检查对应任务的权限";
  }
  db.prepare(
    "INSERT INTO workflow_receipts(run_id,completed_ms,report_json) VALUES(?,?,?) ON CONFLICT(run_id) DO UPDATE SET completed_ms=excluded.completed_ms,report_json=excluded.report_json WHERE workflow_receipts.completed_ms IS NULL",
  ).run(id, r.updated_ms, JSON.stringify(report));
  if (plan.acceptance) {
    const review = rows.findLast(
      (n) => defs.get(n.node_id).type === "review" && n.evidence_json && JSON.parse(n.evidence_json)?.writer,
    );
    const ev = review && JSON.parse(review.evidence_json);
    if (ev)
      db.prepare("UPDATE workflow_acceptance SET writer=?,fingerprint=?,updated_ms=? WHERE run_id=?").run(
        ev.writer,
        ev.fingerprint,
        r.updated_ms,
        id,
      );
  }
  enqueueNotification(db, plan, report);
}

export function readReport(id) {
  const row = getDb()
    .prepare(
      `
    SELECT t.report_json,a.state,child.run_id AS next_id FROM workflow_receipts t
    LEFT JOIN workflow_acceptance a ON a.run_id=t.run_id
    LEFT JOIN workflow_acceptance child ON child.parent_id=t.run_id
    WHERE t.run_id=?`,
    )
    .get(id);
  if (!row?.report_json) return null;
  const original = JSON.parse(row.report_json);
  return {
    ...original,
    currentStatus: original.status,
    ...deliveryPhase(row.state),
    ...(row.next_id ? { nextRunId: row.next_id } : {}),
  };
}

export function inboxRows(db, { projectKey = "", groupId = "", limit = 20 } = {}) {
  // Observe-only clients can read v16 databases that predate receipts.
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='workflow_receipts' AND type='table'").get()) return [];
  const native = db.prepare("SELECT 1 FROM sqlite_master WHERE name='workflow_push' AND type='table'").get()
    ? "(SELECT state FROM workflow_push p WHERE p.run_id=r.run_id)"
    : "NULL";
  const state = db.prepare("SELECT 1 FROM sqlite_master WHERE name='workflow_acceptance'").get()
    ? "(SELECT state FROM workflow_acceptance a WHERE a.run_id=r.run_id)"
    : "NULL";
  return db
    .prepare(
      `
      SELECT ${native} AS native, ${state} AS delivery_state,
        json_extract(r.plan_json,'$.notify') preference,
        COALESCE(json_extract(r.plan_json,'$.revision.groupId'),r.run_id) group_id,
        r.run_id,r.kind,r.status,t.completed_ms,
        json_extract(t.report_json,'$.headline') headline,json_extract(t.report_json,'$.jobs') jobs
      FROM workflow_receipts t JOIN workflow_runs r ON r.run_id=t.run_id
      WHERE t.completed_ms IS NOT NULL AND t.read_ms IS NULL AND (?='' OR r.project_key=?)
        AND (?='' OR COALESCE(json_extract(r.plan_json,'$.revision.groupId'),r.run_id)=?)
      ORDER BY t.completed_ms DESC,r.run_id LIMIT ?`,
    )
    .all(projectKey, projectKey, groupId, groupId, limit)
    .map((r) => ({
      runId: r.run_id,
      groupId: r.group_id,
      kind: r.kind,
      status: deliveryPhase(r.delivery_state)?.currentStatus ?? r.status,
      headline: deliveryPhase(r.delivery_state)?.headline ?? r.headline,
      native: r.native || null,
      quiet: r.preference === "off" || (r.preference === "attention" && r.status === "succeeded"),
      jobs: r.jobs,
      completedMs: r.completed_ms,
    }));
}

export function inbox(cwd) {
  const db = getDb();
  const keys = cwd === undefined ? null : resolveProjectKeys(resolveWorkingDir(cwd), { db });
  return { unread: inboxRows(db, { projectKey: keys?.repoRootKey || keys?.workspaceKey || "" }) };
}

export function acknowledge(id) {
  return runInTransaction((db) => {
    const r = db
      .prepare(
        "UPDATE workflow_receipts SET read_ms=COALESCE(read_ms,?) WHERE run_id=? AND completed_ms IS NOT NULL",
      )
      .run(Date.now(), id);
    if (!r.changes) throw Error("No completed workflow notification");
    return { runId: id, read: true };
  });
}

export async function waitForWorkflow(id, seconds = 60, { signal, onProgress } = {}) {
  if (!Number.isInteger(seconds) || seconds < 0 || seconds > 110) throw Error("wait_sec must be 0–110");
  const end = Date.now() + seconds * 1000;
  const query = getDb().prepare("SELECT status,expires_ms,updated_ms FROM workflow_runs WHERE run_id=?");
  let last = -1;
  do {
    signal?.throwIfAborted();
    const r = query.get(id);
    if (!r) throw Error("Unknown workflow");
    if (onProgress) {
      const update = progressSnapshot(id, getDb(), Math.max(last, 0));
      if (update.cursor > last) {
        last = update.cursor;
        onProgress({ progress: last, message: update.message });
      }
    }
    if (finished.has(r.status)) return { conditionMet: true, waitExpired: false };
    if (r.status === "paused" || (r.expires_ms || r.updated_ms + 30000) < Date.now())
      return {
        conditionMet: false,
        waitExpired: false,
        attention: r.status === "paused" ? "paused" : "lease_expired",
      };
    if (Date.now() >= end) return { conditionMet: false, waitExpired: true };
    await sleep(Math.min(500, Math.max(1, end - Date.now())), null, { signal });
  } while (true);
}
