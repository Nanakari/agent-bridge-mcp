import { randomUUID } from "node:crypto";
import { getDb, runInTransaction } from "../db.mjs";
import { getCallerInfo, getSandboxPolicyInfo, enforceSandboxPolicy } from "../../core/execution.mjs";
import { normalizeWorkspaceKey, redactSecrets, redactUrlCredentials } from "../paths.mjs";
import { contextHash } from "./plan.mjs";
import { requestText } from "./automatic.mjs";
import { readRun, readNodes, createRun, viewRun } from "./store.mjs";
import { requestIdentity, replay, readReport } from "./results.mjs";
import { verificationProfile, snapshot, reviewManifest } from "./verification.mjs";
import { withCandidateLock, captureWorktreeReviewFingerprint, issueProof } from "../worktrees.mjs";
import {
  exportVersion,
  manifest,
  compareVersions,
  requiredCorrections,
  applyVersion,
  git,
  digest,
} from "./versions.mjs";
import { discoverChecks } from "./checks.mjs";
import { parkWorkflowReview, takeWorkflowReview, revokeReviewSnapshot } from "../monitor/review.mjs";
import { milestone } from "./progress.mjs";

const columns =
  "run_id,parent_id,state,updated_ms,writer,fingerprint,ref,manifest,patch_hash,applied_ms,rolled_back_ms";
function record(id, db = getDb()) {
  const r = db.prepare("SELECT " + columns + " FROM workflow_acceptance WHERE run_id=?").get(id);
  if (!r) throw Error("Expected a v1.19 development workflow");
  return r;
}
function bound(id) {
  const r = readRun(id);
  if (r.context_hash !== contextHash()) throw Error("Use the original workflow caller and policy");
  return JSON.parse(r.plan_json);
}

// A job resumed outside the workflow must not inherit its original quality verdict.
export function workflowForWriter(db, writer, owner) {
  if (!writer && !owner) return null;
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='workflow_acceptance'").get()) return null;
  return (
    db
      .prepare(
        "SELECT a.run_id FROM workflow_nodes n JOIN workflow_acceptance a ON a.run_id=n.run_id WHERE n.job_id IN (?,?) ORDER BY CASE WHEN n.job_id=? THEN 0 ELSE 1 END LIMIT 1",
      )
      .get(writer || null, owner || null, writer || null)?.run_id || null
  );
}

export function assessment(id, db = getDb()) {
  const a = record(id, db);
  const r = readRun(id, db);
  const plan = JSON.parse(r.plan_json);
  const nodes = readNodes(id, db);
  const review = nodes.findLast((n) => n.evidence?.writer)?.evidence;
  const check = nodes.findLast((n) => n.evidence?.checkHash)?.evidence;
  const stats = review?.stats || [];
  const corrections = review?.files ? requiredCorrections(db, plan.revision, review.files) : [];
  const verified =
    corrections.length === 0 &&
    r.status === "awaiting_delivery" &&
    review?.verdict === "pass" &&
    check?.result === "passed" &&
    check.checkHash === plan.checkHash &&
    review.fingerprint === check.fingerprint &&
    a.fingerprint === check.fingerprint &&
    a.writer === review.writer &&
    !!review.patchHash;
  const gate =
    verified && a.state === "pending"
      ? "ready"
      : a.state === "held" || check?.result === "unknown" || r.status === "running"
        ? "manual"
        : "blocked";
  return {
    runId: id,
    parentId: a.parent_id,
    writer: a.writer,
    state: a.state,
    gate,
    status: r.status,
    verified,
    corrections: corrections.length,
    fileCount: stats.length,
    added: stats.reduce((v, f) => v + f.added, 0),
    deleted: stats.reduce((v, f) => v + f.deleted, 0),
    binaryFiles: stats.filter((s) => s.binary).length,
    steps: check?.steps || [],
    review: review?.verdict || "unknown",
    checks: check?.result || "unknown",
    findings: review?.findings?.length || 0,
    changesSinceParent: review?.delta?.length || 0,
    elapsedMs: r.updated_ms - r.created_ms,
    profile: plan.profile,
    appliedMs: a.applied_ms,
    rolledBackMs: a.rolled_back_ms,
  };
}

export async function inspectAcceptance(id) {
  const info = assessment(id);
  const plan = bound(id);
  const a = record(id);
  const review = readNodes(id).findLast((n) => n.evidence?.writer)?.evidence;
  const history = [];
  let item = a;
  while (item && history.length < 50) {
    history.push({
      runId: item.run_id,
      state: item.state,
      archived: Boolean(item.patch_hash),
      updatedMs: item.updated_ms,
    });
    item = item.parent_id ? record(item.parent_id) : null;
  }
  const result = {
    ...info,
    history,
    files: review?.stats || [],
    delta: review?.delta || [],
    issues: review?.findings || [],
    report: readReport(id),
    reason: ["applying", "rolling_back"].includes(a.state)
      ? "操作未确认。待进程退出、锁过期后运行 workflow recover " + id + " 核对现场"
      : info.corrections
        ? "请先还原越界改动后再返工验收：" + requiredCorrections(getDb(), plan.revision, review.files).join(", ")
        : readRun(id).reason,
    discovered: [],
    snapshotCurrent: false,
  };
  try {
    result.discovered = discoverChecks(plan.cwd);
  } catch {
    result.discoveryUnavailable = true;
  }
  if (a.writer && ["pending", "held"].includes(a.state)) {
    try {
      verificationProfile(plan);
      const snap = await snapshot(plan, a.writer, a.fingerprint);
      result.snapshotCurrent = true;
      result.worktree = snap.cwd;
    } catch (err) {
      result.gate = "blocked";
      result.reason = err.message;
    }
  }
  return result;
}

function displayPatch(patch, hash) {
  if (!patch || digest(patch) !== hash) throw Error("Archived content cannot be verified");
  const limit = 16000;
  const raw = Buffer.from(patch)
    .subarray(0, limit)
    .toString("utf8")
    .replace(/GIT binary patch[\s\S]*?(?=\ndiff --git |$)/g, "[binary content omitted]");
  return { diff: redactUrlCredentials(redactSecrets(raw)), truncated: patch.length > limit };
}

export async function compareRevision(id) {
  const plan = bound(id);
  const current = record(id);
  const get = (key) => getDb().prepare("SELECT patch,patch_hash FROM workflow_acceptance WHERE run_id=?").get(key);
  const saved = get(id);
  let after;
  if (saved.patch) after = displayPatch(saved.patch, saved.patch_hash);
  else {
    if (!current.writer) throw Error("No version available");
    const now = await snapshot(plan, current.writer, current.fingerprint);
    const files = manifest(now.cwd, JSON.parse(await reviewManifest(plan, now)));
    const v = await exportVersion(now.cwd, plan.base, files);
    const review = readNodes(id).findLast((n) => n.evidence?.writer)?.evidence;
    if (!review?.patchHash) throw Error("Version was not captured");
    after = displayPatch(v.patch, review.patchHash);
  }
  const prev = current.parent_id ? get(current.parent_id) : null;
  return {
    runId: id,
    parentId: current.parent_id,
    base: plan.base,
    after,
    before: prev ? displayPatch(prev.patch, plan.revision.archive) : null,
  };
}

export function hold(id, on) {
  bound(id);
  return runInTransaction((db) => {
    const next = on ? "held" : "pending";
    const row = record(id, db);
    if (
      !["held", "pending"].includes(row.state) ||
      !row.writer ||
      !["blocked", "awaiting_delivery"].includes(readRun(id, db).status)
    )
      throw Error("No candidate available");
    if (db.prepare("SELECT operation FROM worktrees WHERE current_job_id=?").get(row.writer)?.operation)
      throw Error("Busy worktree");
    db.prepare("UPDATE workflow_acceptance SET state=?,updated_ms=? WHERE run_id=?").run(next, Date.now(), id);
    db.prepare("DELETE FROM workflow_previews WHERE run_id=?").run(id);
    milestone(db, id, next);
    return assessment(id, db);
  });
}

function pathList(list) {
  if (list === undefined) return;
  if (!Array.isArray(list) || !list.length || list.length > 128) throw Error("Expected relative paths");
  const out = list.map((x) => requestText(x, 300).replace(/\/$/, ""));
  if (
    out.some(
      (x) =>
        /[\\:\x00-\x1f*?]/.test(x) ||
        x.split("/").some((p) => !p || [".", "..", ".git"].includes(p.toLowerCase())),
    )
  )
    throw Error("Unsafe scope");
  return [...new Set(out)];
}

async function archive(id, root, cwd, ref) {
  const a = record(id);
  const plan = bound(id);
  const review = readNodes(id).findLast((n) => n.evidence?.writer)?.evidence;
  const files = manifest(cwd, JSON.parse(await reviewManifest(plan, { cwd })));
  const version = await exportVersion(cwd, plan.base, files);
  if (
    !review ||
    review.writer !== a.writer ||
    review.patchHash !== version.hash ||
    compareVersions(review.files, files).length ||
    normalizeWorkspaceKey(root) !== normalizeWorkspaceKey(plan.cwd)
  )
    throw Error("Reviewed bytes changed");
  const saved = getDb()
    .prepare(
      "UPDATE workflow_acceptance SET ref=?,manifest=?,patch=?,patch_hash=? WHERE run_id=? AND state IN ('pending','held')",
    )
    .run(ref, JSON.stringify(files), version.patch, version.hash, id);
  if (!saved.changes) throw Error("Version is already closed");
  return { files, hash: version.hash };
}

export async function revise(id, { note, scope, keep, request_key, confirm }, launch) {
  const plan = bound(id);
  if (confirm !== true) throw Error("Rework requires explicit confirmation");
  enforceSandboxPolicy("workspace-write");
  note = requestText(note, 2000);
  scope = pathList(scope);
  keep = pathList(keep);
  if (keep && scope) throw Error("Select either a rework scope or files to keep");
  const request = requestIdentity(request_key, { parent: id, note, scope, keep });
  const hit = replay(getDb(), request);
  if (hit) return { ...viewRun(hit), replayed: true };
  const a = record(id);
  if (
    !["pending", "held"].includes(a.state) ||
    !a.writer ||
    !["blocked", "awaiting_delivery"].includes(readRun(id).status)
  )
    throw Error("Only a current, undelivered version can be revised");
  const child = "wf-" + randomUUID();
  const created = await withCandidateLock(a.writer, async (row, root) => {
    const snap = await captureWorktreeReviewFingerprint({ job_id: a.writer, requireWrite: true });
    if (snap.snapshotFingerprint !== a.fingerprint || snap.targetDirty)
      throw Error("Candidate changed before rework");
    verificationProfile(plan);
    const { files, hash } = await archive(id, root, row.path, snap.targetRef);
    if (keep && (!keep.every((name) => files.some((f) => f.path === name)) || keep.length >= files.length))
      throw Error("Choose a strict subset of the previous version");
    const groupId = plan.revision?.groupId || id;
    const revision = {
      parentId: id,
      groupId,
      writer: a.writer,
      fingerprint: a.fingerprint,
      note,
      scope,
      keep,
      before: files,
      restore: requiredCorrections(getDb(), plan.revision, files),
      archive: hash,
    };
    const [coder, reviewer, verify] = plan.nodes;
    const next = {
      ...plan,
      revision,
      task: plan.task + "\nRevision: " + note + (keep ? "\nOnly deliver " + JSON.stringify(keep) : ""),
      nodes: [
        { ...coder, type: "revision", id: "revise", deps: [] },
        { ...reviewer, id: "review", deps: ["revise"] },
        { ...verify, id: "verify", deps: ["review"] },
      ],
    };
    if (next.task.length > 16000) throw Error("Revision chain too long, start a fresh request");
    return createRun(next, contextHash(), request, child);
  });
  if (created === child) await launch(child);
  return { ...viewRun(created), parentId: id, replayed: created !== child };
}

// Invoked under the existing worktree and repository locks, before approval
// consumption, and again immediately before the actual patch is installed.
export async function guardWorkflowDelivery(id, row, root, fp, prepare = false) {
  const a = record(id);
  const plan = bound(id);
  if (a.writer !== row.current_job_id || assessment(id).gate !== "ready" || a.fingerprint !== fp)
    throw Error("Workflow delivery requires current independent review and passing checks");
  verificationProfile(plan);
  if (prepare) {
    const snap = await captureWorktreeReviewFingerprint({ job_id: a.writer, requireWrite: true });
    if (snap.snapshotFingerprint !== fp || snap.targetDirty) throw Error("Target or candidate changed");
    await archive(id, root, row.path, snap.targetRef);
    const rec = getDb().prepare("SELECT patch,patch_hash FROM workflow_acceptance WHERE run_id=?").get(id);
    await applyVersion(root, rec);
  }
}

export function beginDelivery(id) {
  const row = getDb()
    .prepare(
      "UPDATE workflow_acceptance SET state='applying',updated_ms=? WHERE run_id=? AND state='pending' AND patch_hash IS NOT NULL",
    )
    .run(Date.now(), id);
  if (!row.changes) throw Error("Delivery state changed before applying patch");
}

export function commitDelivery(db, id) {
  const now = Date.now();
  const r = db
    .prepare(
      "UPDATE workflow_acceptance SET state='applied',applied_ms=?,updated_ms=? WHERE run_id=? AND state='applying' AND patch_hash IS NOT NULL",
    )
    .run(now, now, id);
  if (!r.changes) throw Error("Lost acceptance binding");
  db.prepare("UPDATE workflow_receipts SET read_ms=COALESCE(read_ms,?) WHERE run_id=?").run(now, id);
  db.prepare("DELETE FROM workflow_previews WHERE run_id=?").run(id);
  milestone(db, id, "applied");
}

export async function deliverCandidate(id, { review_id, approval_token, confirm }) {
  bound(id);
  const caller = getCallerInfo().caller;
  const apply = confirm === true;
  if (apply && (typeof review_id !== "string" || !review_id))
    throw Error("Obtain a fresh delivery preview before confirming");
  // Claim once before checking for drift. Reverting a changed target cannot revive a used ID.
  if (!apply) getDb().prepare("DELETE FROM workflow_previews WHERE run_id=?").run(id);
  const handle = apply ? takeWorkflowReview(getDb(), id, review_id, caller) : null;
  try {
    const card = await inspectAcceptance(id);
    if (card.gate !== "ready" || !card.snapshotCurrent) throw Error(card.reason || "Quality gate did not pass");
    const { applyMonitorWorktree } = await import("../monitor/delivery.mjs");
    const result = await applyMonitorWorktree({
      worktree_path: card.worktree,
      strategy: "patch",
      dry_run: !apply,
      review_id: handle ?? undefined,
      approval_token,
    });
    if (!apply) {
      parkWorkflowReview(getDb(), id, result.reviewId, caller);
      result.verification = { status: card.checks, source: "workflow" };
    }
    return result;
  } finally {
    if (handle) revokeReviewSnapshot(handle, { action: "apply", caller });
  }
}

export async function rollback(id, { review_id, confirm }, operator = false) {
  const plan = bound(id);
  const a = record(id);
  if (a.state !== "applied") throw Error("Only an applied version can be rolled back");
  const policy = getSandboxPolicyInfo();
  if (policy.invalidApplyApproval || policy.corruptConfig) throw Error("Invalid delivery policy");
  const human = policy.applyApproval === "require_human";
  if (confirm && human && (!operator || getCallerInfo().depth !== 0))
    throw Error("Human rollback confirmation required in the local CLI");
  return withCandidateLock(a.writer, async (row, root, token) => {
    const db = getDb();
    const rec = db.prepare("SELECT * FROM workflow_acceptance WHERE run_id=?").get(id);
    // Consume a matching ID before touching Git. If drift is observed, a later
    // undo of the user's edits cannot revive the previous confirmation.
    if (confirm === true) {
      const taken =
        typeof review_id === "string" &&
        db
          .prepare(
            "UPDATE workflow_acceptance SET rollback_key=NULL WHERE run_id=? AND state='applied' AND rollback_key=? AND expires_ms>?",
          )
          .run(id, digest(review_id), Date.now());
      if (!taken?.changes) throw Error("Fresh rollback preview required");
    } else {
      db.prepare("UPDATE workflow_acceptance SET rollback_key=NULL WHERE run_id=?").run(id);
    }
    const files = JSON.parse(rec.manifest);
    const guard = async () => {
      if (
        row.status !== "applied" ||
        rec.state !== "applied" ||
        row.applied_strategy !== "patch" ||
        normalizeWorkspaceKey(root) !== normalizeWorkspaceKey(plan.cwd)
      )
        throw Error("Delivery record changed");
      const ref = (await git(root, ["rev-parse", "--symbolic-full-name", "HEAD"])).trim();
      if (
        (await git(root, ["rev-parse", "HEAD"])).trim() !== plan.base ||
        ref !== (rec.ref || "HEAD") ||
        (await git(root, ["diff", "--cached", "--name-only", "-z", "HEAD"]))
      )
        throw Error("Branch, HEAD or index changed");
      const current = manifest(root, JSON.parse(await reviewManifest(plan, { cwd: root })));
      if (compareVersions(files, current).length)
        throw Error("Working tree changed after delivery. Rollback refused.");
      if (confirm === true && Date.now() >= rec.expires_ms) throw Error("Fresh rollback preview required");
    };
    await guard();
    await applyVersion(root, rec, {
      reverse: true,
      checkOnly: confirm !== true,
      guard: async () => {
        await guard();
        const changed = db
          .prepare(
            "UPDATE workflow_acceptance SET state='rolling_back',updated_ms=? WHERE run_id=? AND state='applied'",
          )
          .run(Date.now(), id);
        if (!changed.changes) throw Error("Lost rollback binding");
      },
    });
    if (confirm !== true) {
      const key = randomUUID();
      db.prepare("UPDATE workflow_acceptance SET rollback_key=?,expires_ms=? WHERE run_id=?").run(
        digest(key),
        Date.now() + 600000,
        id,
      );
      return {
        runId: id,
        reviewId: key,
        files: files.map((f) => f.path),
        requiresHumanApproval: human,
        dryRun: true,
      };
    }
    finishRollback(id, row, token);
    return { runId: id, state: "rolled_back", files: files.map((f) => f.path) };
  });
}

function finishRollback(id, row, token) {
  const now = Date.now();
  runInTransaction((tx) => {
    const ok = tx
      .prepare(
        "UPDATE worktrees SET status='preserved',applied_source_head=NULL,applied_patch_digest=NULL,applied_untracked_digest=NULL,applied_target_head=NULL,applied_strategy=NULL,applied_at=NULL,revision=revision+1 WHERE path=? AND operation_token=?",
      )
      .run(row.path, token);
    if (!ok.changes) throw Error("Lost rollback lock");
    const done = tx
      .prepare(
        "UPDATE workflow_acceptance SET state='rolled_back',rolled_back_ms=?,updated_ms=?,rollback_key=NULL WHERE run_id=? AND state='rolling_back'",
      )
      .run(now, now, id);
    if (!done.changes) throw Error("Lost rollback binding");
    milestone(tx, id, "rolled_back");
  });
}

// Only reconcile metadata. Never replay a write or undo a partially applied
// patch. The same locks and exact archive checks protect recovery and delivery.
export async function reconcileDelivery(id) {
  const plan = bound(id);
  const a = record(id);
  if (!["applying", "rolling_back"].includes(a.state)) throw Error("No interrupted delivery");
  return withCandidateLock(a.writer, async (row, root, token) => {
    const db = getDb();
    const rec = db.prepare("SELECT * FROM workflow_acceptance WHERE run_id=?").get(id);
    const applying = rec.state === "applying";
    if (
      rec.state !== a.state ||
      (applying
        ? !["preserved", "reviewing"].includes(row.status)
        : row.status !== "applied" || row.applied_strategy !== "patch") ||
      normalizeWorkspaceKey(root) !== normalizeWorkspaceKey(plan.cwd)
    )
      throw Error("Delivery record changed");
    const snap = await captureWorktreeReviewFingerprint({ job_id: a.writer, requireWrite: true });
    if (
      snap.targetHead !== plan.base ||
      snap.targetRef !== rec.ref ||
      !snap.snapshotComplete ||
      (await git(root, ["diff", "--cached", "--name-only", "-z", "HEAD"]))
    )
      throw Error("分支、基线或暂存区已变化，请人工核对，保留当前文件");
    const clean = snap.targetDirty === false;
    if (!clean) {
      const current = manifest(root, JSON.parse(await reviewManifest(plan, { cwd: root })));
      if (compareVersions(JSON.parse(rec.manifest), current).length)
        throw Error("目标内容与归档不一致，请人工核对部分写入或后续修改");
    }
    await applyVersion(root, rec, { reverse: !clean });
    if (applying && !clean) {
      if (snap.unsafeUntracked.length || snap.divergedFiles.length) throw Error("候选版本已变化，请人工核对");
      const review = readNodes(id).findLast((n) => n.evidence?.writer)?.evidence;
      const files = manifest(row.path, JSON.parse(await reviewManifest(plan, { cwd: row.path })));
      const version = await exportVersion(row.path, plan.base, files);
      if (
        review?.patchHash !== version.hash ||
        version.hash !== rec.patch_hash ||
        compareVersions(review.files, files).length
      )
        throw Error("候选版本已变化，请人工核对");
      issueProof(row, token, snap, plan.base, "patch", (tx) => commitDelivery(tx, id));
    } else if (!applying && clean) {
      finishRollback(id, row, token);
    } else {
      const state = applying ? "pending" : "applied";
      runInTransaction((tx) => {
        const updated = tx
          .prepare("UPDATE workflow_acceptance SET state=?,updated_ms=? WHERE run_id=? AND state=?")
          .run(state, Date.now(), id, rec.state);
        if (!updated.changes) throw Error("Lost recovery binding");
        milestone(tx, id, "recovered", { detail: state });
      });
    }
    return { ...viewRun(id), report: readReport(id), acceptance: assessment(id) };
  });
}
