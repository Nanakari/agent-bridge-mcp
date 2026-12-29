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
  ACTIVE_STATUSES,
  TERMINAL_STATUSES,
  type AttentionItem,
  type BudgetUsage,
  type ChainStats,
  type DeliverySummary,
  type DetailedResourceSnapshot,
  type DetailTab,
  type GlobalJobsSummary,
  type GroupListResult,
  type GroupStats,
  type JobEventItem,
  type JobResultPayload,
  type JobsStatusCounts,
  type LightweightResourceSummary,
  type MainTab,
  type MemberSummary,
  type MonitorJob,
  type MonitorPolicy,
  type MonitorScope,
  type OverviewSnapshot,
  type ProjectRecoverySnapshot,
  type ProjectSummaryItem,
  type ScopeJobsSummary,
  type UnifiedActionItem,
  type UserPreferences,
  type WorktreeDiffPayload,
} from "../contracts/monitor.ts";
import type {
  GraphEdgeFilter,
  GraphTimelinePayload,
  GraphViewMode,
  ReplayMode,
} from "../contracts/replay.ts";
import { sanitizeSensitiveText } from "../transport/sanitize.ts";

export const MAX_CACHED_JOBS = 20;
export const MAX_CACHED_JOBS_INDEX = 250;
export const MAX_CACHED_BOARD_ITEMS = 500;
export const MAX_CACHED_DIFFS = 5;
export const MAX_CACHED_BOARD_DETAILS = 30;
export const MAX_EVENTS_PER_JOB = 1000;
export const MAX_GRAPH_LIVE_EVENTS = 500;
const PREFS_KEY = "agent-bridge-monitor-prefs-v2";

function computeActiveCount(counts: JobsStatusCounts | undefined): number {
  if (!counts) return 0;
  return (
    Number(counts.queued || 0) +
    Number(counts.running || 0) +
    Number(counts.cancelling || 0) +
    Number(counts.cancel_failed || 0)
  );
}

function normalizeGlobalSummary(raw: unknown, fallback: GlobalJobsSummary): GlobalJobsSummary {
  if (!raw || typeof raw !== "object") return fallback;
  const obj = raw as Record<string, unknown>;
  if (!obj.counts || typeof obj.counts !== "object") return fallback;
  const counts = obj.counts as JobsStatusCounts;
  const activeCount =
    typeof obj.activeCount === "number" ? obj.activeCount : computeActiveCount(counts);
  const total = typeof obj.total === "number" ? obj.total : fallback.total;
  return {
    storage: typeof obj.storage === "string" ? obj.storage : fallback.storage,
    maxConcurrent: typeof obj.maxConcurrent === "number" ? obj.maxConcurrent : fallback.maxConcurrent,
    total,
    activeCount,
    counts,
  };
}

function normalizeScopeSummary(
  raw: unknown,
  fallbackJobs: MonitorJob[]
): ScopeJobsSummary {
  if (raw && typeof raw === "object") {
    const obj = raw as Record<string, unknown>;
    if (obj.counts && typeof obj.counts === "object") {
      const counts = obj.counts as JobsStatusCounts;
      return {
        total: typeof obj.total === "number" ? obj.total : fallbackJobs.length,
        activeCount:
          typeof obj.activeCount === "number" ? obj.activeCount : computeActiveCount(counts),
        counts,
      };
    }
  }
  const counts: JobsStatusCounts = {};
  let activeCount = 0;
  for (const j of fallbackJobs) {
    counts[j.status] = Number(counts[j.status] || 0) + 1;
    if (ACTIVE_STATUSES.has(j.status)) activeCount++;
  }
  return { total: fallbackJobs.length, activeCount, counts };
}

function sanitizeStoreError(msg: string | null | undefined): string | null {
  if (msg == null) return null;
  return sanitizeSensitiveText(msg);
}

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
  scopeSignature: string | null;
  listMutationEpoch: number;
  removedWatermarks: Map<string, number>;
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
  frozenTotalEvents: number | null;
  pendingNewCount: number;
  lastAppliedRequestSeq: number;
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
  loadedPages: number;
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
  hasReceivedOverview: boolean;
  navigation: {
    tab: MainTab;
    scope: MonitorScope;
    selectedJobId: string | null;
    drawerTab: DetailTab;
    drawerOpen: boolean;
  };
  activeJobIds: string[];
  jobOrder: string[];
  jobsById: Map<string, MonitorJob>;
  groupsById: Map<string, GroupStats>;
  chainsByRootId: Map<string, ChainStats>;
  page: { nextCursor: string | null; hasMore: boolean; historyCapReached?: boolean };
  groupDirectory: GroupListResult | null;
  members: MemberSummary[];
  attention: AttentionItem[];
  workflowNotices: NonNullable<OverviewSnapshot["workflowNotices"]>;
  actionQueue: UnifiedActionItem[];
  deliverySummary: DeliverySummary;
  globalSummary: GlobalJobsSummary;
  scopeSummary: ScopeJobsSummary;
  resources: LightweightResourceSummary | null;
  detailedResources: DetailedResourceSnapshot | null;
  resourcesOpen: boolean;
  resourcesLoading: boolean;
  projects: ProjectSummaryItem[];
  recovery: ProjectRecoverySnapshot | null;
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
  // P1-N09: Reject stale metadata with lower revision from overwriting newer state
  if (
    typeof prev.revision === "number" &&
    typeof incoming.revision === "number" &&
    incoming.revision < prev.revision
  ) {
    return prev;
  }
  // Keep richer detail fields if incoming omits them, while ALWAYS clearing stale diagnostics when incoming sets null (P1-A14)
  return {
    ...prev,
    ...incoming,
    diagnostic: "diagnostic" in incoming ? incoming.diagnostic : prev.diagnostic,
    executionProfile: incoming.executionProfile || prev.executionProfile,
    displayTitle: incoming.displayTitle || prev.displayTitle,
    agentId: incoming.agentId || prev.agentId,
    agentDisplayName: incoming.agentDisplayName || prev.agentDisplayName,
  };
}

export function createInitialState(prefs?: UserPreferences): MonitorState {
  return {
    server: { name: "agent-bridge", version: "1.19.0" },
    scopeEpoch: 0,
    selectionEpoch: 0,
    boardFilterEpoch: 0,
    deliveryFilterEpoch: 0,
    hasReceivedOverview: false,
    navigation: {
      tab: "overview",
      scope: { kind: "recent", groupId: null },
      selectedJobId: null,
      drawerTab: "timeline",
      drawerOpen: false,
    },
    activeJobIds: [],
    jobOrder: [],
    jobsById: new Map(),
    groupsById: new Map(),
    chainsByRootId: new Map(),
    page: { nextCursor: null, hasMore: false },
    groupDirectory: null,
    members: [],
    attention: [],
    workflowNotices: [],
    actionQueue: [],
    deliverySummary: { reviewPending: 0, active: 0, applied: 0, cleanupRequired: 0, cleaned: 0, total: 0 },
    globalSummary: { storage: "sqlite-wal", maxConcurrent: 8, total: 0, activeCount: 0, counts: {} },
    scopeSummary: { total: 0, activeCount: 0, counts: {} },
    resources: null,
    detailedResources: null,
    resourcesOpen: false,
    resourcesLoading: false,
    projects: [],
    recovery: null,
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
      scopeSignature: null,
      listMutationEpoch: 0,
      removedWatermarks: new Map(),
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
      frozenTotalEvents: null,
      pendingNewCount: 0,
      lastAppliedRequestSeq: 0,
      error: null,
    },
    delivery: {
      items: [],
      counts: { reviewPending: 0, active: 0, applied: 0, cleanupRequired: 0, cleaned: 0, total: 0 },
      statusFilter: "",
      loadedPages: 1,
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
  | { type: "APPLY_HOST_SNAPSHOT"; snapshot: OverviewSnapshot; now?: number }
  | { type: "APPLY_GROUP_DIRECTORY"; directory: GroupListResult }
  | {
      type: "APPLY_JOB_SUMMARY";
      jobId: string;
      selectionEpoch?: number;
      job: MonitorJob;
      chain: ChainStats;
      budgetUsage: BudgetUsage | null;
      now?: number;
    }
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
      scopeSignature?: string | null;
      nextCursor: string | null;
      hasMore: boolean;
      totalMatched: number;
      mode: "replace" | "append" | "delta";
      scopeEpoch: number;
      filterEpoch?: number;
      baseWatermark?: number;
      mutationEpoch?: number;
    }
  | { type: "APPLY_BOARD_DETAIL"; detail: BoardReadResult; scopeEpoch?: number; filterEpoch?: number; mutationEpoch?: number }
  | { type: "SET_BOARD_FILTERS"; patch: Partial<BoardFilters> }
  | { type: "SET_BOARD_FOLLOW"; follow: boolean }
  | { type: "TOGGLE_BOARD_EXPAND"; id: string }
  | { type: "FOCUS_BOARD_ITEM"; id: string | null }
  | { type: "SET_BOARD_ERROR"; error: string | null; scopeEpoch?: number }
  | {
      type: "APPLY_GRAPH_TIMELINE";
      payload: GraphTimelinePayload;
      scopeEpoch: number;
      requestSeq?: number;
      expectedBaseFingerprint?: string | null;
    }
  | { type: "SET_GRAPH_MODE"; viewMode: GraphViewMode }
  | { type: "SET_GRAPH_EDGE_FILTER"; edgeFilter: GraphEdgeFilter }
  | {
      type: "SET_REPLAY_STATE";
      scopeEpoch: number;
      patch: Partial<Pick<GraphReplayState, "replayMode" | "position" | "speed" | "frozenTotal" | "frozenTotalEvents" | "pendingNewCount">>;
    }
  | { type: "SET_GRAPH_ERROR"; error: string | null; scopeEpoch: number }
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
  | { type: "SET_DELIVERY_ERROR"; error: string | null }
  | { type: "SET_RESOURCES_OPEN"; open: boolean }
  | { type: "SET_RESOURCES_LOADING"; loading: boolean }
  | { type: "APPLY_DETAILED_RESOURCES"; payload: DetailedResourceSnapshot };

export function monitorReducer(state: MonitorState, action: MonitorAction): MonitorState {
  switch (action.type) {
    case "SET_TAB":
      return { ...state, navigation: { ...state.navigation, tab: action.tab } };

    case "SET_SCOPE":
      // P0-A03: Immediately clear ALL scope-dependent state & close stale drawer so actions never fire against previous project!
      return {
        ...state,
        scopeEpoch: state.scopeEpoch + 1,
        selectionEpoch: state.selectionEpoch + 1,
        boardFilterEpoch: state.boardFilterEpoch + 1,
        deliveryFilterEpoch: state.deliveryFilterEpoch + 1,
        navigation: {
          ...state.navigation,
          scope: action.scope,
          selectedJobId: null,
          drawerOpen: false,
        },
        activeJobIds: [],
        jobOrder: [],
        jobsById: new Map(),
        groupsById: new Map(),
        chainsByRootId: new Map(),
        summaryDetailByJob: new Map(),
        eventsByJob: new Map(),
        resultsByJob: new Map(),
        diffsByJob: new Map(),
        expandedChains: new Set(),
        members: [],
        attention: [],
        workflowNotices: [],
        actionQueue: [],
        recovery: null,
        deliverySummary: { reviewPending: 0, active: 0, applied: 0, cleanupRequired: 0, cleaned: 0, total: 0 },
        scopeSummary: { total: 0, activeCount: 0, counts: {} },
        page: { nextCursor: null, hasMore: false, historyCapReached: false },
        board: {
          ...state.board,
          items: [],
          detailsById: new Map(),
          watermark: 0,
          scopeSignature: null,
          listMutationEpoch: state.board.listMutationEpoch + 1,
          removedWatermarks: new Map(),
          nextCursor: null,
          hasMore: false,
          totalMatched: 0,
          unreadCount: 0,
          expandedIds: new Set(),
          focusedItemId: null,
          error: null,
        },
        graph: {
          ...state.graph,
          payload: null,
          replayMode: "live",
          position: 0,
          frozenTotal: null,
          frozenTotalEvents: null,
          pendingNewCount: 0,
          lastAppliedRequestSeq: 0,
          error: null,
        },
        delivery: {
          ...state.delivery,
          items: [],
          counts: { reviewPending: 0, active: 0, applied: 0, cleanupRequired: 0, cleaned: 0, total: 0 },
          loadedPages: 1,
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

    case "APPLY_HOST_SNAPSHOT": {
      // P0-N04 / P2-R02: Reject late host initial snapshots once the user has switched scope (scopeEpoch > 0),
      // once a fresher APPLY_OVERVIEW has already been applied, OR when snapshot scope disagrees with current scope!
      if (state.scopeEpoch > 0 || state.hasReceivedOverview) return state;
      const cur = state.navigation.scope;
      const snapScope = action.snapshot.scope;
      if (
        !snapScope ||
        snapScope.kind !== cur.kind ||
        (snapScope.groupId || null) !== (cur.groupId || null) ||
        (snapScope.projectKey || null) !== (cur.projectKey || null)
      ) {
        return state;
      }
      return monitorReducer(state, {
        type: "APPLY_OVERVIEW",
        snapshot: action.snapshot,
        scopeEpoch: state.scopeEpoch,
        now: action.now,
      });
    }

    case "APPLY_OVERVIEW": {
      // Drop stale responses from a previous scopeEpoch!
      if (action.scopeEpoch !== state.scopeEpoch) return state;
      const snap = action.snapshot;
      const jobsById = new Map(state.jobsById);
      const incomingIds: string[] = [];
      const incomingSeen = new Set<string>();

      const explicitActiveJobs = Array.isArray(snap.activeJobs) ? snap.activeJobs : null;
      if (!action.append && explicitActiveJobs) {
        for (const j of explicitActiveJobs) {
          jobsById.set(j.jobId, mergeJobNonRegressing(jobsById.get(j.jobId), j));
          if (!incomingSeen.has(j.jobId)) {
            incomingSeen.add(j.jobId);
            incomingIds.push(j.jobId);
          }
        }
      }
      for (const j of snap.jobs) {
        jobsById.set(j.jobId, mergeJobNonRegressing(jobsById.get(j.jobId), j));
        if (!incomingSeen.has(j.jobId)) {
          incomingSeen.add(j.jobId);
          incomingIds.push(j.jobId);
        }
      }

      const activeJobIds = action.append
        ? state.activeJobIds
        : explicitActiveJobs
          ? explicitActiveJobs.map((j) => j.jobId)
          : incomingIds.filter((id) => {
              const job = jobsById.get(id);
              return Boolean(job && ACTIVE_STATUSES.has(job.status));
            });

      let jobOrder: string[];
      let page: { nextCursor: string | null; hasMore: boolean; historyCapReached?: boolean } =
        snap.page || { nextCursor: null, hasMore: false };
      if (action.append) {
        const additions = incomingIds.filter((id) => !state.jobOrder.includes(id));
        const availableSlots = Math.max(0, MAX_CACHED_JOBS_INDEX - state.jobOrder.length);
        if (additions.length > availableSlots) {
          // P1-A04: Never discard newly fetched history while advancing nextCursor past unseen items!
          jobOrder = [...state.jobOrder, ...additions.slice(0, availableSlots)];
          page = { nextCursor: null, hasMore: false, historyCapReached: true };
        } else {
          jobOrder = [...state.jobOrder, ...additions];
          const reachedCap = jobOrder.length >= MAX_CACHED_JOBS_INDEX && Boolean(page.hasMore);
          page = reachedCap
            ? { nextCursor: null, hasMore: false, historyCapReached: true }
            : { ...page, historyCapReached: false };
        }
      } else {
        const incomingSet = new Set(incomingIds);
        // P1-A05: preservedTail MUST ONLY preserve confirmed terminal history items!
        // Never retain a formerly-active job stuck in running/queued/cancelling after it left activeJobs!
        const preservedTail =
          state.jobOrder.length > incomingIds.length
            ? state.jobOrder.filter((id) => {
                if (incomingSet.has(id)) return false;
                const j = jobsById.get(id);
                return Boolean(j && TERMINAL_STATUSES.has(j.status));
              })
            : [];
        jobOrder = preservedTail.length > 0 ? [...incomingIds, ...preservedTail] : incomingIds;
        if (preservedTail.length > 0) {
          page = state.page;
        }
      }

      // P2-N17 / P2-R05 / P0-02 / P1-A04 / P1-N03: Keep BOTH jobOrder and jobsById strictly bounded within MAX_CACHED_JOBS_INDEX
      // while NEVER evicting active jobs, and ALWAYS set historyCapReached=true whenever any history item is truncated!
      if (jobOrder.length > MAX_CACHED_JOBS_INDEX) {
        jobOrder = jobOrder.slice(0, MAX_CACHED_JOBS_INDEX);
        page = { nextCursor: null, hasMore: false, historyCapReached: true };
      }
      if (jobsById.size > MAX_CACHED_JOBS_INDEX) {
        const keep = new Set([...activeJobIds, ...jobOrder]);
        if (state.navigation.selectedJobId && keep.size < MAX_CACHED_JOBS_INDEX) {
          keep.add(state.navigation.selectedJobId);
        }
        for (const id of jobsById.keys()) {
          if (jobsById.size <= MAX_CACHED_JOBS_INDEX) break;
          if (!keep.has(id)) jobsById.delete(id);
        }
      }

      const groupsById = new Map(action.append ? state.groupsById : undefined);
      for (const g of snap.groups || []) groupsById.set(g.groupId, g);

      const chainsByRootId = new Map(action.append ? state.chainsByRootId : undefined);
      for (const c of snap.chains || []) chainsByRootId.set(c.rootJobId, c);

      let nav = state.navigation;
      if (snap.selectedJobId && !nav.selectedJobId && !snap.scope?.scopeConflict && jobsById.has(snap.selectedJobId)) {
        nav = { ...nav, selectedJobId: snap.selectedJobId, drawerOpen: true };
      }

      const globalSummary = action.append
        ? state.globalSummary
        : normalizeGlobalSummary(snap.globalSummary ?? snap.summary, state.globalSummary);
      const scopeSummary = action.append
        ? state.scopeSummary
        : normalizeScopeSummary(snap.scopeSummary, snap.jobs);

      return {
        ...state,
        hasReceivedOverview: true,
        server: snap.server || state.server,
        navigation: nav,
        activeJobIds,
        jobOrder,
        jobsById,
        groupsById,
        chainsByRootId,
        page,
        members: action.append ? state.members : (snap.members || []),
        attention: action.append ? state.attention : (snap.attention || []),
        workflowNotices: action.append ? state.workflowNotices : (snap.workflowNotices || []),
        actionQueue: action.append ? state.actionQueue : (snap.actionQueue || []),
        deliverySummary: snap.deliverySummary || state.deliverySummary,
        globalSummary,
        scopeSummary,
        resources: snap.resources ?? state.resources,
        projects: !action.append && Array.isArray(snap.projects) ? snap.projects : state.projects,
        recovery: !action.append && snap.recovery !== undefined ? snap.recovery : state.recovery,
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
      if (action.selectionEpoch !== undefined && action.selectionEpoch !== state.selectionEpoch) {
        return state;
      }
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
        error: sanitizeStoreError(action.error),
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
          { payload: mergedPayload, error: sanitizeStoreError(action.error) },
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
          { payload: action.payload, fetchedAt: action.now ?? Date.now(), error: sanitizeStoreError(action.error) },
          MAX_CACHED_DIFFS
        ),
      };
    }

    case "SET_CONNECTION":
      return {
        ...state,
        connection: {
          ...state.connection,
          ...action.patch,
          ...(action.patch.lastError !== undefined ? { lastError: sanitizeStoreError(action.patch.lastError) } : {}),
        },
      };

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
      // P1-R04: Reject stale append pages if watermark or listMutationEpoch advanced while append was in flight!
      if (action.mode === "append") {
        if (
          (action.baseWatermark !== undefined && action.baseWatermark !== state.board.watermark) ||
          (action.mutationEpoch !== undefined && action.mutationEpoch !== state.board.listMutationEpoch)
        ) {
          return state;
        }
      }

      let items: BoardListItem[];
      let unreadCount = state.board.unreadCount;
      let detailsById = state.board.detailsById;
      let detailsDirty = false;
      let removedWatermarks = state.board.removedWatermarks;
      let listMutationEpoch = state.board.listMutationEpoch;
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

      let nextCursor = action.mode === "delta" ? state.board.nextCursor : action.nextCursor;
      let hasMore = action.mode === "delta" ? state.board.hasMore : action.hasMore;
      let expandedIds = state.board.expandedIds;

      if (action.mode === "replace") {
        items = action.items;
        unreadCount = 0;
        removedWatermarks = new Map();
        listMutationEpoch += 1;
        // P2-6-01: Prune cached details & expandedIds for items no longer present in the replaced list
        // (e.g., after scopeChanged automatic replace when items exit into a newly discovered nested repo)!
        const presentIds = new Set(items.map((x) => x.id));
        if (detailsById.size > 0) {
          const prunedDetails = new Map<string, BoardReadResult>();
          for (const [id, detail] of detailsById.entries()) {
            if (presentIds.has(id)) prunedDetails.set(id, detail);
          }
          detailsById = prunedDetails;
        }
        if (expandedIds.size > 0) {
          const prunedExpanded = new Set<string>();
          for (const id of expandedIds) {
            if (presentIds.has(id)) prunedExpanded.add(id);
          }
          expandedIds = prunedExpanded;
        }
      } else if (action.mode === "append") {
        const seen = new Set(state.board.items.map((x) => x.id));
        const safeAdditions = action.items.filter((x) => {
          if (seen.has(x.id)) return false;
          const removedAt = removedWatermarks.get(x.id);
          if (removedAt !== undefined && x.latestSeq <= removedAt) return false;
          return true;
        });
        items = [...state.board.items, ...safeAdditions];
      } else {
        // delta merge by id, pruning removed/archived/filter-exited items, newest updated_at first
        const map = new Map(state.board.items.map((x) => [x.id, x]));
        const nextRemoved = new Map(removedWatermarks);
        const deltaWatermark = Math.max(state.board.watermark, action.watermark);
        for (const rid of action.removedIds || []) {
          map.delete(rid);
          nextRemoved.set(rid, deltaWatermark);
        }
        while (nextRemoved.size > 200) {
          const oldest = nextRemoved.keys().next().value;
          if (oldest !== undefined) nextRemoved.delete(oldest);
          else break;
        }
        let newArrivals = 0;
        for (const inc of action.items) {
          const prev = map.get(inc.id);
          if (!prev || prev.revision !== inc.revision || prev.latestSeq !== inc.latestSeq) {
            newArrivals++;
          }
          nextRemoved.delete(inc.id);
          map.set(inc.id, inc);
        }
        removedWatermarks = nextRemoved;
        if (newArrivals > 0 || (action.removedIds && action.removedIds.length > 0)) {
          listMutationEpoch += 1;
        }
        items = [...map.values()].sort((a, b) => {
          const tc = b.updatedAt.localeCompare(a.updatedAt);
          return tc !== 0 ? tc : b.id.localeCompare(a.id);
        });
        if (!state.board.follow && newArrivals > 0) {
          unreadCount += newArrivals;
        }
      }
      // P2-R05: Keep window bounded without falsely claiming hasMore=false when tail is trimmed
      if (items.length > MAX_CACHED_BOARD_ITEMS) {
        items = items.slice(0, MAX_CACHED_BOARD_ITEMS);
        hasMore = true;
      }
      // P1-N07: Append ONLY loads older history pages and MUST NEVER advance the incremental Follow watermark!
      const nextWatermark =
        action.mode === "append"
          ? state.board.watermark
          : Math.max(state.board.watermark, action.watermark);
      return {
        ...state,
        board: {
          ...state.board,
          items,
          detailsById,
          expandedIds,
          watermark: nextWatermark,
          scopeSignature:
            action.mode === "append"
              ? state.board.scopeSignature
              : action.scopeSignature !== undefined
                ? action.scopeSignature
                : state.board.scopeSignature,
          listMutationEpoch,
          removedWatermarks,
          nextCursor,
          hasMore,
          totalMatched: action.mode === "delta" ? items.length : action.totalMatched,
          unreadCount,
          error: null,
        },
      };
    }

    case "APPLY_BOARD_DETAIL": {
      // P1-N08 / P1-R04: Guard against late stale board detail responses polluting newer cache or resurrecting removed items!
      if (action.scopeEpoch !== undefined && action.scopeEpoch !== state.scopeEpoch) return state;
      if (action.filterEpoch !== undefined && action.filterEpoch !== state.boardFilterEpoch) return state;
      if (action.mutationEpoch !== undefined && action.mutationEpoch !== state.board.listMutationEpoch) return state;
      const incoming = action.detail.item;
      const removedAt = state.board.removedWatermarks.get(incoming.id);
      if (removedAt !== undefined && incoming.latestSeq <= removedAt) {
        return state;
      }
      const listItem = state.board.items.find((x) => x.id === incoming.id);
      if (listItem) {
        if (incoming.revision < listItem.revision) return state;
        if (
          typeof incoming.latestSeq === "number" &&
          typeof listItem.latestSeq === "number" &&
          incoming.latestSeq < listItem.latestSeq
        ) {
          return state;
        }
      }
      const prevDetail = state.board.detailsById.get(incoming.id);
      if (prevDetail) {
        if (incoming.revision < prevDetail.item.revision) return state;
        if (
          typeof incoming.latestSeq === "number" &&
          typeof prevDetail.item.latestSeq === "number" &&
          incoming.latestSeq < prevDetail.item.latestSeq
        ) {
          return state;
        }
      }
      const detailsById = lruSet(state.board.detailsById, incoming.id, action.detail, MAX_CACHED_BOARD_DETAILS);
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
          listMutationEpoch: state.board.listMutationEpoch + 1,
          removedWatermarks: new Map(),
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
      if (action.scopeEpoch !== undefined && action.scopeEpoch !== state.scopeEpoch) return state;
      return { ...state, board: { ...state.board, error: sanitizeStoreError(action.error) } };

    case "APPLY_GRAPH_TIMELINE": {
      if (action.scopeEpoch !== state.scopeEpoch) return state;
      // P1-N02: Drop out-of-order older responses within the same scopeEpoch!
      if (action.requestSeq !== undefined && action.requestSeq < state.graph.lastAppliedRequestSeq) {
        return state;
      }
      const nextReqSeq =
        action.requestSeq !== undefined
          ? Math.max(state.graph.lastAppliedRequestSeq, action.requestSeq)
          : state.graph.lastAppliedRequestSeq;
      const incomingPayload = action.payload;
      const incomingTotal = incomingPayload.page?.totalEvents ?? incomingPayload.events.length;
      if (state.graph.replayMode !== "live" && state.graph.payload) {
        // Freeze historical replay position; report new incoming events accurately even past 400-event window
        // or under equal-size rolling-window replacement (P1-A09 / P1-A11)!
        const frozen = state.graph.frozenTotal ?? state.graph.payload.events.length;
        const frozenTotalEvents =
          state.graph.frozenTotalEvents ??
          state.graph.payload.page?.totalEvents ??
          state.graph.payload.events.length;
        const prevFp = state.graph.payload.page?.windowFingerprint || null;
        const nextFp = incomingPayload.page?.windowFingerprint || null;
        const countDelta = Math.max(0, incomingTotal - frozenTotalEvents);
        const fpChanged = Boolean(prevFp && nextFp && prevFp !== nextFp);
        const pending =
          countDelta > 0
            ? countDelta
            : fpChanged
              ? Math.max(1, state.graph.pendingNewCount, incomingPayload.page?.incremental ? incomingPayload.events.length : 1)
              : state.graph.pendingNewCount;
        return {
          ...state,
          graph: {
            ...state.graph,
            frozenTotal: frozen,
            frozenTotalEvents,
            pendingNewCount: pending,
            lastAppliedRequestSeq: nextReqSeq,
            error: null,
          },
        };
      }

      let nextPayload = incomingPayload;
      if (incomingPayload.page?.incremental && state.graph.payload) {
        // P1-N02: Verify baseline windowFingerprint matches current store payload before merging incremental delta!
        const currentFp = state.graph.payload.page?.windowFingerprint || null;
        if (
          action.expectedBaseFingerprint !== undefined &&
          action.expectedBaseFingerprint !== currentFp
        ) {
          return state;
        }
        const existingEvents = state.graph.payload.events || [];
        let mergedEvents = existingEvents;
        if (incomingPayload.events.length > 0) {
          const seen = new Set(existingEvents.map((e) => e.id));
          const appended = incomingPayload.events.filter((e) => !seen.has(e.id));
          if (appended.length > 0) {
            mergedEvents = [...existingEvents, ...appended];
            if (mergedEvents.length > MAX_GRAPH_LIVE_EVENTS) {
              mergedEvents = mergedEvents.slice(mergedEvents.length - MAX_GRAPH_LIVE_EVENTS);
            }
          }
        }
        nextPayload = {
          ...incomingPayload,
          events: mergedEvents,
        };
      }

      return {
        ...state,
        graph: {
          ...state.graph,
          payload: nextPayload,
          position: nextPayload.events.length,
          frozenTotal: null,
          frozenTotalEvents: null,
          pendingNewCount: 0,
          lastAppliedRequestSeq: nextReqSeq,
          error: null,
        },
      };
    }

    case "SET_GRAPH_MODE":
      return { ...state, graph: { ...state.graph, viewMode: action.viewMode } };

    case "SET_GRAPH_EDGE_FILTER":
      return { ...state, graph: { ...state.graph, edgeFilter: action.edgeFilter } };

    case "SET_REPLAY_STATE": {
      // P1-A11: Strictly require matching scopeEpoch; drop stale replay updates!
      if (action.scopeEpoch !== state.scopeEpoch) return state;
      const nextPatch = { ...action.patch };
      if (
        nextPatch.replayMode &&
        nextPatch.replayMode !== "live" &&
        state.graph.frozenTotalEvents === null &&
        nextPatch.frozenTotalEvents === undefined &&
        state.graph.payload
      ) {
        nextPatch.frozenTotalEvents =
          state.graph.payload.page?.totalEvents ?? state.graph.payload.events.length;
      }
      if (nextPatch.replayMode === "live" && nextPatch.frozenTotalEvents === undefined) {
        nextPatch.frozenTotalEvents = null;
      }
      return { ...state, graph: { ...state.graph, ...nextPatch } };
    }

    case "SET_GRAPH_ERROR":
      if (action.scopeEpoch !== state.scopeEpoch) return state;
      return { ...state, graph: { ...state.graph, error: sanitizeStoreError(action.error) } };

    case "APPLY_DELIVERY_LIST": {
      if (action.scopeEpoch !== state.scopeEpoch) return state;
      if (action.filterEpoch !== undefined && action.filterEpoch !== state.deliveryFilterEpoch) return state;
      let items: DeliveryWorktreeItem[];
      let nextCursor = action.nextCursor;
      let hasMore = action.hasMore;
      let loadedPages = state.delivery.loadedPages;
      if (action.append) {
        items = [
          ...state.delivery.items,
          ...action.items.filter((x) => !state.delivery.items.some((p) => p.path === x.path)),
        ];
        loadedPages = state.delivery.loadedPages + 1;
      } else if (state.delivery.loadedPages > 1 && action.hasMore && action.items.length > 0) {
        // P1-R06B / P2-N08: Only preserve expanded page 2+ items strictly OLDER than page-1's tail boundary
        // (matching SQLite ORDER BY updated_at DESC, path DESC). Any missing item newer-or-equal to the tail was removed/cleaned!
        const incomingPaths = new Set(action.items.map((x) => x.path));
        const tail = action.items[action.items.length - 1];
        const preservedTail = state.delivery.items.filter((x) => {
          if (incomingPaths.has(x.path)) return false;
          const tCmp = String(x.updatedAt || "").localeCompare(String(tail.updatedAt || ""));
          if (tCmp !== 0) return tCmp < 0;
          return x.path < tail.path;
        });
        items = [...action.items, ...preservedTail];
        nextCursor = state.delivery.nextCursor;
        hasMore = state.delivery.hasMore;
      } else {
        items = action.items;
        loadedPages = 1;
      }
      return {
        ...state,
        policy: action.policy || state.policy,
        delivery: {
          ...state.delivery,
          items,
          counts: action.counts,
          loadedPages,
          nextCursor,
          hasMore,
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
          loadedPages: 1,
          statusFilter: action.statusFilter,
          nextCursor: null,
          hasMore: false,
          error: null,
        },
      };

    case "SET_DELIVERY_ERROR":
      return { ...state, delivery: { ...state.delivery, error: sanitizeStoreError(action.error) } };

    case "SET_RESOURCES_OPEN":
      return { ...state, resourcesOpen: action.open };

    case "SET_RESOURCES_LOADING":
      return { ...state, resourcesLoading: action.loading };

    case "APPLY_DETAILED_RESOURCES":
      return {
        ...state,
        detailedResources: action.payload,
        resources: action.payload,
        resourcesLoading: false,
      };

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
