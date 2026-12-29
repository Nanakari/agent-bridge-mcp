import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import {
  ACTIVE_STATUSES,
  fmtClock,
  fmtDuration,
  kindLabel,
  statusLabel,
  type JobEventItem,
  type MonitorJob,
} from "../contracts/monitor.ts";
import type { MonitorState } from "../state/store.ts";
import type { QueryScheduler } from "../state/scheduler.ts";
import { commandLabel, conversationEvents, replyParts } from "./conversationText.ts";

interface Props {
  state: MonitorState;
  scheduler: QueryScheduler;
  observeOnly: boolean;
  onOpenJob: (jobId: string) => void;
  onBack: () => void;
  onAllTasks?: () => void;
  fullscreen: boolean;
  onToggleFullscreen?: () => void;
  onLoadMore: () => void;
  onOpenWorkbench: () => void;
  onDispatch: () => void;
}

function agentName(job: MonitorJob) {
  return job.agentDisplayName || job.agentId || job.target;
}

function Reply({ text }: { text: string }) {
  return (
    <p>{replyParts(text).map(part => {
      if (part.kind === "code" || part.kind === "file") return <code>{part.value}</code>;
      if (part.kind === "strong") return <strong>{part.value}</strong>;
      return part.value;
    })}</p>
  );
}

function EventLine({ event }: { event: JobEventItem }) {
  const time = fmtClock(event.ts);
  if (event.kind === "message" || event.kind === "reasoning") {
    if (typeof event.text !== "string" || !event.text.trim()) return null;
    return (
      <article class="conversation-message">
        <div class="muted">{event.kind === "reasoning" ? "思考摘要" : "阶段回复"} · {time}</div>
        <Reply text={event.text} />
      </article>
    );
  }
  if (event.kind === "error") return <p class="text-danger">{event.text || event.title}</p>;
  if (!["tool_call", "tool_result", "file_change", "command"].includes(event.kind)) return null;
  return (
    <div class="conversation-action">
      <span class="muted">{time} · {kindLabel(event.kind)}</span>
      <span>{event.kind === "command" ? commandLabel(event.title) : event.title}</span>
      {event.status && <span class="muted">{
        event.status === "in_progress" || event.status === "ACTIVE" ? "执行中" :
        event.status === "completed" || event.status === "DONE" ? "已完成" :
        statusLabel(event.status)
      }</span>}
    </div>
  );
}

function Conversation({ job, state, scheduler }: { job: MonitorJob; state: MonitorState; scheduler: QueryScheduler }) {
  const feed = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const [expanded, setExpanded] = useState<boolean | null>(null);
  const events = state.eventsByJob.get(job.jobId);
  const result = state.resultsByJob.get(job.jobId);
  const output = result?.payload;
  const active = ACTIVE_STATUSES.has(job.status);
  const committed = output?.resultCommitted && output.ok !== false &&
    !output.digestMismatch && !output.resultMissing && !output.resultExpired &&
    job.resultState !== "expired" && job.resultState !== "expiring";
  const messages = conversationEvents(events?.events || []);
  const finalText = committed ? output?.content : undefined;
  const lastReply = messages.filter(event => event.kind === "message").at(-1);
  const showSteps = expanded ?? (active || !committed);
  const steps = messages.filter(event => {
    if (event.kind === "tool_result" && event.title === "user_input") return false;
    if (event === lastReply && finalText && typeof event.text === "string" && event.text.trim() === finalText.trim()) {
      return false;
    }
    return ["message", "reasoning", "command", "error", "tool_call", "tool_result", "file_change"].includes(event.kind);
  });

  useEffect(() => {
    if (!active) {
      // A terminal snapshot can arrive just before the worker's final event.
      void scheduler.fetchJobDetail(job.jobId, "timeline");
      void scheduler.fetchJobDetail(job.jobId, "output");
    }
  }, [scheduler, job.jobId, active, job.resultState]);

  useLayoutEffect(() => {
    if (feed.current && follow.current && active) feed.current.scrollTop = feed.current.scrollHeight;
  }, [events?.nextSeq, job.status, active]);

  return (
    <div class="conversation-feed" ref={feed} onScroll={event => {
      const el = event.currentTarget;
      follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 64;
    }}>
      <div class="conversation-thread">
        <button type="button" class="conversation-toggle" aria-expanded={showSteps}
          aria-controls="conversation-steps" onClick={() => setExpanded(!showSteps)}>
          <span>{active ? "已运行" : "用时"} {fmtDuration(job.elapsedMs)}</span>
          <span>{showSteps ? "收起过程" : "查看过程"}</span>
        </button>
        <div id="conversation-steps" hidden={!showSteps}>
          {events?.eventsExpired && <p class="muted">执行记录已过期</p>}
          {events?.error && <p class="text-danger">{events.error}</p>}
          {(events?.overflowed || !!events?.droppedEventCount || (messages[0]?.seq || 0) > 1) &&
            <p class="muted">部分执行记录不可用，以下是已加载的内容。</p>}
          {events && !active && !events.eventsExpired && !events.error && !events.hasMore && !steps.length &&
            <p class="muted">执行器未提供额外的过程记录。</p>}
          {steps.map(event => <EventLine key={event.seq} event={event} />)}
        </div>
        {active && <p class="muted" role="status">{job.activity?.label || statusLabel(job.status)}</p>}
        {!active && job.error && <p class="text-danger">{job.error}</p>}
        {!active && result?.error && <p class="text-danger">{result.error}</p>}
        {!active && output && !committed && !job.error &&
          <p class="muted">{output.error || "没有可用的最终产出"}</p>}
        {!active && !result && !job.error && <p class="muted">正在读取最终产出…</p>}
        {!active && committed && (
          <article class="conversation-message conversation-final">
            <div class="muted">最终回复 · {fmtClock(job.finishedAt)}</div>
            <Reply text={finalText || "空输出"} />
            {output?.hasMore && output.nextOffset != null && (
              <button class="btn sm" type="button" onClick={() => {
                void scheduler.fetchJobDetail(job.jobId, "output", { offset: output.nextOffset, appendOutput: true });
              }}>加载更多</button>
            )}
          </article>
        )}
      </div>
    </div>
  );
}

function TaskRow({ job, onOpenJob }: { job: MonitorJob; onOpenJob: Props["onOpenJob"] }) {
  const active = ACTIVE_STATUSES.has(job.status);
  return (
    <button type="button" class="conversation-row" onClick={() => onOpenJob(job.jobId)}>
      <span class="conversation-row-body">
        <strong>{job.displayTitle || agentName(job)}</strong>
        <span class="muted">{agentName(job)} · {active && job.activity?.label || statusLabel(job.status)}</span>
      </span>
      <span class="conversation-row-time">{fmtDuration(job.elapsedMs)}</span>
    </button>
  );
}

export function ConversationView({
  state, scheduler, observeOnly, onOpenJob, onBack, onAllTasks, onLoadMore, onOpenWorkbench,
  onDispatch, fullscreen, onToggleFullscreen,
}: Props) {
  const ids = [...new Set([...state.activeJobIds, ...state.jobOrder])];
  const selected = state.navigation.drawerOpen && state.navigation.selectedJobId;
  const job = selected && state.jobsById.get(selected);
  const groupId = state.navigation.scope.groupId;
  const { total, activeCount, counts } = state.scopeSummary;
  const groups = new Map<string, MonitorJob[]>();
  for (const id of ids) {
    const item = state.jobsById.get(id);
    if (!item) continue;
    const group = item.groupId ? `group:${item.groupId}` : `job:${id}`;
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group)!.push(item);
  }

  useEffect(() => {
    // A host snapshot may focus a task without a separate tool-input notification.
    if (selected && job && !state.eventsByJob.has(selected)) {
      void scheduler.fetchJobDetail(selected, "timeline");
    }
  }, [scheduler, selected, Boolean(job)]);

  return (
    <section class="conversation-view">
      <header class="conversation-header">
        {selected && <button type="button" class="btn sm" onClick={onBack}>返回</button>}
        {!selected && onAllTasks && <button type="button" class="btn sm" onClick={onAllTasks}>全部任务</button>}
        <strong class="conversation-title">{job ? job.displayTitle || agentName(job) : "任务动态"}</strong>
        {onToggleFullscreen && (
          <button type="button" class="btn sm" onClick={onToggleFullscreen}>
            {fullscreen ? "还原" : "展开"}
          </button>
        )}
        {!selected && observeOnly && <span class="muted">只读</span>}
        {!selected && !observeOnly && <button type="button" class="btn sm" onClick={onDispatch}>+ 派单</button>}
        <button type="button" class="btn sm" onClick={onOpenWorkbench}>工作台</button>
      </header>
      {state.connection.lastError && <div class="banner warn">{state.connection.lastError}</div>}
      {job ? (
        <>
          <div class="conversation-meta">
            <strong>{agentName(job)}</strong>
            <span>{statusLabel(job.status)}</span>
            {job.executionProfile?.displayModel && (
              <span>{job.executionProfile.observedModel ? "执行模型" : "计划模型"} {job.executionProfile.displayModel}</span>
            )}
            {job.executionProfile?.reasoning.value && <span>强度 {job.executionProfile.reasoning.value}</span>}
            {observeOnly && <span>只读</span>}
          </div>
          <Conversation key={job.jobId} job={job} state={state} scheduler={scheduler} />
        </>
      ) : selected ? (
        <div class="empty-state">{state.connection.lastError ? "无法读取任务" : "正在读取任务…"}</div>
      ) : (
        <div class="conversation-list">
          {groupId && (
            <div class="conversation-group-heading">
              <strong>{groupId}</strong>
              <span>{total} 个任务 · {counts.succeeded || 0} 个已完成 · {activeCount} 个进行中</span>
            </div>
          )}
          {Array.from(groups, ([key, jobs]) => {
            const rows = jobs.map(item => <TaskRow key={item.jobId} job={item} onOpenJob={onOpenJob} />);
            const workflow = jobs[0].groupId && state.groupsById.get(jobs[0].groupId)?.workflow;
            if (workflow) {
              const done = workflow.nodes.filter(n => !["running", "checking", "pending"].includes(n.status)).length;
              const live = workflow.nodes.filter(n => ["running","checking"].includes(n.status));
              const retry = workflow.nodes.filter(n => n.status === "pending" && n.retryAt);
              const labels: Record<string,string> = {
                running: "执行中", paused: "已暂停", blocked: "需处理", awaiting_delivery: "待交付",
                stopping: "停止中", cancelling: "取消中", cancelled: "已取消", succeeded: "已完成",
              };
              const summary = workflow.nodes.find(n => n.id === "summary" && n.status === "succeeded");
              return (
                <div key={key} class="workflow-live" data-state={workflow.status}>
                  <div class="workflow-strip" role="status">
                    <strong>{workflow.kind === "feature" ? "开发与评审" : "协作分析"} · {labels[workflow.status] || workflow.status}</strong>
                    <span>{done}/{workflow.nodes.length} 步已结束</span>
                    <progress max={workflow.nodes.length} value={done} aria-label="工作流进度" />
                    {live.map(n => <span key={n.id}>{n.id} · {n.target || "项目检查"}</span>)}
                    {retry.map(n => <span key={n.id}>等待重试 · {n.id} → {n.target}</span>)}
                    {summary?.jobId && <button type="button" class="btn sm" onClick={() => onOpenJob(summary.jobId!)}>
                      {workflow.status === "blocked" ? "查看部分汇总" : "查看汇总"}</button>}
                  </div>
                  <details open><summary>{jobs[0].groupId} · {jobs.length} 项</summary>{rows}</details>
                </div>
              );
            }
            if (groupId || jobs.length === 1) return rows;
            const active = jobs.filter(item => ACTIVE_STATUSES.has(item.status)).length;
            return (
              <details key={key} open>
                <summary>{jobs[0].groupId} · {jobs.length} 项{active ? " · " + active + " 项进行中" : ""}</summary>
                {rows}
              </details>
            );
          })}
          {state.page.hasMore && <button type="button" class="btn sm" onClick={onLoadMore}>加载更多任务</button>}
          {!ids.length && <div class="empty-state">{state.connection.syncStatus === "live" ? "暂无任务" : "正在连接…"}</div>}
        </div>
      )}
    </section>
  );
}
