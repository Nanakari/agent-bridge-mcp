import { useEffect, useRef, useState } from "preact/hooks";
import {
  boardKindLabel,
  boardStatusLabel,
  type BoardKind,
  type BoardListItem,
  type BoardStatus,
} from "../contracts/board.ts";
import { fmtClock, type DetailTab } from "../contracts/monitor.ts";
import type { BoardFilters, MonitorState } from "../state/store.ts";
import { PixelBadge } from "../visual/PixelBadge.tsx";

export interface BoardViewProps {
  state: MonitorState;
  effectiveTheme: "light" | "dark";
  observeOnly?: boolean;
  onChangeFilters: (patch: Partial<BoardFilters>) => void;
  onSetFollow: (follow: boolean) => void;
  onToggleExpand: (id: string) => void;
  onLoadMore: () => void;
  onOpenJob: (jobId: string, tab?: DetailTab) => void;
  onReplayBoardItem: (itemId: string) => void;
  onPostBoard: (input: {
    title: string;
    content: string;
    to: string;
    kind: BoardKind;
    jobId?: string;
    requestKey: string;
  }) => Promise<boolean>;
  onUpdateBoard: (input: {
    id: string;
    expectedRevision: number;
    comment?: string;
    status?: BoardStatus;
    claim?: boolean;
    releaseClaim?: boolean;
  }) => Promise<boolean>;
}

const KNOWN_AGENTS = ["antigravity", "codex", "dsh", "claude", "llm", "all"];

function makeRequestKey(): string {
  return `ui-post-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

export function BoardView({
  state,
  effectiveTheme,
  observeOnly = false,
  onChangeFilters,
  onSetFollow,
  onToggleExpand,
  onLoadMore,
  onOpenJob,
  onReplayBoardItem,
  onPostBoard,
  onUpdateBoard,
}: BoardViewProps) {
  const { board, busyAction } = state;
  const f = board.filters;

  const [showFilters, setShowFilters] = useState(false);
  const [showComposer, setShowComposer] = useState(false);
  const [postTitle, setPostTitle] = useState("");
  const [postContent, setPostContent] = useState("");
  const [postTo, setPostTo] = useState("all");
  const [postKind, setPostKind] = useState<BoardKind>("note");
  const [postJobId, setPostJobId] = useState("");
  const [postKey, setPostKey] = useState(() => makeRequestKey());
  const [commentDrafts, setCommentDrafts] = useState<Record<string, string>>({});
  const isComposingRef = useRef(false);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const el = searchInputRef.current;
    if (el && !isComposingRef.current && document.activeElement !== el && el.value !== f.query) {
      el.value = f.query;
    }
  }, [f.query]);

  const hasActiveFilter = Boolean(f.from || f.to || f.status || f.kind || f.includeArchived);
  const scopedJobs = state.jobOrder.map((id) => state.jobsById.get(id)).filter(Boolean);

  const handleScroll = () => {
    const el = listRef.current;
    if (!el) return;
    const nearTop = el.scrollTop < 24;
    if (!nearTop && board.follow) {
      onSetFollow(false);
    }
  };

  const jumpLatest = () => {
    onSetFollow(true);
    listRef.current?.scrollTo({ top: 0, behavior: "smooth" });
  };

  const submitPost = async () => {
    if (!postTitle.trim() || !postContent.trim()) return;
    const ok = await onPostBoard({
      title: postTitle.trim(),
      content: postContent,
      to: postTo,
      kind: postKind,
      ...(postJobId ? { jobId: postJobId } : {}),
      requestKey: postKey,
    });
    if (ok) {
      setPostTitle("");
      setPostContent("");
      setPostJobId("");
      setPostKey(makeRequestKey());
      setShowComposer(false);
    }
  };

  const submitComment = async (item: BoardListItem) => {
    const text = (commentDrafts[item.id] || "").trim();
    if (!text) return;
    const detail = board.detailsById.get(item.id);
    const rev = detail?.item.revision ?? item.revision;
    const ok = await onUpdateBoard({ id: item.id, expectedRevision: rev, comment: text });
    if (ok) {
      setCommentDrafts((prev) => ({ ...prev, [item.id]: "" }));
    }
  };

  return (
    <div class="board-shell">
      {/* Sticky Search & Filter Toolbar */}
      <div class="board-toolbar">
        <div class="search-row">
          <input
            ref={searchInputRef}
            type="search"
            class="search-input"
            placeholder="搜索协同板标题、正文、标签或 ID…"
            defaultValue={f.query}
            onCompositionStart={() => {
              isComposingRef.current = true;
            }}
            onCompositionEnd={(e) => {
              isComposingRef.current = false;
              onChangeFilters({ query: (e.currentTarget as HTMLInputElement).value });
            }}
            onInput={(e) => {
              if (!isComposingRef.current) {
                onChangeFilters({ query: (e.currentTarget as HTMLInputElement).value });
              }
            }}
          />
          <button
            type="button"
            class={`btn sm filter-toggle ${hasActiveFilter ? "has-active" : ""}`}
            aria-expanded={showFilters}
            onClick={() => setShowFilters((v) => !v)}
          >
            筛选
            {hasActiveFilter ? <span class="filter-dot" aria-hidden="true" /> : null}
          </button>
          {!observeOnly ? (
            <button
              type="button"
              class="btn sm btn-primary"
              onClick={() => setShowComposer((v) => !v)}
            >
              + 发帖
            </button>
          ) : null}
        </div>

        {showFilters ? (
          <div class="filter-panel">
            <div class="filter-selects">
              <select
                class="scope-select sm"
                value={f.from}
                onChange={(e) => onChangeFilters({ from: (e.currentTarget as HTMLSelectElement).value })}
              >
                <option value="">发件人：全部</option>
                {KNOWN_AGENTS.filter((a) => a !== "all").map((a) => (
                  <option key={a} value={a}>
                    发：{a}
                  </option>
                ))}
              </select>
              <select
                class="scope-select sm"
                value={f.to}
                onChange={(e) => onChangeFilters({ to: (e.currentTarget as HTMLSelectElement).value })}
              >
                <option value="">收件人：全部</option>
                {KNOWN_AGENTS.map((a) => (
                  <option key={a} value={a}>
                    收：{a}
                  </option>
                ))}
              </select>
              <select
                class="scope-select sm"
                value={f.status}
                onChange={(e) =>
                  onChangeFilters({ status: (e.currentTarget as HTMLSelectElement).value as BoardStatus | "" })
                }
              >
                <option value="">状态：全部</option>
                <option value="open">待处理</option>
                <option value="in_progress">进行中</option>
                <option value="blocked">受阻</option>
                <option value="done">已验收</option>
              </select>
              <select
                class="scope-select sm"
                value={f.kind}
                onChange={(e) =>
                  onChangeFilters({ kind: (e.currentTarget as HTMLSelectElement).value as BoardKind | "" })
                }
              >
                <option value="">类型：全部</option>
                <option value="task">任务</option>
                <option value="handoff">交接</option>
                <option value="review">评审</option>
                <option value="report">报告</option>
                <option value="note">笔记</option>
              </select>
            </div>

            <div class="filter-chips-row">
              {KNOWN_AGENTS.filter((a) => a !== "all").map((agent) => {
                const active = f.from === agent;
                return (
                  <button
                    key={agent}
                    type="button"
                    class={`chip-toggle ${active ? "on" : ""}`}
                    onClick={() => onChangeFilters({ from: active ? "" : agent })}
                  >
                    {agent}
                  </button>
                );
              })}
              <label class="follow-check">
                <input
                  type="checkbox"
                  checked={board.follow}
                  onChange={(e) => onSetFollow((e.currentTarget as HTMLInputElement).checked)}
                />
                <span>自动跟随</span>
              </label>
              {hasActiveFilter ? (
                <button
                  type="button"
                  class="link-btn"
                  onClick={() =>
                    onChangeFilters({ from: "", to: "", status: "", kind: "", includeArchived: false })
                  }
                >
                  清空筛选
                </button>
              ) : null}
            </div>
          </div>
        ) : null}

        {showComposer ? (
          <div class="inline-form">
            <label class="form-label">发布协同板事项（自动带幂等键防重发）</label>
            <input
              type="text"
              class="search-input"
              placeholder="标题（必填）"
              value={postTitle}
              onInput={(e) => setPostTitle((e.currentTarget as HTMLInputElement).value)}
            />
            <div class="filter-selects">
              <select
                class="scope-select sm"
                value={postTo}
                onChange={(e) => setPostTo((e.currentTarget as HTMLSelectElement).value)}
              >
                {KNOWN_AGENTS.map((a) => (
                  <option key={a} value={a}>
                    发给：{a}
                  </option>
                ))}
              </select>
              <select
                class="scope-select sm"
                value={postKind}
                onChange={(e) => setPostKind((e.currentTarget as HTMLSelectElement).value as BoardKind)}
              >
                <option value="note">笔记</option>
                <option value="task">任务</option>
                <option value="handoff">交接</option>
                <option value="review">评审</option>
                <option value="report">报告</option>
              </select>
              <select
                class="scope-select sm"
                value={postJobId}
                onChange={(e) => setPostJobId((e.currentTarget as HTMLSelectElement).value)}
              >
                <option value="">关联任务（可选）</option>
                {scopedJobs.slice(0, 20).map((j) => (
                  <option key={j!.jobId} value={j!.jobId}>
                    {j!.displayTitle || j!.jobId}
                  </option>
                ))}
              </select>
            </div>
            <textarea
              class="form-textarea"
              rows={3}
              placeholder="正文内容（纯文本展示，支持多行）"
              value={postContent}
              onInput={(e) => setPostContent((e.currentTarget as HTMLTextAreaElement).value)}
            />
            <div class="inline-form-foot">
              <span class="muted mono">{postKey}</span>
              <div class="inline-form-btns">
                <button type="button" class="btn sm" onClick={() => setShowComposer(false)}>
                  取消
                </button>
                <button
                  type="button"
                  class="btn sm btn-primary"
                  disabled={busyAction || !postTitle.trim() || !postContent.trim()}
                  onClick={() => void submitPost()}
                >
                  发布
                </button>
              </div>
            </div>
          </div>
        ) : null}
      </div>

      {board.error ? <div class="banner danger">协同板同步失败：{board.error}</div> : null}

      <div class="board-feed" ref={listRef} onScroll={handleScroll}>
        {board.items.length === 0 ? (
          <div class="panel-card empty-state">
            <strong>当前条件下暂无协同板事项</strong>
            <p>可通过上方「+ 发帖」或 Agent 调用 `board_post` 发起交接与评审。</p>
          </div>
        ) : (
          board.items.map((item) => {
            const isOpen = board.expandedIds.has(item.id);
            const detail = board.detailsById.get(item.id);
            const focused = board.focusedItemId === item.id;
            const draft = commentDrafts[item.id] || "";
            const effectiveRev = detail?.item.revision ?? item.revision;

            return (
              <article key={item.id} class={`panel-card board-card ${focused ? "focused" : ""}`}>
                <div class="board-card-head" onClick={() => onToggleExpand(item.id)} role="button" tabIndex={0}>
                  <PixelBadge
                    agentId={item.from}
                    size={26}
                    theme={effectiveTheme}
                    reduceMotion={state.preferences.reduceMotion}
                  />
                  <div class="board-card-head-text">
                    <div class="board-meta-line">
                      {item.firstSeq > 0 ? <span class="seq-pill">#{item.firstSeq}</span> : null}
                      <strong>{item.from}</strong>
                      <span class="muted">→ {item.to}</span>
                      <span class="mini-tag">{boardKindLabel(item.kind)}</span>
                      <span class={`status-pill bst-${item.status}`}>{boardStatusLabel(item.status)}</span>
                      {item.historicalOnly ? <span class="mini-tag muted-tag">历史基线</span> : null}
                      <span class="mono muted board-time">{fmtClock(item.updatedAt)}</span>
                    </div>
                    <div class="board-title">{item.title}</div>
                  </div>
                </div>

                {!isOpen ? <div class="board-preview">{item.preview}</div> : null}

                <div class="board-foot-chips">
                  {item.claimedBy ? <span class="mini-tag">认领：{item.claimedBy}</span> : null}
                  {item.linkedGroups.map((gid) => (
                    <span key={gid} class="mini-tag mono">
                      {gid}
                    </span>
                  ))}
                  <span class="muted mono">rev {effectiveRev} · {item.commentCount} 条批注</span>
                  <div class="board-quick-links">
                    {item.linkedJobId ? (
                      <button type="button" class="link-btn" onClick={() => onOpenJob(item.linkedJobId!)}>
                        查看任务
                      </button>
                    ) : null}
                    <button type="button" class="link-btn" onClick={() => onReplayBoardItem(item.id)}>
                      图中回放 →
                    </button>
                    <button type="button" class="link-btn" onClick={() => onToggleExpand(item.id)}>
                      {isOpen ? "收起" : "展开"}
                    </button>
                  </div>
                </div>

                {isOpen ? (
                  <div class="board-detail-body">
                    {!detail ? (
                      <div class="muted">正在加载正文与事件历史…</div>
                    ) : (
                      <>
                        <pre class="board-content-pre">{detail.item.content}</pre>

                        {detail.linkedJobs.length > 0 ? (
                          <div class="board-linked-jobs">
                            <span class="muted">关联任务：</span>
                            {detail.linkedJobs.map((lj) => (
                              <button
                                key={lj.jobId}
                                type="button"
                                class="btn sm"
                                onClick={() => onOpenJob(lj.jobId)}
                              >
                                {lj.target} #{lj.attempt} ({lj.status})
                              </button>
                            ))}
                          </div>
                        ) : null}

                        {detail.item.comments.length > 0 ? (
                          <div class="comment-list">
                            {detail.item.comments.map((c, idx) => (
                              <div key={idx} class="comment-item">
                                <div class="comment-head">
                                  <strong>{c.author}</strong>
                                  <span class="mono muted">{fmtClock(c.createdAt)}</span>
                                </div>
                                <pre class="comment-pre">{c.text}</pre>
                              </div>
                            ))}
                          </div>
                        ) : null}

                        {/* Action bar (optimistic lock via expected_revision; hidden in observe-only mode) */}
                        {!observeOnly ? (
                          <>
                            <div class="board-actions-bar">
                          {!detail.item.claimedBy && detail.item.status !== "done" ? (
                            <button
                              type="button"
                              class="btn sm"
                              disabled={busyAction}
                              onClick={() =>
                                void onUpdateBoard({ id: item.id, expectedRevision: effectiveRev, claim: true })
                              }
                            >
                              认领
                            </button>
                          ) : detail.item.claimedBy ? (
                            <button
                              type="button"
                              class="btn sm"
                              disabled={busyAction}
                              onClick={() =>
                                void onUpdateBoard({
                                  id: item.id,
                                  expectedRevision: effectiveRev,
                                  releaseClaim: true,
                                })
                              }
                            >
                              释放认领
                            </button>
                          ) : null}
                          {detail.item.status !== "blocked" && detail.item.status !== "done" ? (
                            <button
                              type="button"
                              class="btn sm"
                              disabled={busyAction}
                              onClick={() =>
                                void onUpdateBoard({
                                  id: item.id,
                                  expectedRevision: effectiveRev,
                                  status: "blocked",
                                })
                              }
                            >
                              标记受阻
                            </button>
                          ) : null}
                          {detail.item.status !== "done" ? (
                            <button
                              type="button"
                              class="btn sm btn-primary"
                              disabled={busyAction}
                              onClick={() =>
                                void onUpdateBoard({
                                  id: item.id,
                                  expectedRevision: effectiveRev,
                                  status: "done",
                                })
                              }
                            >
                              业务验收完成
                            </button>
                          ) : null}
                        </div>

                        <div class="comment-composer">
                          <textarea
                            class="form-textarea"
                            rows={2}
                            placeholder="追加批注（自动携带乐观锁版本号）…"
                            value={draft}
                            onInput={(e) =>
                              setCommentDrafts((prev) => ({
                                ...prev,
                                [item.id]: (e.currentTarget as HTMLTextAreaElement).value,
                              }))
                            }
                          />
                          <button
                            type="button"
                            class="btn sm btn-primary"
                            disabled={busyAction || !draft.trim()}
                            onClick={() => void submitComment(item)}
                          >
                            发送批注
                          </button>
                        </div>
                          </>
                        ) : null}
                      </>
                    )}
                  </div>
                ) : null}
              </article>
            );
          })
        )}

        {board.hasMore ? (
          <div class="load-more-wrap">
            <button type="button" class="btn" onClick={onLoadMore}>
              加载更早事项
            </button>
          </div>
        ) : null}
      </div>

      {!board.follow || board.unreadCount > 0 ? (
        <button type="button" class="jump-latest-btn" onClick={jumpLatest}>
          ↓ 最新{board.unreadCount > 0 ? ` (${board.unreadCount})` : ""}
        </button>
      ) : null}
    </div>
  );
}
