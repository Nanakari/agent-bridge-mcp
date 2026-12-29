import { useState } from "preact/hooks";
import {
  ACTIVE_STATUSES,
  deliveryLabel,
  fmtDuration,
  fmtTokens,
  statusLabel,
  type AttentionItem,
  type DetailTab,
  type GroupStats,
  type MonitorJob,
  type UnifiedActionItem,
} from "../contracts/monitor.ts";
import type { MonitorState } from "../state/store.ts";
import { PixelBadge } from "../visual/PixelBadge.tsx";

export interface OverviewViewProps {
  state: MonitorState;
  effectiveTheme: "light" | "dark";
  observeOnly?: boolean;
  onOpenJob: (jobId: string, tab?: DetailTab) => void;
  onFocusGroup: (groupId: string) => void;
  onToggleChain: (rootJobId: string) => void;
  onGoDelivery: () => void;
  onGoBoard: (itemId?: string) => void;
  onLoadMore: () => void;
  onRetryCancel: (jobId: string) => void;
  onRefreshResources: (forceDisk: boolean) => void;
  onCloseResources: () => void;
  onOpenQuickDispatch?: () => void;
  onShowConfigHelp?: () => void;
}

interface LineageGroup {
  rootJobId: string;
  primary: MonitorJob;
  members: MonitorJob[];
  hasBranch: boolean;
}

function groupByLineage(jobs: MonitorJob[]): LineageGroup[] {
  const byRoot = new Map<string, MonitorJob[]>();
  const order: string[] = [];
  for (const j of jobs) {
    const rid = j.rootJobId || j.jobId;
    if (!byRoot.has(rid)) {
      byRoot.set(rid, []);
      order.push(rid);
    }
    byRoot.get(rid)!.push(j);
  }
  return order.map((rid) => {
    const members = byRoot.get(rid)!;
    members.sort((a, b) => a.attempt - b.attempt || a.createdAt.localeCompare(b.createdAt));
    // Detect if multiple jobs share the same parentJobId (branching resume)
    const parentCounts = new Map<string, number>();
    let hasBranch = false;
    for (const m of members) {
      if (m.parentJobId) {
        const c = (parentCounts.get(m.parentJobId) || 0) + 1;
        parentCounts.set(m.parentJobId, c);
        if (c > 1) hasBranch = true;
      }
    }
    const latest = members[members.length - 1];
    return { rootJobId: rid, primary: latest, members, hasBranch };
  });
}

const flowLabels: Record<string, string> = {
  running: "执行中", paused: "已暂停", stopping: "停止中", cancelling: "取消中", pending: "等待依赖",
  succeeded: "完成", skipped: "跳过", blocked: "需介入", failed: "失败", checking: "验证中",
  awaiting_delivery: "待人工交付", cancelled: "已取消", timed_out: "超时", interrupted: "已中断",
  passed: "验证通过", unknown: "未验证",
};
function flowLabel(status: string) {
  return Object.hasOwn(flowLabels, status) ? flowLabels[status] : status;
}

function BudgetMeter({ group }: { group: GroupStats }) {
  const bu = group.budgetUsage;
  if (!bu?.limits) return null;
  const maxJobs = bu.limits.maxGroupJobs;
  const maxCumMs = bu.limits.maxCumulativeExecutionSec ? bu.limits.maxCumulativeExecutionSec * 1000 : null;
  const jobPct = maxJobs ? Math.min(100, Math.round((bu.jobCount / maxJobs) * 100)) : 0;
  const cumPct = maxCumMs ? Math.min(100, Math.round((bu.chargedExecutionMs / maxCumMs) * 100)) : 0;

  return (
    <div class="budget-block">
      <div class="budget-row">
        <span>组任务预算</span>
        <span class="mono">{bu.jobCount} / {maxJobs ?? "∞"}</span>
      </div>
      {maxJobs ? (
        <div class="meter-track">
          <div class={`meter-fill ${jobPct >= 90 ? "danger" : jobPct >= 70 ? "warn" : "info"}`} style={{ width: `${jobPct}%` }} />
        </div>
      ) : null}
      <div class="budget-row">
        <span>计费累计时长（含在途预留）</span>
        <span class="mono">
          {fmtDuration(bu.chargedExecutionMs)} / {maxCumMs ? fmtDuration(maxCumMs) : "∞"}
          {bu.remainingWallMs != null ? ` · 墙钟余 ${fmtDuration(bu.remainingWallMs)}` : ""}
        </span>
      </div>
      {maxCumMs ? (
        <div class="meter-track">
          <div class={`meter-fill ${cumPct >= 90 ? "danger" : cumPct >= 70 ? "warn" : "info"}`} style={{ width: `${cumPct}%` }} />
        </div>
      ) : null}
    </div>
  );
}

export function OverviewView({
  state,
  effectiveTheme,
  observeOnly = false,
  onOpenJob,
  onFocusGroup,
  onToggleChain,
  onGoDelivery,
  onGoBoard,
  onLoadMore,
  onRetryCancel,
  onRefreshResources,
  onCloseResources,
  onOpenQuickDispatch,
  onShowConfigHelp,
}: OverviewViewProps) {
  const [notificationPermission, setNotificationPermission] = useState(
    typeof Notification === "undefined" ? null : Notification.permission
  );
  const jobs = state.jobOrder.map((id) => state.jobsById.get(id)).filter((j): j is MonitorJob => Boolean(j));
  const activeAgents = state.activeJobIds
    .map((id) => state.jobsById.get(id))
    .filter((j): j is MonitorJob => Boolean(j && ACTIVE_STATUSES.has(j.status)));
  const rec = state.recovery;
  const hasRecoveryItems = Boolean(
    rec &&
      (rec.counts.resumableJobs > 0 ||
        rec.counts.pendingDeliveries > 0 ||
        rec.counts.blockedItems > 0 ||
        rec.counts.pendingReviews > 0)
  );
  const scopedGroup =
    state.navigation.scope.kind === "group" && state.navigation.scope.groupId
      ? state.groupsById.get(state.navigation.scope.groupId) || null
      : null;

  // Aggregate execution progress for current scope (P1-A07: always prefer authoritative scopeSummary
  // when filtering by projectKey or general scope so project+group intersection never contradicts full-group totals!)
  const hasProjectFilter = Boolean(state.navigation.scope.projectKey);
  const useScopedGroupTotals = Boolean(scopedGroup && !hasProjectFilter);
  const useScopeSummary = !useScopedGroupTotals && (state.scopeSummary.total > 0 || hasProjectFilter || jobs.length === 0);
  const scopeCounts = state.scopeSummary.counts || {};
  const totalCount = useScopedGroupTotals
    ? scopedGroup!.jobCount
    : useScopeSummary
      ? state.scopeSummary.total
      : jobs.length;
  const succeededCount = useScopedGroupTotals
    ? scopedGroup!.statusCounts.succeeded || 0
    : useScopeSummary
      ? Number(scopeCounts.succeeded || 0)
      : jobs.filter((j) => j.status === "succeeded").length;
  const activeCount = useScopedGroupTotals
    ? scopedGroup!.activeCount
    : useScopeSummary
      ? state.scopeSummary.activeCount
      : jobs.filter((j) => ACTIVE_STATUSES.has(j.status)).length;
  const cancelFailedCount = useScopedGroupTotals
    ? scopedGroup!.statusCounts.cancel_failed || 0
    : useScopeSummary
      ? Number(scopeCounts.cancel_failed || 0)
      : jobs.filter((j) => j.status === "cancel_failed").length;
  const failCount = useScopedGroupTotals
    ? scopedGroup!.failureCount
    : useScopeSummary
      ? Number(scopeCounts.failed || 0) + Number(scopeCounts.timed_out || 0) + Number(scopeCounts.interrupted || 0)
      : jobs.filter((j) => ["failed", "timed_out", "interrupted"].includes(j.status)).length;
  const completedCount = useScopedGroupTotals ? scopedGroup!.completedCount : Math.max(0, totalCount - activeCount);
  const globalActiveCount = state.globalSummary.activeCount;
  const maxConcurrent = state.globalSummary.maxConcurrent ?? 8;

  const succPct = totalCount > 0 ? Math.round((succeededCount / totalCount) * 100) : 0;
  const actPct = totalCount > 0 ? Math.round((activeCount / totalCount) * 100) : 0;
  const failPct = totalCount > 0 ? Math.min(100 - succPct - actPct, Math.round((failCount / totalCount) * 100)) : 0;

  const lineages = groupByLineage(jobs);

  const handleUnifiedActionClick = (item: UnifiedActionItem) => {
    if (item.action === "config_help") {
      onShowConfigHelp?.();
      return;
    }
    if (item.action === "retry_cancel" && item.jobId) {
      if (observeOnly) {
        onOpenJob(item.jobId, "summary");
        return;
      }
      onRetryCancel(item.jobId);
      return;
    }
    if (item.action === "open_delivery") {
      onGoDelivery();
      return;
    }
    if (item.action === "open_board") {
      onGoBoard(item.boardItemId);
      return;
    }
    if (item.action === "focus_group" && item.groupId) {
      onFocusGroup(item.groupId);
      return;
    }
    if (item.action === "open_diff" && item.jobId) {
      onOpenJob(item.jobId, "diff");
      return;
    }
    if (item.jobId) {
      onOpenJob(item.jobId, "summary");
    }
  };

  const renderExecutionChips = (j: MonitorJob) => {
    const ep = j.executionProfile;
    const modelText = ep?.displayModel || j.meta?.model || j.progress?.model || j.paramsSummary?.model || null;
    const effortText = ep?.reasoning?.supported
      ? ep.reasoning.value
        ? `强度:${ep.reasoning.value}`
        : "强度:默认"
      : null;
    const sandboxText = ep?.sandbox || j.meta?.effectiveSandbox || j.paramsSummary?.sandbox || null;
    // P2-02: Judge write capability strictly by effective sandbox — NEVER label a read-only Worktree inspection as write!
    const isWrite =
      ep?.isWriteCapable !== undefined
        ? ep.isWriteCapable
        : sandboxText === "workspace-write" || sandboxText === "danger-full-access";
    if (!modelText && !effortText && !sandboxText) return null;
    return (
      <span class="exec-chips">
        {ep?.preset ? <span class="mini-tag mono">{ep.preset}</span> : null}
        {modelText ? (
          <span
            class="mini-tag mono"
            title={
              ep
                ? `请求: ${ep.requestedModel || "-"} | 解析: ${ep.resolvedModel || "-"} | 实测: ${ep.observedModel || "未知"}`
                : modelText
            }
          >
            {modelText}
          </span>
        ) : null}
        {effortText ? <span class="mini-tag">{effortText}</span> : null}
        {sandboxText ? (
          <span class={`mini-tag ${isWrite ? "warn" : ""}`}>
            {isWrite ? (j.hasWorktree ? "Worktree写入" : sandboxText) : j.hasWorktree ? "只读 · Worktree" : "只读"}
          </span>
        ) : null}
      </span>
    );
  };

  const unifiedActions: UnifiedActionItem[] =
    state.actionQueue && state.actionQueue.length > 0
      ? state.actionQueue
      : state.attention.map((a: AttentionItem) => ({
          id: a.id,
          entityKey: a.jobId ? `job:${a.jobId}` : a.boardItemId ? `board:${a.boardItemId}` : `global:${a.kind}`,
          severity: a.severity,
          source: "attention" as const,
          kind: a.kind,
          title: a.title,
          detail: a.detail,
          action:
            a.action === "retry_cancel"
              ? "retry_cancel"
              : a.action === "open_diff"
                ? "open_diff"
                : a.action === "focus_group"
                  ? "focus_group"
                  : "open_job",
          ctaLabel:
            a.action === "retry_cancel"
              ? "重试取消"
              : a.action === "open_diff"
                ? "查看变更"
                : "查看详情",
          ...(a.jobId ? { jobId: a.jobId } : {}),
          ...(a.groupId ? { groupId: a.groupId } : {}),
          ...(a.boardItemId ? { boardItemId: a.boardItemId } : {}),
        }));

  return (
    <div class="view-stack">
      {state.navigation.scope.scopeConflict ? (
        <div class="banner warn">当前聚焦的任务不在所选任务组内，已保留当前组范围。</div>
      ) : null}

      {state.workflowNotices.length ? (
        <section class="panel-card">
          <div class="section-head"><h2>工作流提醒 · 最近未读</h2></div>
          {state.workflowNotices.map((n) => (
            <div class="section-head" key={n.runId}>
              <span>
                <strong>{n.headline}</strong> · {n.jobs} 个任务 · {new Date(n.completedMs).toLocaleString()}
              </span>
              <button type="button" class="btn sm" title={n.runId} onClick={() => onFocusGroup(n.groupId || n.runId)}>
                查看 {n.runId.slice(0, 11)}
              </button>
            </div>
          ))}
        </section>
      ) : null}

      {/* On-demand Resource Details Panel (P0-11: zero hot-path overhead, sampled only when opened!) */}
      {state.resourcesOpen ? (
        <section class="panel-card resource-panel">
          <div class="section-head">
            <h2>资源详情（按需采样）</h2>
            <div class="inline-form-btns">
              <button
                type="button"
                class="btn sm"
                disabled={state.resourcesLoading}
                onClick={() => onRefreshResources(true)}
              >
                {state.resourcesLoading ? "采样中…" : "刷新进程与磁盘"}
              </button>
              <button type="button" class="btn sm" onClick={onCloseResources}>
                收起
              </button>
            </div>
          </div>
          {state.detailedResources ? (
            <>
              <div class="delivery-strip">
                <div class="delivery-kpi">
                  <strong>
                    {state.detailedResources.concurrency.active}/{state.detailedResources.concurrency.max}
                  </strong>
                  <span>全局并发槽位</span>
                </div>
                <div class="delivery-kpi">
                  <strong>{state.detailedResources.serverRssMB} MiB</strong>
                  <span>当前服务内存 (PID {state.detailedResources.serverPid})</span>
                </div>
                <div class="delivery-kpi">
                  <strong>
                    {(
                      state.detailedResources.workers.totalRssMB +
                      state.detailedResources.children.totalRssMB
                    ).toFixed(1)}{" "}
                    MiB
                  </strong>
                  <span>
                    Worker {state.detailedResources.workers.totalRssMB} + 子进程{" "}
                    {state.detailedResources.children.totalRssMB}
                  </span>
                </div>
                <div class="delivery-kpi">
                  <strong>{state.detailedResources.disk.totalMB} MiB</strong>
                  <span>
                    数据目录{state.detailedResources.disk.cached ? " (缓存)" : ""}
                  </span>
                </div>
              </div>
              <div class="member-inst-meta">
                <span>SQLite: {state.detailedResources.disk.sqliteMB} MiB</span>
                <span>Jobs: {state.detailedResources.disk.jobsMB} MiB</span>
                <span>Worktrees: {state.detailedResources.disk.worktreesMB} MiB</span>
                <span>Logs: {state.detailedResources.disk.logsMB} MiB</span>
              </div>
              {state.detailedResources.activeProcesses.length > 0 ? (
                <div class="task-list">
                  {state.detailedResources.activeProcesses.map((p) => (
                    <div key={p.jobId} class="resource-proc-row">
                      <span class="truncate">{p.title}</span>
                      <span class="mono muted">
                        Worker {p.workerRssMB != null ? `${p.workerRssMB} MiB` : "-"} · 子进程{" "}
                        {p.childRssMB != null ? `${p.childRssMB} MiB` : "-"}
                      </span>
                    </div>
                  ))}
                </div>
              ) : null}
            </>
          ) : (
            <div class="muted">正在执行一次按需资源采样…</div>
          )}
        </section>
      ) : null}

      {/* P0-08 + P0-10: Active Agents Workbench (Always shown first!) */}
      {activeAgents.length > 0 ? (
        <section class="panel-card active-agents-card">
          <div class="section-head">
            <h2>正在工作的 Agent</h2>
            <span class="count-pill active">{activeAgents.length} 活跃</span>
          </div>
          <div class="active-agent-list">
            {activeAgents.map((j) => {
              const act = j.activity;
              const isStale = Boolean(act?.stale);
              const tone = act?.tone || "active";
              const freshActive = j.status === "running" && !isStale;
              return (
                <div key={j.jobId} class={`active-agent-row tone-${tone}`}>
                  <button type="button" class="active-agent-main" onClick={() => onOpenJob(j.jobId, "timeline")}>
                    <PixelBadge
                      agentId={j.agentId || j.target}
                      active={j.status === "running" || j.status === "cancelling"}
                      status={j.status}
                      size={32}
                      theme={effectiveTheme}
                      reduceMotion={state.preferences.reduceMotion}
                    />
                    <span class="active-agent-body">
                      <span class="task-row-title-line">
                        <strong>{j.agentDisplayName || j.target}</strong>
                        <span class="truncate muted">{j.displayTitle}</span>
                        {j.groupId ? <span class="mini-tag">{j.groupId}</span> : null}
                      </span>
                      {renderExecutionChips(j)}
                      <span class={`active-agent-status ${freshActive ? "shimmer-text" : ""}`}>
                        {act?.label || j.progress?.lastEventTitle || statusLabel(j.status)}
                      </span>
                      {act?.recentAction || act?.detail ? (
                        <span class="active-agent-sub muted">
                          {act.recentAction ? `最近操作：${act.recentAction}` : ""}
                          {act.recentAction && act.detail ? " · " : ""}
                          {act.detail || ""}
                        </span>
                      ) : null}
                      <span class="active-agent-metrics mono muted">
                        运行 {fmtDuration(j.elapsedMs)}
                        {j.summary?.changedFiles != null ? ` · 修改 ${j.summary.changedFiles} 文件` : ""}
                        {j.heartbeatAgeMs != null ? ` · 心跳 ${Math.round(j.heartbeatAgeMs / 1000)}s 前` : ""}
                      </span>
                    </span>
                  </button>
                  <div class="active-agent-actions">
                    {j.hasWorktree ? (
                      <button type="button" class="btn sm" onClick={() => onOpenJob(j.jobId, "diff")}>
                        改动
                      </button>
                    ) : null}
                    <button
                      type="button"
                      class={`btn sm ${!observeOnly && j.status === "cancel_failed" ? "btn-danger" : ""}`}
                      onClick={() =>
                        !observeOnly && j.status === "cancel_failed"
                          ? onRetryCancel(j.jobId)
                          : onOpenJob(j.jobId, "summary")
                      }
                    >
                      {!observeOnly && j.status === "cancel_failed" ? "重试取消" : "详情"}
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      ) : null}

      {/* V15-07: Unified Deduplicated "待我介入" Action Queue (merges Attention + Recovery + Delivery) */}
      {unifiedActions.length > 0 || (hasRecoveryItems && rec) ? (
        <section class="panel-card recovery-card">
          <div class="section-head">
            <h2>待我介入{hasRecoveryItems && rec ? ` · 继续上次工作 (${rec.projectLabel})` : rec ? ` · ${rec.projectLabel}` : ""}</h2>
            <div class="inline-form-btns">
              {rec ? <span class="mono muted">✓ {rec.counts.completedJobs} 已完成</span> : null}
              {unifiedActions.length > 0 ? <span class="count-pill danger">{unifiedActions.length}</span> : null}
            </div>
          </div>
          {hasRecoveryItems && rec ? (
            <div class="stat-pills">
              {rec.counts.activeJobs > 0 ? <span class="stat-pill">● 运行中 {rec.counts.activeJobs}</span> : null}
              {rec.counts.resumableJobs > 0 ? (
                <span class="stat-pill warn">⚠ 可续聊恢复 {rec.counts.resumableJobs}</span>
              ) : null}
              {rec.counts.pendingDeliveries > 0 ? (
                <span class="stat-pill">○ 待交付 Worktree {rec.counts.pendingDeliveries}</span>
              ) : null}
              {rec.counts.blockedItems > 0 ? (
                <span class="stat-pill danger">○ 受阻事项 {rec.counts.blockedItems}</span>
              ) : null}
              {rec.counts.pendingReviews > 0 ? (
                <span class="stat-pill">○ 待处理评审 {rec.counts.pendingReviews}</span>
              ) : null}
            </div>
          ) : null}
          {unifiedActions.length > 0 ? (
            <div class="attention-list">
              {unifiedActions.map((act) => (
                <button
                  key={act.id}
                  type="button"
                  class={`attention-row sev-${act.severity}`}
                  onClick={() => handleUnifiedActionClick(act)}
                >
                  <span class={`sev-dot sev-${act.severity}`} />
                  <span class="attention-body">
                    <strong>{act.title}</strong>
                    <small>{act.detail}</small>
                  </span>
                  <span class="mini-tag">
                    {observeOnly && act.action === "retry_cancel" ? "查看详情" : act.ctaLabel}
                  </span>
                </button>
              ))}
            </div>
          ) : null}
        </section>
      ) : null}

      {/* B. 执行进度与预算 */}
      <section class="panel-card">
        <div class="section-head">
          <h2>{scopedGroup ? `执行进度 · ${scopedGroup.groupId}` : "执行进度"}</h2>
          <span class="mono muted">
            终态 {completedCount}/{totalCount}
          </span>
          {notificationPermission === "default" && (
            <button type="button" class="btn sm" onClick={async () => {
              try { setNotificationPermission(await Notification.requestPermission()); }
              catch { setNotificationPermission("denied"); }
            }}>开启工作流桌面提醒</button>
          )}
          {notificationPermission === "granted" && <span class="muted">桌面提醒已开启</span>}
          {notificationPermission === "denied" && <span class="muted">桌面通知受限，仅显示页内提醒</span>}
        </div>

        <div class="meter-track segmented" aria-label="执行进度条">
          <div class="meter-fill success" style={{ width: `${succPct}%` }} />
          <div class="meter-fill info" style={{ width: `${actPct}%` }} />
          <div class="meter-fill danger" style={{ width: `${failPct}%` }} />
        </div>

        <div class="stat-pills">
          <span class="stat-pill">活跃 {activeCount}</span>
          {cancelFailedCount > 0 ? <span class="stat-pill danger">取消未确认 {cancelFailedCount}</span> : null}
          <span class="stat-pill success">成功 {succeededCount}</span>
          <span class="stat-pill danger">异常 {failCount}</span>
          <span class="stat-pill">全局并发 {globalActiveCount}/{maxConcurrent}</span>
          {scopedGroup ? (
            <>
              <span class="stat-pill">续聊 {scopedGroup.resumeCount}</span>
              <span class="stat-pill">墙钟 {fmtDuration(scopedGroup.wallClockMs)}</span>
              <span class="stat-pill">累计 {fmtDuration(scopedGroup.cumulativeMs)}</span>
            </>
          ) : null}
        </div>

        {scopedGroup ? (
          <>
            <div class="usage-strip">
              <span>已知用量：{fmtTokens(scopedGroup.usage.knownTotals)}</span>
              <span class="muted">
                实报 {scopedGroup.usage.reportedJobCount} · 估算 {scopedGroup.usage.estimatedJobCount} · 未知{" "}
                {scopedGroup.usage.unknownJobCount}
              </span>
            </div>
            {scopedGroup.workflow && (
              <div class="workflow-progress">
                <div class="section-head">
                  <strong>{scopedGroup.workflow.kind === "feature" ? "开发与评审" : "只读研究"} · {flowLabel(scopedGroup.workflow.status)}</strong>
                  {scopedGroup.workflow.status === "running" && !scopedGroup.workflow.schedulerAlive &&
                    <span class="mini-tag warn">调度器尚未就绪或需要恢复</span>}
                </div>
                <ol>
                  {scopedGroup.workflow.nodes.map(n => (
                    <li key={n.id} data-state={n.status}>
                      {n.jobId ? (
                        <button type="button" onClick={() => onOpenJob(n.jobId!, n.id === "summary" ? "output" : "timeline")}>
                          {n.id === "summary" ? "查看汇总" : n.id}{n.target ? " · " + n.target : ""}
                        </button>
                      ) : <strong>{n.id}</strong>}
                      <span>{n.retryAt && n.status === "pending" ? "等待重试" : flowLabel(n.checkResult || n.status)}</span>
                    </li>
                  ))}
                </ol>
              </div>
            )}
            <BudgetMeter group={scopedGroup} />
          </>
        ) : state.groupsById.size > 0 ? (
          <div class="group-chips-row">
            {[...state.groupsById.values()].slice(0, 6).map((g) => (
              <button
                key={g.groupId}
                type="button"
                class="group-mini-chip"
                onClick={() => onFocusGroup(g.groupId)}
              >
                <strong>{g.groupId}</strong>
                {g.workflow && <span>工作流 · {flowLabel(g.workflow.status)}</span>}
                <span>
                  {g.completedCount}/{g.jobCount} · 已知用量 {fmtTokens(g.usage.knownTotals)}
                </span>
              </button>
            ))}
          </div>
        ) : null}
      </section>

      {/* C. 工作流与任务清单 */}
      <section class="panel-card">
        <div class="section-head">
          <h2>任务工作流</h2>
          <span class="muted mono">{jobs.length} 项已加载</span>
        </div>

        {lineages.length === 0 ? (
          <div class="empty-state">
            <strong>当前范围暂无任务</strong>
            <p>可点击右上角「+ 派单」直选模型与思考强度，或通过 `/ask`、`/boost`、`/teamwork` 发起协作。</p>
            {!observeOnly && onOpenQuickDispatch ? (
              <button type="button" class="btn sm btn-primary" onClick={onOpenQuickDispatch}>
                + 发起首个任务
              </button>
            ) : null}
          </div>
        ) : (
          <div class="task-list">
            {lineages.map((lin) => {
              const p = lin.primary;
              const isActive = ACTIVE_STATUSES.has(p.status);
              const isSelected = state.navigation.selectedJobId === p.jobId && state.navigation.drawerOpen;
              const hasMulti = lin.members.length > 1;
              const isOpen = state.expandedChains.has(lin.rootJobId);
              const freshRunning =
                p.status === "running" && (p.heartbeatAgeMs == null || p.heartbeatAgeMs < 45_000);

              return (
                <div key={lin.rootJobId} class="lineage-block">
                  <div class={`task-row ${isSelected ? "selected" : ""}`}>
                    {hasMulti ? (
                      <button
                        type="button"
                        class="tree-toggle"
                        aria-expanded={isOpen}
                        title={isOpen ? "收起续聊链" : "展开续聊链"}
                        onClick={() => onToggleChain(lin.rootJobId)}
                      >
                        {isOpen ? "▾" : "▸"}
                      </button>
                    ) : (
                      <span class="tree-spacer" />
                    )}

                    <button
                      type="button"
                      class="task-row-main"
                      onClick={() => onOpenJob(p.jobId)}
                    >
                      <PixelBadge
                        agentId={p.agentId || p.target}
                        active={isActive}
                        status={p.status}
                        size={28}
                        theme={effectiveTheme}
                        reduceMotion={state.preferences.reduceMotion}
                      />
                      <span class="task-row-text">
                        <span class="task-row-title-line">
                          <strong class="truncate">{p.displayTitle || p.target}</strong>
                          {hasMulti ? (
                            <span class="mini-tag">
                              {lin.hasBranch ? `分支 ${lin.members.length} 项` : `第 ${p.attempt} 次尝试`}
                            </span>
                          ) : null}
                          <span class="mini-tag muted-tag">{p.groupId || "未分组"}</span>
                        </span>
                        {renderExecutionChips(p)}
                        <span class={`task-row-sub ${freshRunning ? "shimmer-text" : ""}`}>
                          {p.activity?.label ||
                            p.progress?.lastEventTitle ||
                            (p.status === "succeeded"
                              ? `输出 ${Number(p.totalChars || 0).toLocaleString()} 字符 · 尚未经 Bridge 自动验证`
                              : statusLabel(p.status))}
                        </span>
                      </span>
                      <span class="task-row-meta">
                        <span class={`status-pill st-${p.status}`}>{statusLabel(p.status)}</span>
                        <span class="mono muted">
                          {fmtDuration(p.elapsedMs)}
                          {p.summary?.changedFiles != null ? ` · ${p.summary.changedFiles} 文件` : ""}
                        </span>
                      </span>
                    </button>
                  </div>

                  {hasMulti && isOpen ? (
                    <div class="lineage-children">
                      {lin.members.map((m) => {
                        const childSel = state.navigation.selectedJobId === m.jobId && state.navigation.drawerOpen;
                        return (
                          <button
                            key={m.jobId}
                            type="button"
                            class={`lineage-child-row ${childSel ? "selected" : ""}`}
                            onClick={() => onOpenJob(m.jobId)}
                          >
                            <span class="lineage-branch-line">
                              {m.parentJobId ? "└─" : "●"} #{m.attempt}
                            </span>
                            <span class="truncate">{m.jobId.slice(-12)}</span>
                            <span class={`status-pill st-${m.status}`}>{statusLabel(m.status)}</span>
                            <span class="mono muted">{fmtDuration(m.elapsedMs)}</span>
                          </button>
                        );
                      })}
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
        )}

        {state.page.hasMore ? (
          <div class="load-more-wrap">
            <button type="button" class="btn" onClick={onLoadMore}>
              加载更多任务
            </button>
          </div>
        ) : state.page.historyCapReached ? (
          <div class="load-more-wrap muted">
            已达当前视图 250 条历史展示上限，请通过顶栏项目或任务组筛选查看更多记录。
          </div>
        ) : null}
      </section>

      {/* D. 待交付摘要 */}
      <section class="panel-card">
        <div class="section-head">
          <h2>待交付摘要</h2>
          <button type="button" class="link-btn" onClick={onGoDelivery}>
            进入交付台 →
          </button>
        </div>
        <div class="delivery-strip">
          <div class="delivery-kpi">
            <strong>{state.deliverySummary.reviewPending}</strong>
            <span>{deliveryLabel("preserved")}</span>
          </div>
          <div class="delivery-kpi">
            <strong>{state.deliverySummary.active}</strong>
            <span>{deliveryLabel("active")}</span>
          </div>
          <div class="delivery-kpi">
            <strong>{state.deliverySummary.applied}</strong>
            <span>{deliveryLabel("applied")}</span>
          </div>
          <div class="delivery-kpi danger">
            <strong>{state.deliverySummary.cleanupRequired}</strong>
            <span>清理异常</span>
          </div>
        </div>
      </section>
    </div>
  );
}
