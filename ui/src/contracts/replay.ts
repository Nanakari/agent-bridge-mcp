export type GraphViewMode = "tasks" | "people" | "flow";
export type GraphEdgeFilter = "all" | "delegate" | "board";
export type ReplayMode = "live" | "paused" | "playing";

export interface GraphAgentNode {
  id: string;
  displayName: string;
  jobCount: number;
  activeCount: number;
  broadcastCount: number;
}

export interface GraphJobNode {
  jobId: string;
  groupId: string | null;
  rootJobId: string;
  parentJobId: string | null;
  attempt: number;
  caller: string;
  target: string;
  agentId: string;
  displayTitle: string;
  status: string;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  elapsedMs: number;
  worktreePath: string | null;
  worktreeStatus: string | null;
  worktreeKind: string | null;
  hasWorktree: boolean;
}

export interface GraphBoardNode {
  id: string;
  firstSeq: number;
  title: string;
  kind: string;
  status: string;
  from: string;
  to: string;
  claimedBy: string | null;
  linkedJobId: string | null;
}

export interface GraphEdge {
  id: string;
  from: string;
  to: string;
  kind: "delegate" | "resume" | "board_handoff" | "board_link" | "integration_source";
  count: number;
}

export interface ReplayEvent {
  id: string;
  ts: string;
  source: "job" | "board" | "worktree" | "artifact";
  kind: string;
  jobId?: string | null;
  groupId?: string | null;
  parentJobId?: string | null;
  boardItemId?: string | null;
  boardSeq?: number | null;
  from?: string | null;
  to?: string | null;
  status?: string | null;
  label: string;
  fidelity: "recorded" | "derived" | "snapshot";
}

export interface ReplayCoverage {
  complete: boolean;
  eventsExpiredJobIds: string[];
  overflowedJobIds: string[];
  historicalBoardPartial: boolean;
  truncated: boolean;
  truncatedSources?: {
    jobs: boolean;
    boards: boolean;
    artifacts: boolean;
    eventsPage: boolean;
  };
  totalEvents: number;
}

export interface GraphTimelineRequest {
  group_id?: string;
  ungrouped?: boolean;
  project_key?: string;
  root_job_id?: string;
  job_id?: string;
  until?: string;
  window?: "oldest" | "latest";
  after_event_id?: string;
  window_fingerprint?: string;
  known_total?: number;
  offset?: number;
  limit?: number;
}

export interface GraphTimelinePayload {
  scope: {
    groupId: string | null;
    projectKey?: string | null;
    rootJobId: string | null;
    until: string | null;
  };
  nodes: {
    agents: GraphAgentNode[];
    jobs: GraphJobNode[];
    boards: GraphBoardNode[];
  };
  edges: GraphEdge[];
  events: ReplayEvent[];
  page: {
    window?: "oldest" | "latest";
    offset: number;
    limit: number;
    totalEvents: number;
    hasMore: boolean;
    hasEarlier?: boolean;
    nextOffset: number | null;
    latestEventId?: string | null;
    latestEventTs?: string | null;
    windowFingerprint?: string | null;
    incremental?: boolean;
    unchanged?: boolean;
  };
  coverage: ReplayCoverage;
}
