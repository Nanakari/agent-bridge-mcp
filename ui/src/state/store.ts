import type {
  BoardKind,
  BoardListItem,
  BoardReadResult,
  BoardStatus,
} from "../contracts/board.ts";
import type {
  DeliveryStatusFilter,
  DeliveryWorktreeItem,
  WorktreeListCounts,
} from "../contracts/delivery.ts";
import {
  TERMINAL_STATUSES,
  type AttentionItem,
  type BudgetUsage,
  type ChainStats,
  type DeliverySummary,
  type DetailTab,
  type GroupListResult,
  type GroupStats,
  type JobEventItem,
  type JobResultPayload,
  type MainTab,
  type MemberSummary,
  type MonitorJob,
  type MonitorPolicy,
  type MonitorScope,
  type OverviewSnapshot,
  type UserPreferences,
  type WorktreeDiffPayload,
} from "../contracts/monitor.ts";
import type {
  GraphEdgeFilter,
  GraphTimelinePayload,
  GraphViewMode,
  ReplayMode,
} from "../contracts/replay.ts";

export const MAX_CACHED_JOBS = 20;
export const MAX_CACHED_DIFFS = 5;
export const MAX_CACHED_BOARD_DETAILS = 30;
export const MAX_EVENTS_PER_JOB = 1000;
const PREFS_KEY = "agent-bridge-monitor-prefs-v2";

export interface BoardFilters {
  query: string;
  from: string;
  to: string;
  status: BoardStatus | "";
  kind: BoardKind | "";
  includeArchived: boolean;
}

export interface BoardState {
  items: BoardListItem[];
  detailsById: Map<string, BoardReadResult>;
  watermark: number;
  nextCursor: string | null;
  hasMore: boolean;
  totalMatched: number;
  filters: BoardFilters;
  follow: boolean;
  unreadCount: number;
  expandedIds: Set<string>;
  focusedItemId: string | null;
  error: string | null;
}

export interface GraphReplayState {
  payload: GraphTimelinePayload | null;
  viewMode: GraphViewMode;
  edgeFilter: GraphEdgeFilter;
  replayMode: ReplayMode;
  position: number;
  speed: number;
  frozenTotal: number | null;
  pendingNewCount: number;
  error: string | null;
}

export interface EventPageState {
  events: JobEventItem[];
  nextSeq: number;
  nextByteOffset: number;
  hasMore: boolean;
  eventsExpired: boolean;
  overflowed: boolean;
  droppedEventCount: number;
  error: string | null;
}

export interface ResultPageState {
  payload: JobResultPayload | null;
  error: string | null;
}

export interface DiffCacheEntry {
  payload: WorktreeDiffPayload | null;
  fetchedAt: number;
  error: string | null;
}

export interface JobSummaryDetail {
  job: MonitorJob;
  chain: ChainStats;
  budgetUsage: BudgetUsage | null;
  fetchedAt: number;
}

export interface ConnectionState {
  connected: boolean;
  syncStatus: "live" | "delayed" | "paused" | "error";
  lastSyncAt: number | null;
  errorCount: number;
  lastError: string | null;
}

export interface DeliveryState {
  items: DeliveryWorktreeItem[];
  counts: WorktreeListCounts;
  statusFilter: DeliveryStatusFilter;
  nextCursor: string | null;
  hasMore: boolean;
  error: string | null;
}

export interface MonitorState {
  server: { name: string; version: string };
  scopeEpoch: number;
  selectionEpoch: number;
  boardFilterEpoch: number;
  deliveryFilterEpoch: number;
  navigation: {
    tab: MainTab;
    scope: MonitorScope;
    selectedJobId: string | null;
    drawerTab: DetailTab;
    drawerOpen: boolean;
  };
  jobOrder: string[];
  jobsById: Map<string, MonitorJob>;
  groupsById: Map<string, GroupStats>;
  chainsByRootId: Map<string, ChainStats>;
  page: { nextCursor: string | null; hasMore: boolean };
  groupDirectory: GroupListResult | null;
  members: MemberSummary[];
  attention: AttentionItem[];
  deliverySummary: DeliverySummary;
  policy: MonitorPolicy;
  capabilities: { board: boolean; replay: boolean; delivery: boolean };
  summaryDetailByJob: Map<string, JobSummaryDetail>;
  eventsByJob: Map<string, EventPageState>;
  resultsByJob: Map<string, ResultPageState>;
  diffsByJob: Map<string, DiffCacheEntry>;
  expandedChains: Set<string>;
  board: BoardState;
  graph: GraphReplayState;
  delivery: DeliveryState;
  connection: ConnectionState;
  preferences: UserPreferences;
  toast: string | null;
  busyAction: boolean;
}

export function loadPreferences(): UserPreferences {
  const defaults: UserPreferences = {
    theme: "auto",
    fontScale: "normal",
    reduceMotion: false,
  };
  try {
    const raw = globalThis.localStorage?.getItem(PREFS_KEY);
    if (!raw) return defaults;
    const parsed = JSON.parse(raw) as Partial<UserPreferences>;
    return {
      theme: parsed.theme === "light" || parsed.theme === "dark" || parsed.theme === "auto" ? parsed.theme : "auto",
      fontScale:
        parsed.fontScale === "compact" || parsed.fontScale === "normal" || parsed.fontScale === "large"
          ? parsed.fontScale
          : "normal",
      reduceMotion: Boolean(parsed.reduceMotion),
    };
  } catch {
    return defaults;
  }
}

export function savePreferences(prefs: UserPreferences): void {
  try {
    globalThis.localStorage?.setItem(PREFS_KEY, JSON.stringify(prefs));
  } catch {}
}

export function lruSet<K, V>(map: Map<K, V>, key: K, val: V, max: number): Map<K, V> {
  const next = new Map(map);
  if (next.has(key)) next.delete(key);
  next.set(key, val);
  while (next.size > max) {
    const oldest = next.keys().next().value;
    if (oldest !== undefined) next.delete(oldest);
  }
  return next;
}

export function mergeJobNonRegressing(prev: MonitorJob | undefined, incoming: MonitorJob): MonitorJob {
  if (!prev) return incoming;
  // Terminal status MUST NEVER regress back to an active status from a stale response
  if (TERMINAL_STATUSES.has(prev.status) && !TERMINAL_STATUSES.has(incoming.status)) {
    return prev;
  }
  // Keep richer detail fields if incoming omits them
  return {
    ...prev,
    ...incoming,
    displayTitle: incoming.displayTitle || prev.displayTitle,
    agentId: incoming.agentId || prev.agentId,
    agentDisplayName: incoming.agentDisplayName || prev.agentDisplayName,
  };
}

export function createInitialState(prefs?: UserPreferences): MonitorState {
  return {
    server: { name: "agent-bridge", version: "1.12.0" },
    scopeEpoch: 0,
    selectionEpoch: 0,
    boardFilterEpoch: 0,
    deliveryFilterEpoch: 0,
    navigation: {
      tab: "overview",
      scope: { kind: "recent", groupId: null },
      selectedJobId: null,
      drawerTab: "timeline",
      drawerOpen: false,
    },
    jobOrder: [],
    jobsById: new Map(),
    groupsById: new Map(),
    chainsByRootId: new Map(),
    page: { nextCursor: null, hasMore: false },
    groupDirectory: null,
    members: [],
    attention: [],
    deliverySummary: { reviewPending: 0, active: 0, applied: 0, cleanupRequired: 0, cleaned: 0, total: 0 },
    policy: { applyApproval: "auto_after_verify", maxSandbox: "workspace-write", corruptConfig: false, invalidApplyApproval: false },
    capabilities: { board: false, replay: false, delivery: false },
    summaryDetailByJob: new Map(),
    eventsByJob: new Map(),
    resultsByJob: new Map(),
    diffsByJob: new Map(),
    expandedChains: new Set(),
    board: {
      items: [],
      detailsById: new Map(),
      watermark: 0,
      nextCursor: null,
      hasMore: false,
      totalMatched: 0,
      filters: { query: "", from: "", to: "", status: "", kind: "", includeArchived: false },
      follow: true,
      unreadCount: 0,
      expandedIds: new Set(),
      focusedItemId: null,
      error: null,
    },
    graph: {
      payload: null,
      viewMode: "people",
      edgeFilter: "all",
      replayMode: "live",
      position: 0,
      speed: 1,
      frozenTotal: null,
      pendingNewCount: 0,
      error: null,
    },
    delivery: {
      items: [],
      counts: { reviewPending: 0, active: 0, applied: 0, cleanupRequired: 0, cleaned: 0, total: 0 },
      statusFilter: "",
      nextCursor: null,
      hasMore: false,
      error: null,
    },
    connection: {
      connected: false,
      syncStatus: "paused",
      lastSyncAt: null,
      errorCount: 0,
      lastError: null,
    },
    preferences: prefs || loadPreferences(),
    toast: null,
    busyAction: false,
  };
}

export type MonitorAction =
  | { type: "SET_TAB"; tab: MainTab }
  | { type: "SET_SCOPE"; scope: MonitorScope }
  | { type: "OPEN_DRAWER"; jobId: string; drawerTab?: DetailTab }
  | { type: "CLOSE_DRAWER" }
  | { type: "SET_DRAWER_TAB"; drawerTab: DetailTab }
  | { type: "TOGGLE_CHAIN"; rootJobId: string }
  | { type: "APPLY_OVERVIEW"; snapshot: OverviewSnapshot; scopeEpoch: number; append?: boolean; now?: number }
  | { type: "APPLY_GROUP_DIRECTORY"; directory: GroupListResult }
  | { type: "APPLY_JOB_SUMMARY"; jobId: string; job: MonitorJob; chain: ChainStats; budgetUsage: BudgetUsage | null; now?: number }
  | {
      type: "APPLY_JOB_EVENTS";
      jobId: string;
      selectionEpoch: number;
      events: JobEventItem[];
      nextSeq: number;
      nextByteOffset: number;
      hasMore: boolean;
      eventsExpired?: boolean;
      overflowed?: boolean;
      droppedEventCount?: number;
      error?: string | null;
    }
  | { type: "APPLY_JOB_RESULT"; jobId: string; selectionEpoch: number; payload: JobResultPayload | null; append?: boolean; error?: string | null }
  | { type: "APPLY_JOB_DIFF"; jobId: string; selectionEpoch: number; payload: WorktreeDiffPayload | null; error?: string | null; now?: number }
  | { type: "SET_CONNECTION"; patch: Partial<ConnectionState> }
  | { type: "SET_PREFERENCES"; patch: Partial<UserPreferences> }
  | { type: "SET_TOAST"; toast: string | null }
  | { type: "SET_BUSY"; busy: boolean }
  | {
      type: "APPLY_BOARD_LIST";
      items: BoardListItem[];
      removedIds?: string[];
      watermark: number;
      nextCursor: string | null;
      hasMore: boolean;
      totalMatched: number;
      mode: "replace" | "append" | "delta";
      scopeEpoch: number;
      filterEpoch?: number;
    }
  | { type: "APPLY_BOARD_DETAIL"; detail: BoardReadResult }
  | { type: "SET_BOARD_FILTERS"; patch: Partial<BoardFilters> }
  | { type: "SET_BOARD_FOLLOW"; follow: boolean }
  | { type: "TOGGLE_BOARD_EXPAND"; id: string }
  | { type: "FOCUS_BOARD_ITEM"; id: string | null }
  | { type: "SET_BOARD_ERROR"; error: string | null }
  | { type: "APPLY_GRAPH_TIMELINE"; payload: GraphTimelinePayload; scopeEpoch: number }
  | { type: "SET_GRAPH_MODE"; viewMode: GraphViewMode }
  | { type: "SET_GRAPH_EDGE_FILTER"; edgeFilter: GraphEdgeFilter }
  | { type: "SET_REPLAY_STATE"; patch: Partial<Pick<GraphReplayState, "replayMode" | "position" | "speed" | "frozenTotal" | "pendingNewCount">> }
  | { type: "SET_GRAPH_ERROR"; error: string | null }
  | {
      type: "APPLY_DELIVERY_LIST";
      items: DeliveryWorktreeItem[];
      counts: WorktreeListCounts;
      policy: MonitorPolicy;
      nextCursor: string | null;
      hasMore: boolean;
      append?: boolean;
      scopeEpoch: number;
      filterEpoch?: number;
    }
  | { type: "SET_DELIVERY_FILTER"; statusFilter: DeliveryStatusFilter }
  | { type: "SET_DELIVERY_ERROR"; error: string | null };

export function monitorReducer(state: MonitorState, action: MonitorAction): MonitorState {
  switch (action.type) {
    case "SET_TAB":
      return { ...state, navigation: { ...state.navigation, tab: action.tab } };

    case "SET_SCOPE":
      return {
        ...state,
        scopeEpoch: state.scopeEpoch + 1,
        boardFilterEpoch: state.boardFilterEpoch + 1,
        deliveryFilterEpoch: state.deliveryFilterEpoch + 1,
        navigation: { ...state.navigation, scope: action.scope },
        jobOrder: [],
        page: { nextCursor: null, hasMore: false },
        board: {
          ...state.board,
          items: [],
          watermark: 0,
          nextCursor: null,
          hasMore: false,
          unreadCount: 0,
          error: null,
        },
        graph: {
          ...state.graph,
          payload: null,
          replayMode: "live",
          position: 0,
          frozenTotal: null,
          pendingNewCount: 0,
          error: null,
        },
        delivery: {
          ...state.delivery,
          items: [],
          nextCursor: null,
          hasMore: false,
          error: null,
        },
      };

    case "OPEN_DRAWER": {
      const switched = state.navigation.selectedJobId !== action.jobId;
      return {
        ...state,
        selectionEpoch: switched ? state.selectionEpoch + 1 : state.selectionEpoch,
        navigation: {
          ...state.navigation,
          selectedJobId: action.jobId,
          drawerOpen: true,
          drawerTab: action.drawerTab || state.navigation.drawerTab,
        },
      };
    }

    case "CLOSE_DRAWER":
      return { ...state, navigation: { ...state.navigation, drawerOpen: false } };

    case "SET_DRAWER_TAB":
      return { ...state, navigation: { ...state.navigation, drawerTab: action.drawerTab } };

    case "TOGGLE_CHAIN": {
      const next = new Set(state.expandedChains);
      if (next.has(action.rootJobId)) next.delete(action.rootJobId);
      else next.add(action.rootJobId);
      return { ...state, expandedChains: next };
    }

    case "APPLY_OVERVIEW": {
      // Drop stale responses from a previous scopeEpoch!
      if (action.scopeEpoch !== state.scopeEpoch) return state;
      const snap = action.snapshot;
      const jobsById = new Map(state.jobsById);
      const incomingIds: string[] = [];
      for (const j of snap.jobs) {
        jobsById.set(j.jobId, mergeJobNonRegressing(jobsById.get(j.jobId), j));
        incomingIds.push(j.jobId);
      }
      let jobOrder: string[];
      let page = snap.page || { nextCursor: null, hasMore: false };
      if (action.append) {
        jobOrder = [...state.jobOrder, ...incomingIds.filter((id) => !state.jobOrder.includes(id))];
      } else {
        const incomingSet = new Set(incomingIds);
        const preservedTail =
          state.jobOrder.length > incomingIds.length
            ? state.jobOrder.filter((id) => !incomingSet.has(id) && jobsById.has(id))
            : [];
        jobOrder = preservedTail.length > 0 ? [...incomingIds, ...preservedTail] : incomingIds;
        if (preservedTail.length > 0) {
          page = state.page;
        }
      }

      const groupsById = new Map(action.append ? state.groupsById : undefined);
      for (const g of snap.groups || []) groupsById.set(g.groupId, g);

      const chainsByRootId = new Map(action.append ? state.chainsByRootId : undefined);
      for (const c of snap.chains || []) chainsByRootId.set(c.rootJobId, c);

      let nav = state.navigation;
      if (snap.selectedJobId && !nav.selectedJobId) {
        nav = { ...nav, selectedJobId: snap.selectedJobId, drawerOpen: true };
      }

      return {
        ...state,
        server: snap.server || state.server,
        navigation: nav,
        jobOrder,
        jobsById,
        groupsById,
        chainsByRootId,
        page,
        members: snap.members || [],
        attention: snap.attention || [],
        deliverySummary: snap.deliverySummary || state.deliverySummary,
        policy: snap.policy || state.policy,
        capabilities: snap.capabilities || state.capabilities,
        connection: {
          ...state.connection,
          connected: true,
          syncStatus: "live",
          lastSyncAt: action.now ?? Date.now(),
          errorCount: 0,
          lastError: null,
        },
      };
    }

    case "APPLY_GROUP_DIRECTORY":
      return { ...state, groupDirectory: action.directory };

    case "APPLY_JOB_SUMMARY": {
      const jobsById = new Map(state.jobsById);
      const merged = mergeJobNonRegressing(jobsById.get(action.jobId), action.job);
      jobsById.set(action.jobId, merged);
      const summaryDetailByJob = lruSet(
        state.summaryDetailByJob,
        action.jobId,
        { job: merged, chain: action.chain, budgetUsage: action.budgetUsage, fetchedAt: action.now ?? Date.now() },
        MAX_CACHED_JOBS
      );
      return { ...state, jobsById, summaryDetailByJob };
    }

    case "APPLY_JOB_EVENTS": {
      if (action.selectionEpoch !== state.selectionEpoch) {
        return state;
      }
      const prev = state.eventsByJob.get(action.jobId);
      const existing = prev ? [...prev.events] : [];
      const seenSeq = new Set(existing.map((e) => e.seq));
      for (const ev of action.events) {
        if (!seenSeq.has(ev.seq)) {
          seenSeq.add(ev.seq);
          existing.push(ev);
        }
      }
      existing.sort((a, b) => a.seq - b.seq);
      const trimmed = existing.length > MAX_EVENTS_PER_JOB ? existing.slice(existing.length - MAX_EVENTS_PER_JOB) : existing;
      const entry: EventPageState = {
        events: trimmed,
        nextSeq: Math.max(prev?.nextSeq || 0, action.nextSeq || 0),
        nextByteOffset: Math.max(prev?.nextByteOffset || 0, action.nextByteOffset || 0),
        hasMore: Boolean(action.hasMore),
        eventsExpired: Boolean(action.eventsExpired),
        overflowed: Boolean(action.overflowed),
        droppedEventCount: Number(action.droppedEventCount || 0),
        error: action.error ?? null,
      };
      return { ...state, eventsByJob: lruSet(state.eventsByJob, action.jobId, entry, MAX_CACHED_JOBS) };
    }

    case "APPLY_JOB_RESULT": {
      if (action.selectionEpoch !== state.selectionEpoch) {
        return state;
      }
      const prev = state.resultsByJob.get(action.jobId)?.payload;
      let mergedPayload = action.payload;
      if (action.append && prev && action.payload && typeof prev.content === "string" && typeof action.payload.content === "string") {
        // Idempotent offset merge: only append when offset equals current loaded length
        const reqOffset = Number(action.payload.offset || 0);
        if (reqOffset === prev.content.length) {
          mergedPayload = { ...action.payload, content: prev.content + action.payload.content };
        } else if (reqOffset < prev.content.length) {
          mergedPayload = prev;
        }
      }
      return {
        ...state,
        resultsByJob: lruSet(
          state.resultsByJob,
          action.jobId,
          { payload: mergedPayload, error: action.error ?? null },
          MAX_CACHED_JOBS
        ),
      };
    }

    case "APPLY_JOB_DIFF": {
      if (action.selectionEpoch !== state.selectionEpoch) {
        return state;
      }
      return {
        ...state,
        diffsByJob: lruSet(
          state.diffsByJob,
          action.jobId,
          { payload: action.payload, fetchedAt: action.now ?? Date.now(), error: action.error ?? null },
          MAX_CACHED_DIFFS
        ),
      };
    }

    case "SET_CONNECTION":
      return { ...state, connection: { ...state.connection, ...action.patch } };

    case "SET_PREFERENCES": {
      const next = { ...state.preferences, ...action.patch };
      savePreferences(next);
      return { ...state, preferences: next };
    }

    case "SET_TOAST":
      return { ...state, toast: action.toast };

    case "SET_BUSY":
      return { ...state, busyAction: action.busy };

    case "APPLY_BOARD_LIST": {
      if (action.scopeEpoch !== state.scopeEpoch) return state;
      if (action.filterEpoch !== undefined && action.filterEpoch !== state.boardFilterEpoch) return state;
      let items: BoardListItem[];
      let unreadCount = state.board.unreadCount;
      let detailsById = state.board.detailsById;
      let detailsDirty = false;
      const invalidateDetail = (id: string) => {
        if (!detailsById.has(id)) return;
        if (!detailsDirty) {
          detailsById = new Map(detailsById);
          detailsDirty = true;
        }
        detailsById.delete(id);
      };

      for (const inc of action.items) {
        const cached = detailsById.get(inc.id);
        if (cached && cached.item.revision !== inc.revision) {
          invalidateDetail(inc.id);
        }
      }
      for (const rid of action.removedIds || []) {
        invalidateDetail(rid);
      }

      if (action.mode === "replace") {
        items = action.items;
        unreadCount = 0;
      } else if (action.mode === "append") {
        const seen = new Set(state.board.items.map((x) => x.id));
        items = [...state.board.items, ...action.items.filter((x) => !seen.has(x.id))];
      } else {
        // delta merge by id, pruning removed/archived/filter-exited items, newest updated_at first
        const map = new Map(state.board.items.map((x) => [x.id, x]));
        for (const rid of action.removedIds || []) {
          map.delete(rid);
        }
        let newArrivals = 0;
        for (const inc of action.items) {
          const prev = map.get(inc.id);
          if (!prev || prev.revision !== inc.revision || prev.latestSeq !== inc.latestSeq) {
            newArrivals++;
          }
          map.set(inc.id, inc);
        }
        items = [...map.values()].sort((a, b) => {
          const tc = b.updatedAt.localeCompare(a.updatedAt);
          return tc !== 0 ? tc : b.id.localeCompare(a.id);
        });
        if (!state.board.follow && newArrivals > 0) {
          unreadCount += newArrivals;
        }
      }
      return {
        ...state,
        board: {
          ...state.board,
          items,
          detailsById,
          watermark: Math.max(state.board.watermark, action.watermark),
          nextCursor: action.mode === "delta" ? state.board.nextCursor : action.nextCursor,
          hasMore: action.mode === "delta" ? state.board.hasMore : action.hasMore,
          totalMatched: action.mode === "delta" ? items.length : action.totalMatched,
          unreadCount,
          error: null,
        },
      };
    }

    case "APPLY_BOARD_DETAIL": {
      const detailsById = lruSet(state.board.detailsById, action.detail.item.id, action.detail, MAX_CACHED_BOARD_DETAILS);
      return { ...state, board: { ...state.board, detailsById } };
    }

    case "SET_BOARD_FILTERS":
      return {
        ...state,
        boardFilterEpoch: state.boardFilterEpoch + 1,
        board: {
          ...state.board,
          items: [],
          watermark: 0,
          filters: { ...state.board.filters, ...action.patch },
          nextCursor: null,
          hasMore: false,
          error: null,
        },
      };

    case "SET_BOARD_FOLLOW":
      return {
        ...state,
        board: {
          ...state.board,
          follow: action.follow,
          unreadCount: action.follow ? 0 : state.board.unreadCount,
        },
      };

    case "TOGGLE_BOARD_EXPAND": {
      const next = new Set(state.board.expandedIds);
      if (next.has(action.id)) next.delete(action.id);
      else next.add(action.id);
      return { ...state, board: { ...state.board, expandedIds: next } };
    }

    case "FOCUS_BOARD_ITEM": {
      const next = new Set(state.board.expandedIds);
      if (action.id) next.add(action.id);
      return { ...state, board: { ...state.board, focusedItemId: action.id, expandedIds: next } };
    }

    case "SET_BOARD_ERROR":
      return { ...state, board: { ...state.board, error: action.error } };

    case "APPLY_GRAPH_TIMELINE": {
      if (action.scopeEpoch !== state.scopeEpoch) return state;
      const incomingLen = action.payload.events.length;
      if (state.graph.replayMode !== "live" && state.graph.payload) {
        // Freeze historical replay position; report new incoming events without disturbing scrubber!
        const frozen = state.graph.frozenTotal ?? state.graph.payload.events.length;
        const pending = Math.max(0, incomingLen - frozen);
        return {
          ...state,
          graph: {
            ...state.graph,
            frozenTotal: frozen,
            pendingNewCount: pending,
            error: null,
          },
        };
      }
      return {
        ...state,
        graph: {
          ...state.graph,
          payload: action.payload,
          position: incomingLen,
          frozenTotal: null,
          pendingNewCount: 0,
          error: null,
        },
      };
    }

    case "SET_GRAPH_MODE":
      return { ...state, graph: { ...state.graph, viewMode: action.viewMode } };

    case "SET_GRAPH_EDGE_FILTER":
      return { ...state, graph: { ...state.graph, edgeFilter: action.edgeFilter } };

    case "SET_REPLAY_STATE":
      return { ...state, graph: { ...state.graph, ...action.patch } };

    case "SET_GRAPH_ERROR":
      return { ...state, graph: { ...state.graph, error: action.error } };

    case "APPLY_DELIVERY_LIST": {
      if (action.scopeEpoch !== state.scopeEpoch) return state;
      if (action.filterEpoch !== undefined && action.filterEpoch !== state.deliveryFilterEpoch) return state;
      const items = action.append
        ? [
            ...state.delivery.items,
            ...action.items.filter((x) => !state.delivery.items.some((p) => p.path === x.path)),
          ]
        : action.items;
      return {
        ...state,
        policy: action.policy || state.policy,
        delivery: {
          ...state.delivery,
          items,
          counts: action.counts,
          nextCursor: action.nextCursor,
          hasMore: action.hasMore,
          error: null,
        },
      };
    }

    case "SET_DELIVERY_FILTER":
      return {
        ...state,
        deliveryFilterEpoch: state.deliveryFilterEpoch + 1,
        delivery: {
          ...state.delivery,
          items: [],
          statusFilter: action.statusFilter,
          nextCursor: null,
          hasMore: false,
          error: null,
        },
      };

    case "SET_DELIVERY_ERROR":
      return { ...state, delivery: { ...state.delivery, error: action.error } };

    default:
      return state;
  }
}

export class MonitorStore {
  private state: MonitorState;
  private listeners = new Set<() => void>();

  constructor(initial?: MonitorState) {
    this.state = initial || createInitialState();
  }

  getState(): MonitorState {
    return this.state;
  }

  dispatch(action: MonitorAction): void {
    const next = monitorReducer(this.state, action);
    if (next !== this.state) {
      this.state = next;
      for (const fn of this.listeners) {
        try {
          fn();
        } catch {}
      }
    }
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}
