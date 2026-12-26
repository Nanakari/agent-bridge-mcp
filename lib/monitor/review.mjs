/**
 * Cross-Request Review Snapshot Binding (Phase 3 / v1.12).
 *
 * Security & consistency invariants:
 * - Always issued INSIDE delivery/inspect locks from the EXACT `snap` & `targetState` shown to the operator (P0-01).
 * - Records live `snap.branch` AND `targetDirty` (P1-01).
 * - Observed drift permanently invalidates the review (`invalidateReviewOnDrift`) even if a preceding guard throws first (P1-01).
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

function normalizeSources(sources = []) {
  return sources.map((s) => ({
    path: String(s.path),
    branch: String(s.branch ?? ""),
    headCommit: String(s.headCommit ?? ""),
    patchDigest: String(s.patchDigest ?? ""),
    untrackedDigest: String(s.untrackedDigest ?? ""),
  }));
}

function sameSourceList(expected, actual) {
  if (!Array.isArray(expected) || !Array.isArray(actual) || expected.length !== actual.length) return false;
  for (let i = 0; i < expected.length; i++) {
    const a = expected[i];
    const b = actual[i];
    if (
      a.path !== String(b.path) ||
      a.branch !== String(b.branch ?? "") ||
      a.headCommit !== String(b.headCommit ?? "") ||
      a.patchDigest !== String(b.patchDigest ?? "") ||
      a.untrackedDigest !== String(b.untrackedDigest ?? "")
    ) {
      return false;
    }
  }
  return true;
}

export function issueReviewSnapshot({
  action,
  caller,
  targetRepoRoot,
  targetHead,
  targetDirty = false,
  requestedStrategy = null,
  sources = [],
  ttlMs = DEFAULT_REVIEW_TTL_MS,
}) {
  const now = Date.now();
  const reviewId = `rev-${crypto.randomBytes(12).toString("hex")}`;
  const rec = {
    reviewId,
    action,
    caller: String(caller || "unknown"),
    createdAt: now,
    expiresAt: now + ttlMs,
    targetRepoRoot: String(targetRepoRoot || ""),
    targetHead: String(targetHead || ""),
    targetDirty: Boolean(targetDirty),
    requestedStrategy: requestedStrategy ? String(requestedStrategy) : null,
    sources: normalizeSources(sources),
    consumedAt: null,
  };
  reviews.set(reviewId, rec);
  prune(now);
  return { reviewId, expiresAt: rec.expiresAt };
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

function hasDrifted(rec, { targetRepoRoot, targetHead, targetDirty = false, sources = [] }) {
  return (
    rec.targetRepoRoot !== String(targetRepoRoot || "") ||
    rec.targetHead !== String(targetHead || "") ||
    Boolean(targetDirty) !== Boolean(rec.targetDirty) ||
    !sameSourceList(rec.sources, sources)
  );
}

/**
 * Permanently revokes a review if drift is observed BEFORE a preceding check (like WORKTREE_DIRTY_TARGET or
 * checkApproval) throws, preventing reverting files from reviving a stale review_id (P1-01).
 */
export function invalidateReviewOnDrift(
  reviewId,
  { action, caller, targetRepoRoot, targetHead, targetDirty = false, requestedStrategy = null, sources = [] }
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
  if (hasDrifted(rec, { targetRepoRoot, targetHead, targetDirty, sources })) {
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
    requestedStrategy = null,
    sources = [],
    consume = true,
  }
) {
  const key = typeof reviewId === "string" ? reviewId.trim() : "";
  const rec = assertReviewUnconsumed(key, { action, caller, requestedStrategy });
  if (hasDrifted(rec, { targetRepoRoot, targetHead, targetDirty, sources })) {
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
