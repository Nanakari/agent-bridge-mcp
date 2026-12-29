import { useEffect, useRef, useState } from "preact/hooks";
import {
  statusLabel,
  type DetailTab,
  type FontScale,
  type JobInterveneResult,
  type MainTab,
  type MonitorJob,
  type MonitorScope,
  type ThemePreference,
} from "./contracts/monitor.ts";
import type { BoardKind, BoardStatus } from "./contracts/board.ts";
import { QuickDispatchModal, type StudioTab } from "./components/QuickDispatchModal.tsx";
import { JobDrawer } from "./detail/JobDrawer.tsx";
import { findEventIndexForBoardItem, findEventIndexForJob } from "./graph/replayEngine.ts";
import { TopBar } from "./shell/TopBar.tsx";
import type { QueryScheduler } from "./state/scheduler.ts";
import type { BoardFilters, MonitorState, MonitorStore } from "./state/store.ts";
import {
  TransportError,
  type HostBridge,
  type JobInterveneRequest,
  type Transport,
  type TransportCapabilities,
} from "./transport/types.ts";
import { BoardView } from "./views/BoardView.tsx";
import { ConversationView } from "./views/ConversationView.tsx";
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
  const [studioOpen, setStudioOpen] = useState(false);
  const [conversation, setConversation] = useState(true);
  const [studioTab, setStudioTab] = useState<StudioTab>("dispatch");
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
    let hostScopeEpoch = 0;
    let focusSequence = 0;
    const unsub = transport.subscribe((ev) => {
      if (ev.type === "connected") {
        setCaps(ev.capabilities);
        scheduler.start();
      } else if (ev.type === "initial_snapshot") {
        // P0-N04: Guarded via APPLY_HOST_SNAPSHOT (drops late snapshots after scope switch or scope mismatch)
        store.dispatch({ type: "APPLY_HOST_SNAPSHOT", snapshot: ev.snapshot });
      } else if (ev.type === "display_mode") {
        setCaps(current => ({ ...current, canExpand: ev.canExpand, fullscreen: ev.fullscreen }));
      } else if (ev.type === "focus_job" || ev.type === "focus_group") {
        // A fresh host input may open another task after navigation. A late result may not.
        const current = store.getState();
        if (!ev.fromInput && current.scopeEpoch !== hostScopeEpoch) return;
        const sequence = ++focusSequence;
        const groupId = ev.groupId || null;
        const scope = current.navigation.scope;
        if (groupId !== scope.groupId || scope.kind === "ungrouped") {
          store.dispatch({ type: "SET_SCOPE", scope: { kind: groupId ? "group" : "recent", groupId, projectKey: scope.projectKey } });
        }
        hostScopeEpoch = store.getState().scopeEpoch;
        if (ev.type === "focus_group") {
          store.dispatch({ type: "CLOSE_DRAWER" });
          void scheduler.pollOverview({ interactive: true });
          return;
        }
        const jobId = ev.jobId;
        const selected = store.getState();
        if (selected.jobsById.has(jobId)) {
          handleOpenJob(jobId);
          return;
        }
        const selectionEpoch = selected.selectionEpoch;
        store.dispatch({ type: "CLOSE_DRAWER" });
        void scheduler.pollOverview({ interactive: true, focusJobId: jobId }).then(() => {
          const latest = store.getState();
          if (sequence !== focusSequence || latest.scopeEpoch !== hostScopeEpoch ||
            latest.selectionEpoch !== selectionEpoch || !latest.jobsById.has(jobId)) return;
          handleOpenJob(jobId);
        });
      } else if (ev.type === "focus_home") {
        const current = store.getState();
        const scope = current.navigation.scope;
        if (scope.kind !== "recent" || scope.groupId !== null) {
          store.dispatch({ type: "SET_SCOPE", scope: { kind: "recent", groupId: null, projectKey: scope.projectKey } });
        }
        hostScopeEpoch = store.getState().scopeEpoch;
        store.dispatch({ type: "CLOSE_DRAWER" });
        void scheduler.pollOverview({ interactive: true });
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

    // Normal polling pauses in the background. Only users with notification
    // permission get a low-frequency, scope-filtered overview refresh.
    let reminderTimer: ReturnType<typeof setInterval> | undefined;
    const onVis = () => {
      scheduler.setHidden(document.hidden);
      clearInterval(reminderTimer);
      if (document.hidden && typeof Notification !== "undefined" && Notification.permission === "granted") {
        reminderTimer = setInterval(() => {
          if (Notification.permission !== "granted") clearInterval(reminderTimer);
          else if (document.hidden) void scheduler.pollOverview();
        }, 30000);
      }
    };
    onVis();
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === "Escape" && store.getState().navigation.drawerOpen) {
        store.dispatch({ type: "CLOSE_DRAWER" });
        hostBridge.syncRoute?.({ jobId: null, groupId: store.getState().navigation.scope.groupId });
      }
    };
    document.addEventListener("visibilitychange", onVis);
    window.addEventListener("keydown", onKey);
    return () => {
      focusSequence++;
      unsub();
      clearInterval(reminderTimer);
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

  const announced = useRef(new Set<string>());
  useEffect(() => {
    const fresh = state.workflowNotices.filter((n) => !n.quiet && !announced.current.has(n.runId));
    if (!fresh.length) return;
    for (const n of fresh) announced.current.add(n.runId);
    const message = fresh.length > 1 ? fresh.length + " 条工作流更新，请查看概览" :
      fresh[0].headline + " · " + fresh[0].runId.slice(0, 11) + " · 查看概览";
    showToast(message);
    const local = fresh.filter(n => !n.native || n.native === "unsupported" || n.native === "failed");
    if (local.length && document.hidden && typeof Notification !== "undefined" && Notification.permission === "granted") {
      try { new Notification("Agent Bridge", { body: message, tag: local[0].runId }); }
      catch { /* Some webviews expose the API but disallow desktop notifications. */ }
    }
  }, [state.workflowNotices]);

  const handleOpenJob = (jobId: string, tab: DetailTab = "timeline") => {
    store.dispatch({ type: "OPEN_DRAWER", jobId, drawerTab: tab });
    const latest = store.getState();
    const job = latest.jobsById.get(jobId);
    const groupId = latest.navigation.scope.groupId || job?.groupId || null;
    hostBridge.syncRoute?.({ jobId, groupId });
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
    scheduler.onTabChanged(tab);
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
    const nav = store.getState().navigation;
    hostBridge.syncRoute?.({
      jobId: nav.drawerOpen ? nav.selectedJobId : null,
      groupId: scope.kind === "group" ? scope.groupId : null,
    });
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
    scheduler.onTabChanged("board");
    store.dispatch({ type: "FOCUS_BOARD_ITEM", id: itemId });
    void scheduler.pollBoard({ mode: "replace" });
    void scheduler.fetchBoardDetail(itemId);
  };

  const handleReplayBoardItem = async (itemId: string) => {
    const reqEpoch = store.getState().scopeEpoch;
    store.dispatch({ type: "SET_TAB", tab: "graph" });
    scheduler.onTabChanged("graph");
    await scheduler.fetchGraphTimeline({ forceLive: true });
    if (store.getState().scopeEpoch !== reqEpoch) return;
    const payload = store.getState().graph.payload;
    const idx = findEventIndexForBoardItem(payload, itemId);
    if (idx !== null && payload) {
      store.dispatch({
        type: "SET_REPLAY_STATE",
        scopeEpoch: reqEpoch,
        patch: { replayMode: "paused", position: idx, frozenTotal: payload.events.length },
      });
    }
  };

  const handleReplayJob = async (jobId: string) => {
    const reqEpoch = store.getState().scopeEpoch;
    const job = store.getState().jobsById.get(jobId) || null;
    store.dispatch({ type: "SET_TAB", tab: "graph" });
    scheduler.onTabChanged("graph");
    await scheduler.fetchGraphTimeline({
      jobId,
      ...(job?.rootJobId ? { rootJobId: job.rootJobId } : {}),
      forceLive: true,
    });
    if (store.getState().scopeEpoch !== reqEpoch) return;
    const payload = store.getState().graph.payload;
    const idx = findEventIndexForJob(payload, jobId);
    if (idx !== null && payload) {
      store.dispatch({
        type: "SET_REPLAY_STATE",
        scopeEpoch: reqEpoch,
        patch: { replayMode: "paused", position: idx, frozenTotal: payload.events.length },
      });
    } else {
      showToast("未在当前时间线窗口内定位到该任务事件");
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
    const reqEpoch = store.getState().scopeEpoch;
    const activeProjectKey = store.getState().navigation.scope.projectKey || null;
    store.dispatch({ type: "SET_BUSY", busy: true });
    try {
      const res = await transport.request("boardPost", {
        title: input.title,
        content: input.content,
        to: input.to,
        kind: input.kind,
        ...(activeProjectKey ? { workspace: activeProjectKey } : {}),
        ...(input.jobId ? { job_id: input.jobId } : {}),
        request_key: input.requestKey,
      });
      showToast(res.deduplicated ? `已复用幂等发帖：${res.item.id}` : `已发布事项：${res.item.id}`);
      if (store.getState().scopeEpoch === reqEpoch) {
        await scheduler.pollBoard({ mode: "replace" });
      }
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
    // P0-R03: Capture scopeEpoch BEFORE await so switching project while updating NEVER pollutes the new scope!
    const reqEpoch = store.getState().scopeEpoch;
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
      if (store.getState().scopeEpoch === reqEpoch) {
        await scheduler.fetchBoardDetail(input.id);
        if (store.getState().scopeEpoch === reqEpoch) {
          await scheduler.pollBoard({ mode: "delta" });
        }
      }
      return true;
    } catch (err) {
      if (err instanceof TransportError && err.code === "REVISION_CONFLICT") {
        showToast("事项版本已变化（已保留本地草稿并刷新最新内容，请确认后重试）");
        if (store.getState().scopeEpoch === reqEpoch) {
          await scheduler.fetchBoardDetail(input.id);
        }
      } else {
        showToast(`更新失败：${err instanceof TransportError ? err.message : String(err)}`);
      }
      return false;
    } finally {
      store.dispatch({ type: "SET_BUSY", busy: false });
    }
  };

  const handleCancelJob = async (jobId: string) => {
    if (caps.observeOnly || store.getState().busyAction) return;
    const reqEpoch = store.getState().scopeEpoch;
    store.dispatch({ type: "SET_BUSY", busy: true });
    try {
      const res = await transport.request("cancelJob", { job_id: jobId });
      showToast(`取消结果：${statusLabel(res?.status || "cancelled")}`);
      if (store.getState().scopeEpoch === reqEpoch) {
        await scheduler.pollOverview();
        if (store.getState().scopeEpoch === reqEpoch) {
          await scheduler.fetchJobDetail(jobId, "summary");
        }
      }
    } catch (err) {
      showToast(`取消失败：${err instanceof TransportError ? err.message : String(err)}`);
    } finally {
      store.dispatch({ type: "SET_BUSY", busy: false });
    }
  };

  const handleResumeJob = async (
    jobId: string,
    prompt: string,
    timeoutSec: number,
    requestKey?: string
  ): Promise<boolean> => {
    if (store.getState().busyAction) return false;
    // P0-R03: Capture scopeEpoch BEFORE await so switching project while resuming NEVER opens old project's drawer!
    const reqEpoch = store.getState().scopeEpoch;
    store.dispatch({ type: "SET_BUSY", busy: true });
    try {
      const res = await transport.request("resumeJob", {
        job_id: jobId,
        prompt: prompt || undefined,
        timeout_sec: Math.max(5, Math.min(1800, Math.floor(timeoutSec || 600))),
        ...(requestKey ? { request_key: requestKey } : {}),
      });
      if (res?.jobId) {
        showToast(`已提交续聊任务：${res.jobId}`);
        if (store.getState().scopeEpoch === reqEpoch) {
          handleOpenJob(res.jobId, "timeline");
        }
      } else {
        showToast("已提交续聊任务");
      }
      if (store.getState().scopeEpoch === reqEpoch) {
        await scheduler.pollOverview();
      }
      return true;
    } catch (err) {
      showToast(`续聊失败：${err instanceof TransportError ? err.message : String(err)}`);
      return false;
    } finally {
      store.dispatch({ type: "SET_BUSY", busy: false });
    }
  };

  const handleOpenFile = async (absPath: string) => {
    if (!hostBridge.openFile || caps.openFileSupport === "unsupported") {
      showToast("当前宿主不支持直接打开文件预览");
      return;
    }
    const rawRes = await hostBridge.openFile(absPath);
    const res = typeof rawRes === "boolean" ? { ok: rawRes, unsupported: false } : rawRes;
    if (res.ok) return;
    if (res.unsupported) {
      setCaps((prev) => ({ ...prev, canOpenFile: false, openFileSupport: "unsupported" }));
      showToast("当前宿主不支持直接打开文件预览");
    } else {
      showToast("当前视图无法打开该文件预览（可手动复制路径）");
    }
  };

  const handleAttachToChat = async (text: string, job: MonitorJob): Promise<boolean> => {
    if (hostBridge.attachContext && caps.canAttachContext) {
      const ok = await hostBridge.attachContext(text, `Bridge: ${job.target} (${job.status})`, job.jobId);
      showToast(ok ? "已附加到对话上下文" : "附加失败，请重试或复制内容");
      return ok;
    }
    showToast("当前宿主不支持附加受控上下文");
    return false;
  };

  const handleSendToChat = async (text: string): Promise<boolean> => {
    if (hostBridge.sendMessage && caps.canSendMessage) {
      const ok = await hostBridge.sendMessage(text);
      showToast(ok ? "已作为消息发送到当前对话" : "发送失败，请重试或复制内容");
      return ok;
    }
    showToast("当前宿主不支持直接发送消息");
    return false;
  };

  const handleInterveneJob = async (req: JobInterveneRequest): Promise<JobInterveneResult | null> => {
    if (store.getState().busyAction || caps.observeOnly) return null;
    // P1-11: Capture scopeEpoch BEFORE await so switching project while intervening NEVER opens stale job in new project!
    const reqEpoch = store.getState().scopeEpoch;
    store.dispatch({ type: "SET_BUSY", busy: true });
    try {
      const res = await transport.request("jobIntervene", req);
      if (res.action === "handoff") {
        showToast(
          res.jobId
            ? `已发布交接 ${res.boardItem?.id || ""} 并派发跟进 ${res.jobId}`
            : `已发布结构化交接 ${res.boardItem?.id || ""}`
        );
      } else if (res.action === "redirect") {
        showToast(
          res.mode === "cancel_then_relaunch"
            ? `已停止原任务并以新会话重派：${res.jobId}`
            : `已停止原任务并纠偏续聊：${res.jobId}`
        );
      } else if (res.action === "retry") {
        showToast(`${res.deduplicated ? "已复用原任务" : "已换模型重试"}：${res.jobId} (${res.target || ""})`);
      } else {
        showToast(`操作完成：${res.jobId || res.sourceJobId}`);
      }
      if (store.getState().scopeEpoch === reqEpoch) {
        await scheduler.pollOverview({ interactive: true });
        if (store.getState().scopeEpoch === reqEpoch && res.jobId) {
          handleOpenJob(res.jobId, "timeline");
        }
      }
      return res;
    } catch (err) {
      showToast(`干预失败：${err instanceof TransportError ? err.message : String(err)}`);
      return null;
    } finally {
      store.dispatch({ type: "SET_BUSY", busy: false });
    }
  };

  // P1-11: In global view (no explicit projectKey selected), NEVER guess state.projects[0] as write cwd!
  const activeProject = state.navigation.scope.projectKey
    ? state.projects.find((p) => p.key === state.navigation.scope.projectKey) || null
    : null;
  const defaultCwd = activeProject?.path || "";
  const defaultGroupId = state.navigation.scope.kind === "group" ? state.navigation.scope.groupId || "" : "";

  return (
    <div class={`app-shell ${state.navigation.drawerOpen ? "drawer-open" : ""}`}>
      {conversation ? (
        <ConversationView
          state={state}
          scheduler={scheduler}
          observeOnly={Boolean(caps.observeOnly)}
          onOpenJob={handleOpenJob}
          onBack={() => {
            const id = state.navigation.selectedJobId;
            const groupId = id ? state.jobsById.get(id)?.groupId : null;
            if (groupId && state.navigation.scope.kind === "recent") {
              handleSelectScope({ kind: "group", groupId, projectKey: state.navigation.scope.projectKey });
            } else {
              store.dispatch({ type: "CLOSE_DRAWER" });
              hostBridge.syncRoute?.({ jobId: null, groupId: state.navigation.scope.groupId });
            }
          }}
          onAllTasks={state.navigation.scope.kind === "group" ? () => {
            handleSelectScope({ kind: "recent", groupId: null, projectKey: state.navigation.scope.projectKey });
          } : undefined}
          fullscreen={Boolean(caps.fullscreen)}
          onToggleFullscreen={caps.canExpand && hostBridge.setFullscreen ? async () => {
            if (!await hostBridge.setFullscreen?.(!caps.fullscreen)) showToast("当前宿主无法切换显示模式");
          } : undefined}
          onLoadMore={() => {
            if (state.page.nextCursor) void scheduler.pollOverview({ append: true, cursor: state.page.nextCursor });
          }}
          onOpenWorkbench={() => {
            setConversation(false);
            store.dispatch({ type: "CLOSE_DRAWER" });
          }}
          onDispatch={() => {
            setStudioTab("dispatch");
            setStudioOpen(true);
          }}
        />
      ) : null}
      {!conversation && <TopBar
        onConversation={() => {
          scheduler.onTabChanged("overview");
          setConversation(true);
          const nav = store.getState().navigation;
          if (nav.drawerOpen && nav.selectedJobId) handleOpenJob(nav.selectedJobId);
        }}
        state={state}
        observeOnly={Boolean(caps.observeOnly)}
        pinnedProject={Boolean(caps.pinnedProject)}
        onSelectTab={handleSelectTab}
        onSelectScope={handleSelectScope}
        onOpenGroupDropdown={() => void scheduler.fetchGroupDirectory()}
        onOpenQuickDispatch={() => {
          if (caps.observeOnly) {
            showToast("独立 Web Monitor 当前为只读观察版，请使用 MCP Monitor 或 CLI 发起任务");
            return;
          }
          setStudioTab("dispatch");
          setStudioOpen(true);
        }}
        onOpenModelsStudio={() => {
          setStudioTab("models");
          setStudioOpen(true);
        }}
        onToggleResources={() => {
          const nextOpen = !state.resourcesOpen;
          store.dispatch({ type: "SET_RESOURCES_OPEN", open: nextOpen });
          if (nextOpen) void scheduler.fetchDetailedResources(false);
        }}
        onRefresh={handleRefresh}
        onCycleTheme={(theme: ThemePreference) => store.dispatch({ type: "SET_PREFERENCES", patch: { theme } })}
        onCycleFontScale={(fontScale: FontScale) => store.dispatch({ type: "SET_PREFERENCES", patch: { fontScale } })}
      />}

      {!conversation && <div class="workspace-grid">
        <main class="main-pane">
          {state.navigation.tab === "overview" ? (
            <OverviewView
              state={state}
              effectiveTheme={effectiveTheme}
              observeOnly={Boolean(caps.observeOnly)}
              onOpenJob={handleOpenJob}
              onFocusGroup={(groupId) =>
                handleSelectScope({ kind: "group", groupId, projectKey: state.navigation.scope.projectKey || null })
              }
              onToggleChain={(rootJobId) => store.dispatch({ type: "TOGGLE_CHAIN", rootJobId })}
              onGoDelivery={() => handleSelectTab("delivery")}
              onGoBoard={(itemId) => {
                if (itemId) handleJumpBoardItem(itemId);
                else handleSelectTab("board");
              }}
              onLoadMore={() => {
                if (state.page.nextCursor) void scheduler.pollOverview({ append: true, cursor: state.page.nextCursor });
              }}
              onRetryCancel={(jobId) => void handleCancelJob(jobId)}
              onRefreshResources={(forceDisk) => void scheduler.fetchDetailedResources(forceDisk)}
              onCloseResources={() => store.dispatch({ type: "SET_RESOURCES_OPEN", open: false })}
              onOpenQuickDispatch={() => {
                if (caps.observeOnly) return;
                setStudioTab("dispatch");
                setStudioOpen(true);
              }}
              onShowConfigHelp={() =>
                showToast("配置异常（Fail-Closed）：请在终端运行 `agent-bridge doctor` 检查并修复 bridge.config.json")
              }
            />
          ) : null}

          {state.navigation.tab === "members" ? (
            <MembersView
              state={state}
              effectiveTheme={effectiveTheme}
              observeOnly={Boolean(caps.observeOnly)}
              onOpenJob={handleOpenJob}
              onCancelJob={(jobId) => void handleCancelJob(jobId)}
            />
          ) : null}

          {state.navigation.tab === "board" ? (
            <BoardView
              key={state.scopeEpoch}
              state={state}
              effectiveTheme={effectiveTheme}
              observeOnly={Boolean(caps.observeOnly)}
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
              onUpdateReplay={(patch) =>
                store.dispatch({ type: "SET_REPLAY_STATE", scopeEpoch: store.getState().scopeEpoch, patch })
              }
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
              observeOnly={Boolean(caps.observeOnly)}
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
          observeOnly={Boolean(caps.observeOnly)}
          canAttachContext={caps.canAttachContext}
          canSendMessage={caps.canSendMessage}
          onClose={() => {
            store.dispatch({ type: "CLOSE_DRAWER" });
            hostBridge.syncRoute?.({ jobId: null, groupId: store.getState().navigation.scope.groupId });
          }}
          onSelectTab={handleSelectDrawerTab}
          onRefreshPart={(jobId, part, force) => scheduler.fetchJobDetail(jobId, part, { force })}
          onLoadMoreOutput={(jobId, nextOffset) =>
            void scheduler.fetchJobDetail(jobId, "output", { offset: nextOffset, appendOutput: true })
          }
          onCancelJob={(jobId) => void handleCancelJob(jobId)}
          onResumeJob={handleResumeJob}
          onInterveneJob={caps.observeOnly ? undefined : handleInterveneJob}
          onOpenFile={(p) => void handleOpenFile(p)}
          onAttachToChat={handleAttachToChat}
          onSendToChat={(text) => handleSendToChat(text)}
          onReplayJob={(jobId) => void handleReplayJob(jobId)}
          onJumpBoardItem={handleJumpBoardItem}
          onShowToast={showToast}
        />
      </div>}

      <QuickDispatchModal
        open={studioOpen}
        initialTab={studioTab}
        observeOnly={Boolean(caps.observeOnly)}
        scopeEpoch={state.scopeEpoch}
        defaultCwd={defaultCwd}
        defaultGroupId={defaultGroupId}
        transport={transport}
        onClose={() => setStudioOpen(false)}
        onDispatched={(jobId, originScopeEpoch) => {
          if (store.getState().scopeEpoch !== originScopeEpoch) return;
          void scheduler.pollOverview({ interactive: true }).then(() => {
            if (store.getState().scopeEpoch === originScopeEpoch) {
              handleOpenJob(jobId, "timeline");
            }
          });
        }}
        onShowToast={showToast}
      />

      {state.toast ? (
        <div class="toast" role="status" aria-live="polite">
          {state.toast}
        </div>
      ) : null}
    </div>
  );
}
