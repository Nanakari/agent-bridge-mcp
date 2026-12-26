/**
 * Constrained Monitor UI Write Commands (Phase 2 / v1.11).
 *
 * Security invariants:
 * - Strict parameter allowlist; forbids internal overrides (senderOverride, authorOverride, bypassClaimGuard, linkedJobId, worktreePath).
 * - `appBoardPost` enforces transactional `request_key` idempotency in `app_idempotency`.
 * - `appBoardUpdate` requires `expected_revision` so stale UI edits always hit REVISION_CONFLICT.
 */

import crypto from "node:crypto";
import { runInTransaction } from "../db.mjs";
import { insertBoardItemTx, updateBoardItem } from "../board.mjs";
import { BridgeError } from "../errors.mjs";
import { validateBoardPostArgs, validateBoardUpdateArgs } from "./contracts.mjs";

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

export function appBoardPost(args = {}) {
  const clean = validateBoardPostArgs(args);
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
    const existing = db
      .prepare(`SELECT fingerprint, response_json FROM app_idempotency WHERE scope = 'app_board_post' AND request_key = ?`)
      .get(clean.requestKey);
    if (existing) {
      if (existing.fingerprint !== fingerprint) {
        throw new BridgeError(
          "IDEMPOTENCY_CONFLICT",
          `request_key "${clean.requestKey}" was already used with different board post arguments.`
        );
      }
      const saved = parseJsonSafe(existing.response_json);
      return { ...saved, deduplicated: true };
    }

    let resolvedWorktreePath = null;
    if (clean.jobId) {
      const jobRow = db.prepare(`SELECT job_id, worktree_id, meta_json FROM jobs WHERE job_id = ?`).get(clean.jobId);
      if (!jobRow) {
        throw new BridgeError("JOB_NOT_FOUND", `Job not found: ${clean.jobId}`, { jobId: clean.jobId });
      }
      const meta = parseJsonSafe(jobRow.meta_json);
      resolvedWorktreePath = jobRow.worktree_id || meta?.worktree?.path || null;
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
      INSERT INTO app_idempotency (scope, request_key, fingerprint, response_json, created_at)
      VALUES ('app_board_post', ?, ?, ?, ?)
    `).run(clean.requestKey, fingerprint, JSON.stringify(payload), new Date().toISOString());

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
