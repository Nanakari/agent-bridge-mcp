import { deliveryPhase, milestone, progressSnapshot } from "./progress.mjs";
import { sealReport, replay } from "./results.mjs";
import { randomUUID } from "node:crypto";
import { getDb, runInTransaction } from "../db.mjs";
import { resolveProjectKeys, redactSecrets } from "../paths.mjs";

export const LEASE_MS = 30000;
export const active = ["running", "cancelling", "stopping"];

export function createRun(plan, context, request = null, id = "wf-" + randomUUID()) {
  const now = Date.now();
  return runInTransaction((db) => {
    const existing = replay(db, request);
    if (existing) return existing;
    const keys = resolveProjectKeys(plan.cwd, { db });
    db.prepare(
      "INSERT INTO workflow_runs(run_id,project_key,kind,plan_json,context_hash,status,created_ms,updated_ms) VALUES(?,?,?,?,?,'running',?,?)",
    ).run(id, keys.repoRootKey || keys.workspaceKey, plan.kind, JSON.stringify(plan), context, now, now);
    if (plan.acceptance) {
      const parent = plan.revision?.parentId;
      if (parent) {
        const old = db
          .prepare(
            "UPDATE workflow_acceptance SET state='revised',updated_ms=? WHERE run_id=? AND state IN ('pending','held') AND patch_hash=?",
          )
          .run(now, parent, plan.revision.archive);
        if (!old.changes) throw Error("Candidate is no longer available for revision");
        db.prepare("DELETE FROM workflow_previews WHERE run_id=?").run(parent);
        milestone(db, parent, "revised", { detail: id });
        db.prepare("UPDATE workflow_receipts SET read_ms=COALESCE(read_ms,?) WHERE run_id=?").run(now, parent);
      }
      db.prepare("INSERT INTO workflow_acceptance(run_id,parent_id,updated_ms) VALUES(?,?,?)").run(
        id,
        parent || null,
        now,
      );
    }
    const insert = db.prepare("INSERT INTO workflow_nodes(run_id,node_id,status) VALUES(?,?,'pending')");
    for (const n of plan.nodes) insert.run(id, n.id);
    milestone(db, id, "started", {
      detail: plan.nodes.map((n) => n.id + " → " + (n.target || "check")).join(", "),
    });
    if (request)
      db.prepare("INSERT INTO workflow_receipts(run_id,request_hash,fingerprint) VALUES(?,?,?)").run(
        id,
        request.key,
        request.fingerprint,
      );
    return id;
  });
}

export function readRun(id, db = getDb()) {
  const row = db.prepare("SELECT * FROM workflow_runs WHERE run_id=?").get(id);
  if (!row) throw Error("Unknown workflow");
  return row;
}

export function readNodes(id, db = getDb()) {
  return db
    .prepare("SELECT * FROM workflow_nodes WHERE run_id=? ORDER BY rowid")
    .all(id)
    .map((n) => ({ id: n.node_id, status: n.status, jobId: n.job_id, evidence: JSON.parse(n.evidence_json) }));
}

export function viewRun(id, db = getDb()) {
  const r = readRun(id, db);
  const plan = JSON.parse(r.plan_json);
  const phase =
    plan.acceptance &&
    deliveryPhase(db.prepare("SELECT state FROM workflow_acceptance WHERE run_id=?").get(id)?.state);
  return {
    currentStatus: phase?.currentStatus ?? r.status,
    runId: id,
    groupId: plan.revision?.groupId || id,
    kind: r.kind,
    status: r.status,
    reason: r.reason,
    schedulerAlive: r.expires_ms > Date.now(),
    createdMs: r.created_ms,
    updatedMs: r.updated_ms,
    progress: progressSnapshot(id, db),
    notification: db.prepare("SELECT state,attempts,reason FROM workflow_push WHERE run_id=?").get(id) || null,
    nodes: readNodes(id, db),
  };
}

export function listRuns() {
  return getDb()
    .prepare("SELECT run_id FROM workflow_runs ORDER BY updated_ms DESC LIMIT 30")
    .all()
    .map(({ run_id }) => {
      const { nodes, progress, ...summary } = viewRun(run_id);
      return { ...summary, total: nodes.length, completed: nodes.filter((n) => n.status === "succeeded").length };
    });
}

export function transition(id, action, context) {
  return runInTransaction((db) => transitionTx(db, id, action, context));
}

export function transitionTx(db, id, action, context) {
  const row = readRun(id, db);
  if (row.context_hash !== context && action !== "cancel") throw Error("Caller or policy changed");
  const next = {
    pause: { running: "paused" },
    resume: { paused: "running" },
    cancel: { running: "cancelling", paused: "cancelling", cancelling: "cancelling", stopping: "cancelling" },
  }[action]?.[row.status];
  if (!next) throw Error("Invalid workflow transition from " + row.status);
  db.prepare("UPDATE workflow_runs SET status=?,updated_ms=? WHERE run_id=?").run(next, Date.now(), id);
  milestone(db, id, next);
}

export function claim(id, context) {
  const token = randomUUID();
  return runInTransaction((db) => {
    const row = readRun(id, db);
    if (!active.includes(row.status) || row.expires_ms > Date.now()) return null;
    if (row.status !== "cancelling" && row.context_hash !== context)
      throw Error("Cannot recover with a different caller, configuration or policy");
    db.prepare("UPDATE workflow_runs SET lease=?,expires_ms=? WHERE run_id=?").run(
      token,
      Date.now() + LEASE_MS,
      id,
    );
    if (row.lease) milestone(db, id, "recovered");
    return { id, token, plan: JSON.parse(row.plan_json) };
  });
}

export function checkLease(owner, db, expected = "running") {
  const row = readRun(owner.id, db);
  if (row.lease !== owner.token || row.expires_ms <= Date.now() || (expected && row.status !== expected))
    throw Error("Workflow lease or state changed");
  return row;
}

export function release(owner) {
  getDb()
    .prepare("UPDATE workflow_runs SET lease=NULL,expires_ms=0 WHERE run_id=? AND lease=?")
    .run(owner.id, owner.token);
}

export function setState(db, owner, status, reason = null) {
  const result = db
    .prepare("UPDATE workflow_runs SET status=?,reason=?,updated_ms=? WHERE run_id=? AND lease=?")
    .run(status, reason && redactSecrets(reason).slice(0, 500), Date.now(), owner.id, owner.token);
  if (!result.changes) throw Error("Workflow lease changed");
  milestone(db, owner.id, status);
  sealReport(db, owner.id);
}

export function updateNode(db, owner, node, status, evidence = node.evidence, jobId = node.jobId) {
  const result = db
    .prepare(
      "UPDATE workflow_nodes SET status=?,evidence_json=?,job_id=? WHERE run_id=? AND node_id=? AND status=? AND job_id IS ?",
    )
    .run(status, JSON.stringify(evidence ?? null), jobId, owner.id, node.id, node.status, node.jobId);
  if (!result.changes) throw Error("Stale workflow node");
  const target = jobId ? db.prepare("SELECT target FROM jobs WHERE job_id=?").get(jobId)?.target : null;
  milestone(db, owner.id, status, { node: node.id, job: jobId, target });
  db.prepare("UPDATE workflow_runs SET updated_ms=? WHERE run_id=?").run(Date.now(), owner.id);
}
