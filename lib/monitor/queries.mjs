/**
 * Read-only Monitor Query Projections (Phase 1 / v1.10).
 *
 * Design invariants:
 * - `buildOverviewSnapshot` is pure SQLite projection: ZERO git calls, ZERO events.jsonl reads, ZERO result file reads.
 * - Group statistics always aggregate EVERY member of each group in SQLite, even when paginated >100 jobs.
 * - Budget usage shares the exact SQL metering rule as `reserveJobBudgetTx`.
 * - `getMonitorJobDetail(part="diff")` uses explicit `getJobWorktreeDiff` and NEVER calls `inspectManagedWorktree` (avoiding implicit preserved->reviewing state mutation).
 */

import fs from "node:fs";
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
import { getReasoningControlForTarget } from "../../core/models.mjs";
import { normalizeWorkspaceKey, resolveProjectKeys } from "../paths.mjs";
import { deriveLiveActivityView } from "./activity.mjs";
import { buildJobDiagnostic } from "./diagnostics.mjs";
import {
  buildBoardProjectWhere,
  buildJobProjectWhere,
  buildWorktreeProjectWhere,
  buildProjectRecoverySnapshot,
  deliveryStatusSql,
  getMonitorBudgetLimits,
  jobMatchesProjectKey,
  listKnownProjects,
} from "./recovery.mjs";
import { BridgeError } from "../errors.mjs";
import { buildLightweightResourceSummary } from "./resources.mjs";
import {
  encodeMonitorCursor,
  validateOverviewArgs,
  validateGroupListArgs,
  validateJobDetailArgs,
} from "./contracts.mjs";

const ACTIVE_STATUSES = new Set(["queued", "running", "cancelling", "cancel_failed"]);
const HEARTBEAT_STALE_MS = 45_000;

const METRIC_COLS = `SELECT job_id, group_id, root_job_id, resume_of, origin, status, created_at, started_at,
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

function batchLoadBoardMeta(db, itemIds, projectKey = null) {
  const unique = [...new Set(itemIds.filter((id) => typeof id === "string" && id.length > 0))];
  const map = new Map();
  if (unique.length === 0) return map;
  const placeholders = unique.map(() => "?").join(",");
  if (projectKey) {
    const bf = buildBoardProjectWhere(projectKey, "b", db);
    const rows = db
      .prepare(`SELECT b.id, b.title, b.status, b.recipient, b.sender, b.claimed_by, b.archived_at FROM board_items b WHERE b.id IN (${placeholders})${bf.sql ? ` AND (${bf.sql})` : ""}`)
      .all(...unique, ...bf.binds);
    for (const r of rows) map.set(r.id, r);
    return map;
  }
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

function deriveTaskTitle(job, boardMeta, executionProfile) {
  if (job.paramsSummary?.title) return job.paramsSummary.title;
  if (boardMeta?.title) return boardMeta.title;
  const model = executionProfile.displayModel;
  const shortId = String(job.jobId || "").slice(-6);
  return model ? `${job.target} · ${model} · #${shortId}` : `${job.target} · #${shortId}`;
}

/**
 * Derive honest execution profile distinguishing requested / resolved / observed model,
 * reasoningControl intensity, and effective sandbox / worktree isolation (v1.15 V15-06).
 */
export function deriveExecutionProfile(job) {
  const ps = job?.paramsSummary || {};
  const meta = job?.meta || {};
  const progress = job?.progress || {};
  const submittedIdentity = ps.modelIdentity ?? null;
  const runtimeIdentity = meta.modelIdentity ?? null;
  const identity = submittedIdentity ?? runtimeIdentity;

  // P2-02 / R2-P2-03: Strictly separate raw requested model, frozen resolved route model, and ACTUAL runtime-observed model!
  // Never backfill `requestedModel` from resolved defaults, and NEVER treat pre-run `progress.model` or pre-resolved defaults as runtime-observed!
  const requestedModel = identity
    ? typeof identity.requestedModel === "string" && identity.requestedModel.trim()
      ? identity.requestedModel.trim()
      : null
    : typeof ps.model === "string" && ps.model.trim()
      ? ps.model.trim()
      : null;
  const resolvedModel =
    (typeof identity?.resolvedRoute?.model === "string" && identity.resolvedRoute.model.trim()) ||
    null;
  let observedModel = null;
  let observedModelSource = "none";
  // The submitted route is frozen before the worker can report an observation.
  const observed = [runtimeIdentity?.observedModel, meta.observedModel, submittedIdentity?.observedModel]
    .find((value) => typeof value === "string" && value.trim());
  const hasObservationField = [runtimeIdentity, meta, submittedIdentity]
    .some((record) => record && Object.hasOwn(record, "observedModel"));
  if (observed) {
    observedModel = observed.trim();
    observedModelSource = "observed_runtime";
  } else if (!hasObservationField && typeof meta.model === "string" && meta.model.trim()) {
    observedModel = meta.model.trim();
    observedModelSource = "meta";
  }
  const displayModel = observedModel || resolvedModel || requestedModel || null;
  const provider =
    (typeof meta.provider === "string" && meta.provider.trim()) ||
    (typeof identity?.resolvedRoute?.provider === "string" && identity.resolvedRoute.provider.trim()) ||
    (typeof ps.provider === "string" && ps.provider.trim()) ||
    null;
  const preset =
    (typeof identity?.preset?.alias === "string" && identity.preset.alias.trim()) ||
    (typeof requestedModel === "string" && requestedModel.startsWith("@") ? requestedModel : null);

  const rc = getReasoningControlForTarget(job?.target);
  const rawEffort =
    (typeof ps.reasoning_effort === "string" && ps.reasoning_effort.trim()) ||
    (typeof ps.effort === "string" && ps.effort.trim()) ||
    (typeof identity?.preset?.reasoning_effort === "string" && identity.preset.reasoning_effort.trim()) ||
    (typeof identity?.preset?.effort === "string" && identity.preset.effort.trim()) ||
    null;

  const sandbox =
    (typeof meta.effectiveSandbox === "string" && meta.effectiveSandbox.trim()) ||
    (typeof ps.sandbox === "string" && ps.sandbox.trim()) ||
    "read-only";
  const isWriteCapable = sandbox === "workspace-write" || sandbox === "danger-full-access";
  const worktreePath =
    job?.summary?.delivery?.worktreePath ||
    meta?.worktree?.path ||
    ps.worktree_path ||
    null;

  return {
    requestedModel,
    resolvedModel,
    observedModel,
    observedModelSource,
    displayModel,
    provider,
    preset,
    reasoning: {
      supported: rc.supported,
      parameter: rc.parameter,
      values: rc.values,
      value: rc.supported ? rawEffort : null,
      label: rc.supported ? rawEffort || "默认" : "不支持单次调节",
    },
    sandbox,
    isWriteCapable,
    worktree: Boolean(job?.hasWorktree || ps.worktree || worktreePath),
    worktreePath,
    cwd: typeof ps.cwd === "string" && ps.cwd.trim() ? ps.cwd.trim() : null,
  };
}

const ACTION_SEVERITY_RANK = { urgent: 0, high: 1, medium: 2, info: 3 };
const BOARD_CENTRIC_KINDS = new Set(["board_blocked", "blocked_board", "pending_review"]);

/**
 * Merge & deduplicate Attention, Recovery, and Delivery action items into one unified
 * "待我介入" Action Queue so the same job / worktree / board item never duplicates (v1.15 V15-07 / P2-04).
 */
export function buildUnifiedActionQueue({ attention = [], recovery = null, deliverySummary = null } = {}) {
  const byKey = new Map();
  const add = (item) => {
    const prev = byKey.get(item.entityKey);
    if (!prev) {
      byKey.set(item.entityKey, item);
      return;
    }
    const prevRank = ACTION_SEVERITY_RANK[prev.severity] ?? 3;
    const nextRank = ACTION_SEVERITY_RANK[item.severity] ?? 3;
    const winner = nextRank < prevRank ? item : prev;
    const loser = winner === item ? prev : item;
    byKey.set(item.entityKey, {
      ...winner,
      ...(winner.jobId ? {} : loser.jobId ? { jobId: loser.jobId } : {}),
      ...(winner.boardItemId ? {} : loser.boardItemId ? { boardItemId: loser.boardItemId } : {}),
      ...(winner.worktreePath ? {} : loser.worktreePath ? { worktreePath: loser.worktreePath } : {}),
    });
  };

  for (const a of attention) {
    // P2-04: Board-centric attention items (e.g. board_blocked) ALWAYS use canonical `board:<id>` key
    // even when also carrying `jobId`, so they cleanly deduplicate against Recovery's `board:<id>` entry!
    const entityKey =
      a.boardItemId && BOARD_CENTRIC_KINDS.has(a.kind)
        ? `board:${a.boardItemId}`
        : a.jobId
          ? `job:${a.jobId}`
          : a.boardItemId
            ? `board:${a.boardItemId}`
            : a.groupId
              ? `group:${a.groupId}`
              : `global:${a.kind}`;
    let action = "open_job";
    let ctaLabel = "查看详情";
    if (a.action === "retry_cancel") {
      action = "retry_cancel";
      ctaLabel = "重试取消";
    } else if (a.action === "open_diff") {
      action = "open_diff";
      ctaLabel = "查看变更";
    } else if (a.action === "resume") {
      action = "resume_job";
      ctaLabel = "继续会话";
    } else if (a.action === "focus_group") {
      action = "focus_group";
      ctaLabel = "聚焦任务组";
    } else if (a.kind === "config_error") {
      action = "config_help";
      ctaLabel = "查看配置";
    }
    add({
      id: a.id || `att:${entityKey}`,
      entityKey,
      severity: a.severity || "medium",
      source: "attention",
      kind: a.kind,
      title: a.title,
      detail: a.detail,
      action,
      ctaLabel,
      ...(a.jobId ? { jobId: a.jobId } : {}),
      ...(a.groupId ? { groupId: a.groupId } : {}),
      ...(a.boardItemId ? { boardItemId: a.boardItemId } : {}),
    });
  }

  if (recovery) {
    for (const rj of recovery.resumableJobs || []) {
      add({
        id: `rec:job:${rj.jobId}`,
        entityKey: `job:${rj.jobId}`,
        severity: "high",
        source: "recovery",
        kind: "resumable_job",
        title: `${rj.title} 可续聊恢复`,
        detail: rj.diagnostic?.headline || `状态 ${rj.status}，已保留会话与上下文。`,
        action: "resume_job",
        ctaLabel: "继续会话",
        jobId: rj.jobId,
        ...(rj.groupId ? { groupId: rj.groupId } : {}),
      });
    }
    for (const wt of recovery.pendingDeliveries || []) {
      const entityKey = wt.jobId ? `job:${wt.jobId}` : `worktree:${wt.path}`;
      add({
        id: `rec:wt:${wt.path}`,
        entityKey,
        severity: "medium",
        source: "delivery",
        kind: "pending_delivery",
        title: `待审阅 Worktree：${wt.branch || wt.path}`,
        detail: `状态 ${wt.status}（尚未经 Bridge 自动验证），可前往交付台审阅并合入。`,
        action: "open_delivery",
        ctaLabel: "前往交付台",
        worktreePath: wt.path,
        ...(wt.jobId ? { jobId: wt.jobId } : {}),
      });
    }
    for (const bi of recovery.blockedItems || []) {
      add({
        id: `rec:board:${bi.id}`,
        entityKey: `board:${bi.id}`,
        severity: "high",
        source: "recovery",
        kind: "blocked_board",
        title: `协同板阻塞：${bi.title}`,
        detail: `${bi.from} → ${bi.to}（${bi.kind} / blocked）`,
        action: "open_board",
        ctaLabel: "处理事项",
        boardItemId: bi.id,
      });
    }
    for (const pr of recovery.pendingReviews || []) {
      add({
        id: `rec:rev:${pr.id}`,
        entityKey: `board:${pr.id}`,
        severity: "medium",
        source: "recovery",
        kind: "pending_review",
        title: `待处理评审：${pr.title}`,
        detail: `${pr.from} → ${pr.to}（${pr.status}）`,
        action: "open_board",
        ctaLabel: "查看评审",
        boardItemId: pr.id,
      });
    }
  }

  const hasDeliveryItem = [...byKey.values()].some((i) => i.source === "delivery" || i.action === "open_delivery");
  if (!hasDeliveryItem && Number(deliverySummary?.reviewPending || 0) > 0) {
    add({
      id: "del:summary",
      entityKey: "global:pending_delivery",
      severity: "medium",
      source: "delivery",
      kind: "pending_delivery",
      title: `${deliverySummary.reviewPending} 个 Worktree 等待审阅交付`,
      detail: "代码改动尚未经 Bridge 自动验证，请前往交付台检查 Diff 后决定合入或打回。",
      action: "open_delivery",
      ctaLabel: "前往交付台",
    });
  }

  const sorted = [...byKey.values()].sort(
    (a, b) => (ACTION_SEVERITY_RANK[a.severity] ?? 3) - (ACTION_SEVERITY_RANK[b.severity] ?? 3)
  );
  // R2-P2-05: NEVER drop urgent alerts (config_error, cancel_failed, staged_divergence, cleanup_required) under fixed truncation!
  const urgent = sorted.filter((i) => i.severity === "urgent");
  const rest = sorted.filter((i) => i.severity !== "urgent");
  return [...urgent, ...rest.slice(0, 12)];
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
      model: job.executionProfile?.displayModel || job.meta?.model || job.progress?.model || job.paramsSummary?.model || null,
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
      activity: job.activity || null,
      diagnostic: job.diagnostic ? { category: job.diagnostic.category, headline: job.diagnostic.headline } : null,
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

function buildAttentionItems(jobs, groups, boardMap, policy, eligibleResumeIds, resumeBlockReasons) {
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
      const canResume = job.resumable && eligibleResumeIds.has(job.jobId);
      push(
        "high",
        `job_${job.status}`,
        `${job.displayTitle} ${label}`,
        canResume ? "已捕获会话，可在详情中续聊恢复。" : resumeBlockReasons.get(job.jobId) || job.error || "请检查输出或错误诊断。",
        { jobId: job.jobId, action: canResume ? "resume" : "open_output" }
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
        [
          jobExhausted && "任务数已达上限",
          wallExhausted && "任务组期限已到",
          cumExhausted && "累计执行时间已耗尽",
          `任务数 ${bu.jobCount}/${bu.limits.maxGroupJobs ?? "∞"}`,
          bu.remainingWallMs != null && `组期限剩余 ${Math.ceil(bu.remainingWallMs / 1000)}s`,
          bu.remainingExecutionMs != null && `累计执行剩余 ${Math.ceil(bu.remainingExecutionMs / 1000)}s`,
        ].filter(Boolean).join(" · "),
        { groupId: g.groupId, action: "focus_group" }
      );
    }
  }

  const order = { urgent: 0, high: 1, medium: 2 };
  items.sort((a, b) => (order[a.severity] ?? 9) - (order[b.severity] ?? 9));
  // P1-A06: NEVER drop config_error or cancel_failed alerts under a fixed cap!
  const pinned = items.filter((it) => it.kind === "config_error" || it.kind === "cancel_failed");
  const rest = items.filter((it) => it.kind !== "config_error" && it.kind !== "cancel_failed");
  return [...pinned, ...rest.slice(0, 20)];
}

function getDeliverySummary(db, groupId, ungrouped, projectKey = null) {
  // P2-N05 / P0-A02: Share exact same worktree current-job attribution CTE with Delivery Console
  // and exact repo_root_key predicate (no LIKE wildcard leaks!).
  const where = [];
  const binds = [];
  if (groupId) {
    where.push("lj.group_id = ?");
    binds.push(groupId);
  } else if (ungrouped) {
    where.push("lj.group_id IS NULL");
  }
  if (projectKey) {
    const wf = buildWorktreeProjectWhere(projectKey, "w");
    if (wf.sql) {
      where.push(wf.sql);
      binds.push(...wf.binds);
    }
  }
  let rows;
  if (where.length > 0) {
    rows = db
      .prepare(`
        ${WORKTREE_CURRENT_JOB_CTE}
        SELECT ${deliveryStatusSql(db)} AS status, COUNT(*) AS cnt
        FROM worktrees w
        LEFT JOIN wt_current_job lj ON lj.wt_path = w.path AND lj.rn = 1
        WHERE ${where.join(" AND ")}
        GROUP BY 1
      `)
      .all(...binds);
  } else {
    rows = db.prepare(`SELECT ${deliveryStatusSql(db)} AS status, COUNT(*) AS cnt FROM worktrees w GROUP BY 1`).all();
  }
  const counts = { active: 0, preserved: 0, reviewing: 0, applied: 0, cleanupRequired: 0, cleaned: 0, total: 0 };
  for (const r of rows) {
    const c = Number(r.cnt || 0);
    counts.total += c;
    if (r.status === "rolled_back") counts.rolledBack = c;
    else if (r.status === "cleanup_required") counts.cleanupRequired += c;
    else if (Object.prototype.hasOwnProperty.call(counts, r.status)) counts[r.status] += c;
  }
  return {
    reviewPending: counts.preserved + counts.reviewing,
    ...(counts.rolledBack ? { rolledBack: counts.rolledBack } : {}),
    active: counts.active,
    applied: counts.applied,
    cleanupRequired: counts.cleanupRequired,
    cleaned: counts.cleaned,
    total: counts.total,
  };
}

export function buildOverviewSnapshot(
  args = {},
  { serverInfo, registry, strictProjectIsolation = false } = {}
) {
  const { groupId, ungrouped, projectKey, workspace, cursor, limit, jobId } = validateOverviewArgs({
    ...args,
    mode: "overview",
  });
  const db = getDb();
  const now = Date.now();

  // P1-A08: Read all overview SQLite projections inside a single deferred read transaction for snapshot consistency!
  let startedTx = false;
  try {
    db.exec("BEGIN DEFERRED");
    startedTx = true;
  } catch {}

  try {
  let effectiveProjectKey = "";
  if (projectKey) {
    effectiveProjectKey = normalizeWorkspaceKey(projectKey);
  } else if (workspace) {
    // The runner resolves native paths, including Windows 8.3 aliases.
    let canonical = workspace;
    try { canonical = fs.realpathSync.native(workspace); } catch { /* historical workspace */ }
    const resolved = resolveProjectKeys(canonical, { db });
    effectiveProjectKey = resolved.repoRootKey || resolved.workspaceKey;
  }

  const scopeWhere = [];
  const scopeBinds = [];
  if (groupId) {
    scopeWhere.push("group_id = ?");
    scopeBinds.push(groupId);
  } else if (ungrouped) {
    scopeWhere.push("group_id IS NULL");
  }
  if (effectiveProjectKey) {
    const projPred = buildJobProjectWhere(effectiveProjectKey);
    if (projPred.sql) {
      scopeWhere.push(projPred.sql);
      scopeBinds.push(...projPred.binds);
    }
  }

  // P0-02: Separate active jobs (including cancel_failed) from historical pagination so active tasks
  // are NEVER pushed off page 1 by newer completed jobs!
  const activeStatusList = "'queued', 'running', 'cancelling', 'cancel_failed'";
  let activeRows = [];
  if (!cursor) {
    const activeWhere = [`status IN (${activeStatusList})`, ...scopeWhere];
    activeRows = db
      .prepare(`
        SELECT * FROM jobs
        WHERE ${activeWhere.join(" AND ")}
        ORDER BY
          CASE status
            WHEN 'cancel_failed' THEN 0
            WHEN 'cancelling' THEN 1
            WHEN 'running' THEN 2
            WHEN 'queued' THEN 3
            ELSE 4
          END ASC,
          created_at DESC,
          job_id DESC
      `)
      .all(...scopeBinds);
  }

  const historyLimit = cursor ? limit : Math.max(1, limit - activeRows.length);
  const historyWhere = [`status NOT IN (${activeStatusList})`, ...scopeWhere];
  const historyBinds = [...scopeBinds];
  if (cursor) {
    historyWhere.push("(created_at < ? OR (created_at = ? AND job_id < ?))");
    historyBinds.push(cursor.sortKey, cursor.sortKey, cursor.id);
  }
  const historyRawRows = db
    .prepare(`
      SELECT * FROM jobs
      WHERE ${historyWhere.join(" AND ")}
      ORDER BY created_at DESC, job_id DESC
      LIMIT ?
    `)
    .all(...historyBinds, historyLimit + 1);

  const hasMore = historyRawRows.length > historyLimit;
  const historyPageRows = hasMore ? historyRawRows.slice(0, historyLimit) : historyRawRows;
  const lastHistoryRow = historyPageRows.length > 0 ? historyPageRows[historyPageRows.length - 1] : null;
  const nextCursor = hasMore && lastHistoryRow ? encodeMonitorCursor(lastHistoryRow.created_at, lastHistoryRow.job_id) : null;

  const pageRows = [];
  const seenRowIds = new Set();
  for (const r of activeRows) {
    if (!seenRowIds.has(r.job_id)) {
      seenRowIds.add(r.job_id);
      pageRows.push(r);
    }
  }
  for (const r of historyPageRows) {
    if (!seenRowIds.has(r.job_id)) {
      seenRowIds.add(r.job_id);
      pageRows.push(r);
    }
  }

  let scopeConflict = false;
  let focusedJobId = null;
  if (jobId) {
    const inPage = pageRows.some((r) => r.job_id === jobId);
    if (inPage) {
      focusedJobId = jobId;
    } else {
      const explicitRow = db.prepare("SELECT * FROM jobs WHERE job_id = ?").get(jobId);
      if (explicitRow) {
        const matchesGroupScope = groupId
          ? explicitRow.group_id === groupId
          : ungrouped
            ? explicitRow.group_id == null
            : true;
        // P0-A02: Explicit job_id focus MUST also respect projectKey scope!
        const matchesProjectScope = effectiveProjectKey
          ? jobMatchesProjectKey(explicitRow, effectiveProjectKey)
          : true;
        if (matchesGroupScope && matchesProjectScope) {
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
  const boardMap = batchLoadBoardMeta(
    db,
    boardIds,
    strictProjectIsolation && effectiveProjectKey ? effectiveProjectKey : null
  );

  const jobs = pageRows.map((r) => {
    const wtPath = extractWorktreePath(r);
    const wtRec = wtPath ? wtMap.get(wtPath) || null : null;
    const view = projectJobRow(r, { compact: true, skipLiveness: true, worktreeRecord: wtRec });
    const linkedBoard = boardMap.get(view.boardLinkedItemId) || boardMap.get(view.boardItemId) || null;
    const agent = resolveAgentIdentity(view.target, registry);
    const executionProfile = deriveExecutionProfile(view);
    const enriched = {
      ...view,
      agentId: agent.agentId,
      adapterId: agent.adapterId,
      agentDisplayName: agent.displayName,
      executionProfile,
      displayTitle: deriveTaskTitle(view, linkedBoard, executionProfile),
      linkedBoardTitle: linkedBoard?.title || null,
      linkedBoardStatus: linkedBoard?.status || null,
    };
    const activity = deriveLiveActivityView(enriched, now);
    const diagnostic = buildJobDiagnostic(enriched);
    return {
      ...enriched,
      activity,
      diagnostic: diagnostic || null,
    };
  });

  // Full-group statistics (covers ALL members of each visible or scoped group within active project scope P1-A07 / P1-02)
  const groupIds = new Set(jobs.map((j) => j.groupId).filter(Boolean));
  if (groupId && (!strictProjectIsolation || !effectiveProjectKey)) {
    groupIds.add(groupId);
  }
  const cfg = loadBridgeConfig();
  const policyLimits = getMonitorBudgetLimits(cfg);
  const groups = [];
  if (groupIds.size > 0) {
    const gArr = [...groupIds];
    const placeholders = gArr.map(() => "?").join(",");
    const groupProj = effectiveProjectKey ? buildJobProjectWhere(effectiveProjectKey) : { sql: "", binds: [] };
    const groupWhere = [`group_id IN (${placeholders})`, ...(groupProj.sql ? [groupProj.sql] : [])];
    const allGroupRows = db
      .prepare(`${METRIC_COLS} WHERE ${groupWhere.join(" AND ")}`)
      .all(...gArr, ...groupProj.binds);
    const rowsByGroup = new Map(gArr.map((id) => [id, []]));
    for (const r of allGroupRows) {
      if (r.group_id && rowsByGroup.has(r.group_id)) rowsByGroup.get(r.group_id).push(r);
    }
    // P2-N03 / P1-02: Under strictProjectIsolation, skip global cross-project budget leakage for shared group IDs!
    const budgetMap =
      strictProjectIsolation && effectiveProjectKey
        ? new Map()
        : batchGetGroupBudgetUsage(db, gArr, { now, policyLimits });
    // Include only a scoped, read-only projection. Plans and review evidence may contain private text.
    const workflows = new Map();
    // Revisions resume jobs in their original group. Show its latest run, including
    // when that run is still waiting for its first job. Older read-only DBs lack this table.
    const latest = new Map();
    const phases = new Map();
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE name='workflow_acceptance'").get()) {
      const chain = db.prepare(`
        WITH RECURSIVE versions(gid,id) AS (
          SELECT run_id,run_id FROM workflow_acceptance WHERE run_id IN (${placeholders})
          UNION ALL
          SELECT v.gid,a.run_id FROM versions v JOIN workflow_acceptance a ON a.parent_id=v.id
        )
        SELECT gid,id,phase.state FROM versions v JOIN workflow_acceptance phase ON phase.run_id=v.id WHERE NOT EXISTS (
          SELECT 1 FROM workflow_acceptance a WHERE a.parent_id=v.id
        )
      `).all(...gArr);
      for (const v of chain) {
        latest.set(v.gid, v.id);
        if (v.state !== "pending") phases.set(v.id, v.state);
      }
    }
    const groupByRun = new Map(gArr.map(gid => [latest.get(gid) || gid, gid]));
    const flowRows = db.prepare(`
      SELECT r.run_id, r.kind, r.status, r.expires_ms, n.node_id, n.status AS node_status,
        n.job_id, j.target AS runner,
        json_extract(n.evidence_json, '$.nextTarget') AS next_target,
        json_extract(n.evidence_json, '$.retryAt') AS retry_at,
        json_extract(n.evidence_json, '$.result') AS check_result
      FROM workflow_runs r JOIN workflow_nodes n ON n.run_id=r.run_id
      LEFT JOIN jobs j ON j.job_id=n.job_id AND j.group_id=COALESCE(json_extract(r.plan_json,'$.revision.groupId'),r.run_id)
      WHERE r.run_id IN (${placeholders}) AND (?='' OR r.project_key=?) ORDER BY n.rowid
    `).all(...groupByRun.keys(), effectiveProjectKey, effectiveProjectKey);
    for (const r of flowRows) {
      const gid = groupByRun.get(r.run_id);
      if (!workflows.has(gid)) workflows.set(gid, {
        kind:r.kind, status:phases.get(r.run_id) || r.status, schedulerAlive:r.expires_ms > now, nodes:[]
      });
      workflows.get(gid).nodes.push({ id:r.node_id, status:r.node_status,
        jobId:r.job_id, target:r.runner || r.next_target, retryAt:r.retry_at, checkResult:r.check_result });
    }
    for (const gid of gArr) {
      const members = rowsByGroup.get(gid) || [];
      if (strictProjectIsolation && effectiveProjectKey && members.length === 0) continue;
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
        ...(workflows.has(gid) ? { workflow: workflows.get(gid) } : {}),
        budget: budgetUsage.limits || {},
        budgetUsage,
        ...aggregateJobs(members, now),
      });
    }
  }

  // Full-chain statistics for every rootJobId on page (scoped by active projectKey P1-R05)
  const rootIds = [...new Set(jobs.map((j) => j.rootJobId).filter(Boolean))];
  const chains = [];
  if (rootIds.length > 0) {
    const placeholders = rootIds.map(() => "?").join(",");
    const chainProj = effectiveProjectKey ? buildJobProjectWhere(effectiveProjectKey) : { sql: "", binds: [] };
    const chainWhere = [`(root_job_id IN (${placeholders}) OR job_id IN (${placeholders}))`, ...(chainProj.sql ? [chainProj.sql] : [])];
    const allChainRows = db
      .prepare(`${METRIC_COLS} WHERE ${chainWhere.join(" AND ")}`)
      .all(...rootIds, ...rootIds, ...chainProj.binds);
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

  const sandboxPolicy = getSandboxPolicyInfo();
  const policy = {
    applyApproval: sandboxPolicy.applyApproval,
    maxSandbox: sandboxPolicy.maxSandbox,
    corruptConfig: Boolean(cfg?._meta?.corruptConfig),
    invalidApplyApproval: Boolean(sandboxPolicy.invalidApplyApproval),
  };

  const activeJobs = cursor ? [] : jobs.filter((j) => ACTIVE_STATUSES.has(j.status));
  const members = buildMembersProjection(jobs, registry);
  const deliverySummary = getDeliverySummary(db, groupId, ungrouped, effectiveProjectKey || null);
  const rawGlobalSummary = getJobsSummary();
  const scopeSummary =
    groupId || ungrouped || effectiveProjectKey
      ? getJobsSummary({ groupId, ungrouped, projectKey: effectiveProjectKey || null })
      : {
          total: rawGlobalSummary.total,
          activeCount: rawGlobalSummary.activeCount,
          counts: { ...rawGlobalSummary.counts },
        };
  // P1-01: Under strictProjectIsolation (e.g. `agent-bridge ui --project A`), NEVER leak global counts,
  // global worker RSS, or other projects' paths in `globalSummary`, `resources`, or `projects`!
  const isolateProject = Boolean(strictProjectIsolation && effectiveProjectKey);
  const globalSummary = isolateProject
    ? {
        storage: rawGlobalSummary.storage,
        maxConcurrent: rawGlobalSummary.maxConcurrent,
        total: scopeSummary.total,
        activeCount: scopeSummary.activeCount,
        counts: { ...scopeSummary.counts },
      }
    : rawGlobalSummary;
  const activeRowsForResources = isolateProject
    ? (() => {
        const pf = buildJobProjectWhere(effectiveProjectKey);
        return db
          .prepare(`SELECT progress_json FROM jobs WHERE status IN (${activeStatusList})${pf.sql ? ` AND (${pf.sql})` : ""}`)
          .all(...pf.binds);
      })()
    : !cursor && !groupId && !ungrouped && !effectiveProjectKey
      ? activeRows
      : db
          .prepare(`SELECT progress_json FROM jobs WHERE status IN (${activeStatusList})`)
          .all();
  const resources = buildLightweightResourceSummary(activeRowsForResources, globalSummary);
  const projects = cursor
    ? undefined
    : isolateProject
      ? listKnownProjects(db).filter((p) => p.key === effectiveProjectKey)
      : listKnownProjects(db);
  const eligibleResumeIds = new Set();
  const resumeBlockReasons = new Map();
  const visibleResumeIds = jobs.filter((job) => job.resumable && job.sessionId &&
    ["failed", "timed_out", "interrupted"].includes(job.status)).map((job) => job.jobId);
  const recovery = cursor
    ? undefined
    : buildProjectRecoverySnapshot(
        {
          project_key: effectiveProjectKey || null,
          group_id: groupId || null,
          ungrouped: Boolean(ungrouped),
          limit: 8,
        },
        { registry, db, visibleResumeIds, eligibleResumeIds, resumeBlockReasons, policyLimits, now }
      );

  const attention = buildAttentionItems(jobs, groups, boardMap, policy, eligibleResumeIds, resumeBlockReasons);
  const actionQueue = cursor
    ? undefined
    : buildUnifiedActionQueue({ attention, recovery, deliverySummary });

  return {
    apiVersion: 2,
    workflowNotices: scopeConflict ? [] : (recovery?.workflowNotices || []).slice(0, 6),
    server: serverInfo || { name: "agent-bridge", version: "1.19.0" },
    generatedAt: new Date(now).toISOString(),
    scope: {
      kind: groupId ? "group" : ungrouped ? "ungrouped" : "recent",
      groupId: groupId || null,
      projectKey: effectiveProjectKey || null,
      scopeConflict,
    },
    selectedJobId: focusedJobId,
    activeJobs,
    jobs,
    groups,
    chains,
    page: {
      nextCursor,
      hasMore,
    },
    members,
    attention,
    ...(actionQueue ? { actionQueue } : {}),
    deliverySummary,
    globalSummary,
    scopeSummary,
    summary: globalSummary,
    resources,
    ...(projects ? { projects } : {}),
    ...(recovery ? { recovery } : {}),
    policy,
    capabilities: {
      board: true,
      replay: true,
      delivery: true,
    },
  };
  } finally {
    if (startedTx) {
      try { db.exec("COMMIT"); } catch { try { db.exec("ROLLBACK"); } catch {} }
    }
  }
}

export function listMonitorGroups(args = {}, { projectKey = null } = {}) {
  const { cursor, limit, query } = validateGroupListArgs(args);
  const db = getDb();
  const now = Date.now();
  const cleanProjectKey = projectKey ? normalizeWorkspaceKey(projectKey) : null;

  // P1-02: Push project scoping into SQL BEFORE aggregation, sorting, and keyset pagination!
  let rawGroups;
  if (cleanProjectKey) {
    const jp = buildJobProjectWhere(cleanProjectKey, "j");
    rawGroups = db
      .prepare(`
        SELECT
          j.group_id AS groupId,
          MAX(j.created_at) AS latestAt,
          COUNT(j.job_id) AS jobCount
        FROM jobs j
        WHERE j.group_id IS NOT NULL
          ${jp.sql ? `AND (${jp.sql})` : ""}
        GROUP BY j.group_id
      `)
      .all(...jp.binds);
  } else {
    rawGroups = db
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
  }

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
    const jp = cleanProjectKey ? buildJobProjectWhere(cleanProjectKey) : { sql: "", binds: [] };
    const allRows = db
      .prepare(`${METRIC_COLS} WHERE group_id IN (${placeholders})${jp.sql ? ` AND (${jp.sql})` : ""}`)
      .all(...pageIds, ...jp.binds);
    const byGroup = new Map(pageIds.map((id) => [id, []]));
    for (const r of allRows) {
      if (r.group_id && byGroup.has(r.group_id)) byGroup.get(r.group_id).push(r);
    }
    const budgetMap = cleanProjectKey ? new Map() : batchGetGroupBudgetUsage(db, pageIds, { now });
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

  const ungroupedRow = cleanProjectKey
    ? (() => {
        const jp = buildJobProjectWhere(cleanProjectKey);
        return db
          .prepare(`SELECT COUNT(*) AS cnt FROM jobs WHERE group_id IS NULL${jp.sql ? ` AND (${jp.sql})` : ""}`)
          .get(...jp.binds);
      })()
    : db.prepare("SELECT COUNT(*) AS cnt FROM jobs WHERE group_id IS NULL").get();
  return {
    groups,
    ungroupedCount: Number(ungroupedRow?.cnt || 0),
    totalGroups,
    nextCursor,
    hasMore,
  };
}

export async function getMonitorJobDetail(
  args = {},
  { registry, observeOnly = false, projectKey = null } = {}
) {
  const { jobId, part, afterSeq, byteOffset, limit, offset } = validateJobDetailArgs(args);
  const cleanProjectKey = projectKey ? normalizeWorkspaceKey(projectKey) : null;

  // P0-01 / P1-01: Enforce project isolation BEFORE reading any job summary/timeline/output/diff!
  if (cleanProjectKey) {
    const db = getDb();
    const row = db.prepare("SELECT * FROM jobs WHERE job_id = ?").get(jobId);
    if (row && !jobMatchesProjectKey(row, cleanProjectKey)) {
      throw new BridgeError("PROJECT_SCOPE_DENIED", `Job "${jobId}" is outside the pinned project scope.`);
    }
  }

  if (part === "summary") {
    const job = await getJobStatus(jobId, { observeOnly });
    const db = getDb();
    const linkedId = job.boardLinkedItemId || job.boardItemId;
    let boardMeta = null;
    if (linkedId) {
      if (cleanProjectKey) {
        const bf = buildBoardProjectWhere(cleanProjectKey, "b", db);
        boardMeta =
          db
            .prepare(`SELECT b.id, b.title, b.status, b.recipient, b.sender, b.claimed_by FROM board_items b WHERE b.id = ?${bf.sql ? ` AND (${bf.sql})` : ""}`)
            .get(linkedId, ...bf.binds) || null;
      } else {
        boardMeta = db
          .prepare("SELECT id, title, status, recipient, sender, claimed_by FROM board_items WHERE id = ?")
          .get(linkedId);
      }
    }
    const agent = resolveAgentIdentity(job.target, registry);
    const budgetUsage = job.groupId && !cleanProjectKey ? getGroupBudgetUsage(db, job.groupId) : null;
    const cp = cleanProjectKey ? buildJobProjectWhere(cleanProjectKey) : { sql: "", binds: [] };
    const chainRows = db
      .prepare(`${METRIC_COLS} WHERE (root_job_id = ? OR job_id = ?)${cp.sql ? ` AND (${cp.sql})` : ""}`)
      .all(job.rootJobId || job.jobId, job.rootJobId || job.jobId, ...cp.binds);
    const inScopeChainIds = cleanProjectKey ? new Set(chainRows.map((r) => r.job_id)) : null;
    const safeRootJobId =
      cleanProjectKey && job.rootJobId && !inScopeChainIds.has(job.rootJobId)
        ? job.jobId
        : job.rootJobId || job.jobId;
    const safeParentJobId =
      cleanProjectKey && job.parentJobId && !inScopeChainIds.has(job.parentJobId)
        ? null
        : job.parentJobId || null;
    const safeResumeOf =
      cleanProjectKey && job.resumeOf && !inScopeChainIds.has(job.resumeOf)
        ? null
        : job.resumeOf || null;
    const chain = { rootJobId: safeRootJobId, ...aggregateJobs(chainRows) };
    const executionProfile = deriveExecutionProfile(job);
    const enrichedJob = {
      ...job,
      // R2-P1-03: Override nested `job.chain` and lineage IDs with project-scoped DTO!
      chain,
      rootJobId: safeRootJobId,
      parentJobId: safeParentJobId,
      resumeOf: safeResumeOf,
      ...(cleanProjectKey && !boardMeta ? { boardLinkedItemId: null, boardItemId: null } : {}),
      agentId: agent.agentId,
      adapterId: agent.adapterId,
      agentDisplayName: agent.displayName,
      displayTitle: deriveTaskTitle(job, boardMeta, executionProfile),
      linkedBoardTitle: boardMeta?.title || null,
      linkedBoardStatus: boardMeta?.status || null,
    };
    const activity = deriveLiveActivityView(enrichedJob);
    const diagnostic = buildJobDiagnostic(enrichedJob);
    return {
      part: "summary",
      jobId: job.jobId,
      job: {
        ...enrichedJob,
        activity,
        diagnostic: diagnostic || null,
        executionProfile,
      },
      chain,
      budgetUsage,
    };
  }

  if (part === "timeline") {
    const events = await getJobEvents(jobId, { after_seq: afterSeq, byte_offset: byteOffset, limit }, { observeOnly });
    return {
      part: "timeline",
      jobId,
      events,
    };
  }

  if (part === "output") {
    const result = await getJobResult(jobId, { offset, limit, observeOnly });
    return {
      part: "output",
      jobId,
      result,
    };
  }

  // part === "diff": explicit single-call Git read ONLY — NEVER calls inspectManagedWorktree
  const rawDiff = await getJobWorktreeDiff(jobId, { observeOnly, requiredProjectKey: cleanProjectKey });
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
