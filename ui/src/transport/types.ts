import type {
  BoardListRequest,
  BoardListResult,
  BoardPostRequest,
  BoardPostResult,
  BoardReadResult,
  BoardUpdateRequest,
  BoardUpdateResult,
} from "../contracts/board.ts";
import type {
  WorktreeApplyRequest,
  WorktreeApplyResult,
  WorktreeCleanupRequest,
  WorktreeCleanupResult,
  WorktreeInspectRequest,
  WorktreeInspectResult,
  WorktreeIntegrateRequest,
  WorktreeIntegrateResult,
  WorktreeListRequest,
  WorktreeListResult,
  WorktreeReturnRequest,
  WorktreeReturnResult,
} from "../contracts/delivery.ts";
import type {
  CancelResult,
  DetailedResourceSnapshot,
  DetailTab,
  GroupListResult,
  JobDetailResult,
  OverviewSnapshot,
  ResumeResult,
} from "../contracts/monitor.ts";
import type { GraphTimelinePayload, GraphTimelineRequest } from "../contracts/replay.ts";

export interface OverviewRequest {
  mode: "overview";
  group_id?: string;
  ungrouped?: boolean;
  project_key?: string;
  cursor?: string;
  job_id?: string;
  limit?: number;
}

export interface ResourcesRequest {
  mode: "resources";
  force_disk_refresh?: boolean;
}

export interface GroupListRequest {
  cursor?: string;
  limit?: number;
  query?: string;
}

export interface JobDetailRequest {
  job_id: string;
  part: DetailTab;
  after_seq?: number;
  byte_offset?: number;
  offset?: number;
  limit?: number;
}

export interface CancelRequest {
  job_id: string;
}

export interface ResumeRequest {
  job_id: string;
  prompt?: string;
  timeout_sec?: number;
  request_key?: string;
}

export interface MonitorOperations {
  overview: { input: OverviewRequest; output: OverviewSnapshot };
  resources: { input: ResourcesRequest; output: DetailedResourceSnapshot };
  groups: { input: GroupListRequest; output: GroupListResult };
  jobDetail: { input: JobDetailRequest; output: JobDetailResult };
  cancelJob: { input: CancelRequest; output: CancelResult };
  resumeJob: { input: ResumeRequest; output: ResumeResult };
  boardList: { input: BoardListRequest; output: BoardListResult };
  boardRead: { input: { id: string }; output: BoardReadResult };
  boardPost: { input: BoardPostRequest; output: BoardPostResult };
  boardUpdate: { input: BoardUpdateRequest; output: BoardUpdateResult };
  graphTimeline: { input: GraphTimelineRequest; output: GraphTimelinePayload };
  worktreeList: { input: WorktreeListRequest; output: WorktreeListResult };
  worktreeInspect: { input: WorktreeInspectRequest; output: WorktreeInspectResult };
  worktreeApply: { input: WorktreeApplyRequest; output: WorktreeApplyResult };
  worktreeIntegrate: { input: WorktreeIntegrateRequest; output: WorktreeIntegrateResult };
  worktreeReturn: { input: WorktreeReturnRequest; output: WorktreeReturnResult };
  worktreeCleanup: { input: WorktreeCleanupRequest; output: WorktreeCleanupResult };
}

export class TransportError extends Error {
  code: string;
  retryable: boolean;
  retryAfterMs?: number;
  details?: unknown;
  nextAction?: unknown;

  constructor(
    code: string,
    message: string,
    opts: { retryable?: boolean; retryAfterMs?: number; details?: unknown; nextAction?: unknown } = {}
  ) {
    super(message);
    this.name = "TransportError";
    this.code = code;
    this.retryable = Boolean(opts.retryable);
    this.retryAfterMs = opts.retryAfterMs;
    this.details = opts.details;
    this.nextAction = opts.nextAction;
  }
}

export type OpenFileSupport = "unknown" | "supported" | "unsupported";

export interface OpenFileResult {
  ok: boolean;
  unsupported?: boolean;
  reason?: string;
}

export interface TransportCapabilities {
  canOpenFile: boolean;
  openFileSupport?: OpenFileSupport;
  canAttachContext: boolean;
  canSendMessage: boolean;
}

export type TransportEvent =
  | { type: "connected"; capabilities: TransportCapabilities }
  | { type: "disconnected"; reason?: string }
  | { type: "initial_snapshot"; snapshot: OverviewSnapshot }
  | { type: "focus_job"; jobId: string };

export interface Transport {
  connect(): Promise<TransportCapabilities>;
  request<K extends keyof MonitorOperations>(
    operation: K,
    input: MonitorOperations[K]["input"],
    options?: { signal?: AbortSignal }
  ): Promise<MonitorOperations[K]["output"]>;
  subscribe(listener: (event: TransportEvent) => void): () => void;
  dispose(): void;
}

export interface HostTheme {
  theme: "light" | "dark";
  variables?: Record<string, string>;
}

export interface HostBridge {
  getTheme(): HostTheme;
  onThemeChanged(listener: (theme: HostTheme) => void): () => void;
  openFile?(absPath: string): Promise<boolean | OpenFileResult>;
  attachContext?(text: string, label: string, description: string): Promise<boolean>;
  sendMessage?(text: string): Promise<boolean>;
}
