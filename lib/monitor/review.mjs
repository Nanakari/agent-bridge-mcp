/**
 * Cross-Request Review Snapshot Binding (Phase 3 / v1.12.1).
 *
 * Security & consistency invariants:
 * - Always issued INSIDE delivery/inspect locks from the EXACT `snap` & `targetState` shown to the operator (P0-01 / P1-N01).
 * - Exposes a deterministic `snapshotFingerprint` shared by Inspect, Preflight, Apply, Integrate, and Cleanup (P1-N02).
 * - Records live `snap.branch`, `targetDirty`, `targetRef`, `targetDetached`, `unsafeUntracked`, `divergedFiles`, `retainedPaths`, and `snapshotComplete` (P1-N03 / P1-N04).
 * - Observed drift OR pre-check snapshot failure permanently invalidates the review (`invalidateReviewOnDrift` / `revokeReviewSnapshot`) so reverting files can NEVER revive a stale `review_id`.
 * - Does NOT act as human authorization under `require_human` (CLI `worktree_approvals` remains mandatory).
 * - Bounded in-memory LRU (`MAX_REVIEWS = 100`, 5-minute TTL).
 */

import crypto from "node:crypto";
import { BridgeError } from "../errors.mjs";

const MAX_REVIEWS = 100;
const DEFAULT_REVIEW_TTL_MS = 5 * 60 * 1000;

const reviews = new Map();

function prune(now = Date.now()) {
  for (const [id, rec] of reviews.entries()) {
    if (rec.expiresAt <= now || rec.consumedAt !== null) {
      reviews.delete(id);
    }
  }
  while (reviews.size > MAX_REVIEWS) {
    const oldest = reviews.keys().next().value;
    if (oldest !== undefined) reviews.delete(oldest);
    else break;
  }
}

function normalizeStringList(list) {
  if (!Array.isArray(list)) return [];
  return [...new Set(list.map((v) => String(v ?? "")))].sort();
}

function normalizeUnsafeList(list) {
  if (!Array.isArray(list)) return [];
  return list
    .map((item) =>
      typeof item === "string"
        ? { relPath: item, reason: "" }
        : { relPath: String(item?.relPath ?? ""), reason: String(item?.reason ?? "") }
    )
    .sort((a, b) => a.relPath.localeCompare(b.relPath) || a.reason.localeCompare(b.reason));
}

function normalizeSources(sources = []) {
  return sources.map((s) => ({
    path: String(s.path),
    branch: String(s.branch ?? ""),
    headCommit: String(s.headCommit ?? ""),
    patchDigest: String(s.patchDigest ?? ""),
    untrackedDigest: String(s.untrackedDigest ?? ""),
    unsafeUntracked: normalizeUnsafeList(s.unsafeUntracked),
    divergedFiles: normalizeStringList(s.divergedFiles),
    retainedPaths: normalizeStringList(s.retainedPaths),
    snapshotComplete: s.snapshotComplete !== false,
  }));
}

export function computeSnapshotFingerprint({
  targetRepoRoot = "",
  targetHead = "",
  targetDirty = false,
  targetRef = null,
  targetDetached = false,
  sources = [],
}) {
  const canonical = {
    v: 2,
    targetRepoRoot: String(targetRepoRoot || ""),
    targetHead: String(targetHead || ""),
    targetDirty: Boolean(targetDirty),
    targetRef: targetRef == null ? null : String(targetRef),
    targetDetached: Boolean(targetDetached),
    sources: normalizeSources(sources),
  };
  return crypto.createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

function sameSourceList(expected, actual) {
  const normActual = normalizeSources(actual);
  if (!Array.isArray(expected) || expected.length !== normActual.length) return false;
  return JSON.stringify(expected) === JSON.stringify(normActual);
}

export function issueReviewSnapshot({
  action,
  caller,
  targetRepoRoot,
  targetHead,
  targetDirty = false,
  targetRef = null,
  targetDetached = false,
  requestedStrategy = null,
  sources = [],
  ttlMs = DEFAULT_REVIEW_TTL_MS,
}) {
  const now = Date.now();
  const reviewId = `rev-${crypto.randomBytes(12).toString("hex")}`;
  const normalizedSources = normalizeSources(sources);
  const snapshotFingerprint = computeSnapshotFingerprint({
    targetRepoRoot,
    targetHead,
    targetDirty,
    targetRef,
    targetDetached,
    sources: normalizedSources,
  });
  const rec = {
    reviewId,
    snapshotFingerprint,
    action,
    caller: String(caller || "unknown"),
    createdAt: now,
    expiresAt: now + ttlMs,
    targetRepoRoot: String(targetRepoRoot || ""),
    targetHead: String(targetHead || ""),
    targetDirty: Boolean(targetDirty),
    targetRef: targetRef == null ? null : String(targetRef),
    targetDetached: Boolean(targetDetached),
    requestedStrategy: requestedStrategy ? String(requestedStrategy) : null,
    sources: normalizedSources,
    consumedAt: null,
  };
  reviews.set(reviewId, rec);
  prune(now);
  return { reviewId, expiresAt: rec.expiresAt, snapshotFingerprint };
}

export function assertReviewUnconsumed(reviewId, { action, caller, requestedStrategy = null }) {
  const now = Date.now();
  if (typeof reviewId !== "string" || !reviewId.trim()) {
    throw new BridgeError("REVIEW_INVALID", "Missing `review_id`. Run preflight/inspect before formal action.");
  }
  const rec = reviews.get(reviewId.trim());
  if (!rec || rec.consumedAt !== null || rec.expiresAt <= now) {
    throw new BridgeError("REVIEW_INVALID", "Review snapshot is missing, expired, or already consumed. Repeat preflight.");
  }
  if (
    rec.action !== action ||
    rec.caller !== String(caller || "unknown") ||
    rec.requestedStrategy !== (requestedStrategy ? String(requestedStrategy) : null)
  ) {
    throw new BridgeError("REVIEW_INVALID", "Review snapshot does not match requested action, caller, or strategy.");
  }
  return rec;
}

// CLI preflight and confirmation run in separate processes. Transfer the
// exact locked snapshot, never a human approval. Only the latest preview per
// workflow is valid. Ordinary Monitor reviews remain strictly process-local.
export function parkWorkflowReview(db, runId, reviewId, caller) {
  const rec = assertReviewUnconsumed(reviewId, { action: "apply", caller, requestedStrategy: "patch" });
  reviews.delete(reviewId);
  const { reviewId: omitted, ...snapshot } = rec;
  const key = crypto.createHash("sha256").update(reviewId).digest("hex");
  const saved = db.prepare(`
    INSERT OR REPLACE INTO workflow_previews(run_id,token_hash,expires_ms,snapshot_json)
    SELECT run_id,?,?,? FROM workflow_acceptance
    WHERE run_id=? AND state='pending' AND fingerprint=?
  `).run(key, rec.expiresAt, JSON.stringify(snapshot), runId, rec.snapshotFingerprint);
  if (!saved.changes) throw new BridgeError("REVIEW_STALE", "Candidate changed. Repeat preflight.");
}

export function takeWorkflowReview(db, runId, reviewId, caller) {
  const key = crypto.createHash("sha256").update(reviewId).digest("hex");
  const now = Date.now();
  const row = db.prepare(`
    DELETE FROM workflow_previews WHERE run_id=? AND token_hash=? AND expires_ms>?
    RETURNING snapshot_json
  `).get(runId, key, now);
  if (!row) throw new BridgeError("REVIEW_INVALID", "Expired, replaced or used delivery preview. Repeat workflow deliver.");
  const rec = JSON.parse(row.snapshot_json);
  if (rec.action !== "apply" || rec.requestedStrategy !== "patch" ||
      rec.caller !== String(caller || "unknown") || rec.consumedAt !== null || rec.expiresAt <= now) {
    throw new BridgeError("REVIEW_INVALID", "Delivery preview does not match the current caller or strategy.");
  }
  // A private handle prevents a parallel app call from consuming the public ID.
  const handle = `rev-${crypto.randomBytes(12).toString("hex")}`;
  reviews.set(handle, { ...rec, reviewId: handle });
  prune(now);
  return handle;
}

function hasDrifted(
  rec,
  {
    targetRepoRoot,
    targetHead,
    targetDirty = false,
    targetRef = null,
    targetDetached = false,
    sources = [],
  }
) {
  return (
    rec.targetRepoRoot !== String(targetRepoRoot || "") ||
    rec.targetHead !== String(targetHead || "") ||
    Boolean(targetDirty) !== Boolean(rec.targetDirty) ||
    (targetRef == null ? null : String(targetRef)) !== rec.targetRef ||
    Boolean(targetDetached) !== Boolean(rec.targetDetached) ||
    !sameSourceList(rec.sources, sources)
  );
}

/**
 * Unconditionally revokes a review when a formal action encounters an unverifiable snapshot or fatal pre-check error (P1-N03).
 */
export function revokeReviewSnapshot(reviewId, { action = null, caller = null } = {}) {
  if (typeof reviewId !== "string" || !reviewId.trim()) return false;
  const key = reviewId.trim();
  const rec = reviews.get(key);
  if (!rec) return false;
  if (action && rec.action !== action) return false;
  if (caller && rec.caller !== String(caller)) return false;
  rec.consumedAt = Date.now();
  reviews.delete(key);
  return true;
}

/**
 * Permanently revokes a review if drift is observed BEFORE a preceding check (like WORKTREE_DIRTY_TARGET or
 * checkApproval) throws, preventing reverting files from reviving a stale review_id (P1-01 / P1-N03).
 */
export function invalidateReviewOnDrift(
  reviewId,
  {
    action,
    caller,
    targetRepoRoot,
    targetHead,
    targetDirty = false,
    targetRef = null,
    targetDetached = false,
    requestedStrategy = null,
    sources = [],
  }
) {
  if (typeof reviewId !== "string" || !reviewId.trim()) return false;
  const key = reviewId.trim();
  const rec = reviews.get(key);
  if (!rec || rec.consumedAt !== null || rec.expiresAt <= Date.now()) return false;
  if (
    rec.action !== action ||
    rec.caller !== String(caller || "unknown") ||
    rec.requestedStrategy !== (requestedStrategy ? String(requestedStrategy) : null)
  ) {
    return false;
  }
  if (hasDrifted(rec, { targetRepoRoot, targetHead, targetDirty, targetRef, targetDetached, sources })) {
    rec.consumedAt = Date.now();
    reviews.delete(key);
    return true;
  }
  return false;
}

export function verifyAndConsumeReviewSnapshot(
  reviewId,
  {
    action,
    caller,
    targetRepoRoot,
    targetHead,
    targetDirty = false,
    targetRef = null,
    targetDetached = false,
    requestedStrategy = null,
    sources = [],
    consume = true,
  }
) {
  const key = typeof reviewId === "string" ? reviewId.trim() : "";
  const rec = assertReviewUnconsumed(key, { action, caller, requestedStrategy });
  if (hasDrifted(rec, { targetRepoRoot, targetHead, targetDirty, targetRef, targetDetached, sources })) {
    rec.consumedAt = Date.now();
    reviews.delete(key);
    throw new BridgeError(
      "REVIEW_STALE",
      "Source worktree or target repository changed after preflight. Review and preflight again."
    );
  }
  if (consume) {
    rec.consumedAt = Date.now();
    reviews.delete(key);
  }
  return rec;
}
