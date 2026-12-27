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
import { buildJobQuoteText, resumeDraftSignature, type QuoteMode } from "./quote.ts";

export interface JobDrawerProps {
  state: MonitorState;
  effectiveTheme: "light" | "dark";
  canAttachContext: boolean;
  canSendMessage: boolean;
  onClose: () => void;
  onSelectTab: (tab: DetailTab) => void;
  onRefreshPart: (jobId: string, part: DetailTab, force?: boolean) => Promise<void> | void;
  onLoadMoreOutput: (jobId: string, nextOffset: number) => void;
  onCancelJob: (jobId: string) => void;
  onResumeJob: (jobId: string, prompt: string, timeoutSec: number, requestKey: string) => Promise<boolean>;
  onOpenFile: (absPath: string) => void;
  onAttachToChat: (text: string, job: MonitorJob) => Promise<boolean>;
  onSendToChat: (text: string, job: MonitorJob) => Promise<boolean>;
  onReplayJob: (jobId: string) => void;
  onJumpBoardItem: (itemId: string) => void;
  onShowToast: (msg: string) => void;
}

function makeResumeRequestKey(jobId: string): string {
  const shortJob = String(jobId || "job").replace(/[^A-Za-z0-9_-]/g, "").slice(-16);
  const rand = Math.random().toString(36).slice(2, 8);
  return `ui-resume-${shortJob}-${Date.now().toString(36)}-${rand}`.slice(0, 120);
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
  canAttachContext,
  canSendMessage,
  onClose,
  onSelectTab,
  onRefreshPart,
  onLoadMoreOutput,
  onCancelJob,
  onResumeJob,
  onOpenFile,
  onAttachToChat,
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
  const [quoteMode, setQuoteMode] = useState<QuoteMode>("excerpt");
  const [includeMetaIds, setIncludeMetaIds] = useState(false);
  const [customQuoteText, setCustomQuoteText] = useState("");
  const [quoteLoading, setQuoteLoading] = useState(false);
  const [quoteSubmitting, setQuoteSubmitting] = useState(false);
  const [resumeDrafts, setResumeDrafts] = useState<
    Record<string, { prompt: string; timeoutSec: number; requestKey: string; submittedSig: string | null }>
  >({});
  const isComposingRef = useRef(false);
  const quoteComposingRef = useRef(false);
  const resumeTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const quoteTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const activeJobIdRef = useRef<string | null>(jobId);
  const quoteFetchGenRef = useRef(0);
  activeJobIdRef.current = jobId;

  useEffect(() => {
    quoteFetchGenRef.current += 1;
    setShowResume(false);
    setShowChatPreview(false);
    setQuoteMode("excerpt");
    setIncludeMetaIds(false);
    setCustomQuoteText("");
    setQuoteLoading(false);
    setQuoteSubmitting(false);
  }, [jobId]);

  const evState = jobId ? state.eventsByJob.get(jobId) : undefined;
  const resState = jobId ? state.resultsByJob.get(jobId) : undefined;
  const diffState = jobId ? state.diffsByJob.get(jobId) : undefined;
  const summaryDetail = jobId ? state.summaryDetailByJob.get(jobId) : undefined;

  if (!state.navigation.drawerOpen || !jobId || !job) return null;

  const hasWt = jobHasWorktree(job);
  const effectiveTab: DetailTab = activeTab === "diff" && !hasWt ? "summary" : activeTab;
  const isActive = ACTIVE_STATUSES.has(job.status);

  const draft = resumeDrafts[jobId] || {
    prompt: DEFAULT_RESUME_PROMPT,
    timeoutSec: defaultTimeoutFor(job),
    requestKey: makeResumeRequestKey(jobId),
    submittedSig: null,
  };
  const updateDraft = (
    patch: Partial<{ prompt: string; timeoutSec: number; requestKey: string; submittedSig: string | null }>
  ) => {
    setResumeDrafts((prev) => ({
      ...prev,
      [jobId]: {
        ...(prev[jobId] || {
          prompt: DEFAULT_RESUME_PROMPT,
          timeoutSec: defaultTimeoutFor(job),
          requestKey: makeResumeRequestKey(jobId),
          submittedSig: null,
        }),
        ...patch,
      },
    }));
  };

  const toggleEv = (key: string) => {
    setExpandedEvents((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const buildChatQuoteText = (mode: QuoteMode = quoteMode): string =>
    buildJobQuoteText({
      job,
      mode,
      includeMetaIds,
      resultContent: resState?.payload?.content,
      resultPayload: resState?.payload || null,
      resultError: resState?.error || null,
      isLoading: quoteLoading,
      isActive,
    });

  const activeQuoteText = quoteMode === "custom" ? customQuoteText : buildChatQuoteText(quoteMode);

  const needsOutputFetch = (): boolean => {
    if (job.resultState === "expired" || job.resultState === "expiring") return false;
    if (isActive && job.totalChars <= 0 && job.resultState !== "committed") return false;
    if (!resState) return true;
    if (resState.error || resState.payload?.ok === false || resState.payload?.digestMismatch || resState.payload?.resultMissing) {
      return true;
    }
    if (!resState.payload?.content && (job.totalChars > 0 || job.resultState === "committed")) return true;
    return false;
  };

  const startQuoteOutputFetch = (targetJobId: string, force: boolean) => {
    // P2-R03: Track fetch completion by generation + Promise finality (never unlock early on stale resState!)
    const gen = ++quoteFetchGenRef.current;
    setQuoteLoading(true);
    void Promise.resolve(onRefreshPart(targetJobId, "output", force)).finally(() => {
      if (quoteFetchGenRef.current === gen && activeJobIdRef.current === targetJobId) {
        setQuoteLoading(false);
      }
    });
  };

  const handleToggleChatPreview = () => {
    const nextOpen = !showChatPreview;
    setShowChatPreview(nextOpen);
    if (nextOpen && needsOutputFetch()) {
      startQuoteOutputFetch(job.jobId, Boolean(resState?.error));
    }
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
          <button type="button" class="btn sm" onClick={handleToggleChatPreview}>
            引用到对话
          </button>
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
                    const submittedJobId = job.jobId;
                    const livePrompt = resumeTextareaRef.current?.value ?? draft.prompt;
                    const sig = resumeDraftSignature(livePrompt, draft.timeoutSec);
                    // P2-05: Reuse requestKey on verbatim retry; mint a fresh key when user edits prompt/timeout!
                    const reqKey =
                      draft.submittedSig && draft.submittedSig !== sig
                        ? makeResumeRequestKey(submittedJobId)
                        : draft.requestKey || makeResumeRequestKey(submittedJobId);
                    updateDraft({ prompt: livePrompt, requestKey: reqKey, submittedSig: sig });
                    void onResumeJob(submittedJobId, livePrompt, draft.timeoutSec, reqKey).then((ok) => {
                      if (!ok) return;
                      // P2-R04: ALWAYS reset the submitted job's requestKey on success even if UI already switched to the child job!
                      setResumeDrafts((prev) => ({
                        ...prev,
                        [submittedJobId]: {
                          ...(prev[submittedJobId] || {
                            prompt: livePrompt,
                            timeoutSec: draft.timeoutSec,
                            requestKey: makeResumeRequestKey(submittedJobId),
                            submittedSig: null,
                          }),
                          requestKey: makeResumeRequestKey(submittedJobId),
                          submittedSig: null,
                        },
                      }));
                      if (activeJobIdRef.current === submittedJobId) {
                        setShowResume(false);
                      }
                    });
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
            <label class="form-label">引用内容预览（请确认不含敏感信息或提示词注入文本）</label>
            <div class="inline-form-foot">
              <div class="inline-form-btns">
                <button
                  type="button"
                  class={`btn sm ${quoteMode === "excerpt" ? "btn-primary" : ""}`}
                  onClick={() => setQuoteMode("excerpt")}
                >
                  结论节选
                </button>
                <button
                  type="button"
                  class={`btn sm ${quoteMode === "summary" ? "btn-primary" : ""}`}
                  onClick={() => setQuoteMode("summary")}
                >
                  仅状态摘要
                </button>
                <button
                  type="button"
                  class={`btn sm ${quoteMode === "custom" ? "btn-primary" : ""}`}
                  disabled={quoteLoading}
                  title={quoteLoading ? "等待产出正文加载完成后再进入手动编辑" : "自由编辑将要引用的内容"}
                  onClick={() => {
                    if (quoteMode !== "custom") {
                      setCustomQuoteText(buildChatQuoteText(quoteMode));
                    }
                    setQuoteMode("custom");
                  }}
                >
                  手动编辑
                </button>
                {resState?.error ? (
                  <button
                    type="button"
                    class="btn sm"
                    disabled={quoteLoading}
                    onClick={() => startQuoteOutputFetch(job.jobId, true)}
                  >
                    重试加载正文
                  </button>
                ) : null}
              </div>
              <label
                class="timeout-input"
                title={quoteMode === "custom" ? "手动编辑模式以文本框实际内容为准" : "控制是否附带 Job/Session ID 与 Worktree 路径"}
              >
                <input
                  type="checkbox"
                  checked={includeMetaIds}
                  disabled={quoteMode === "custom"}
                  onChange={(e) => setIncludeMetaIds((e.currentTarget as HTMLInputElement).checked)}
                />
                <span>{quoteMode === "custom" ? "以文本框内容为准" : "附带路径与会话 ID"}</span>
              </label>
            </div>
            {quoteMode === "custom" ? (
              <textarea
                key={`quote-edit-${job.jobId}`}
                ref={quoteTextareaRef}
                class="form-textarea"
                rows={5}
                defaultValue={customQuoteText}
                onCompositionStart={() => {
                  quoteComposingRef.current = true;
                }}
                onCompositionEnd={(e) => {
                  quoteComposingRef.current = false;
                  setCustomQuoteText((e.currentTarget as HTMLTextAreaElement).value);
                }}
                onInput={(e) => {
                  if (!quoteComposingRef.current) {
                    setCustomQuoteText((e.currentTarget as HTMLTextAreaElement).value);
                  }
                }}
              />
            ) : (
              <pre class="preview-pre">{activeQuoteText}</pre>
            )}
            <div class="inline-form-foot">
              <span class="muted">
                {quoteLoading
                  ? "正在加载任务产出正文…"
                  : canAttachContext
                    ? "可作为受控上下文附加，或显式作为用户消息发送"
                    : canSendMessage
                      ? "当前宿主不支持受控上下文附加，仅支持发送用户消息或复制"
                      : "当前宿主不支持直接回传，可复制到剪贴板"}
              </span>
              <div class="inline-form-btns">
                <button type="button" class="btn sm" onClick={() => setShowChatPreview(false)}>
                  关闭
                </button>
                <button
                  type="button"
                  class="btn sm"
                  onClick={() => {
                    const txt = quoteMode === "custom" ? quoteTextareaRef.current?.value ?? customQuoteText : activeQuoteText;
                    void copyText(txt, "引用内容");
                  }}
                >
                  复制
                </button>
                {canAttachContext ? (
                  <button
                    type="button"
                    class="btn sm btn-primary"
                    disabled={quoteLoading || quoteSubmitting}
                    onClick={() => {
                      const targetJobId = job.jobId;
                      const txt = quoteMode === "custom" ? quoteTextareaRef.current?.value ?? customQuoteText : activeQuoteText;
                      setQuoteSubmitting(true);
                      void onAttachToChat(txt, job)
                        .then((ok) => {
                          if (ok && activeJobIdRef.current === targetJobId) setShowChatPreview(false);
                        })
                        .finally(() => {
                          if (activeJobIdRef.current === targetJobId) setQuoteSubmitting(false);
                        });
                    }}
                  >
                    附加到上下文
                  </button>
                ) : null}
                {canSendMessage ? (
                  <button
                    type="button"
                    class="btn sm"
                    disabled={quoteLoading || quoteSubmitting}
                    title="将作为一条用户消息发送到当前对话"
                    onClick={() => {
                      const targetJobId = job.jobId;
                      const txt = quoteMode === "custom" ? quoteTextareaRef.current?.value ?? customQuoteText : activeQuoteText;
                      setQuoteSubmitting(true);
                      void onSendToChat(txt, job)
                        .then((ok) => {
                          if (ok && activeJobIdRef.current === targetJobId) setShowChatPreview(false);
                        })
                        .finally(() => {
                          if (activeJobIdRef.current === targetJobId) setQuoteSubmitting(false);
                        });
                    }}
                  >
                    作为消息发送
                  </button>
                ) : null}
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
                      const canOpen = f.openable === true && Boolean(f.absPath);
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

        {/* Summary: 4 independent dimensions + P0-14 Structured Diagnostics */}
        {effectiveTab === "summary" ? (
          <div class="drawer-section">
            {job.diagnostic ? (
              <div class="diagnostic-card">
                <div class="diagnostic-head">
                  <strong>⚠ {job.diagnostic.headline}</strong>
                  <span class="mini-tag mono">{job.diagnostic.category}</span>
                </div>
                <p class="diagnostic-summary">{job.diagnostic.summary}</p>
                <div class="diagnostic-facts">
                  <span>
                    本地 CLI：
                    <strong>
                      {job.diagnostic.facts.cliStatus === "started"
                        ? "已启动"
                        : job.diagnostic.facts.cliStatus === "not_started"
                          ? "未启动"
                          : job.diagnostic.facts.cliStatus === "interrupted"
                            ? "意外中断"
                            : "未知"}
                    </strong>
                  </span>
                  <span>
                    模型服务：
                    <strong>
                      {job.diagnostic.facts.serviceStatus === "connection_failed"
                        ? "连接失败"
                        : job.diagnostic.facts.serviceStatus === "auth_failed"
                          ? "鉴权失败"
                          : job.diagnostic.facts.serviceStatus === "rate_limited"
                            ? "限流/配额不足"
                            : job.diagnostic.facts.serviceStatus === "timed_out"
                              ? "响应超时"
                              : job.diagnostic.facts.serviceStatus === "ok"
                                ? "正常"
                                : "未知"}
                    </strong>
                  </span>
                  <span>
                    任务成果：<strong>{job.diagnostic.facts.outputProduced ? "已有输出" : "未生成"}</strong>
                  </span>
                  <span>
                    会话状态：<strong>{job.diagnostic.facts.sessionPreserved ? "已保留（可续聊）" : "不可续聊"}</strong>
                  </span>
                  <span>
                    代码变更：
                    <strong>
                      {job.diagnostic.facts.codeChanges === "detected"
                        ? `检测到 ${job.diagnostic.facts.changedFileCount ?? ""} 个文件改动`
                        : job.diagnostic.facts.codeChanges === "none"
                          ? "未检测到改动"
                          : job.diagnostic.facts.codeChanges === "worktree_present"
                            ? "存在隔离 Worktree"
                            : "无托管 Worktree"}
                    </strong>
                  </span>
                </div>
                <div class="diagnostic-actions">
                  {job.diagnostic.actions.map((act) => (
                    <button
                      key={act.id}
                      type="button"
                      class={`btn sm ${act.danger ? "btn-danger" : act.primary ? "btn-primary" : ""}`}
                      title={act.hint || act.label}
                      disabled={state.busyAction && (act.id === "retry_cancel" || act.id === "cancel")}
                      onClick={() => {
                        if (act.id === "retry_cancel" || act.id === "cancel") onCancelJob(job.jobId);
                        else if (act.id === "resume") setShowResume(true);
                        else if (act.id === "open_diff") onSelectTab("diff");
                        else if (act.id === "open_output") onSelectTab("output");
                        else if (act.id === "view_timeline") onSelectTab("timeline");
                        else if (act.id === "refresh_status") void onRefreshPart(job.jobId, "summary", true);
                        else if (act.hint) onShowToast(act.hint);
                      }}
                    >
                      {act.label}
                    </button>
                  ))}
                </div>
                {job.diagnostic.rawError ? (
                  <details class="diagnostic-raw">
                    <summary>查看详细错误信息</summary>
                    <pre class="output-pre">{job.diagnostic.rawError}</pre>
                  </details>
                ) : null}
              </div>
            ) : null}

            <div class="four-dim-grid">
              <div class="dim-card">
                <span class="dim-label">执行 Execution</span>
                <strong class={`st-text-${job.status}`}>{statusLabel(job.status)}</strong>
              </div>
              <div class="dim-card">
                <span class="dim-label">验证 Verification</span>
                <strong>
                  {job.summary?.verification?.status === "unknown"
                    ? "尚未经 Bridge 自动验证"
                    : job.summary?.verification?.status || "尚未经 Bridge 自动验证"}
                </strong>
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
              {job.activity ? (
                <>
                  <dt>当前业务状态</dt>
                  <dd>
                    {job.activity.label}
                    {job.activity.recentAction ? `（最近：${job.activity.recentAction}）` : ""}
                  </dd>
                </>
              ) : null}
              {job.lastHeartbeatAt ? (
                <>
                  <dt>心跳 / 业务事件</dt>
                  <dd class="mono">
                    心跳 {fmtClock(job.lastHeartbeatAt)}
                    {job.activity?.lastBusinessEventAt
                      ? ` · 业务事件 ${fmtClock(job.activity.lastBusinessEventAt)}`
                      : " · 尚无业务事件"}
                  </dd>
                </>
              ) : null}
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
