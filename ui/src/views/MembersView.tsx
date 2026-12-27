import {
  ACTIVE_STATUSES,
  fmtDuration,
  statusLabel,
  type DetailTab,
} from "../contracts/monitor.ts";
import type { MonitorState } from "../state/store.ts";
import { PixelBadge } from "../visual/PixelBadge.tsx";

export interface MembersViewProps {
  state: MonitorState;
  effectiveTheme: "light" | "dark";
  observeOnly?: boolean;
  onOpenJob: (jobId: string, tab?: DetailTab) => void;
  onCancelJob: (jobId: string) => void;
}

export function MembersView({ state, effectiveTheme, observeOnly = false, onOpenJob, onCancelJob }: MembersViewProps) {
  const { members, busyAction } = state;

  if (members.length === 0) {
    return (
      <div class="view-stack">
        <section class="panel-card empty-state">
          <strong>当前范围暂无活跃或历史执行成员</strong>
          <p>派发任务给 Codex、DSH、Antigravity 或 LLM 后，这里会按执行器身份实时聚合每个并行实例。</p>
        </section>
      </div>
    );
  }

  return (
    <div class="view-stack">
      {members.map((member) => {
        const hasRunning = member.activeCount > 0;
        return (
          <section key={member.agentId} class="panel-card member-group-card">
            <div class="member-group-head">
              <PixelBadge
                agentId={member.agentId}
                active={hasRunning}
                status={
                  member.cancelFailedCount > 0
                    ? "cancel_failed"
                    : hasRunning
                      ? "running"
                      : member.queuedCount > 0
                        ? "queued"
                        : "succeeded"
                }
                size={36}
                theme={effectiveTheme}
                reduceMotion={state.preferences.reduceMotion}
              />
              <div class="member-group-info">
                <div class="member-group-title">
                  <strong>{member.displayName}</strong>
                  <span class="mini-tag">{member.adapterId}</span>
                </div>
                <div class="member-group-stats">
                  <span>运行中 {member.activeCount}</span>
                  <span>排队 {member.queuedCount}</span>
                  {member.cancelFailedCount > 0 ? (
                    <span class="text-danger">取消未确认 {member.cancelFailedCount}</span>
                  ) : null}
                  <span>终态 {member.completedCount}</span>
                </div>
              </div>
            </div>

            <div class="member-instances">
              {member.instances.map((inst) => {
                const isActive = ACTIVE_STATUSES.has(inst.status);
                const freshRunning =
                  inst.status === "running" && (inst.heartbeatAgeMs == null || inst.heartbeatAgeMs < 45_000);
                const stalled =
                  inst.status === "running" && inst.heartbeatAgeMs != null && inst.heartbeatAgeMs >= 45_000;

                return (
                  <div key={inst.jobId} class="member-inst-row">
                    <div class="member-inst-main" onClick={() => onOpenJob(inst.jobId)} role="button" tabIndex={0}>
                      <div class="member-inst-top">
                        <span class={`inst-dot st-${inst.status}`} />
                        <strong class="truncate">{inst.title}</strong>
                        <span class={`status-pill st-${inst.status}`}>{statusLabel(inst.status)}</span>
                      </div>

                      <div class="member-inst-meta">
                        {inst.model ? <span>模型：{inst.model}</span> : null}
                        {inst.sandbox ? <span>沙箱：{inst.sandbox}</span> : null}
                        <span>步数：{inst.stepCount}</span>
                        <span>耗时：{fmtDuration(inst.elapsedMs)}</span>
                        {inst.attempt > 1 ? <span>第 {inst.attempt} 次尝试</span> : null}
                        {inst.worktreeBranch ? <span class="mono">分支：{inst.worktreeBranch}</span> : null}
                      </div>

                      {inst.activity?.label || inst.lastEventTitle ? (
                        <div class={`member-inst-activity ${freshRunning && !inst.activity?.stale ? "shimmer-text" : ""}`}>
                          {stalled && !inst.activity?.label ? "⚠ 心跳延迟 · " : ""}
                          {inst.activity?.label || inst.lastEventTitle}
                          {inst.activity?.recentAction ? `（最近：${inst.activity.recentAction}）` : ""}
                        </div>
                      ) : null}
                      {inst.diagnostic?.headline ? (
                        <div class="member-inst-activity text-danger">诊断：{inst.diagnostic.headline}</div>
                      ) : null}
                    </div>

                    <div class="member-inst-actions">
                      <button type="button" class="btn sm" onClick={() => onOpenJob(inst.jobId, "timeline")}>
                        详情
                      </button>
                      {inst.hasWorktree ? (
                        <button type="button" class="btn sm" onClick={() => onOpenJob(inst.jobId, "diff")}>
                          改动
                        </button>
                      ) : null}
                      {!observeOnly && isActive ? (
                        <button
                          type="button"
                          class="btn sm btn-danger"
                          disabled={busyAction}
                          onClick={() => onCancelJob(inst.jobId)}
                        >
                          {inst.status === "cancel_failed" ? "重试取消" : "取消"}
                        </button>
                      ) : null}
                    </div>
                  </div>
                );
              })}
            </div>
          </section>
        );
      })}
    </div>
  );
}
