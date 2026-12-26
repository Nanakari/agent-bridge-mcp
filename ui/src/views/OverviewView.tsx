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
} from "../contracts/monitor.ts";
import type { MonitorState } from "../state/store.ts";
import { PixelBadge } from "../visual/PixelBadge.tsx";

export interface OverviewViewProps {
  state: MonitorState;
  effectiveTheme: "light" | "dark";
  onOpenJob: (jobId: string, tab?: DetailTab) => void;
  onFocusGroup: (groupId: string) => void;
  onToggleChain: (rootJobId: string) => void;
  onGoDelivery: () => void;
  onLoadMore: () => void;
  onRetryCancel: (jobId: string) => void;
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
  onOpenJob,
  onFocusGroup,
  onToggleChain,
  onGoDelivery,
  onLoadMore,
  onRetryCancel,
}: OverviewViewProps) {
  const jobs = state.jobOrder.map((id) => state.jobsById.get(id)).filter((j): j is MonitorJob => Boolean(j));
  const scopedGroup =
    state.navigation.scope.kind === "group" && state.navigation.scope.groupId
      ? state.groupsById.get(state.navigation.scope.groupId) || null
      : null;

  // Aggregate execution progress for current view
  const totalCount = scopedGroup ? scopedGroup.jobCount : jobs.length;
  const succeededCount = scopedGroup
    ? scopedGroup.statusCounts.succeeded || 0
    : jobs.filter((j) => j.status === "succeeded").length;
  const activeCount = scopedGroup
    ? scopedGroup.activeCount
    : jobs.filter((j) => ACTIVE_STATUSES.has(j.status)).length;
  const failCount = scopedGroup
    ? scopedGroup.failureCount
    : jobs.filter((j) => ["failed", "timed_out", "interrupted"].includes(j.status)).length;
  const completedCount = scopedGroup ? scopedGroup.completedCount : jobs.length - activeCount;

  const succPct = totalCount > 0 ? Math.round((succeededCount / totalCount) * 100) : 0;
  const actPct = totalCount > 0 ? Math.round((activeCount / totalCount) * 100) : 0;
  const failPct = totalCount > 0 ? Math.min(100 - succPct - actPct, Math.round((failCount / totalCount) * 100)) : 0;

  const lineages = groupByLineage(jobs);

  const handleAttentionClick = (item: AttentionItem) => {
    if (item.action === "retry_cancel" && item.jobId) {
      onRetryCancel(item.jobId);
      return;
    }
    if (item.action === "focus_group" && item.groupId) {
      onFocusGroup(item.groupId);
      return;
    }
    if (item.jobId) {
      const tab: DetailTab =
        item.action === "open_diff"
          ? "diff"
          : item.action === "open_output"
            ? "output"
            : item.action === "resume"
              ? "summary"
              : "summary";
      onOpenJob(item.jobId, tab);
    }
  };

  return (
    <div class="view-stack">
      {state.navigation.scope.scopeConflict ? (
        <div class="banner warn">当前聚焦的任务不在所选任务组内，已保留当前组范围。</div>
      ) : null}

      {/* A. 需要关注 */}
      {state.attention.length > 0 ? (
        <section class="panel-card">
          <div class="section-head">
            <h2>需要关注</h2>
            <span class="count-pill danger">{state.attention.length}</span>
          </div>
          <div class="attention-list">
            {state.attention.map((a) => (
              <button
                key={a.id}
                type="button"
                class={`attention-row sev-${a.severity}`}
                onClick={() => handleAttentionClick(a)}
              >
                <span class={`sev-dot sev-${a.severity}`} />
                <span class="attention-body">
                  <strong>{a.title}</strong>
                  <small>{a.detail}</small>
                </span>
                <span class="row-arrow">→</span>
              </button>
            ))}
          </div>
        </section>
      ) : null}

      {/* B. 执行进度与预算 */}
      <section class="panel-card">
        <div class="section-head">
          <h2>{scopedGroup ? `执行进度 · ${scopedGroup.groupId}` : "执行进度"}</h2>
          <span class="mono muted">
            终态 {completedCount}/{totalCount}
          </span>
        </div>

        <div class="meter-track segmented" aria-label="执行进度条">
          <div class="meter-fill success" style={{ width: `${succPct}%` }} />
          <div class="meter-fill info" style={{ width: `${actPct}%` }} />
          <div class="meter-fill danger" style={{ width: `${failPct}%` }} />
        </div>

        <div class="stat-pills">
          <span class="stat-pill">活跃 {activeCount}</span>
          <span class="stat-pill success">成功 {succeededCount}</span>
          <span class="stat-pill danger">异常 {failCount}</span>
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
            <p>可通过 `codex_run`、`dsh_run` 或 `job_submit` 派发任务，面板将自动实时同步。</p>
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
                        <span class={`task-row-sub ${freshRunning ? "shimmer-text" : ""}`}>
                          {p.progress?.lastEventTitle ||
                            (p.status === "succeeded"
                              ? `输出 ${Number(p.totalChars || 0).toLocaleString()} 字符 · 验证未知`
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
