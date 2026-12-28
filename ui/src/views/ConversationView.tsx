import { useEffect, useLayoutEffect, useRef } from "preact/hooks";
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

interface Props {
  state: MonitorState;
  scheduler: QueryScheduler;
  observeOnly: boolean;
  onOpenJob: (jobId: string) => void;
  onOpenWorkbench: () => void;
  onDispatch: () => void;
}

function agentName(job: MonitorJob) {
  return job.agentDisplayName || job.agentId || job.target;
}

function conversationEvents(events: JobEventItem[]) {
  const byItem = new Map<string, number>();
  const visible: JobEventItem[] = [];
  for (const event of events) {
    const action = event.kind === "command" || event.kind === "tool_call" || event.kind === "tool_result";
    if (action && event.itemId) {
      const index = byItem.get(event.itemId);
      if (index !== undefined) {
        const start = visible[index];
        visible[index] = { ...event, title: start.title, kind: start.kind };
        continue;
      }
      byItem.set(event.itemId, visible.length);
    }
    visible.push(event);
  }
  return visible;
}

function EventLine({ event }: { event: JobEventItem }) {
  const time = fmtClock(event.ts);
  if (event.kind === "message" || event.kind === "reasoning") {
    if (typeof event.text !== "string" || !event.text.trim()) return null;
    return (
      <article class="conversation-message">
        <div class="muted">{event.kind === "reasoning" ? "思考摘要" : "阶段回复"} · {time}</div>
        <p>{event.text}</p>
      </article>
    );
  }
  if (event.kind === "error") return <p class="text-danger">{event.text || event.title}</p>;
  if (!["tool_call", "tool_result", "file_change", "command"].includes(event.kind)) return null;
  return (
    <div class="conversation-action">
      <span class="muted">{time} · {kindLabel(event.kind)}</span>
      <span>{event.title}</span>
      {event.status && <span class="muted">{
        event.status === "in_progress" ? "执行中" :
        event.status === "completed" || event.status === "DONE" ? "已完成" :
        statusLabel(event.status)
      }</span>}
    </div>
  );
}

function Conversation({ job, state, scheduler }: { job: MonitorJob; state: MonitorState; scheduler: QueryScheduler }) {
  const feed = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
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

  useEffect(() => {
    if (!active) {
      // A terminal snapshot can arrive just before the worker's final event.
      void scheduler.fetchJobDetail(job.jobId, "timeline");
      void scheduler.fetchJobDetail(job.jobId, "output");
    }
  }, [scheduler, job.jobId, active, job.resultState]);

  useLayoutEffect(() => {
    if (feed.current && follow.current) feed.current.scrollTop = feed.current.scrollHeight;
  }, [events?.nextSeq, finalText, job.status]);

  return (
    <div class="conversation-feed" ref={feed} onScroll={event => {
      const el = event.currentTarget;
      follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 64;
    }}>
      <div class="conversation-thread">
        <div class="conversation-request">
          <div class="muted">任务 · {fmtClock(job.createdAt)}</div>
          <p>{job.displayTitle || job.target}</p>
        </div>
        {events?.eventsExpired && <p class="muted">执行记录已过期</p>}
        {events?.error && <p class="text-danger">{events.error}</p>}
        {(events?.overflowed || !!events?.droppedEventCount || (messages[0]?.seq || 0) > 1) &&
          <p class="muted">部分执行记录不可用，以下是已加载的内容。</p>}
        {messages.map(event => {
          if (event === lastReply && finalText && typeof event.text === "string" && event.text.trim() === finalText.trim()) return null;
          return <EventLine key={event.seq} event={event} />;
        })}
        {active && <p class="muted" role="status">{job.activity?.label || statusLabel(job.status)}</p>}
        {!active && job.error && <p class="text-danger">{job.error}</p>}
        {!active && result?.error && <p class="text-danger">{result.error}</p>}
        {!active && output && !committed && !job.error &&
          <p class="muted">{output.error || "没有可用的最终产出"}</p>}
        {!active && committed && (
          <article class="conversation-message conversation-final">
            <div class="muted">最终回复 · {fmtClock(job.finishedAt)}</div>
            <p>{finalText || "空输出"}</p>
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

export function ConversationView({ state, scheduler, observeOnly, onOpenJob, onOpenWorkbench, onDispatch }: Props) {
  const ids = [...new Set([...state.activeJobIds, ...state.jobOrder])];
  const selected = state.navigation.selectedJobId;
  const job = selected && state.jobsById.get(selected);
  const initial = ids[0];

  useEffect(() => {
    if (!selected && initial) onOpenJob(initial);
  }, [selected, initial]);

  return (
    <section class="conversation-view">
      <header class="conversation-header">
        <select aria-label="选择子智能体任务" disabled={!ids.length} value={selected || ""}
          onChange={event => onOpenJob(event.currentTarget.value)}>
          {!ids.length && <option value="">暂无任务</option>}
          {ids.map(id => {
            const item = state.jobsById.get(id);
            return item && (
              <option key={id} value={id}>
                {agentName(item)} · {item.displayTitle || item.target} · {statusLabel(item.status)}
                {item.attempt > 1 ? " · 第 " + item.attempt + " 次" : ""}
              </option>
            );
          })}
        </select>
        {!observeOnly && <button type="button" class="btn sm" onClick={onDispatch}>+ 派单</button>}
        <button type="button" class="btn sm" onClick={onOpenWorkbench}>工作台</button>
      </header>
      {state.connection.lastError && <div class="banner warn">{state.connection.lastError}</div>}
      {job ? (
        <>
          <div class="conversation-meta">
            <strong>{agentName(job)}</strong>
            <span>{statusLabel(job.status)} · {fmtDuration(job.elapsedMs)}</span>
            {job.groupId && <span>{job.groupId}</span>}
            {observeOnly && <span>只读</span>}
          </div>
          <Conversation key={job.jobId} job={job} state={state} scheduler={scheduler} />
        </>
      ) : (
        <div class="empty-state">{state.connection.syncStatus === "live" ? "暂无任务" : "正在连接…"}</div>
      )}
    </section>
  );
}
