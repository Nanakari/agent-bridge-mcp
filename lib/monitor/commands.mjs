/**
 * Constrained Monitor UI Write Commands (Phase 2 / v1.12.1).
 *
 * Security invariants:
 * - Strict parameter allowlist; forbids internal overrides (senderOverride, authorOverride, bypassClaimGuard, linkedJobId, worktreePath).
 * - `appBoardPost` enforces caller-scoped, TTL-bounded transactional `request_key` idempotency in `app_idempotency` (P2-N02).
 * - `appBoardUpdate` requires `expected_revision` so stale UI edits always hit REVISION_CONFLICT.
 */

import crypto from "node:crypto";
import { runInTransaction } from "../db.mjs";
import { insertBoardItemTx, updateBoardItem } from "../board.mjs";
import { authorizeManagedWorktree } from "../worktrees.mjs";
import { getCallerInfo } from "../../core/execution.mjs";
import { BridgeError } from "../errors.mjs";
import { validateBoardPostArgs, validateBoardUpdateArgs } from "./contracts.mjs";

const APP_IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;
const APP_IDEMPOTENCY_GC_BATCH = 200;

function stableHash(obj) {
  return crypto.createHash("sha256").update(JSON.stringify(obj)).digest("hex");
}

function parseJsonSafe(raw) {
  try {
    return JSON.parse(raw || "{}") || {};
  } catch {
    return {};
  }
}

export function appBoardPost(args = {}, internalOpts = {}) {
  const clean = validateBoardPostArgs(args);
  const caller = getCallerInfo().caller || "unknown";
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const expiresAt = nowMs + APP_IDEMPOTENCY_TTL_MS;
  const hasWorktreeOverride =
    internalOpts && typeof internalOpts === "object" && Object.hasOwn(internalOpts, "resolvedWorktreePathOverride");

  const fingerprint = stableHash({
    title: clean.title,
    content: clean.content,
    to: clean.to,
    kind: clean.kind,
    tags: clean.tags,
    workspace: clean.workspace,
    job_id: clean.jobId,
  });

  return runInTransaction((db) => {
    // Bounded opportunistic GC of expired app_idempotency entries
    db.prepare(`
      DELETE FROM app_idempotency
      WHERE rowid IN (
        SELECT rowid FROM app_idempotency
        WHERE expires_at > 0 AND expires_at <= ?
        LIMIT ?
      )
    `).run(nowMs, APP_IDEMPOTENCY_GC_BATCH);

    const existing = db
      .prepare(`
        SELECT fingerprint, response_json, expires_at
        FROM app_idempotency
        WHERE caller = ? AND scope = 'app_board_post' AND request_key = ?
      `)
      .get(caller, clean.requestKey);
    if (existing) {
      const isExpired = Number(existing.expires_at || 0) > 0 && Number(existing.expires_at) <= nowMs;
      if (!isExpired) {
        if (existing.fingerprint !== fingerprint) {
          throw new BridgeError(
            "IDEMPOTENCY_CONFLICT",
            `request_key "${clean.requestKey}" was already used with different board post arguments.`
          );
        }
        const saved = parseJsonSafe(existing.response_json);
        return { ...saved, deduplicated: true };
      }
      db.prepare(`DELETE FROM app_idempotency WHERE caller = ? AND scope = 'app_board_post' AND request_key = ?`).run(
        caller,
        clean.requestKey
      );
    }

    let resolvedWorktreePath = null;
    if (clean.jobId) {
      const jobRow = db.prepare(`SELECT job_id, worktree_id, meta_json FROM jobs WHERE job_id = ?`).get(clean.jobId);
      if (!jobRow) {
        throw new BridgeError("JOB_NOT_FOUND", `Job not found: ${clean.jobId}`, { jobId: clean.jobId });
      }
      if (hasWorktreeOverride) {
        // R2-P1-06: Respect caller's pre-verified authorization decision (including explicit null!)
        // so unauthorized worktree paths are NEVER re-attached from raw job metadata.
        resolvedWorktreePath = internalOpts.resolvedWorktreePathOverride || null;
      } else {
        const meta = parseJsonSafe(jobRow.meta_json);
        const candidatePath = jobRow.worktree_id || meta?.worktree?.path || null;
        if (candidatePath) {
          try {
            const auth = authorizeManagedWorktree({ worktree_path: candidatePath, requireWrite: false });
            resolvedWorktreePath = auth.row.status !== "cleaned" ? auth.resolvedPath : null;
          } catch {
            resolvedWorktreePath = null;
          }
        }
      }
    }

    const item = insertBoardItemTx(db, {
      title: clean.title,
      content: clean.content,
      to: clean.to,
      kind: clean.kind,
      tags: clean.tags,
      workspace: clean.workspace,
      linkedJobId: clean.jobId,
      worktreePath: resolvedWorktreePath,
    });

    const seqRow = db
      .prepare(`SELECT MIN(seq) AS firstSeq, MAX(seq) AS latestSeq FROM board_events WHERE item_id = ?`)
      .get(item.id);
    const payload = {
      ok: true,
      deduplicated: false,
      item: {
        ...item,
        firstSeq: Number(seqRow?.firstSeq || 0),
        latestSeq: Number(seqRow?.latestSeq || 0),
      },
    };

    db.prepare(`
      INSERT INTO app_idempotency (caller, scope, request_key, fingerprint, response_json, created_at, expires_at)
      VALUES (?, 'app_board_post', ?, ?, ?, ?, ?)
    `).run(caller, clean.requestKey, fingerprint, JSON.stringify(payload), nowIso, expiresAt);

    return payload;
  });
}

export function appBoardUpdate(args = {}) {
  const clean = validateBoardUpdateArgs(args);
  const item = updateBoardItem({
    id: clean.id,
    expected_revision: clean.expectedRevision,
    ...(clean.comment !== undefined ? { comment: clean.comment } : {}),
    ...(clean.status !== undefined ? { status: clean.status } : {}),
    ...(clean.to !== undefined ? { to: clean.to } : {}),
    ...(clean.claim ? { claim: true } : {}),
    ...(clean.releaseClaim ? { release_claim: true } : {}),
  });
  return { ok: true, item };
}
