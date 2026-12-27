import { useEffect, useMemo, useRef } from "preact/hooks";
import {
  deliveryLabel,
  fmtClock,
  fmtDuration,
  statusLabel,
  type DetailTab,
} from "../contracts/monitor.ts";
import type { GraphEdgeFilter, GraphViewMode } from "../contracts/replay.ts";
import { computeAgentLayout, ReplayIndex } from "../graph/replayEngine.ts";
import type { GraphReplayState, MonitorState } from "../state/store.ts";
import { PixelBadge } from "../visual/PixelBadge.tsx";

export interface GraphViewProps {
  state: MonitorState;
  effectiveTheme: "light" | "dark";
  onChangeMode: (mode: GraphViewMode) => void;
  onChangeEdgeFilter: (filter: GraphEdgeFilter) => void;
  onUpdateReplay: (patch: Partial<GraphReplayState>) => void;
  onReturnLive: () => void;
  onOpenJob: (jobId: string, tab?: DetailTab) => void;
  onJumpBoardItem: (itemId: string) => void;
}

const GRAPH_W = 640;
const GRAPH_H = 340;

export function GraphView({
  state,
  effectiveTheme,
  onChangeMode,
  onChangeEdgeFilter,
  onUpdateReplay,
  onReturnLive,
  onOpenJob,
  onJumpBoardItem,
}: GraphViewProps) {
  const { graph, preferences } = state;
  const payload = graph.payload;
  const particleCanvasRef = useRef<HTMLCanvasElement | null>(null);

  const replayIndex = useMemo(() => new ReplayIndex(payload?.events || []), [payload]);
  const totalEvents = graph.frozenTotal ?? (payload?.events.length || 0);
  const currentPos = graph.replayMode === "live" ? totalEvents : Math.min(graph.position, totalEvents);
  const frame = useMemo(() => replayIndex.at(currentPos), [replayIndex, currentPos]);

  // Playback timer — 100% local scrubbing, ZERO per-frame RPC!
  useEffect(() => {
    if (graph.replayMode !== "playing" || totalEvents === 0) return;
    const stepMs = Math.max(180, Math.round(950 / (graph.speed || 1)));
    const timer = setInterval(() => {
      if (document.hidden) return;
      if (currentPos >= totalEvents) {
        onUpdateReplay({ replayMode: "paused" });
      } else {
        onUpdateReplay({ position: currentPos + 1 });
      }
    }, stepMs);
    return () => clearInterval(timer);
  }, [graph.replayMode, graph.speed, currentPos, totalEvents, onUpdateReplay]);

  const agents = payload?.nodes.agents || [];
  const positions = useMemo(
    () => computeAgentLayout(agents.map((a) => a.id), GRAPH_W, GRAPH_H),
    [agents]
  );

  // Animated pulse particle along active replay edge on single Canvas
  useEffect(() => {
    const cv = particleCanvasRef.current;
    if (!cv || graph.viewMode !== "people") return;
    const ctx = cv.getContext("2d");
    if (!ctx) return;
    ctx.clearRect(0, 0, GRAPH_W, GRAPH_H);

    const pulse = frame.pulseEdge;
    if (!pulse) return;
    const p1 = positions.get(pulse.from);
    const p2 = positions.get(pulse.to);
    if (!p1 || !p2) return;

    const reduced =
      preferences.reduceMotion ||
      (typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches);
    const color = pulse.kind === "board_handoff" ? "#14b8a6" : "#60a5fa";

    if (reduced) {
      ctx.fillStyle = color;
      ctx.beginPath();
      ctx.arc((p1.x + p2.x) / 2, (p1.y + p2.y) / 2, 5, 0, Math.PI * 2);
      ctx.fill();
      return;
    }

    let rafId = 0;
    const start = performance.now();
    const duration = 680;
    const mx = (p1.x + p2.x) / 2 + (p1.y - p2.y) * 0.14;
    const my = (p1.y + p2.y) / 2 + (p2.x - p1.x) * 0.14;

    const tick = (now: number) => {
      if (document.hidden) return;
      const t = Math.min(1, (now - start) / duration);
      const inv = 1 - t;
      const x = inv * inv * p1.x + 2 * inv * t * mx + t * t * p2.x;
      const y = inv * inv * p1.y + 2 * inv * t * my + t * t * p2.y;
      ctx.clearRect(0, 0, GRAPH_W, GRAPH_H);
      ctx.fillStyle = color;
      ctx.globalAlpha = 0.25;
      ctx.beginPath();
      ctx.arc(x, y, 10, 0, Math.PI * 2);
      ctx.fill();
      ctx.globalAlpha = 1;
      ctx.beginPath();
      ctx.arc(x, y, 4.5, 0, Math.PI * 2);
      ctx.fill();
      if (t < 1) rafId = requestAnimationFrame(tick);
    };
    rafId = requestAnimationFrame(tick);
    return () => {
      if (rafId) cancelAnimationFrame(rafId);
    };
  }, [frame.currentEvent?.id, graph.viewMode, positions, preferences.reduceMotion]);

  if (graph.error) {
    return (
      <div class="view-stack">
        <div class="banner danger">加载关系图失败：{graph.error}</div>
      </div>
    );
  }

  if (!payload) {
    return (
      <div class="view-stack">
        <section class="panel-card empty-state">正在合成协作关系图与回放事件…</section>
      </div>
    );
  }

  // Visible edges for "people" mode
  const allEdges = payload.edges.filter((e) => {
    if (e.kind !== "delegate" && e.kind !== "board_handoff") return false;
    if (graph.edgeFilter === "delegate") return e.kind === "delegate";
    if (graph.edgeFilter === "board") return e.kind === "board_handoff";
    return true;
  });

  // Group jobs into Hive status buckets for "tasks" mode
  const jobs = payload.nodes.jobs;
  const buckets = [
    {
      key: "active",
      title: "进行中",
      tone: "working",
      items: jobs.filter((j) => {
        const st = graph.replayMode === "live" ? j.status : frame.seenJobStatus.get(j.jobId) || "";
        return ["running", "cancelling", "queued"].includes(st);
      }),
    },
    {
      key: "attention",
      title: "异常 / 待处理",
      tone: "waiting",
      items: jobs.filter((j) => {
        const st = graph.replayMode === "live" ? j.status : frame.seenJobStatus.get(j.jobId) || "";
        return ["failed", "timed_out", "interrupted", "cancel_failed"].includes(st);
      }),
    },
    {
      key: "done",
      title: "已结束",
      tone: "accepted",
      items: jobs.filter((j) => {
        const st = graph.replayMode === "live" ? j.status : frame.seenJobStatus.get(j.jobId) || "";
        return ["succeeded", "cancelled"].includes(st);
      }),
    },
  ];

  // Coverage details
  const cov = payload.coverage;
  const covNotes: string[] = [];
  if (cov.historicalBoardPartial) covNotes.push("含 v13 前历史协同板基线快照");
  if (cov.eventsExpiredJobIds.length > 0) covNotes.push(`${cov.eventsExpiredJobIds.length} 项过程事件已过期`);
  if (cov.overflowedJobIds.length > 0) covNotes.push(`${cov.overflowedJobIds.length} 项事件流存在溢出`);
  if (payload.page?.hasEarlier) {
    covNotes.push(`当前窗口显示最新 ${payload.events.length}/${payload.page.totalEvents} 条事件`);
  } else if (cov.truncated) {
    covNotes.push("事件已分页截断");
  }

  const startPauseToggle = () => {
    if (graph.replayMode === "playing") {
      onUpdateReplay({ replayMode: "paused" });
    } else {
      const nextPos = currentPos >= totalEvents ? 1 : currentPos;
      onUpdateReplay({
        replayMode: "playing",
        position: Math.min(totalEvents, Math.max(0, nextPos)),
        frozenTotal: graph.frozenTotal ?? totalEvents,
        frozenTotalEvents: graph.frozenTotalEvents ?? payload.page?.totalEvents ?? totalEvents,
      });
    }
  };

  const stepTo = (target: number) => {
    const clamped = Math.max(0, Math.min(totalEvents, target));
    onUpdateReplay({
      replayMode: "paused",
      position: clamped,
      frozenTotal: graph.frozenTotal ?? totalEvents,
      frozenTotalEvents: graph.frozenTotalEvents ?? payload.page?.totalEvents ?? totalEvents,
    });
  };

  return (
    <div class="view-stack">
      {!cov.complete && covNotes.length > 0 ? (
        <div class="banner warn">
          <strong>回放覆盖提示：</strong>
          {covNotes.join(" · ")}
        </div>
      ) : null}

      {/* Replay Player */}
      <section class="panel-card player-card">
        <div class="player-row">
          <div class="player-btns">
            <button type="button" class="btn sm" title="回到开头" disabled={totalEvents === 0} onClick={() => stepTo(0)}>
              ⏮
            </button>
            <button
              type="button"
              class="btn sm"
              title="上一步"
              disabled={currentPos <= 0}
              onClick={() => stepTo(currentPos - 1)}
            >
              ◀
            </button>
            <button
              type="button"
              class="btn sm btn-primary"
              disabled={totalEvents === 0}
              onClick={startPauseToggle}
            >
              {graph.replayMode === "playing" ? "⏸ 暂停" : "▶ 播放"}
            </button>
            <button
              type="button"
              class="btn sm"
              title="下一步"
              disabled={currentPos >= totalEvents}
              onClick={() => stepTo(currentPos + 1)}
            >
              ▶|
            </button>
          </div>

          <input
            type="range"
            class="replay-slider"
            min={0}
            max={totalEvents}
            value={currentPos}
            onInput={(e) => stepTo(Number((e.currentTarget as HTMLInputElement).value))}
            aria-label="回放进度"
          />

          <span class="mono muted replay-counter">
            {currentPos}/{totalEvents}
          </span>

          <select
            class="scope-select sm speed-select"
            value={String(graph.speed)}
            onChange={(e) => onUpdateReplay({ speed: Number((e.currentTarget as HTMLSelectElement).value) || 1 })}
            aria-label="回放倍速"
          >
            <option value="0.5">0.5×</option>
            <option value="1">1×</option>
            <option value="2">2×</option>
            <option value="4">4×</option>
          </select>

          <button
            type="button"
            class={`btn sm ${graph.replayMode === "live" ? "btn-primary" : ""}`}
            onClick={onReturnLive}
          >
            {graph.replayMode === "live"
              ? "● Live"
              : graph.pendingNewCount > 0
                ? `回 Live (+${graph.pendingNewCount})`
                : "回 Live"}
          </button>
        </div>

        <div class="graph-mode-bar">
          <div class="segmented-bar" role="group" aria-label="关系图模式">
            {(
              [
                { id: "people", label: "成员连线" },
                { id: "tasks", label: "任务分组" },
                { id: "flow", label: "任务流程" },
              ] as Array<{ id: GraphViewMode; label: string }>
            ).map((m) => (
              <button
                key={m.id}
                type="button"
                class={`seg-btn ${graph.viewMode === m.id ? "active" : ""}`}
                onClick={() => onChangeMode(m.id)}
              >
                {m.label}
              </button>
            ))}
          </div>

          {graph.viewMode === "people" ? (
            <div class="segmented-bar" role="group" aria-label="连线过滤">
              {(
                [
                  { id: "all", label: "全部" },
                  { id: "delegate", label: "委派" },
                  { id: "board", label: "协同板" },
                ] as Array<{ id: GraphEdgeFilter; label: string }>
              ).map((ef) => (
                <button
                  key={ef.id}
                  type="button"
                  class={`seg-btn ${graph.edgeFilter === ef.id ? "active" : ""}`}
                  onClick={() => onChangeEdgeFilter(ef.id)}
                >
                  {ef.label}
                </button>
              ))}
            </div>
          ) : null}
        </div>

        {/* Active Step Caption */}
        {frame.currentEvent ? (
          <div class="replay-caption">
            <span class="mono muted">{fmtClock(frame.currentEvent.ts)}</span>
            <span class="mini-tag">{frame.currentEvent.fidelity === "snapshot" ? "历史快照" : "记录事实"}</span>
            <span class="caption-text">{frame.currentEvent.label}</span>
            {frame.currentEvent.jobId ? (
              <button type="button" class="link-btn" onClick={() => onOpenJob(frame.currentEvent!.jobId!)}>
                查看任务
              </button>
            ) : null}
            {frame.currentEvent.boardItemId ? (
              <button type="button" class="link-btn" onClick={() => onJumpBoardItem(frame.currentEvent!.boardItemId!)}>
                跳协同板
              </button>
            ) : null}
          </div>
        ) : (
          <div class="replay-caption muted">拖动滑块或点击播放，按真实时间序回放委派、交接与交付过程。</div>
        )}
      </section>

      {/* Mode 1: 成员连线 (Dotted canvas + SVG curved edges + HTML Pixel capsules + Canvas pulse particle) */}
      {graph.viewMode === "people" ? (
        <section class="panel-card">
          {agents.length === 0 ? (
            <div class="empty-state">当前范围暂无成员交互记录。</div>
          ) : (
            <div class="network-stage">
              <div class="network-stage-inner">
              <svg class="network-svg" viewBox={`0 0 ${GRAPH_W} ${GRAPH_H}`} preserveAspectRatio="xMidYMid meet">
                <defs>
                  <marker id="arrow-del" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto">
                    <path d="M 0 1 L 10 5 L 0 9 z" fill="var(--bridge-info)" />
                  </marker>
                  <marker id="arrow-brd" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto">
                    <path d="M 0 1 L 10 5 L 0 9 z" fill="#14b8a6" />
                  </marker>
                </defs>
                {allEdges.map((edge) => {
                  const p1 = positions.get(edge.from);
                  const p2 = positions.get(edge.to);
                  if (!p1 || !p2) return null;
                  const countNow =
                    graph.replayMode === "live" ? edge.count : frame.edgeCounts.get(edge.id) || 0;
                  if (graph.replayMode !== "live" && countNow === 0) return null;
                  const mx = (p1.x + p2.x) / 2 + (p1.y - p2.y) * 0.14;
                  const my = (p1.y + p2.y) / 2 + (p2.x - p1.x) * 0.14;
                  const strokeW = Math.min(5, 1.5 + Math.log2(Math.max(1, countNow)));
                  const isBoard = edge.kind === "board_handoff";
                  return (
                    <g key={edge.id}>
                      <path
                        d={`M ${p1.x} ${p1.y} Q ${mx} ${my} ${p2.x} ${p2.y}`}
                        fill="none"
                        stroke={isBoard ? "#14b8a6" : "var(--bridge-info)"}
                        stroke-width={strokeW}
                        stroke-dasharray={isBoard ? "5 4" : undefined}
                        marker-end={isBoard ? "url(#arrow-brd)" : "url(#arrow-del)"}
                        opacity={0.85}
                      />
                      <text x={mx} y={my - 4} font-size="10" fill="var(--bridge-muted)" text-anchor="middle">
                        {countNow}
                      </text>
                    </g>
                  );
                })}
              </svg>

              <canvas
                ref={particleCanvasRef}
                class="network-particles"
                width={GRAPH_W}
                height={GRAPH_H}
              />

              {agents.map((ag) => {
                const pt = positions.get(ag.id);
                if (!pt) return null;
                const isHighlight = frame.activeAgentIds.has(ag.id);
                const effectiveActiveCount =
                  graph.replayMode === "live" ? ag.activeCount : frame.activeCountByAgent.get(ag.id) || 0;
                const effectiveBroadcastCount =
                  graph.replayMode === "live" ? ag.broadcastCount : frame.broadcastCounts.get(ag.id) || 0;
                return (
                  <div
                    key={ag.id}
                    class={`graph-capsule ${isHighlight ? "active" : ""}`}
                    style={{
                      left: `${(pt.x / GRAPH_W) * 100}%`,
                      top: `${(pt.y / GRAPH_H) * 100}%`,
                    }}
                  >
                    <PixelBadge
                      agentId={ag.id}
                      active={effectiveActiveCount > 0}
                      size={24}
                      theme={effectiveTheme}
                      reduceMotion={preferences.reduceMotion}
                    />
                    <span class="capsule-name">{ag.displayName}</span>
                    {effectiveBroadcastCount > 0 ? <span class="mini-tag">@all {effectiveBroadcastCount}</span> : null}
                  </div>
                );
              })}
              </div>
            </div>
          )}
          <div class="graph-legend">
            <span><i class="lg-line solid" /> 实线：委派任务</span>
            <span><i class="lg-line dashed" /> 虚线：协同板交接</span>
            <span>@all N：广播帖（不虚构全连线）</span>
          </div>
        </section>
      ) : null}

      {/* Mode 2: 任务分组 (Hive status cards) */}
      {graph.viewMode === "tasks" ? (
        <div class="hive-grid">
          {buckets.map((b) => (
            <section key={b.key} class={`panel-card hive-col tone-${b.tone}`}>
              <div class="section-head">
                <h2>{b.title}</h2>
                <span class="count-pill">{b.items.length}</span>
              </div>
              {b.items.length === 0 ? (
                <div class="muted center-note">暂无</div>
              ) : (
                <div class="task-list">
                  {b.items.map((j) => {
                    const effectiveStatus =
                      graph.replayMode === "live" ? j.status : frame.seenJobStatus.get(j.jobId) || j.status;
                    return (
                      <button
                        key={j.jobId}
                        type="button"
                        class="hive-job-card"
                        onClick={() => onOpenJob(j.jobId)}
                      >
                        <PixelBadge
                          agentId={j.agentId}
                          active={["running", "cancelling"].includes(effectiveStatus)}
                          status={effectiveStatus}
                          size={24}
                          theme={effectiveTheme}
                          reduceMotion={preferences.reduceMotion}
                        />
                        <span class="hive-job-text">
                          <strong class="truncate">{j.displayTitle}</strong>
                          <small class="mono muted">
                            #{j.attempt} · {statusLabel(effectiveStatus)} · {fmtDuration(j.elapsedMs)}
                            {j.worktreeStatus ? ` · ${deliveryLabel(j.worktreeStatus)}` : ""}
                          </small>
                        </span>
                      </button>
                    );
                  })}
                </div>
              )}
            </section>
          ))}
        </div>
      ) : null}

      {/* Mode 3: 任务流程 (Lineage & Delivery pipeline) */}
      {graph.viewMode === "flow" ? (
        <section class="panel-card">
          <div class="section-head">
            <h2>任务谱系与交付流</h2>
            <span class="muted mono">{jobs.length} 个任务节点</span>
          </div>
          {jobs.length === 0 ? (
            <div class="empty-state">暂无任务流程节点。</div>
          ) : (
            <div class="flow-list">
              {jobs.map((j) => {
                const seenStatus = frame.seenJobStatus.get(j.jobId);
                const flowStatus = graph.replayMode === "live" ? j.status : seenStatus || "pending";
                return (
                  <div key={j.jobId} class="flow-row">
                    <span class="flow-pill">{j.caller}</span>
                    <span class="flow-arrow">{j.parentJobId ? "↻ 续聊" : "→ 委派"}</span>
                    <button type="button" class="flow-node" onClick={() => onOpenJob(j.jobId)}>
                      <PixelBadge
                        agentId={j.agentId}
                        active={["running", "cancelling"].includes(flowStatus)}
                        status={flowStatus}
                        size={20}
                        theme={effectiveTheme}
                        reduceMotion={preferences.reduceMotion}
                      />
                      <span class="truncate">{j.displayTitle}</span>
                      <span class={`status-pill st-${flowStatus}`}>
                        {flowStatus === "pending" ? "未开始" : statusLabel(flowStatus)}
                      </span>
                    </button>
                    {j.hasWorktree ? (
                      <>
                        <span class="flow-arrow">→</span>
                        <button type="button" class="flow-pill wt" onClick={() => onOpenJob(j.jobId, "diff")}>
                          Worktree: {deliveryLabel(j.worktreeStatus)}
                        </button>
                      </>
                    ) : null}
                  </div>
                );
              })}
            </div>
          )}
        </section>
      ) : null}
    </div>
  );
}
