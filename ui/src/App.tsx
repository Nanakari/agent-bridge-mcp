import { useEffect, useState } from "preact/hooks";
import {
  statusLabel,
  type DetailTab,
  type FontScale,
  type MainTab,
  type MonitorJob,
  type MonitorScope,
  type ThemePreference,
} from "./contracts/monitor.ts";
import type { BoardKind, BoardStatus } from "./contracts/board.ts";
import { JobDrawer } from "./detail/JobDrawer.tsx";
import { findEventIndexForBoardItem, findEventIndexForJob } from "./graph/replayEngine.ts";
import { TopBar } from "./shell/TopBar.tsx";
import type { QueryScheduler } from "./state/scheduler.ts";
import type { BoardFilters, MonitorState, MonitorStore } from "./state/store.ts";
import { TransportError, type HostBridge, type Transport, type TransportCapabilities } from "./transport/types.ts";
import { BoardView } from "./views/BoardView.tsx";
import { DeliveryView } from "./views/DeliveryView.tsx";
import { GraphView } from "./views/GraphView.tsx";
import { MembersView } from "./views/MembersView.tsx";
import { OverviewView } from "./views/OverviewView.tsx";
import { applyBridgeThemeToDom } from "./visual/theme.ts";

export interface AppProps {
  store: MonitorStore;
  scheduler: QueryScheduler;
  transport: Transport;
  hostBridge: HostBridge;
}

export function App({ store, scheduler, transport, hostBridge }: AppProps) {
  const [state, setState] = useState<MonitorState>(() => store.getState());
  const [hostTheme, setHostTheme] = useState<"light" | "dark">(() => hostBridge.getTheme().theme);
  const [caps, setCaps] = useState<TransportCapabilities>({
    canOpenFile: false,
    canAttachContext: false,
    canSendMessage: false,
  });

  useEffect(() => store.subscribe(() => setState(store.getState())), [store]);

  useEffect(() => {
    return hostBridge.onThemeChanged((t) => setHostTheme(t.theme));
  }, [hostBridge]);

  const effectiveTheme = applyBridgeThemeToDom(
    state.preferences.theme,
    hostTheme,
    state.preferences.fontScale,
    state.preferences.reduceMotion
  );

  useEffect(() => {
    const unsub = transport.subscribe((ev) => {
      if (ev.type === "connected") {
        setCaps(ev.capabilities);
        scheduler.start();
      } else if (ev.type === "initial_snapshot") {
        store.dispatch({ type: "APPLY_OVERVIEW", snapshot: ev.snapshot, scopeEpoch: store.getState().scopeEpoch });
      } else if (ev.type === "focus_job") {
        store.dispatch({ type: "OPEN_DRAWER", jobId: ev.jobId, drawerTab: "timeline" });
        void scheduler.fetchJobDetail(ev.jobId, "summary");
        void scheduler.fetchJobDetail(ev.jobId, "timeline");
      } else if (ev.type === "disconnected") {
        store.dispatch({
          type: "SET_CONNECTION",
          patch: { syncStatus: "error", lastError: ev.reason || "连接中断" },
        });
      }
    });

    void transport.connect().catch((err) => {
      store.dispatch({
        type: "SET_CONNECTION",
        patch: { syncStatus: "error", lastError: err instanceof Error ? err.message : String(err) },
      });
    });

    const onVis = () => scheduler.setHidden(document.hidden);
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === "Escape" && store.getState().navigation.drawerOpen) {
        store.dispatch({ type: "CLOSE_DRAWER" });
      }
    };
    document.addEventListener("visibilitychange", onVis);
    window.addEventListener("keydown", onKey);
    return () => {
      unsub();
      scheduler.stop();
      transport.dispose();
      document.removeEventListener("visibilitychange", onVis);
      window.removeEventListener("keydown", onKey);
    };
  }, [transport, scheduler, store]);

  const showToast = (msg: string) => {
    store.dispatch({ type: "SET_TOAST", toast: msg });
    setTimeout(() => {
      if (store.getState().toast === msg) store.dispatch({ type: "SET_TOAST", toast: null });
    }, 3200);
  };

  const handleOpenJob = (jobId: string, tab: DetailTab = "timeline") => {
    store.dispatch({ type: "OPEN_DRAWER", jobId, drawerTab: tab });
    void scheduler.fetchJobDetail(jobId, "summary");
    void scheduler.fetchJobDetail(jobId, tab);
  };

  const handleSelectDrawerTab = (tab: DetailTab) => {
    const jobId = store.getState().navigation.selectedJobId;
    store.dispatch({ type: "SET_DRAWER_TAB", drawerTab: tab });
    if (jobId) void scheduler.fetchJobDetail(jobId, tab);
  };

  const handleSelectTab = (tab: MainTab) => {
    store.dispatch({ type: "SET_TAB", tab });
    if (tab === "board") {
      void scheduler.pollBoard({ mode: "replace" });
    } else if (tab === "graph") {
      void scheduler.fetchGraphTimeline();
    } else if (tab === "delivery") {
      void scheduler.pollDelivery();
    }
  };

  const handleSelectScope = (scope: MonitorScope) => {
    store.dispatch({ type: "SET_SCOPE", scope });
    void scheduler.pollOverview({ interactive: true });
    const curTab = store.getState().navigation.tab;
    if (curTab === "board") void scheduler.pollBoard({ mode: "replace", interactive: true });
    if (curTab === "graph") void scheduler.fetchGraphTimeline({ forceLive: true });
    if (curTab === "delivery") void scheduler.pollDelivery({ interactive: true });
  };

  const handleRefresh = () => {
    void scheduler.pollOverview({ interactive: true });
    const nav = store.getState().navigation;
    if (nav.tab === "board") void scheduler.pollBoard({ mode: "replace", interactive: true });
    if (nav.tab === "graph") void scheduler.fetchGraphTimeline();
    if (nav.tab === "delivery") void scheduler.pollDelivery({ interactive: true });
    if (nav.drawerOpen && nav.selectedJobId) {
      void scheduler.fetchJobDetail(nav.selectedJobId, nav.drawerTab, { force: true, interactive: true });
    }
  };

  const handleChangeBoardFilters = (patch: Partial<BoardFilters>) => {
    store.dispatch({ type: "SET_BOARD_FILTERS", patch });
    void scheduler.pollBoard({ mode: "replace" });
  };

  const handleToggleBoardExpand = (id: string) => {
    const wasOpen = store.getState().board.expandedIds.has(id);
    store.dispatch({ type: "TOGGLE_BOARD_EXPAND", id });
    if (!wasOpen) void scheduler.fetchBoardDetail(id);
  };

  const handleJumpBoardItem = (itemId: string) => {
    store.dispatch({ type: "SET_TAB", tab: "board" });
    store.dispatch({ type: "FOCUS_BOARD_ITEM", id: itemId });
    void scheduler.pollBoard({ mode: "replace" });
    void scheduler.fetchBoardDetail(itemId);
  };

  const handleReplayBoardItem = async (itemId: string) => {
    store.dispatch({ type: "SET_TAB", tab: "graph" });
    await scheduler.fetchGraphTimeline({ forceLive: true });
    const payload = store.getState().graph.payload;
    const idx = findEventIndexForBoardItem(payload, itemId);
    if (idx !== null && payload) {
      store.dispatch({
        type: "SET_REPLAY_STATE",
        patch: { replayMode: "paused", position: idx, frozenTotal: payload.events.length },
      });
    }
  };

  const handleReplayJob = async (jobId: string) => {
    store.dispatch({ type: "SET_TAB", tab: "graph" });
    await scheduler.fetchGraphTimeline({ forceLive: true });
    const payload = store.getState().graph.payload;
    const idx = findEventIndexForJob(payload, jobId);
    if (idx !== null && payload) {
      store.dispatch({
        type: "SET_REPLAY_STATE",
        patch: { replayMode: "paused", position: idx, frozenTotal: payload.events.length },
      });
    }
  };

  const handlePostBoard = async (input: {
    title: string;
    content: string;
    to: string;
    kind: BoardKind;
    jobId?: string;
    requestKey: string;
  }): Promise<boolean> => {
    if (store.getState().busyAction) return false;
    store.dispatch({ type: "SET_BUSY", busy: true });
    try {
      const res = await transport.request("boardPost", {
        title: input.title,
        content: input.content,
        to: input.to,
        kind: input.kind,
        ...(input.jobId ? { job_id: input.jobId } : {}),
        request_key: input.requestKey,
      });
      showToast(res.deduplicated ? `已复用幂等发帖：${res.item.id}` : `已发布事项：${res.item.id}`);
      await scheduler.pollBoard({ mode: "replace" });
      return true;
    } catch (err) {
      showToast(`发帖失败：${err instanceof TransportError ? err.message : String(err)}`);
      return false;
    } finally {
      store.dispatch({ type: "SET_BUSY", busy: false });
    }
  };

  const handleUpdateBoard = async (input: {
    id: string;
    expectedRevision: number;
    comment?: string;
    status?: BoardStatus;
    claim?: boolean;
    releaseClaim?: boolean;
  }): Promise<boolean> => {
    if (store.getState().busyAction) return false;
    store.dispatch({ type: "SET_BUSY", busy: true });
    try {
      await transport.request("boardUpdate", {
        id: input.id,
        expected_revision: input.expectedRevision,
        ...(input.comment !== undefined ? { comment: input.comment } : {}),
        ...(input.status !== undefined ? { status: input.status } : {}),
        ...(input.claim ? { claim: true } : {}),
        ...(input.releaseClaim ? { release_claim: true } : {}),
      });
      showToast("协同板已更新");
      await scheduler.fetchBoardDetail(input.id);
      await scheduler.pollBoard({ mode: "delta" });
      return true;
    } catch (err) {
      if (err instanceof TransportError && err.code === "REVISION_CONFLICT") {
        showToast("事项版本已变化（已保留本地草稿并刷新最新内容，请确认后重试）");
        await scheduler.fetchBoardDetail(input.id);
      } else {
        showToast(`更新失败：${err instanceof TransportError ? err.message : String(err)}`);
      }
      return false;
    } finally {
      store.dispatch({ type: "SET_BUSY", busy: false });
    }
  };

  const handleCancelJob = async (jobId: string) => {
    if (store.getState().busyAction) return;
    store.dispatch({ type: "SET_BUSY", busy: true });
    try {
      const res = await transport.request("cancelJob", { job_id: jobId });
      showToast(`取消结果：${statusLabel(res?.status || "cancelled")}`);
      await scheduler.pollOverview();
      await scheduler.fetchJobDetail(jobId, "summary");
    } catch (err) {
      showToast(`取消失败：${err instanceof TransportError ? err.message : String(err)}`);
    } finally {
      store.dispatch({ type: "SET_BUSY", busy: false });
    }
  };

  const handleResumeJob = async (jobId: string, prompt: string, timeoutSec: number) => {
    if (store.getState().busyAction) return;
    store.dispatch({ type: "SET_BUSY", busy: true });
    try {
      const res = await transport.request("resumeJob", {
        job_id: jobId,
        prompt: prompt || undefined,
        timeout_sec: Math.max(5, Math.min(1800, Math.floor(timeoutSec || 600))),
      });
      if (res?.jobId) {
        showToast(`已提交续聊任务：${res.jobId}`);
        handleOpenJob(res.jobId, "timeline");
      } else {
        showToast("已提交续聊任务");
      }
      await scheduler.pollOverview();
    } catch (err) {
      showToast(`续聊失败：${err instanceof TransportError ? err.message : String(err)}`);
    } finally {
      store.dispatch({ type: "SET_BUSY", busy: false });
    }
  };

  const handleOpenFile = async (absPath: string) => {
    const ok = hostBridge.openFile ? await hostBridge.openFile(absPath) : false;
    if (!ok) showToast("当前宿主视图不支持直接打开文件预览");
  };

  const handleSendToChat = async (text: string, job: MonitorJob) => {
    if (hostBridge.attachContext && caps.canAttachContext) {
      const ok = await hostBridge.attachContext(text, `Bridge: ${job.target} (${job.status})`, job.jobId);
      showToast(ok ? "已附加到对话上下文" : "附加失败");
      return;
    }
    if (hostBridge.sendMessage && caps.canSendMessage) {
      const ok = await hostBridge.sendMessage(text);
      showToast(ok ? "已发送到当前对话" : "发送失败");
    }
  };

  return (
    <div class={`app-shell ${state.navigation.drawerOpen ? "drawer-open" : ""}`}>
      <TopBar
        state={state}
        onSelectTab={handleSelectTab}
        onSelectScope={handleSelectScope}
        onOpenGroupDropdown={() => void scheduler.fetchGroupDirectory()}
        onRefresh={handleRefresh}
        onCycleTheme={(theme: ThemePreference) => store.dispatch({ type: "SET_PREFERENCES", patch: { theme } })}
        onCycleFontScale={(fontScale: FontScale) => store.dispatch({ type: "SET_PREFERENCES", patch: { fontScale } })}
      />

      <div class="workspace-grid">
        <main class="main-pane">
          {state.navigation.tab === "overview" ? (
            <OverviewView
              state={state}
              effectiveTheme={effectiveTheme}
              onOpenJob={handleOpenJob}
              onFocusGroup={(groupId) => handleSelectScope({ kind: "group", groupId })}
              onToggleChain={(rootJobId) => store.dispatch({ type: "TOGGLE_CHAIN", rootJobId })}
              onGoDelivery={() => handleSelectTab("delivery")}
              onLoadMore={() => {
                if (state.page.nextCursor) void scheduler.pollOverview({ append: true, cursor: state.page.nextCursor });
              }}
              onRetryCancel={(jobId) => void handleCancelJob(jobId)}
            />
          ) : null}

          {state.navigation.tab === "members" ? (
            <MembersView
              state={state}
              effectiveTheme={effectiveTheme}
              onOpenJob={handleOpenJob}
              onCancelJob={(jobId) => void handleCancelJob(jobId)}
            />
          ) : null}

          {state.navigation.tab === "board" ? (
            <BoardView
              state={state}
              effectiveTheme={effectiveTheme}
              onChangeFilters={handleChangeBoardFilters}
              onSetFollow={(follow) => store.dispatch({ type: "SET_BOARD_FOLLOW", follow })}
              onToggleExpand={handleToggleBoardExpand}
              onLoadMore={() => {
                if (state.board.nextCursor) {
                  void scheduler.pollBoard({ mode: "append", cursor: state.board.nextCursor });
                }
              }}
              onOpenJob={handleOpenJob}
              onReplayBoardItem={(itemId) => void handleReplayBoardItem(itemId)}
              onPostBoard={handlePostBoard}
              onUpdateBoard={handleUpdateBoard}
            />
          ) : null}

          {state.navigation.tab === "graph" ? (
            <GraphView
              state={state}
              effectiveTheme={effectiveTheme}
              onChangeMode={(viewMode) => store.dispatch({ type: "SET_GRAPH_MODE", viewMode })}
              onChangeEdgeFilter={(edgeFilter) => store.dispatch({ type: "SET_GRAPH_EDGE_FILTER", edgeFilter })}
              onUpdateReplay={(patch) => store.dispatch({ type: "SET_REPLAY_STATE", patch })}
              onReturnLive={() => void scheduler.fetchGraphTimeline({ forceLive: true })}
              onOpenJob={handleOpenJob}
              onJumpBoardItem={handleJumpBoardItem}
            />
          ) : null}

          {state.navigation.tab === "delivery" ? (
            <DeliveryView
              key={state.scopeEpoch}
              state={state}
              transport={transport}
              onChangeFilter={(statusFilter) => {
                store.dispatch({ type: "SET_DELIVERY_FILTER", statusFilter });
                void scheduler.pollDelivery();
              }}
              onRefreshDelivery={() => {
                void scheduler.pollDelivery();
                void scheduler.pollOverview();
              }}
              onLoadMoreDelivery={() => {
                if (state.delivery.nextCursor) {
                  void scheduler.pollDelivery({ append: true, cursor: state.delivery.nextCursor });
                }
              }}
              onOpenJob={handleOpenJob}
              onOpenFile={(p) => void handleOpenFile(p)}
              onShowToast={showToast}
            />
          ) : null}
        </main>

        <JobDrawer
          state={state}
          effectiveTheme={effectiveTheme}
          canSendToChat={caps.canAttachContext || caps.canSendMessage}
          onClose={() => store.dispatch({ type: "CLOSE_DRAWER" })}
          onSelectTab={handleSelectDrawerTab}
          onRefreshPart={(jobId, part, force) => void scheduler.fetchJobDetail(jobId, part, { force })}
          onLoadMoreOutput={(jobId, nextOffset) =>
            void scheduler.fetchJobDetail(jobId, "output", { offset: nextOffset, appendOutput: true })
          }
          onCancelJob={(jobId) => void handleCancelJob(jobId)}
          onResumeJob={handleResumeJob}
          onOpenFile={(p) => void handleOpenFile(p)}
          onSendToChat={handleSendToChat}
          onReplayJob={(jobId) => void handleReplayJob(jobId)}
          onJumpBoardItem={handleJumpBoardItem}
          onShowToast={showToast}
        />
      </div>

      {state.toast ? (
        <div class="toast" role="status" aria-live="polite">
          {state.toast}
        </div>
      ) : null}
    </div>
  );
}
