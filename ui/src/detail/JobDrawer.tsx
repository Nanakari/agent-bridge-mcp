import { useEffect, useRef, useState } from "preact/hooks";
import {
  ACTIVE_STATUSES,
  deliveryLabel,
  fmtClock,
  fmtDuration,
  fmtTokens,
  jobHasWorktree,
  kindLabel,
  statusLabel,
  type DetailTab,
  type MonitorJob,
} from "../contracts/monitor.ts";
import type { MonitorState } from "../state/store.ts";
import { PixelBadge } from "../visual/PixelBadge.tsx";

export interface JobDrawerProps {
  state: MonitorState;
  effectiveTheme: "light" | "dark";
  canSendToChat: boolean;
  onClose: () => void;
  onSelectTab: (tab: DetailTab) => void;
  onRefreshPart: (jobId: string, part: DetailTab, force?: boolean) => void;
  onLoadMoreOutput: (jobId: string, nextOffset: number) => void;
  onCancelJob: (jobId: string) => void;
  onResumeJob: (jobId: string, prompt: string, timeoutSec: number) => Promise<void>;
  onOpenFile: (absPath: string) => void;
  onSendToChat: (text: string, job: MonitorJob) => Promise<void>;
  onReplayJob: (jobId: string) => void;
  onJumpBoardItem: (itemId: string) => void;
  onShowToast: (msg: string) => void;
}

const DEFAULT_RESUME_PROMPT = "请接着上次中断的进度继续完成剩余任务。";

function defaultTimeoutFor(job: MonitorJob): number {
  const orig = Number(job.paramsSummary?.timeout_sec || 600);
  if (job.status === "timed_out") return Math.min(1800, Math.max(600, orig * 2));
  return Math.max(5, Math.min(1800, orig || 600));
}

export function JobDrawer({
  state,
  effectiveTheme,
  canSendToChat,
  onClose,
  onSelectTab,
  onRefreshPart,
  onLoadMoreOutput,
  onCancelJob,
  onResumeJob,
  onOpenFile,
  onSendToChat,
  onReplayJob,
  onJumpBoardItem,
  onShowToast,
}: JobDrawerProps) {
  const jobId = state.navigation.selectedJobId;
  const job = jobId ? state.jobsById.get(jobId) || null : null;
  const activeTab = state.navigation.drawerTab;

  const [expandedEvents, setExpandedEvents] = useState<Set<string>>(() => new Set());
  const [showResume, setShowResume] = useState(false);
  const [showChatPreview, setShowChatPreview] = useState(false);
  const [resumeDrafts, setResumeDrafts] = useState<Record<string, { prompt: string; timeoutSec: number }>>({});
  const isComposingRef = useRef(false);
  const resumeTextareaRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    setShowResume(false);
    setShowChatPreview(false);
  }, [jobId]);

  if (!state.navigation.drawerOpen || !jobId || !job) return null;

  const hasWt = jobHasWorktree(job);
  const effectiveTab: DetailTab = activeTab === "diff" && !hasWt ? "summary" : activeTab;
  const isActive = ACTIVE_STATUSES.has(job.status);

  const draft = resumeDrafts[jobId] || { prompt: DEFAULT_RESUME_PROMPT, timeoutSec: defaultTimeoutFor(job) };
  const updateDraft = (patch: Partial<{ prompt: string; timeoutSec: number }>) => {
    setResumeDrafts((prev) => ({
      ...prev,
      [jobId]: { ...(prev[jobId] || { prompt: DEFAULT_RESUME_PROMPT, timeoutSec: defaultTimeoutFor(job) }), ...patch },
    }));
  };

  const evState = state.eventsByJob.get(jobId);
  const resState = state.resultsByJob.get(jobId);
  const diffState = state.diffsByJob.get(jobId);
  const summaryDetail = state.summaryDetailByJob.get(jobId);

  const toggleEv = (key: string) => {
    setExpandedEvents((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const buildChatSummaryText = (): string => {
    const preview = (resState?.payload?.content || "").slice(0, 1200);
    return [
      `[Agent Bridge 任务汇报] ${job.displayTitle || job.target} (${job.jobId}) -> ${job.status}`,
      job.groupId ? `Group ID: ${job.groupId}` : "Group: 未分组",
      job.sessionId ? `Session ID: ${job.sessionId}` : "",
      job.meta?.worktree?.branch ? `Worktree: ${job.meta.worktree.branch} (${job.meta.worktree.path})` : "",
      preview ? `\n产出预览：\n${preview}` : "",
    ]
      .filter(Boolean)
      .join("\n");
  };

  const copyText = async (val: string, label: string) => {
    try {
      await navigator.clipboard.writeText(val);
      onShowToast(`已复制${label}`);
    } catch {
      onShowToast(`复制${label}失败`);
    }
  };

  return (
    <aside class="job-drawer" aria-label="任务详情抽屉">
      <div class="drawer-head">
        <div class="drawer-title-row">
          <PixelBadge
            agentId={job.agentId || job.target}
            active={isActive}
            status={job.status}
            size={30}
            theme={effectiveTheme}
            reduceMotion={state.preferences.reduceMotion}
          />
          <div class="drawer-title-meta">
            <strong class="truncate">{job.displayTitle || job.target}</strong>
            <div class="drawer-chips">
              <span class={`status-pill st-${job.status}`}>{statusLabel(job.status)}</span>
              <span class="mini-tag">{job.groupId || "未分组"}</span>
              <span class="mini-tag mono">#{job.attempt}</span>
              <span class="mono muted">{fmtDuration(job.elapsedMs)}</span>
            </div>
          </div>
          <button type="button" class="icon-btn" title="关闭详情 (Esc)" onClick={onClose}>
            ✕
          </button>
        </div>

        <div class="drawer-actions">
          {isActive ? (
            <button
              type="button"
              class="btn sm btn-danger"
              disabled={state.busyAction}
              onClick={() => onCancelJob(job.jobId)}
            >
              {job.status === "cancel_failed" ? "重试取消" : "取消任务"}
            </button>
          ) : null}
          {!isActive && job.resumable ? (
            <button
              type="button"
              class="btn sm btn-primary"
              disabled={state.busyAction}
              onClick={() => setShowResume((v) => !v)}
            >
              续聊会话
            </button>
          ) : null}
          {canSendToChat ? (
            <button type="button" class="btn sm" onClick={() => setShowChatPreview((v) => !v)}>
              引用到对话
            </button>
          ) : null}
          {job.sessionId ? (
            <button type="button" class="btn sm" onClick={() => void copyText(job.sessionId!, "Session ID")}>
              复制会话
            </button>
          ) : null}
          {job.boardLinkedItemId || job.boardItemId ? (
            <button
              type="button"
              class="btn sm"
              onClick={() => onJumpBoardItem((job.boardLinkedItemId || job.boardItemId)!)}
            >
              关联协同板
            </button>
          ) : null}
          <button type="button" class="btn sm" onClick={() => onReplayJob(job.jobId)}>
            图中回放 →
          </button>
          <button type="button" class="btn sm" onClick={() => onRefreshPart(job.jobId, effectiveTab, true)}>
            ↻ 刷新
          </button>
        </div>

        {/* IME-safe Resume Box (uncontrolled defaultValue prevents polling re-renders from clobbering active IME composition) */}
        {showResume ? (
          <div class="inline-form">
            <label class="form-label">续聊指令（继承原会话、任务组与 Worktree）</label>
            <textarea
              key={`resume-${job.jobId}`}
              ref={resumeTextareaRef}
              class="form-textarea"
              rows={3}
              defaultValue={draft.prompt}
              onCompositionStart={() => {
                isComposingRef.current = true;
              }}
              onCompositionEnd={(e) => {
                isComposingRef.current = false;
                updateDraft({ prompt: (e.currentTarget as HTMLTextAreaElement).value });
              }}
              onInput={(e) => {
                if (!isComposingRef.current) {
                  updateDraft({ prompt: (e.currentTarget as HTMLTextAreaElement).value });
                }
              }}
            />
            <div class="inline-form-foot">
              <label class="timeout-input">
                <span>超时(秒)</span>
                <input
                  type="number"
                  min={5}
                  max={1800}
                  value={draft.timeoutSec}
                  onInput={(e) => updateDraft({ timeoutSec: Number((e.currentTarget as HTMLInputElement).value) || 600 })}
                />
              </label>
              <div class="inline-form-btns">
                <button type="button" class="btn sm" onClick={() => setShowResume(false)}>
                  取消
                </button>
                <button
                  type="button"
                  class="btn sm btn-primary"
                  disabled={state.busyAction}
                  onClick={() => {
                    const livePrompt = resumeTextareaRef.current?.value ?? draft.prompt;
                    updateDraft({ prompt: livePrompt });
                    void onResumeJob(job.jobId, livePrompt, draft.timeoutSec).then(() => setShowResume(false));
                  }}
                >
                  确认续聊
                </button>
              </div>
            </div>
          </div>
        ) : null}

        {/* Safe preview before sending untrusted job output to chat */}
        {showChatPreview ? (
          <div class="inline-form">
            <label class="form-label">发送到对话预览（请确认不含敏感或注入文本）</label>
            <pre class="preview-pre">{buildChatSummaryText()}</pre>
            <div class="inline-form-foot">
              <span class="muted">将附加为受控上下文</span>
              <div class="inline-form-btns">
                <button type="button" class="btn sm" onClick={() => setShowChatPreview(false)}>
                  关闭
                </button>
                <button
                  type="button"
                  class="btn sm btn-primary"
                  onClick={() => {
                    void onSendToChat(buildChatSummaryText(), job).then(() => setShowChatPreview(false));
                  }}
                >
                  确认发送
                </button>
              </div>
            </div>
          </div>
        ) : null}

        <div class="drawer-tabs" role="tablist">
          {(
            [
              { id: "timeline", label: "执行过程" },
              { id: "output", label: "产出" },
              ...(hasWt ? [{ id: "diff", label: "改动" }] : []),
              { id: "summary", label: "摘要" },
            ] as Array<{ id: DetailTab; label: string }>
          ).map((t) => (
            <button
              key={t.id}
              type="button"
              role="tab"
              aria-selected={effectiveTab === t.id}
              class={`subtab-btn ${effectiveTab === t.id ? "active" : ""}`}
              onClick={() => onSelectTab(t.id)}
            >
              {t.label}
            </button>
          ))}
        </div>
      </div>

      <div class="drawer-body">
        {/* Timeline */}
        {effectiveTab === "timeline" ? (
          <div class="drawer-section">
            {evState?.error ? <div class="banner danger">读取事件流失败：{evState.error}</div> : null}
            {evState?.eventsExpired ? <div class="banner warn">该任务过程事件文件已由 GC 过期清理。</div> : null}
            {evState?.overflowed ? (
              <div class="banner warn">事件流超过上限，已丢弃 {evState.droppedEventCount} 条早期事件。</div>
            ) : null}
            {!evState ? (
              <div class="empty-state">正在按需加载过程事件…</div>
            ) : evState.events.length === 0 ? (
              <div class="empty-state">
                {isActive ? "任务启动中，等待实时输出步骤…" : "暂无过程事件记录，可在「产出」查看最终结果。"}
              </div>
            ) : (
              <div class="event-list">
                {evState.events.map((ev) => {
                  const k = `${job.jobId}:${ev.seq}`;
                  const hasDetail = Boolean(ev.text) || (ev.data !== undefined && ev.data !== null);
                  const isOpen = expandedEvents.has(k);
                  return (
                    <div key={k} class={`event-card kind-${ev.kind}`}>
                      <button
                        type="button"
                        class="event-head"
                        onClick={() => hasDetail && toggleEv(k)}
                      >
                        <span class="event-kind">{kindLabel(ev.kind)}</span>
                        <span class="event-title truncate">{ev.title}</span>
                        {ev.status ? <span class="mini-tag">{ev.status}</span> : null}
                        <span class="event-time mono">
                          {hasDetail ? (isOpen ? "▾ " : "▸ ") : ""}
                          {fmtClock(ev.ts)}
                        </span>
                      </button>
                      {isOpen && hasDetail ? (
                        <pre class="event-body">
                          {ev.text ? String(ev.text) : JSON.stringify(ev.data, null, 2)}
                        </pre>
                      ) : null}
                    </div>
                  );
                })}
                {evState.hasMore ? <div class="muted center-note">正在增量追赶更多事件…</div> : null}
              </div>
            )}
          </div>
        ) : null}

        {/* Output */}
        {effectiveTab === "output" ? (
          <div class="drawer-section">
            {resState?.error ? <div class="banner danger">读取产出失败：{resState.error}</div> : null}
            {job.error ? <div class="banner danger">任务错误：{job.error}</div> : null}
            {!resState || !resState.payload ? (
              <div class="empty-state">
                {isActive ? "任务运行中，完成后将展示最终产出…" : "正在加载产出结果…"}
              </div>
            ) : resState.payload.ok === false ||
              resState.payload.digestMismatch ||
              resState.payload.resultMissing ||
              resState.payload.resultExpired ? (
              <div class="banner danger">
                {resState.payload.digestMismatch
                  ? "结果文件 SHA-256 完整性校验失败（文件可能已被篡改）"
                  : resState.payload.resultExpired
                    ? "结果文件已由 GC 过期清理"
                    : resState.payload.resultMissing
                      ? "已提交的结果文件在磁盘上缺失"
                      : resState.payload.error || "结果读取异常"}
              </div>
            ) : !resState.payload.resultCommitted ? (
              <div class="empty-state">
                {isActive ? "任务仍在运行中，可在「执行过程」查看实时步骤。" : "该任务未提交结果文件。"}
              </div>
            ) : (
              <>
                <div class="output-toolbar">
                  <span class="muted mono">
                    共 {Number(resState.payload.totalChars || 0).toLocaleString()} 字符
                    {resState.payload.hasMore
                      ? `（已加载 ${(resState.payload.content || "").length.toLocaleString()}）`
                      : ""}
                    {resState.payload.legacyUnverified ? " · 历史未校验" : ""}
                  </span>
                  <div class="inline-form-btns">
                    <button
                      type="button"
                      class="btn sm"
                      onClick={() => void copyText(resState.payload?.content || "", "产出结果")}
                    >
                      复制
                    </button>
                    {resState.payload.hasMore && resState.payload.nextOffset != null ? (
                      <button
                        type="button"
                        class="btn sm btn-primary"
                        onClick={() => onLoadMoreOutput(job.jobId, resState.payload!.nextOffset!)}
                      >
                        加载更多
                      </button>
                    ) : null}
                  </div>
                </div>
                <pre class="output-pre">{resState.payload.content || "(空输出)"}</pre>
              </>
            )}
          </div>
        ) : null}

        {/* Diff (explicit on-demand, pure Preact elements, zero innerHTML) */}
        {effectiveTab === "diff" ? (
          <div class="drawer-section">
            {diffState?.error ? <div class="banner danger">读取 Worktree 改动失败：{diffState.error}</div> : null}
            {!diffState || !diffState.payload ? (
              <div class="empty-state">正在按需读取 Worktree 改动…</div>
            ) : !diffState.payload.available ? (
              <div class="empty-state">无可用 Worktree 改动（{diffState.payload.reason || "未使用 worktree"}）</div>
            ) : (
              <>
                <div class="diff-meta-strip">
                  {diffState.payload.branch ? <span class="mini-tag mono">{diffState.payload.branch}</span> : null}
                  <span class="muted mono">
                    {diffState.payload.totalFileCount ?? (diffState.payload.files || []).length} 个改动文件
                  </span>
                  {diffState.payload.diffTruncated ? <span class="mini-tag warn">Diff 已截断</span> : null}
                </div>
                {(diffState.payload.files || []).length > 0 ? (
                  <div class="file-list">
                    {(diffState.payload.files || []).map((f) => {
                      const canOpen = f.openable !== false && Boolean(f.absPath);
                      return (
                        <button
                          key={f.relPath}
                          type="button"
                          class="file-row"
                          disabled={!canOpen}
                          title={canOpen ? f.absPath! : "非受管常规文件或已删除，不可预览"}
                          onClick={() => canOpen && f.absPath && onOpenFile(f.absPath)}
                        >
                          <span class="mini-tag mono">{f.code.trim() || "M"}</span>
                          <span class="truncate mono">{f.relPath}</span>
                          {!canOpen ? <span class="mini-tag muted-tag">不可预览</span> : null}
                        </button>
                      );
                    })}
                  </div>
                ) : null}
                {diffState.payload.diff ? (
                  <pre class="diff-pre">
                    {diffState.payload.diff.split(/\r?\n/).map((line, idx) => {
                      const cls =
                        line.startsWith("+") && !line.startsWith("+++")
                          ? "diff-add"
                          : line.startsWith("-") && !line.startsWith("---")
                            ? "diff-del"
                            : line.startsWith("@@")
                              ? "diff-hunk"
                              : "";
                      return (
                        <div key={idx} class={cls}>
                          {line || " "}
                        </div>
                      );
                    })}
                  </pre>
                ) : (
                  <div class="empty-state">工作区暂无未提交的文本 Diff 改动。</div>
                )}
              </>
            )}
          </div>
        ) : null}

        {/* Summary: 4 independent dimensions */}
        {effectiveTab === "summary" ? (
          <div class="drawer-section">
            <div class="four-dim-grid">
              <div class="dim-card">
                <span class="dim-label">执行 Execution</span>
                <strong class={`st-text-${job.status}`}>{statusLabel(job.status)}</strong>
              </div>
              <div class="dim-card">
                <span class="dim-label">验证 Verification</span>
                <strong>{job.summary?.verification?.status === "unknown" ? "未知（未提供可信验证）" : job.summary?.verification?.status || "未知"}</strong>
              </div>
              <div class="dim-card">
                <span class="dim-label">交付 Delivery</span>
                <strong>{deliveryLabel(job.summary?.delivery?.status)}</strong>
              </div>
              <div class="dim-card">
                <span class="dim-label">验收 Acceptance</span>
                <strong>{job.linkedBoardStatus || "未绑定板卡"}</strong>
              </div>
            </div>

            {(job.summary?.warnings || []).length > 0 ? (
              <div class="banner warn">
                <strong>告警提示：</strong> {(job.summary?.warnings || []).join(" · ")}
              </div>
            ) : null}

            <dl class="kv-list">
              <dt>Job ID</dt>
              <dd class="mono">{job.jobId}</dd>
              <dt>任务组</dt>
              <dd class="mono">{job.groupId || "未分组"}</dd>
              <dt>续聊谱系</dt>
              <dd class="mono">
                root: {job.rootJobId}
                {job.parentJobId ? ` · parent: ${job.parentJobId}` : ""} · attempt #{job.attempt}
              </dd>
              <dt>已知用量</dt>
              <dd class="mono">
                {fmtTokens(job.usage)} ({job.usage?.source || "unknown"})
              </dd>
              <dt>建议下一步</dt>
              <dd class="mono">{job.summary?.nextAction || "-"}</dd>
              {job.sessionId ? (
                <>
                  <dt>Session ID</dt>
                  <dd class="mono">{job.sessionId}</dd>
                </>
              ) : null}
              {job.summary?.delivery?.worktreePath ? (
                <>
                  <dt>Worktree</dt>
                  <dd class="mono">{job.summary.delivery.worktreePath}</dd>
                </>
              ) : null}
              {job.baseline ? (
                <>
                  <dt>创建时基线</dt>
                  <dd class="mono">
                    {job.baseline.baseCommit ? job.baseline.baseCommit.slice(0, 10) : "未知"} · 目标脏态：
                    {String(job.baseline.targetDirty ?? "unknown")}
                  </dd>
                </>
              ) : null}
              {summaryDetail?.chain ? (
                <>
                  <dt>整条续聊链统计</dt>
                  <dd class="mono">
                    {summaryDetail.chain.jobCount} 次运行 · 累计 {fmtDuration(summaryDetail.chain.cumulativeMs)} · 已知用量{" "}
                    {fmtTokens(summaryDetail.chain.usage.knownTotals)}
                  </dd>
                </>
              ) : null}
            </dl>
          </div>
        ) : null}
      </div>
    </aside>
  );
}
