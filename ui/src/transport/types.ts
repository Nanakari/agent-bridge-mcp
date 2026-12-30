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
  DispatchPreviewResult,
  GroupListResult,
  JobDetailResult,
  JobInterveneResult,
  MonitorModelsSnapshot,
  OverviewSnapshot,
  PresetManageResult,
  QuickDispatchResult,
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

export interface ModelsRequest {
  mode: "models";
  adapter?: string;
  capability?: string;
  refresh?: boolean;
  refresh_quota?: boolean;
  include_unavailable?: boolean;
}

export interface DispatchPreviewRequest {
  mode: "dispatch_preview";
  group_id?: string;
  spec?: string;
  prompt?: string;
  target?: string;
  model?: string;
  provider?: string;
  intensity?: string;
  write?: boolean;
  cwd?: string;
  timeout_sec?: number;
  job_title?: string;
  allow_default_intensity?: boolean;
}

export interface PresetManageRequest {
  action: "upsert" | "delete" | "favorite";
  name?: string;
  spec?: {
    target?: string;
    provider?: string;
    model?: string;
    intensity?: string;
    reasoning_effort?: string;
    effort?: string;
    label?: string;
    description?: string;
    favorite?: boolean;
  };
  entry?: string;
  enabled?: boolean;
  clear_inherited_presets?: string[];
  expected_raw_hash?: string;
}

export interface QuickDispatchRequest {
  spec?: string;
  prompt: string;
  target?: string;
  model?: string;
  provider?: string;
  intensity?: string;
  explicit_auto_override?: boolean;
  write?: boolean;
  cwd?: string;
  timeout_sec?: number;
  group_id?: string;
  job_title?: string;
  allow_default_intensity?: boolean;
  expected_raw_hash?: string;
  expected_plan_digest?: string;
  request_key?: string;
}

export interface JobInterveneRequest {
  action: "resume" | "redirect" | "retry" | "handoff";
  job_id: string;
  prompt?: string;
  spec?: string;
  target?: string;
  model?: string;
  provider?: string;
  intensity?: string;
  explicit_auto_override?: boolean;
  reasoning_effort?: string;
  effort?: string;
  write?: boolean;
  cwd?: string;
  timeout_sec?: number;
  group_id?: string;
  job_title?: string;
  to?: string;
  goal?: string;
  dispatch_followup?: boolean;
  fallback_relaunch?: boolean;
  allow_default_intensity?: boolean;
  expected_raw_hash?: string;
  expected_plan_digest?: string;
  request_key?: string;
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
  models: { input: ModelsRequest; output: MonitorModelsSnapshot };
  dispatchPreview: { input: DispatchPreviewRequest; output: DispatchPreviewResult };
  presetManage: { input: PresetManageRequest; output: PresetManageResult };
  quickDispatch: { input: QuickDispatchRequest; output: QuickDispatchResult };
  jobIntervene: { input: JobInterveneRequest; output: JobInterveneResult };
  groups: { input: GroupListRequest; output: GroupListResult };
  jobDetail: { input: JobDetailRequest; output: JobDetailResult };
  cancelJob: { input: CancelRequest; output: CancelResult };
  resumeJob: { input: ResumeRequest; output: ResumeResult };
  boardList: { input: BoardListRequest; output: BoardListResult };
  boardRead: { input: { id: string }; output: BoardReadResult };
  boardPost: { input: BoardPostRequest; output: BoardPostResult };
  boardUpdate: { input: BoardUpdateRequest; output: BoardUpdateResult };
  graphTimeline: { input: GraphTimelineRequest; output: GraphTimelinePayload };
  workflowDecision: {
    input: {action:"acceptance"|"hold"|"release"|"rework"|"rollback"|"compare"; run_id:string; confirm?:boolean; review_id?:string;
      request_key?:string; note?:string; scope?:string[]; keep?:string[]};
    output: {runId:string; reviewId?:string; files?:string[]|{path:string;added:number;deleted:number;binary:boolean}[]; requiresHumanApproval?:boolean;
      issues?:{path:string;line:number;severity:string;evidence:string}[];reason?:string;snapshotCurrent?:boolean;
      before?:{diff:string;truncated:boolean};after?:{diff:string;truncated:boolean}};
  };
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
  observeOnly?: boolean;
  pinnedProject?: boolean;
  canExpand?: boolean;
  fullscreen?: boolean;
}

export type TransportEvent =
  | { type: "connected"; capabilities: TransportCapabilities }
  | { type: "disconnected"; reason?: string }
  | { type: "display_mode"; fullscreen: boolean; canExpand: boolean }
  | { type: "initial_snapshot"; snapshot: OverviewSnapshot }
  | { type: "focus_group"; groupId: string; fromInput?: boolean }
  | { type: "focus_job"; jobId: string; groupId?: string; fromInput?: boolean }
  | { type: "focus_home"; fromInput?: boolean };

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
  setFullscreen?(enabled: boolean): Promise<boolean>;
  onThemeChanged(listener: (theme: HostTheme) => void): () => void;
  openFile?(absPath: string): Promise<boolean | OpenFileResult>;
  attachContext?(text: string, label: string, description: string): Promise<boolean>;
  sendMessage?(text: string): Promise<boolean>;
  syncRoute?(route: { jobId?: string | null; groupId?: string | null }): void;
}
