import type { MonitorPolicy } from "./monitor.ts";

export type DeliveryStrategy = "auto" | "merge" | "patch";
export type DeliveryStatusFilter = "" | "review_pending" | "active" | "applied" | "cleanup_required" | "cleaned";

export interface Acceptance {
  runId: string;
  writer?: string;
  parentId?: string;
  state: string;
  status: string;
  gate: "ready" | "blocked" | "manual";
  verified: boolean;
  fileCount: number;
  added: number;
  deleted: number;
  binaryFiles: number;
  changesSinceParent: number;
  elapsedMs: number;
  profile: string;
  review: string;
  checks: string;
  findings: number;
  steps: {id: string; result:string; count?:number}[];
}
export interface DeliveryWorktreeItem {
  acceptance?: Acceptance;
  path: string;
  branch: string;
  repoRoot: string;
  baseCommit: string;
  ownerJobId: string | null;
  currentJobId?: string | null;
  currentAttempt?: number | null;
  ownerCaller: string | null;
  groupId: string | null;
  jobTarget: string | null;
  jobStatus: string | null;
  jobAttempt: number | null;
  status: string;
  kind: "task" | "integration" | string;
  changedFileCount: number | null;
  baseline?: {
    baseCommit?: string | null;
    targetDirty?: boolean | "unknown";
    warning?: string | null;
    truncated?: boolean;
  } | null;
  sourceCount: number;
  appliedTargetHead: string | null;
  appliedStrategy: string | null;
  appliedAt: string | null;
  createdAt: string;
  updatedAt: string;
  linkedBoard: {
    id: string;
    title: string;
    status: string;
    revision: number;
    linkedJobId?: string | null;
    superseded?: boolean;
  } | null;
  returnableBoard?: {
    id: string;
    title: string;
    status: string;
    revision: number;
    linkedJobId?: string | null;
    superseded?: boolean;
  } | null;
  verification: { status: string; source: string };
  discardGuidance: {
    canForceDiscardInUi: false;
    hint: string;
  };
}

export interface WorktreeListCounts {
  reviewPending: number;
  rolledBack?: number;
  active: number;
  applied: number;
  cleanupRequired: number;
  cleaned: number;
  total: number;
}

export interface WorktreeListRequest {
  group_id?: string;
  ungrouped?: boolean;
  project_key?: string;
  status?: Exclude<DeliveryStatusFilter, "">;
  cursor?: string;
  limit?: number;
}

export interface WorktreeListResult {
  items: DeliveryWorktreeItem[];
  counts: WorktreeListCounts;
  policy: MonitorPolicy;
  nextCursor: string | null;
  hasMore: boolean;
}

export interface WorktreeInspectRequest {
  worktree_path: string;
  include_patch?: boolean;
  include_untracked?: boolean;
  observe_only?: boolean;
}

export interface WorktreeInspectResult {
  ok?: boolean;
  observeOnly?: boolean;
  reviewable?: boolean;
  includePatch?: boolean;
  snapshotFingerprint?: string | null;
  snapshotComplete?: boolean;
  path: string;
  branch?: string;
  status: string;
  commitCount?: number;
  commits?: Array<string | { sha: string; subject: string }>;
  files?: Array<{ code: string; relPath: string; openable?: boolean; absPath: string | null }>;
  totalFileCount?: number;
  untrackedCount?: number;
  untrackedPreviews?: Array<{ relPath: string; sizeBytes: number; binary?: boolean; preview?: string }>;
  diff?: string;
  diffTruncated?: boolean;
  mergePreflight?: {
    checked?: boolean;
    canApplyCleanly?: boolean | null;
    conflictDetail?: string;
    reason?: string;
    targetRef?: string | null;
    targetDetached?: boolean | null;
  };
  cleanupReviewId?: string | null;
  cleanupReviewExpiresAt?: number | null;
  verification?: { status: string; source: string };
}

export interface WorktreeApplyRequest {
  worktree_path: string;
  strategy?: DeliveryStrategy;
  dry_run?: boolean;
  review_id?: string;
  approval_token?: string;
}

export interface WorktreeApplyResult {
  ok?: boolean;
  dryRun?: boolean;
  applied?: boolean;
  noOp?: boolean;
  status?: string;
  strategy?: string;
  requestedStrategy?: DeliveryStrategy;
  canApplyCleanly?: boolean;
  targetHeadBefore?: string;
  targetHeadAfter?: string;
  targetRef?: string | null;
  targetDetached?: boolean | null;
  snapshotFingerprint?: string | null;
  reviewId?: string;
  reviewExpiresAt?: number;
  applyApproval?: "auto_after_verify" | "require_human";
  requiresHumanApproval?: boolean;
  cliApproveCommand?: string | null;
  sourceProofs?: Array<{ path: string; applied: boolean; reason?: string }>;
  verification?: { status: string; source: string };
}

export interface WorktreeIntegrateRequest {
  worktree_paths: string[];
  strategy?: DeliveryStrategy;
  dry_run?: boolean;
  review_id?: string;
}

export interface WorktreeIntegrateResult {
  ok?: boolean;
  dryRun?: boolean;
  appliedToTarget: false;
  path?: string;
  branch?: string;
  headCommit?: string;
  kind?: string;
  targetHead?: string;
  canApplyCleanly?: boolean;
  plan?: Array<{ path: string; strategy?: string }>;
  completed?: Array<{ path: string; branch?: string }>;
  skipped?: Array<{ path: string; reason?: string }>;
  failedIndex?: number | null;
  failedSource?: string | null;
  recovery?: string | null;
  snapshotFingerprint?: string | null;
  reviewId?: string;
  reviewExpiresAt?: number;
  note?: string;
}

export interface WorktreeReturnRequest {
  job_id: string;
  comment: string;
  request_key: string;
  expected_revision?: number;
  timeout_sec?: number;
}

export interface WorktreeReturnResult {
  ok: true;
  jobId?: string;
  resumedFromJobId?: string;
  boardCommentRecorded: boolean;
  boardNote: string;
}

export interface WorktreeCleanupRequest {
  worktree_path: string;
  review_id: string;
}

export interface WorktreeCleanupResult {
  ok?: boolean;
  cleaned?: boolean;
  path?: string;
  branch?: string;
  branchDeleted?: boolean;
  previousStatus?: string;
}
