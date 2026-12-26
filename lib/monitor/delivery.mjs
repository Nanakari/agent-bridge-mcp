/**
 * Delivery Console Projections & Safe Orchestration (Phase 3 / v1.12).
 *
 * Security & correctness invariants:
 * - `listMonitorWorktrees`: pure SQLite metadata projection (0 Git calls); joins latest job lineage (`currentJobId`, `currentAttempt`),
 *   scopes `counts` to active `group_id`/`ungrouped` filter, and derives `returnableBoard` strictly from `board_linked_item_id`.
 * - `inspectMonitorWorktree` / `applyMonitorWorktree` / `integrateMonitorWorktrees` / `cleanupMonitorWorktree`:
 *   issue & verify `review_id` strictly INSIDE delivery/inspect locks from the EXACT `snap` & `targetState` (P0-01 / P1-01).
 * - Under `require_human`, `applyMonitorWorktree` enforces CLI-issued `approval_token` via `checkApproval` and NEVER issues tokens.
 * - `cleanupMonitorWorktree`: strictly `force: false`. NEVER accepts or passes `force: true`.
 * - `returnMonitorWorktree`: atomically writes Board review comment & creates resumed job in ONE SQLite transaction,
 *   isolates idempotency fingerprint from plain `job_resume`, and preserves exact `boardCommentRecorded` across replay (P1-06).
 * - Deep-sanitizes `approval_token` across error messages, stacks, and nested details (P1-03).
 */

import { getDb } from "../db.mjs";
import { getCallerInfo, getSandboxPolicyInfo } from "../../core/execution.mjs";
import { loadBridgeConfig } from "../../core/config.mjs";
import {
  inspectManagedWorktree,
  applyManagedWorktree,
  integrateManagedWorktrees,
  cleanupManagedWorktree,
} from "../worktrees.mjs";
import { getJobStatus, resumeJobSession } from "../jobs.mjs";
import { BridgeError } from "../errors.mjs";
import {
  encodeMonitorCursor,
  validateWorktreeListArgs,
  validateWorktreeInspectArgs,
  validateWorktreeApplyArgs,
  validateWorktreeIntegrateArgs,
  validateWorktreeReturnArgs,
  validateWorktreeCleanupArgs,
} from "./contracts.mjs";
import {
  assertReviewUnconsumed,
  invalidateReviewOnDrift,
  issueReviewSnapshot,
  verifyAndConsumeReviewSnapshot,
} from "./review.mjs";

function parseJson(raw, fallback = null) {
  try {
    return JSON.parse(raw || "") ?? fallback;
  } catch {
    return fallback;
  }
}

function buildCliApproveCommand(worktreePath, strategy) {
  const quoted = "'" + String(worktreePath).replaceAll("'", "''") + "'";
  return `agent-bridge worktree approve --worktree ${quoted} --strategy ${strategy} --json`;
}

function snapToReviewSource(row, snap) {
  return {
    path: row.path,
    branch: snap?.branch ?? "",
    headCommit: snap?.headCommit ?? "",
    patchDigest: snap?.patchDigest ?? "",
    untrackedDigest: snap?.untrackedDigest ?? "",
  };
}

function redactSecretDeep(val, secret, seen = new WeakSet()) {
  if (!secret || val == null) return val;
  if (typeof val === "string") {
    return val.includes(secret) ? val.replaceAll(secret, "[REDACTED_TOKEN]") : val;
  }
  if (typeof val !== "object") return val;
  if (seen.has(val)) return val;
  seen.add(val);
  if (Array.isArray(val)) {
    for (let i = 0; i < val.length; i++) {
      val[i] = redactSecretDeep(val[i], secret, seen);
    }
    return val;
  }
  for (const key of Object.keys(val)) {
    try {
      val[key] = redactSecretDeep(val[key], secret, seen);
    } catch {}
  }
  return val;
}

function sanitizeTokenError(err, approvalToken) {
  if (!approvalToken || !err || typeof err !== "object") return err;
  if (typeof err.message === "string" && err.message.includes(approvalToken)) {
    err.message = err.message.replaceAll(approvalToken, "[REDACTED_TOKEN]");
  }
  if (typeof err.stack === "string" && err.stack.includes(approvalToken)) {
    err.stack = err.stack.replaceAll(approvalToken, "[REDACTED_TOKEN]");
  }
  if (err.details !== undefined) {
    err.details = redactSecretDeep(err.details, approvalToken);
  }
  if (err.cause && typeof err.cause === "object") {
    sanitizeTokenError(err.cause, approvalToken);
  }
  return err;
}

export function listMonitorWorktrees(args = {}) {
  const { groupId, ungrouped, status, cursor, limit } = validateWorktreeListArgs(args);
  const db = getDb();

  const cte = `
    WITH wt_latest_job AS (
      SELECT
        w.path AS wt_path,
        j.job_id,
        j.group_id,
        j.target,
        j.status,
        j.attempt,
        j.board_linked_item_id,
        j.board_item_id,
        j.meta_json,
        ROW_NUMBER() OVER (
          PARTITION BY w.path
          ORDER BY j.attempt DESC, j.created_at DESC, j.rowid DESC
        ) AS rn
      FROM worktrees w
      JOIN jobs j ON j.worktree_id = w.path OR j.job_id = w.owner_job_id
    )
  `;

  const scopeWhere = [];
  const scopeBinds = [];
  if (groupId) {
    scopeWhere.push("lj.group_id = ?");
    scopeBinds.push(groupId);
  } else if (ungrouped) {
    scopeWhere.push("lj.group_id IS NULL");
  }

  const listWhere = [...scopeWhere];
  const listBinds = [...scopeBinds];
  if (status === "review_pending") {
    listWhere.push("w.status IN ('preserved', 'reviewing')");
  } else if (status) {
    listWhere.push("w.status = ?");
    listBinds.push(status);
  } else {
    listWhere.push("w.status != 'cleaned'");
  }

  const sql = `
    ${cte}
    SELECT
      w.path, w.branch, w.repo_root AS repoRoot, w.base_commit AS baseCommit,
      w.owner_job_id AS ownerJobId, w.owner_caller AS ownerCaller,
      w.status, w.kind, w.sources_json AS sourcesJson, w.baseline_json AS baselineJson,
      w.applied_target_head AS appliedTargetHead, w.applied_strategy AS appliedStrategy,
      w.applied_at AS appliedAt, w.created_at AS createdAt, w.updated_at AS updatedAt,
      lj.job_id AS currentJobId,
      lj.attempt AS currentAttempt,
      lj.group_id AS groupId,
      lj.target AS jobTarget,
      lj.status AS jobStatus,
      lj.board_linked_item_id AS boardLinkedItemId,
      lj.meta_json AS jobMetaJson
    FROM worktrees w
    LEFT JOIN wt_latest_job lj ON lj.wt_path = w.path AND lj.rn = 1
    ${listWhere.length ? "WHERE " + listWhere.join(" AND ") : ""}
    ORDER BY w.updated_at DESC, w.path DESC
  `;
  let rows = db.prepare(sql).all(...listBinds);

  const countRows = db
    .prepare(`
      ${cte}
      SELECT w.status AS status, COUNT(*) AS cnt
      FROM worktrees w
      LEFT JOIN wt_latest_job lj ON lj.wt_path = w.path AND lj.rn = 1
      ${scopeWhere.length ? "WHERE " + scopeWhere.join(" AND ") : ""}
      GROUP BY w.status
    `)
    .all(...scopeBinds);
  const counts = { reviewPending: 0, active: 0, applied: 0, cleanupRequired: 0, cleaned: 0, total: 0 };
  for (const c of countRows) {
    const n = Number(c.cnt || 0);
    counts.total += n;
    if (c.status === "preserved" || c.status === "reviewing") counts.reviewPending += n;
    else if (c.status === "cleanup_required") counts.cleanupRequired += n;
    else if (Object.prototype.hasOwnProperty.call(counts, c.status)) counts[c.status] += n;
  }

  if (cursor) {
    rows = rows.filter((r) => {
      const k = String(r.updatedAt || "");
      return k < cursor.sortKey || (k === cursor.sortKey && String(r.path) < cursor.id);
    });
  }
  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  const nextCursor =
    hasMore && page.length > 0 ? encodeMonitorCursor(page[page.length - 1].updatedAt || "", page[page.length - 1].path) : null;

  // P1-07: Batch load ONLY strictly bound `board_linked_item_id` (NEVER fall back to read-only notification `board_item_id`)
  const boardIds = [
    ...new Set(
      page
        .map((r) => r.boardLinkedItemId)
        .filter((id) => typeof id === "string" && id.length > 0)
    ),
  ];
  const boardMap = new Map();
  if (boardIds.length > 0) {
    const placeholders = boardIds.map(() => "?").join(",");
    const bRows = db
      .prepare(`SELECT id, title, status, revision, archived_at, linked_job_id FROM board_items WHERE id IN (${placeholders})`)
      .all(...boardIds);
    for (const b of bRows) boardMap.set(b.id, b);
  }

  const cfg = loadBridgeConfig();
  const sp = getSandboxPolicyInfo();
  const policy = {
    applyApproval: sp.applyApproval,
    maxSandbox: sp.maxSandbox,
    corruptConfig: Boolean(cfg?._meta?.corrupt),
    invalidApplyApproval: Boolean(sp.invalidApplyApproval),
  };

  const items = page.map((r) => {
    const meta = parseJson(r.jobMetaJson, {});
    const baseline = parseJson(r.baselineJson, null);
    const sources = parseJson(r.sourcesJson, null);
    const currentJobId = r.currentJobId || r.ownerJobId || null;
    const currentAttempt = r.currentAttempt ? Number(r.currentAttempt) : null;
    const linkedBoardId = r.boardLinkedItemId || null;
    const b = linkedBoardId ? boardMap.get(linkedBoardId) || null : null;
    const activeBoard = b && !b.archived_at ? b : null;
    const boardMatchesCurrentJob =
      Boolean(activeBoard) && (!activeBoard.linked_job_id || activeBoard.linked_job_id === currentJobId);
    const boardProjection = activeBoard
      ? {
          id: activeBoard.id,
          title: activeBoard.title,
          status: activeBoard.status,
          revision: Number(activeBoard.revision),
          linkedJobId: activeBoard.linked_job_id || null,
          superseded: !boardMatchesCurrentJob,
        }
      : null;

    return {
      path: r.path,
      branch: r.branch,
      repoRoot: r.repoRoot,
      baseCommit: r.baseCommit,
      ownerJobId: r.ownerJobId || null,
      currentJobId,
      currentAttempt,
      ownerCaller: r.ownerCaller || null,
      groupId: r.groupId || null,
      jobTarget: r.jobTarget || null,
      jobStatus: r.jobStatus || null,
      jobAttempt: currentAttempt,
      status: r.status,
      kind: r.kind || "task",
      changedFileCount: meta?.worktree?.changedFileCount ?? null,
      baseline,
      sourceCount: Array.isArray(sources) ? sources.length : 0,
      appliedTargetHead: r.appliedTargetHead || null,
      appliedStrategy: r.appliedStrategy || null,
      appliedAt: r.appliedAt || null,
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
      linkedBoard: boardProjection,
      returnableBoard: boardMatchesCurrentJob ? boardProjection : null,
      verification: { status: "unknown", source: "none" },
      discardGuidance: {
        canForceDiscardInUi: false,
        hint: "未交付成果禁止在 UI 强制删除；确认废弃请在可信终端核对分支后手动执行 worktree cleanup。",
      },
    };
  });

  return {
    items,
    counts,
    policy,
    nextCursor,
    hasMore,
  };
}

export async function inspectMonitorWorktree(args = {}) {
  const { worktreePath, includePatch, includeUntracked } = validateWorktreeInspectArgs(args);
  const caller = getCallerInfo().caller;
  let cleanupReviewId = null;
  let cleanupReviewExpiresAt = null;

  const inspected = await inspectManagedWorktree({
    worktree_path: worktreePath,
    include_patch: includePatch,
    include_untracked: includeUntracked,
    max_files: 100,
    onInspectVerified: async ({ row, snap, target, root }) => {
      const rev = issueReviewSnapshot({
        action: "cleanup",
        caller,
        targetRepoRoot: root,
        targetHead: target.targetHead,
        targetDirty: target.targetDirty,
        sources: [snapToReviewSource(row, snap)],
      });
      cleanupReviewId = rev.reviewId;
      cleanupReviewExpiresAt = rev.expiresAt;
    },
  });

  return {
    ...inspected,
    cleanupReviewId,
    cleanupReviewExpiresAt,
    verification: { status: "unknown", source: "none" },
  };
}

export async function applyMonitorWorktree(args = {}) {
  const { worktreePath, strategy, dryRun, reviewId, approvalToken } = validateWorktreeApplyArgs(args);
  const caller = getCallerInfo().caller;
  const sp = getSandboxPolicyInfo();
  const cfg = loadBridgeConfig();
  if (sp.invalidApplyApproval || cfg?._meta?.corrupt) {
    throw new BridgeError("CONFIG_CORRUPT", "Configuration or applyApproval policy is invalid. Formal delivery blocked.");
  }

  if (dryRun) {
    let issuedReview = null;
    let canonicalPath = worktreePath;
    const preflight = await applyManagedWorktree({
      worktree_path: worktreePath,
      strategy,
      dry_run: true,
      onPreflightVerified: async ({ row, snap, target, root }) => {
        canonicalPath = row.path;
        issuedReview = issueReviewSnapshot({
          action: "apply",
          caller,
          targetRepoRoot: root,
          targetHead: target.targetHead,
          targetDirty: target.targetDirty,
          requestedStrategy: strategy,
          sources: [snapToReviewSource(row, snap)],
        });
      },
    });
    if (!issuedReview) {
      throw new BridgeError("REVIEW_INVALID", "Failed to bind review snapshot inside preflight locks.");
    }
    const requiresHuman = sp.applyApproval === "require_human";
    return {
      ...preflight,
      reviewId: issuedReview.reviewId,
      reviewExpiresAt: issuedReview.expiresAt,
      requestedStrategy: strategy,
      applyApproval: sp.applyApproval,
      requiresHumanApproval: requiresHuman,
      cliApproveCommand: requiresHuman ? buildCliApproveCommand(canonicalPath, strategy) : null,
      verification: { status: "unknown", source: "none" },
    };
  }

  // Formal apply: MUST supply valid review_id (fast O(1) precheck before locks + authoritative drift/consume INSIDE delivery locks!)
  if (!reviewId) {
    throw new BridgeError("REVIEW_INVALID", "Formal apply requires `review_id` from a fresh dry_run preflight.");
  }
  assertReviewUnconsumed(reviewId, { action: "apply", caller, requestedStrategy: strategy });

  let driftedBeforeChecks = false;
  try {
    const res = await applyManagedWorktree({
      worktree_path: worktreePath,
      strategy,
      dry_run: false,
      ...(approvalToken !== undefined ? { approval_token: approvalToken } : {}),
      onBeforeTargetCheck: async ({ row, snap, target, root }) => {
        driftedBeforeChecks = invalidateReviewOnDrift(reviewId, {
          action: "apply",
          caller,
          targetRepoRoot: root,
          targetHead: target.targetHead,
          targetDirty: target.targetDirty,
          requestedStrategy: strategy,
          sources: [snapToReviewSource(row, snap)],
        });
      },
      onRecheck: async ({ row, snap, target, root }) => {
        if (driftedBeforeChecks) {
          throw new BridgeError(
            "REVIEW_STALE",
            "Source worktree or target repository changed after preflight. Review and preflight again."
          );
        }
        verifyAndConsumeReviewSnapshot(reviewId, {
          action: "apply",
          caller,
          targetRepoRoot: root,
          targetHead: target.targetHead,
          targetDirty: target.targetDirty,
          requestedStrategy: strategy,
          sources: [snapToReviewSource(row, snap)],
          consume: true,
        });
      },
    });
    return res;
  } catch (err) {
    throw sanitizeTokenError(err, approvalToken);
  }
}

export async function integrateMonitorWorktrees(args = {}) {
  const { worktreePaths, strategy, dryRun, reviewId } = validateWorktreeIntegrateArgs(args);
  const caller = getCallerInfo().caller;

  const toReviewSources = (list) => list.map(({ row, snap }) => snapToReviewSource(row, snap));

  if (dryRun) {
    let issued = null;
    const res = await integrateManagedWorktrees({
      worktree_paths: worktreePaths,
      strategy,
      dry_run: true,
      onPreflightVerified: async ({ sources, target, root }) => {
        if (sources.length > 0) {
          issued = issueReviewSnapshot({
            action: "integrate",
            caller,
            targetRepoRoot: root,
            targetHead: target.targetHead,
            targetDirty: target.targetDirty,
            requestedStrategy: strategy,
            sources: toReviewSources(sources),
          });
        }
      },
    });
    return {
      ...res,
      appliedToTarget: false,
      ...(issued ? { reviewId: issued.reviewId, reviewExpiresAt: issued.expiresAt } : {}),
    };
  }

  if (!reviewId) {
    throw new BridgeError("REVIEW_INVALID", "Formal integrate requires `review_id` from a clean dry_run preview.");
  }
  assertReviewUnconsumed(reviewId, { action: "integrate", caller, requestedStrategy: strategy });

  let driftedBeforeChecks = false;
  const res = await integrateManagedWorktrees({
    worktree_paths: worktreePaths,
    strategy,
    dry_run: false,
    onBeforeTargetCheck: async ({ sources, target, root }) => {
      driftedBeforeChecks = invalidateReviewOnDrift(reviewId, {
        action: "integrate",
        caller,
        targetRepoRoot: root,
        targetHead: target.targetHead,
        targetDirty: target.targetDirty,
        requestedStrategy: strategy,
        sources: toReviewSources(sources),
      });
    },
    onRecheck: async ({ sources, target, root }) => {
      if (driftedBeforeChecks) {
        throw new BridgeError(
          "REVIEW_STALE",
          "Source worktree or target repository changed after preflight. Review and preflight again."
        );
      }
      verifyAndConsumeReviewSnapshot(reviewId, {
        action: "integrate",
        caller,
        targetRepoRoot: root,
        targetHead: target.targetHead,
        targetDirty: target.targetDirty,
        requestedStrategy: strategy,
        sources: toReviewSources(sources),
        consume: true,
      });
    },
  });
  return {
    ...res,
    appliedToTarget: false,
    note: "集成工作区已组装完成（尚未应用到主仓库），请先验证并通过正式交付审批流程合入主仓库。",
  };
}

export async function returnMonitorWorktree(args = {}) {
  const { jobId, comment, requestKey, expectedRevision, timeoutSec } = validateWorktreeReturnArgs(args);
  const caller = getCallerInfo().caller;
  const jv = await getJobStatus(jobId);

  const linkedBoardId = jv.boardLinkedItemId || null;
  let returnBoardComment = null;
  if (linkedBoardId) {
    const db = getDb();
    const bRow = db
      .prepare(`SELECT id, revision, archived_at, linked_job_id FROM board_items WHERE id = ?`)
      .get(linkedBoardId);
    if (bRow && !bRow.archived_at) {
      if (expectedRevision === undefined) {
        throw new BridgeError(
          "INVALID_ARGUMENTS",
          `Linked board item "${linkedBoardId}" requires \`expected_revision\` when returning with review comment.`
        );
      }
      returnBoardComment = {
        boardItemId: linkedBoardId,
        expectedRevision,
        expectedJobId: jobId,
        comment: `[审阅打回 · 源任务 ${jobId}]\n${comment}`,
        author: caller,
      };
    }
  }

  const resumed = await resumeJobSession(jobId, {
    prompt: comment,
    request_key: requestKey,
    ...(timeoutSec !== undefined ? { timeout_sec: timeoutSec } : {}),
    async: true,
    on_success: "append_report",
    allow_write_mark_done: false,
    _returnBoardComment: returnBoardComment,
    _isWorktreeReturn: true,
  });

  const boardCommentRecorded =
    resumed.boardCommentRecorded !== undefined
      ? Boolean(resumed.boardCommentRecorded)
      : Boolean(returnBoardComment);

  return {
    ok: true,
    ...resumed,
    boardCommentRecorded,
    boardNote: boardCommentRecorded
      ? `批注已原子写入协同板 ${linkedBoardId} 并提交续聊任务。`
      : "源任务未绑定活跃协同板事项，批注仅作为续聊指令提交。",
  };
}

export async function cleanupMonitorWorktree(args = {}) {
  const { worktreePath, reviewId } = validateWorktreeCleanupArgs(args);
  const caller = getCallerInfo().caller;
  assertReviewUnconsumed(reviewId, { action: "cleanup", caller });

  // STRICTLY force: false — UI cleanup NEVER forces deletion of unapplied changes!
  return await cleanupManagedWorktree({
    worktree_path: worktreePath,
    force: false,
    onBeforeCleanup: async ({ row, snap, target, root }) => {
      verifyAndConsumeReviewSnapshot(reviewId, {
        action: "cleanup",
        caller,
        targetRepoRoot: root,
        targetHead: target.targetHead,
        targetDirty: target.targetDirty,
        sources: [snapToReviewSource(row, snap)],
        consume: true,
      });
    },
  });
}
