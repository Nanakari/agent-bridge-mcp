/**
 * Read-only Monitor Query Projections (Phase 1 / v1.10).
 *
 * Design invariants:
 * - `buildOverviewSnapshot` is pure SQLite projection: ZERO git calls, ZERO events.jsonl reads, ZERO result file reads.
 * - Group statistics always aggregate EVERY member of each group in SQLite, even when paginated >100 jobs.
 * - Budget usage shares the exact SQL metering rule as `reserveJobBudgetTx`.
 * - `getMonitorJobDetail(part="diff")` uses explicit `getJobWorktreeDiff` and NEVER calls `inspectManagedWorktree` (avoiding implicit preserved->reviewing state mutation).
 */

import { getDb } from "../db.mjs";
import { aggregateJobs } from "../job_observation.mjs";
import { batchGetGroupBudgetUsage, getGroupBudgetUsage } from "../job_budget.mjs";
import { WORKTREE_CURRENT_JOB_CTE } from "./delivery.mjs";
import {
  projectJobRow,
  getJobStatus,
  getJobEvents,
  getJobResult,
  getJobWorktreeDiff,
  getJobsSummary,
} from "../jobs.mjs";
import { loadBridgeConfig } from "../../core/config.mjs";
import { getSandboxPolicyInfo } from "../../core/execution.mjs";
import {
  encodeMonitorCursor,
  validateOverviewArgs,
  validateGroupListArgs,
  validateJobDetailArgs,
} from "./contracts.mjs";

const ACTIVE_STATUSES = new Set(["queued", "running", "cancelling", "cancel_failed"]);
const HEARTBEAT_STALE_MS = 45_000;

const METRIC_COLS = `SELECT job_id, group_id, root_job_id, resume_of, status, created_at, started_at,
  finished_at, updated_at, duration_ms, meta_json, progress_json FROM jobs`;

function parseJsonSafe(raw, fallback = {}) {
  try {
    return JSON.parse(raw || "") || fallback;
  } catch {
    return fallback;
  }
}

function batchLoadWorktrees(db, paths) {
  const unique = [...new Set(paths.filter((p) => typeof p === "string" && p.length > 0))];
  const map = new Map();
  if (unique.length === 0) return map;
  const placeholders = unique.map(() => "?").join(",");
  const rows = db
    .prepare(`SELECT path, branch, repo_root, status, kind, baseline_json, applied_at, updated_at FROM worktrees WHERE path IN (${placeholders})`)
    .all(...unique);
  for (const r of rows) {
    map.set(r.path, r);
  }
  return map;
}

function batchLoadBoardMeta(db, itemIds) {
  const unique = [...new Set(itemIds.filter((id) => typeof id === "string" && id.length > 0))];
  const map = new Map();
  if (unique.length === 0) return map;
  const placeholders = unique.map(() => "?").join(",");
  const rows = db
    .prepare(`SELECT id, title, status, recipient, sender, claimed_by, archived_at FROM board_items WHERE id IN (${placeholders})`)
    .all(...unique);
  for (const r of rows) {
    map.set(r.id, r);
  }
  return map;
}

function extractWorktreePath(row) {
  if (row.worktree_id) return row.worktree_id;
  const params = parseJsonSafe(row.params_summary_json);
  if (params.worktree_path) return params.worktree_path;
  const meta = parseJsonSafe(row.meta_json);
  return meta?.worktree?.path || null;
}

function resolveAgentIdentity(target, registry) {
  const entry = registry?.getToolEntry?.(target);
  if (entry?.adapter) {
    return {
      agentId: entry.adapter.agentName || entry.adapter.id,
      adapterId: entry.adapter.id,
      displayName: entry.adapter.displayName || entry.adapter.agentName || entry.adapter.id,
    };
  }
  const t = String(target || "");
  if (t === "codex_run" || t === "codex_review") return { agentId: "codex", adapterId: "codex", displayName: "Codex" };
  if (t === "dsh_run") return { agentId: "dsh", adapterId: "dsh", displayName: "DSH" };
  if (t === "agy_run") return { agentId: "antigravity", adapterId: "antigravity", displayName: "Antigravity" };
  if (t === "claude_run") return { agentId: "claude", adapterId: "claude-code", displayName: "Claude" };
  if (t === "llm_run") return { agentId: "llm", adapterId: "openai-compatible", displayName: "LLM" };
  return { agentId: t || "unknown", adapterId: t || "unknown", displayName: t || "Unknown" };
}

function deriveTaskTitle(job, boardMeta) {
  if (boardMeta?.title) return boardMeta.title;
  const model = job.meta?.model || job.progress?.model || job.paramsSummary?.model || null;
  const shortId = String(job.jobId || "").slice(-6);
  return model ? `${job.target} · ${model} · #${shortId}` : `${job.target} · #${shortId}`;
}

function memberStatusRank(status) {
  if (status === "running" || status === "cancelling") return 1;
  if (status === "queued") return 2;
  if (status === "cancel_failed") return 3;
  return 4;
}

function buildMembersProjection(jobs, registry) {
  const byAgent = new Map();
  for (const job of jobs) {
    const id = resolveAgentIdentity(job.target, registry);
    let bucket = byAgent.get(id.agentId);
    if (!bucket) {
      bucket = {
        agentId: id.agentId,
        adapterId: id.adapterId,
        displayName: id.displayName,
        activeCount: 0,
        queuedCount: 0,
        cancelFailedCount: 0,
        completedCount: 0,
        instances: [],
      };
      byAgent.set(id.agentId, bucket);
    }
    if (job.status === "running" || job.status === "cancelling") bucket.activeCount++;
    else if (job.status === "queued") bucket.queuedCount++;
    else if (job.status === "cancel_failed") bucket.cancelFailedCount++;
    else bucket.completedCount++;

    bucket.instances.push({
      jobId: job.jobId,
      groupId: job.groupId,
      rootJobId: job.rootJobId,
      attempt: job.attempt,
      target: job.target,
      title: job.displayTitle,
      status: job.status,
      model: job.meta?.model || job.progress?.model || job.paramsSummary?.model || null,
      sandbox: job.meta?.effectiveSandbox || job.paramsSummary?.sandbox || null,
      worktreeBranch: job.meta?.worktree?.branch || null,
      worktreePath: job.summary?.delivery?.worktreePath || null,
      stepCount: Number(job.progress?.stepCount || 0),
      lastEventTitle: job.progress?.lastEventTitle || null,
      lastEventAt: job.lastEventAt || job.progress?.lastEventAt || null,
      heartbeatAgeMs: job.heartbeatAgeMs ?? null,
      elapsedMs: job.elapsedMs,
      resumable: Boolean(job.resumable),
      hasWorktree: Boolean(job.hasWorktree),
    });
  }

  const list = [...byAgent.values()];
  for (const m of list) {
    m.instances.sort((a, b) => {
      const ra = memberStatusRank(a.status);
      const rb = memberStatusRank(b.status);
      if (ra !== rb) return ra - rb;
      return (b.elapsedMs || 0) - (a.elapsedMs || 0);
    });
    m.topRank = m.instances.length > 0 ? memberStatusRank(m.instances[0].status) : 5;
  }
  list.sort((a, b) => a.topRank - b.topRank || a.displayName.localeCompare(b.displayName));
  return list;
}

function buildAttentionItems(jobs, groups, boardMap, policy) {
  const items = [];
  const push = (severity, kind, title, detail, ref = {}) => {
    items.push({ id: `${kind}:${ref.jobId || ref.groupId || ref.boardItemId || "global"}`, severity, kind, title, detail, ...ref });
  };

  if (policy.corruptConfig || policy.invalidApplyApproval) {
    push(
      "urgent",
      "config_error",
      "配置异常（已进入 Fail-Closed 保护）",
      policy.invalidApplyApproval ? "applyApproval 策略值无效，正式执行已被禁止。" : "bridge.config.json 解析异常。",
      {}
    );
  }

  for (const job of jobs) {
    const warnings = job.summary?.warnings || [];
    if (job.status === "cancel_failed") {
      push("urgent", "cancel_failed", `${job.displayTitle} 取消未确认退出`, "进程可能仍占用并发槽位、会话与 Worktree，请重试取消。", {
        jobId: job.jobId,
        action: "retry_cancel",
      });
    }
    if (warnings.includes("WORKTREE_STAGED_DIVERGENCE")) {
      push("urgent", "staged_divergence", `${job.displayTitle} 存在暂存区与工作区分歧`, "当前禁止交付，请先检查 Worktree 分歧。", {
        jobId: job.jobId,
        action: "open_diff",
      });
    }
    if (warnings.includes("WORKTREE_CLEANUP_REQUIRED")) {
      push("urgent", "cleanup_required", `${job.displayTitle} Worktree 清理异常`, "存在残留目录或分支状态异常，需人工诊断。", {
        jobId: job.jobId,
        action: "open_summary",
      });
    }
    if (job.status === "failed" || job.status === "timed_out" || job.status === "interrupted") {
      const label = job.status === "timed_out" ? "执行超时" : job.status === "interrupted" ? "执行中断" : "执行失败";
      push(
        "high",
        `job_${job.status}`,
        `${job.displayTitle} ${label}`,
        job.resumable ? "已捕获会话，可在详情中续聊恢复。" : job.error || "请检查输出或错误诊断。",
        { jobId: job.jobId, action: job.resumable ? "resume" : "open_output" }
      );
    }
    if (
      ACTIVE_STATUSES.has(job.status) &&
      job.status !== "queued" &&
      job.heartbeatAgeMs != null &&
      job.heartbeatAgeMs >= HEARTBEAT_STALE_MS
    ) {
      push(
        "medium",
        "heartbeat_delay",
        `${job.displayTitle} 心跳延迟`,
        `距上次心跳已 ${Math.round(job.heartbeatAgeMs / 1000)}s，请打开详情刷新真实进程状态。`,
        { jobId: job.jobId, action: "open_summary" }
      );
    }
    if (job.baseline?.warning || warnings.includes("BASELINE_TRUNCATED")) {
      push(
        "medium",
        "baseline_warning",
        `${job.displayTitle} 基线提示`,
        job.baseline?.warning || "创建 Worktree 时基线文件列表已截断。",
        { jobId: job.jobId, action: "open_summary" }
      );
    }
    const linkedId = job.boardLinkedItemId || job.boardItemId;
    if (linkedId) {
      const b = boardMap.get(linkedId);
      if (b && b.status === "blocked" && !b.archived_at) {
        push("medium", "board_blocked", `关联事项受阻：${b.title}`, `Board ${b.id} 当前处于 blocked 状态。`, {
          jobId: job.jobId,
          boardItemId: b.id,
          action: "open_summary",
        });
      }
    }
  }

  for (const g of groups) {
    const bu = g.budgetUsage;
    if (!bu?.limits) continue;
    const jobExhausted = bu.limits.maxGroupJobs != null && bu.jobCount >= bu.limits.maxGroupJobs;
    const cumExhausted = bu.remainingExecutionMs !== null && bu.remainingExecutionMs <= 0;
    const wallExhausted = bu.remainingWallMs !== null && bu.remainingWallMs <= 0;
    if (jobExhausted || cumExhausted || wallExhausted) {
      push(
        "high",
        "budget_exhausted",
        `任务组 ${g.groupId} 预算已耗尽`,
        `任务数 ${bu.jobCount}/${bu.limits.maxGroupJobs ?? "∞"} · 剩余累计 ${
          bu.remainingExecutionMs != null ? `${Math.round(bu.remainingExecutionMs / 1000)}s` : "未知"
        }`,
        { groupId: g.groupId, action: "focus_group" }
      );
    }
  }

  const order = { urgent: 0, high: 1, medium: 2 };
  items.sort((a, b) => (order[a.severity] ?? 9) - (order[b.severity] ?? 9));
  return items.slice(0, 20);
}

function getDeliverySummary(db, groupId, ungrouped) {
  // P2-N05: Share exact same worktree current-job attribution CTE with Delivery Console (`delivery.mjs`)
  // so unowned Integration Worktrees consistently count as `ungrouped` across Overview and Delivery!
  let rows;
  if (groupId) {
    rows = db
      .prepare(`
        ${WORKTREE_CURRENT_JOB_CTE}
        SELECT w.status, COUNT(*) AS cnt
        FROM worktrees w
        LEFT JOIN wt_current_job lj ON lj.wt_path = w.path AND lj.rn = 1
        WHERE lj.group_id = ?
        GROUP BY w.status
      `)
      .all(groupId);
  } else if (ungrouped) {
    rows = db
      .prepare(`
        ${WORKTREE_CURRENT_JOB_CTE}
        SELECT w.status, COUNT(*) AS cnt
        FROM worktrees w
        LEFT JOIN wt_current_job lj ON lj.wt_path = w.path AND lj.rn = 1
        WHERE lj.group_id IS NULL
        GROUP BY w.status
      `)
      .all();
  } else {
    rows = db.prepare(`SELECT status, COUNT(*) AS cnt FROM worktrees GROUP BY status`).all();
  }
  const counts = { active: 0, preserved: 0, reviewing: 0, applied: 0, cleanupRequired: 0, cleaned: 0, total: 0 };
  for (const r of rows) {
    const c = Number(r.cnt || 0);
    counts.total += c;
    if (r.status === "cleanup_required") counts.cleanupRequired += c;
    else if (Object.prototype.hasOwnProperty.call(counts, r.status)) counts[r.status] += c;
  }
  return {
    reviewPending: counts.preserved + counts.reviewing,
    active: counts.active,
    applied: counts.applied,
    cleanupRequired: counts.cleanupRequired,
    cleaned: counts.cleaned,
    total: counts.total,
  };
}

export function buildOverviewSnapshot(args = {}, { serverInfo, registry } = {}) {
  const { groupId, ungrouped, cursor, limit, jobId } = validateOverviewArgs({ ...args, mode: "overview" });
  const db = getDb();
  const now = Date.now();

  const where = [];
  const binds = [];
  if (groupId) {
    where.push("group_id = ?");
    binds.push(groupId);
  } else if (ungrouped) {
    where.push("group_id IS NULL");
  }
  if (cursor) {
    where.push("(created_at < ? OR (created_at = ? AND job_id < ?))");
    binds.push(cursor.sortKey, cursor.sortKey, cursor.id);
  }

  const sql = `
    SELECT * FROM jobs
    ${where.length ? "WHERE " + where.join(" AND ") : ""}
    ORDER BY created_at DESC, job_id DESC
    LIMIT ?
  `;
  const rawRows = db.prepare(sql).all(...binds, limit + 1);
  const hasMore = rawRows.length > limit;
  const pageRows = hasMore ? rawRows.slice(0, limit) : rawRows;
  const lastRow = pageRows.length > 0 ? pageRows[pageRows.length - 1] : null;
  const nextCursor = hasMore && lastRow ? encodeMonitorCursor(lastRow.created_at, lastRow.job_id) : null;

  let scopeConflict = false;
  let focusedJobId = null;
  if (jobId) {
    const inPage = pageRows.some((r) => r.job_id === jobId);
    if (inPage) {
      focusedJobId = jobId;
    } else {
      const explicitRow = db.prepare("SELECT * FROM jobs WHERE job_id = ?").get(jobId);
      if (explicitRow) {
        const matchesScope = groupId
          ? explicitRow.group_id === groupId
          : ungrouped
            ? explicitRow.group_id == null
            : true;
        if (matchesScope) {
          pageRows.unshift(explicitRow);
          focusedJobId = explicitRow.job_id;
        } else {
          scopeConflict = true;
        }
      }
    }
  }

  const wtPaths = pageRows.map(extractWorktreePath);
  const wtMap = batchLoadWorktrees(db, wtPaths);

  const boardIds = [];
  for (const r of pageRows) {
    if (r.board_linked_item_id) boardIds.push(r.board_linked_item_id);
    if (r.board_item_id) boardIds.push(r.board_item_id);
  }
  const boardMap = batchLoadBoardMeta(db, boardIds);

  const jobs = pageRows.map((r) => {
    const wtPath = extractWorktreePath(r);
    const wtRec = wtPath ? wtMap.get(wtPath) || null : null;
    const view = projectJobRow(r, { compact: true, skipLiveness: true, worktreeRecord: wtRec });
    const linkedBoard = boardMap.get(view.boardLinkedItemId) || boardMap.get(view.boardItemId) || null;
    const agent = resolveAgentIdentity(view.target, registry);
    return {
      ...view,
      agentId: agent.agentId,
      adapterId: agent.adapterId,
      agentDisplayName: agent.displayName,
      displayTitle: deriveTaskTitle(view, linkedBoard),
      linkedBoardTitle: linkedBoard?.title || null,
      linkedBoardStatus: linkedBoard?.status || null,
    };
  });

  // Full-group statistics (covers ALL members of each visible or scoped group, even >100 jobs)
  const groupIds = new Set(jobs.map((j) => j.groupId).filter(Boolean));
  if (groupId) groupIds.add(groupId);
  const groups = [];
  if (groupIds.size > 0) {
    const gArr = [...groupIds];
    const placeholders = gArr.map(() => "?").join(",");
    const allGroupRows = db.prepare(`${METRIC_COLS} WHERE group_id IN (${placeholders})`).all(...gArr);
    const rowsByGroup = new Map(gArr.map((id) => [id, []]));
    for (const r of allGroupRows) {
      if (r.group_id && rowsByGroup.has(r.group_id)) rowsByGroup.get(r.group_id).push(r);
    }
    // P2-N03: Batch-load group budget usage in 2 queries total instead of 2*N queries!
    const budgetMap = batchGetGroupBudgetUsage(db, gArr, { now });
    for (const gid of gArr) {
      const members = rowsByGroup.get(gid) || [];
      const budgetUsage = budgetMap.get(gid) || {
        groupId: gid,
        limits: null,
        jobCount: members.length,
        chargedExecutionMs: 0,
        firstStartedMs: null,
        wallDeadlineMs: null,
        remainingExecutionMs: null,
        remainingWallMs: null,
      };
      groups.push({
        groupId: gid,
        budget: budgetUsage.limits || {},
        budgetUsage,
        ...aggregateJobs(members, now),
      });
    }
  }

  // Full-chain statistics for every rootJobId on page
  const rootIds = [...new Set(jobs.map((j) => j.rootJobId).filter(Boolean))];
  const chains = [];
  if (rootIds.length > 0) {
    const placeholders = rootIds.map(() => "?").join(",");
    const allChainRows = db
      .prepare(`${METRIC_COLS} WHERE root_job_id IN (${placeholders}) OR job_id IN (${placeholders})`)
      .all(...rootIds, ...rootIds);
    const rowsByRoot = new Map(rootIds.map((id) => [id, []]));
    const seenPerRoot = new Map(rootIds.map((id) => [id, new Set()]));
    for (const r of allChainRows) {
      const rid = r.root_job_id || r.job_id;
      if (rowsByRoot.has(rid) && !seenPerRoot.get(rid).has(r.job_id)) {
        seenPerRoot.get(rid).add(r.job_id);
        rowsByRoot.get(rid).push(r);
      }
    }
    for (const rid of rootIds) {
      chains.push({ rootJobId: rid, ...aggregateJobs(rowsByRoot.get(rid) || [], now) });
    }
  }

  const cfg = loadBridgeConfig();
  const sandboxPolicy = getSandboxPolicyInfo();
  const policy = {
    applyApproval: sandboxPolicy.applyApproval,
    maxSandbox: sandboxPolicy.maxSandbox,
    corruptConfig: Boolean(cfg?._meta?.corrupt),
    invalidApplyApproval: Boolean(sandboxPolicy.invalidApplyApproval),
  };

  const members = buildMembersProjection(jobs, registry);
  const attention = buildAttentionItems(jobs, groups, boardMap, policy);
  const deliverySummary = getDeliverySummary(db, groupId, ungrouped);

  return {
    apiVersion: 2,
    server: serverInfo || { name: "agent-bridge", version: "1.10.0" },
    generatedAt: new Date(now).toISOString(),
    scope: {
      kind: groupId ? "group" : ungrouped ? "ungrouped" : "recent",
      groupId: groupId || null,
      scopeConflict,
    },
    selectedJobId: focusedJobId,
    jobs,
    groups,
    chains,
    page: {
      nextCursor,
      hasMore,
    },
    members,
    attention,
    deliverySummary,
    summary: getJobsSummary(),
    policy,
    capabilities: {
      board: true,
      replay: true,
      delivery: true,
    },
  };
}

export function listMonitorGroups(args = {}) {
  const { cursor, limit, query } = validateGroupListArgs(args);
  const db = getDb();
  const now = Date.now();

  const rawGroups = db
    .prepare(`
      SELECT
        g.group_id AS groupId,
        COALESCE(MAX(j.created_at), g.created_at) AS latestAt,
        COUNT(j.job_id) AS jobCount
      FROM job_groups g
      LEFT JOIN jobs j ON j.group_id = g.group_id
      GROUP BY g.group_id
      UNION
      SELECT
        j.group_id AS groupId,
        MAX(j.created_at) AS latestAt,
        COUNT(j.job_id) AS jobCount
      FROM jobs j
      WHERE j.group_id IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM job_groups g WHERE g.group_id = j.group_id)
      GROUP BY j.group_id
    `)
    .all();

  const qLower = query.toLowerCase();
  let filtered = rawGroups.filter((g) => !qLower || String(g.groupId).toLowerCase().includes(qLower));
  // P2-N09: Use binary code-unit comparison consistently for both sort and keyset cursor comparison!
  filtered.sort((a, b) => {
    const la = String(a.latestAt || "");
    const lb = String(b.latestAt || "");
    if (la !== lb) return lb > la ? 1 : -1;
    const ga = String(a.groupId || "");
    const gb = String(b.groupId || "");
    if (ga !== gb) return gb > ga ? 1 : -1;
    return 0;
  });

  const totalGroups = filtered.length;
  if (cursor) {
    filtered = filtered.filter((g) => {
      const k = String(g.latestAt || "");
      return k < cursor.sortKey || (k === cursor.sortKey && String(g.groupId) < cursor.id);
    });
  }

  const hasMore = filtered.length > limit;
  const page = hasMore ? filtered.slice(0, limit) : filtered;
  const nextCursor =
    hasMore && page.length > 0
      ? encodeMonitorCursor(page[page.length - 1].latestAt || "", page[page.length - 1].groupId)
      : null;

  const pageIds = page.map((g) => g.groupId);
  const groups = [];
  if (pageIds.length > 0) {
    const placeholders = pageIds.map(() => "?").join(",");
    const allRows = db.prepare(`${METRIC_COLS} WHERE group_id IN (${placeholders})`).all(...pageIds);
    const byGroup = new Map(pageIds.map((id) => [id, []]));
    for (const r of allRows) {
      if (r.group_id && byGroup.has(r.group_id)) byGroup.get(r.group_id).push(r);
    }
    const budgetMap = batchGetGroupBudgetUsage(db, pageIds, { now });
    for (const g of page) {
      const rows = byGroup.get(g.groupId) || [];
      const budgetUsage = budgetMap.get(g.groupId) || {
        groupId: g.groupId,
        limits: null,
        jobCount: rows.length,
        chargedExecutionMs: 0,
        firstStartedMs: null,
        wallDeadlineMs: null,
        remainingExecutionMs: null,
        remainingWallMs: null,
      };
      groups.push({
        groupId: g.groupId,
        latestAt: g.latestAt || null,
        budget: budgetUsage.limits || {},
        budgetUsage,
        ...aggregateJobs(rows, now),
      });
    }
  }

  const ungroupedRow = db.prepare("SELECT COUNT(*) AS cnt FROM jobs WHERE group_id IS NULL").get();
  return {
    groups,
    ungroupedCount: Number(ungroupedRow?.cnt || 0),
    totalGroups,
    nextCursor,
    hasMore,
  };
}

export async function getMonitorJobDetail(args = {}, { registry } = {}) {
  const { jobId, part, afterSeq, byteOffset, limit, offset } = validateJobDetailArgs(args);

  if (part === "summary") {
    const job = await getJobStatus(jobId);
    const db = getDb();
    const linkedId = job.boardLinkedItemId || job.boardItemId;
    const boardMeta = linkedId
      ? db.prepare("SELECT id, title, status, recipient, sender, claimed_by FROM board_items WHERE id = ?").get(linkedId)
      : null;
    const agent = resolveAgentIdentity(job.target, registry);
    const budgetUsage = job.groupId ? getGroupBudgetUsage(db, job.groupId) : null;
    const chainRows = db
      .prepare(`${METRIC_COLS} WHERE root_job_id = ? OR job_id = ?`)
      .all(job.rootJobId || job.jobId, job.rootJobId || job.jobId);
    const chain = { rootJobId: job.rootJobId || job.jobId, ...aggregateJobs(chainRows) };
    return {
      part: "summary",
      jobId: job.jobId,
      job: {
        ...job,
        agentId: agent.agentId,
        adapterId: agent.adapterId,
        agentDisplayName: agent.displayName,
        displayTitle: deriveTaskTitle(job, boardMeta),
        linkedBoardTitle: boardMeta?.title || null,
        linkedBoardStatus: boardMeta?.status || null,
      },
      chain,
      budgetUsage,
    };
  }

  if (part === "timeline") {
    const events = await getJobEvents(jobId, { after_seq: afterSeq, byte_offset: byteOffset, limit });
    return {
      part: "timeline",
      jobId,
      events,
    };
  }

  if (part === "output") {
    const result = await getJobResult(jobId, { offset, limit });
    return {
      part: "output",
      jobId,
      result,
    };
  }

  // part === "diff": explicit single-call Git read ONLY — NEVER calls inspectManagedWorktree
  const rawDiff = await getJobWorktreeDiff(jobId);
  const diff = rawDiff
    ? {
        ...rawDiff,
        diffTruncated: Boolean(rawDiff.diffTruncated ?? rawDiff.truncated),
      }
    : null;
  return {
    part: "diff",
    jobId,
    worktreeDiff: diff,
  };
}
