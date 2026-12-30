export type MainTab = "overview" | "board" | "members" | "graph" | "delivery";
export type DetailTab = "timeline" | "output" | "diff" | "summary";
export type ThemePreference = "auto" | "light" | "dark";
export type FontScale = "compact" | "normal" | "large";

export const ACTIVE_STATUSES = new Set<string>(["queued", "running", "cancelling", "cancel_failed"]);
export const TERMINAL_STATUSES = new Set<string>(["succeeded", "failed", "timed_out", "interrupted", "cancelled"]);

export interface UsageTotals {
  inputTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
}

export interface JobUsage extends UsageTotals {
  source: "reported" | "estimated" | "unknown";
}

export interface GroupUsageAggregate {
  knownTotals: UsageTotals;
  reportedTotals: UsageTotals;
  estimatedTotals: UsageTotals;
  reportedJobCount: number;
  estimatedJobCount: number;
  unknownJobCount: number;
  completeness: "unknown" | "partial" | "complete";
}

export interface BudgetLimits {
  maxResumeAttempts?: number;
  maxGroupJobs?: number;
  maxCumulativeExecutionSec?: number;
  maxGroupWallClockSec?: number;
}

export interface BudgetUsage {
  groupId: string;
  limits: BudgetLimits | null;
  jobCount: number;
  chargedExecutionMs: number;
  firstStartedMs: number | null;
  wallDeadlineMs: number | null;
  remainingExecutionMs: number | null;
  remainingWallMs: number | null;
}

export interface GroupStats {
  workflow?: {
    kind: "research" | "feature";
    status: string;
    schedulerAlive: boolean;
    nodes: { id: string; status: string; jobId: string | null; target?: string | null; retryAt?: number | null; checkResult: string | null }[];
  };
  groupId: string;
  latestAt?: string | null;
  budget: BudgetLimits;
  budgetUsage?: BudgetUsage;
  jobCount: number;
  activeCount: number;
  completedCount: number;
  statusCounts: Record<string, number>;
  cumulativeMs: number;
  wallClockMs: number;
  resumeCount: number;
  failureCount: number;
  usage: GroupUsageAggregate;
}

export interface ChainStats {
  rootJobId: string;
  jobCount: number;
  activeCount: number;
  completedCount: number;
  statusCounts: Record<string, number>;
  cumulativeMs: number;
  wallClockMs: number;
  resumeCount: number;
  failureCount: number;
  usage: GroupUsageAggregate;
}

export interface JobResultSummary {
  executionStatus: string;
  changedFiles: number | null;
  verification: { status: string; source: string };
  delivery: { status: string; worktreePath: string | null };
  warnings: string[];
  nextAction: string;
}

export interface JobActivityView {
  phase: string;
  label: string;
  detail?: string | null;
  recentAction?: string | null;
  heartbeatState: "healthy" | "stale" | "starting" | "unknown" | "done";
  heartbeatAgeMs: number | null;
  lastBusinessEventAt: string | null;
  businessEventAgeMs: number | null;
  stale: boolean;
  tone: "active" | "success" | "info" | "warn" | "danger" | "muted";
}

export interface JobDiagnosticAction {
  id: string;
  label: string;
  primary?: boolean;
  danger?: boolean;
  hint?: string;
}

export interface JobDiagnostic {
  category: string;
  headline: string;
  summary: string;
  facts: {
    cliStatus: string;
    serviceStatus: string;
    outputProduced: boolean;
    outputAvailable?: boolean;
    resultCommitted?: boolean;
    sessionPreserved: boolean;
    codeChanges: string;
    changedFileCount?: number;
  };
  actions: JobDiagnosticAction[];
  rawError: string | null;
}

export interface StructuredHandoffPayload {
  schemaVersion: number;
  goal: string;
  completed: string[];
  changed_files: string[];
  verification: {
    status: "unknown" | "passed" | "failed";
    commands?: string[];
    note?: string;
  };
  remaining: string[];
  suggested_next_agent: string;
  worktree_path?: string | null;
  source_job_ids?: string[];
}

export interface LightweightResourceSummary {
  serverPid: number;
  serverRssMB: number;
  concurrency: { active: number; max: number };
  workers: {
    activeCount: number;
    reportedCount: number;
    totalRssMB: number;
    totalCpuTimeMs: number;
  };
  disk: { totalMB: number; sampledAt: string; cached: boolean } | null;
  sampledAt: string;
}

export interface DetailedResourceSnapshot extends LightweightResourceSummary {
  children: { sampledCount: number; totalRssMB: number };
  activeProcesses: Array<{
    jobId: string;
    target: string;
    title: string;
    status: string;
    workerPid: number | null;
    workerRssMB: number | null;
    workerCpuTimeMs: number | null;
    childPid: number | null;
    childRssMB: number | null;
  }>;
  disk: {
    dataDir: string;
    sqliteMB: number;
    jobsMB: number;
    logsMB: number;
    worktreesMB: number;
    totalMB: number;
    truncated: boolean;
    sampledAt: string;
    cached: boolean;
  };
}

export interface ProjectSummaryItem {
  key: string;
  kind: "repo" | "workspace";
  path: string;
  label: string;
  activeJobs: number;
  totalJobs: number;
  pendingDeliveries: number;
  blockedItems: number;
  latestAt: string;
}

export interface RecoveryActionItem {
  priority: "urgent" | "high" | "medium";
  kind: string;
  title: string;
  detail: string;
  action: string;
  jobId?: string;
  worktreePath?: string;
  boardItemId?: string;
}

export interface ProjectRecoverySnapshot {
  workspace: string | null;
  projectKey: string | null;
  projectLabel: string;
  matchedBy: string;
  generatedAt: string;
  counts: {
    completedJobs: number;
    activeJobs: number;
    resumableJobs: number;
    pendingDeliveries: number;
    blockedItems: number;
    pendingReviews: number;
    recentHandoffs: number;
  };
  activeJobs: Array<{
    jobId: string;
    groupId: string | null;
    target: string;
    agentDisplayName: string;
    title: string;
    status: string;
    elapsedMs: number;
    resumable: boolean;
    hasWorktree: boolean;
    activity?: JobActivityView;
    diagnostic?: { category: string; headline: string };
  }>;
  resumableJobs: Array<{
    jobId: string;
    groupId: string | null;
    target: string;
    agentDisplayName: string;
    title: string;
    status: string;
    elapsedMs: number;
    resumable: boolean;
    hasWorktree: boolean;
    diagnostic?: { category: string; headline: string };
  }>;
  pendingDeliveries: Array<{
    path: string;
    branch: string;
    repoRoot: string;
    status: string;
    kind: string;
    jobId: string | null;
    updatedAt: string;
  }>;
  blockedItems: Array<{
    id: string;
    title: string;
    kind: string;
    status: string;
    from: string;
    to: string;
  }>;
  pendingReviews: Array<{
    id: string;
    title: string;
    kind: string;
    status: string;
    from: string;
    to: string;
  }>;
  recentHandoffs: Array<{
    id: string;
    title: string;
    kind: string;
    status: string;
    from: string;
    to: string;
    structuredHandoff?: StructuredHandoffPayload;
  }>;
  truncated?: {
    activeJobs: boolean;
    resumableJobs: boolean;
    pendingDeliveries: boolean;
    blockedItems: boolean;
    pendingReviews: boolean;
    recentHandoffs: boolean;
  };
  recommendedActions: RecoveryActionItem[];
}

export interface ReasoningControlInfo {
  supported: boolean;
  parameter: string | null;
  values: string[];
  source: string;
  resumeOverride: boolean;
}

export interface ExecutionProfile {
  requestedModel: string | null;
  resolvedModel: string | null;
  observedModel: string | null;
  observedModelSource?: "observed_runtime" | "meta" | "progress" | "none";
  displayModel: string | null;
  provider: string | null;
  preset: string | null;
  reasoning: {
    supported: boolean;
    parameter: string | null;
    values: string[];
    value: string | null;
    label: string;
  };
  sandbox: string;
  isWriteCapable?: boolean;
  worktree: boolean;
  worktreePath: string | null;
  cwd: string | null;
}

export interface UnifiedActionItem {
  id: string;
  entityKey: string;
  severity: "urgent" | "high" | "medium" | "info";
  source: "attention" | "recovery" | "delivery";
  kind: string;
  title: string;
  detail: string;
  action:
    | "retry_cancel"
    | "open_diff"
    | "open_job"
    | "resume_job"
    | "open_delivery"
    | "open_board"
    | "focus_group"
    | "config_help";
  ctaLabel: string;
  jobId?: string;
  groupId?: string;
  boardItemId?: string;
  worktreePath?: string;
}

export interface ModelCatalogEntry {
  canonicalId: string;
  adapter: string;
  target: string;
  provider: string | null;
  providerDisplayName?: string;
  model: string | null;
  displayName: string;
  isDefault?: boolean;
  favorite?: boolean;
  directFavorite?: boolean;
  inheritedFavoriteFrom?: string[];
  presets?: string[];
  callable: boolean;
  availability: string;
  trustLevel?: "verified" | "catalog" | "configured" | "unverified";
  stale?: boolean;
  reason?: string;
  reasoningControl: ReasoningControlInfo;
  reasoningEfforts?: string[];
  lastSucceededAt?: string | null;
}

export interface ModelPresetEntry {
  alias: string;
  name: string;
  adapter: string | null;
  label: string;
  description: string | null;
  target: string;
  provider: string | null;
  model: string | null;
  reasoning_effort: string | null;
  effort: string | null;
  reasoningControl: ReasoningControlInfo;
  favorite: boolean;
  callable: boolean;
  availability: string;
  reason?: string;
}

export interface QuotaReading {
  status: "unknown" | "ok" | "exhausted";
  reason?: string;
  windows: { minutes: number; remainingPercent: number; resetsAt: number | null }[];
  checkedAt?: number;
  cached?: boolean;
}

export function quotaText(q: QuotaReading): string {
  if (q.status === "unknown") {
    const reason: Record<string, string> = {
      disabled: "已禁用", unsupported: "暂不支持查询", stale: "缓存过期",
      not_refreshed: "尚未查询", timeout: "查询超时", unavailable: "服务不可用",
      unreported: "账户未报告", invalid_window: "窗口无效",
    };
    return "未知 · " + (reason[q.reason || ""] || "没有数据");
  }
  return q.windows.map(({ minutes, remainingPercent, resetsAt }) => {
    const label = minutes % 1440 === 0 ? minutes / 1440 + " 天" :
      minutes % 60 === 0 ? minutes / 60 + " 小时" : minutes + " 分钟";
    return label + "剩余 " + remainingPercent + "%" +
      (resetsAt ? "（" + new Date(resetsAt * 1000).toLocaleString() + " 重置）" : "");
  }).join(" · ");
}

export interface MonitorModelsSnapshot {
  quotas?: Record<string, QuotaReading>;
  orchestration?: { dispatchMode: string; defaultDepth: string };
  ok: boolean;
  configRevision: string;
  corruptConfig: boolean;
  refreshed: boolean;
  totalDiscovered: number;
  totalMatched: number;
  returnedCount: number;
  truncated: boolean;
  rawHash: string;
  favorites: string[];
  rawPresets: Record<string, Record<string, unknown>>;
  configPath: string;
  presets: ModelPresetEntry[];
  models: ModelCatalogEntry[];
  warnings?: string[];
}

export interface DispatchPreviewResult {
  ok: boolean;
  callable?: boolean;
  unavailableReason?: string;
  configRawHash?: string;
  planDigest?: string;
  errorCode?: string;
  reason?: string;
  alternatives?: string[];
  target?: string;
  access?: "read-only" | "isolated-write";
  preview?: {
    target: string;
    preset: string | null;
    provider: string | null;
    model: string;
    access: "read-only" | "isolated-write";
    sandbox: string;
    worktree: boolean;
    cwd: string | null;
    intensity: {
      requested: string;
      explicit: boolean;
      applied: boolean;
      fallbackApplied: boolean;
      parameter: string | null;
      value: string | null;
      supported: boolean;
      allowedValues: string[];
    };
    baselinePrecheck?: {
      isGitRepo: boolean;
      dirty: boolean | null;
      dirtyCount: number;
      status: string;
      sampleFiles: string[];
    };
  };
  warnings?: string[];
}

export interface QuickDispatchResult {
  ok: boolean;
  deduplicated?: boolean;
  jobId: string;
  groupId: string | null;
  target: string;
  status: string;
  warnings?: string[];
}

export interface PresetManageResult {
  ok: boolean;
  rawHash: string;
  configRevision?: string;
  alias?: string;
  deleted?: string;
  entry?: string;
  favorite?: boolean;
  favorites?: string[];
}

export interface JobInterveneResult {
  ok: boolean;
  deduplicated?: boolean;
  action: "resume" | "redirect" | "retry" | "handoff";
  mode: string;
  sourceJobId: string;
  jobId?: string;
  groupId?: string | null;
  target?: string;
  status?: string;
  cancelled?: boolean;
  reusedWorktree?: boolean;
  worktreePath?: string | null;
  boardItem?: { id: string; title: string };
  warnings?: string[];
}

export interface MonitorJob {
  jobId: string;
  groupId: string | null;
  deadlineMs: number | null;
  rootJobId: string;
  parentJobId: string | null;
  resumeOf: string | null;
  attempt: number;
  revision: number;
  cancelEpoch: number;
  target: string;
  status: string;
  origin: string;
  caller: string;
  agentId?: string;
  adapterId?: string;
  agentDisplayName?: string;
  displayTitle?: string;
  linkedBoardTitle?: string | null;
  linkedBoardStatus?: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  updatedAt: string;
  lastHeartbeatAt: string | null;
  heartbeatAgeMs?: number | null;
  elapsedMs: number;
  sessionId: string | null;
  resumable: boolean;
  resumeTarget: string;
  hasWorktree: boolean;
  baseline?: {
    baseCommit?: string | null;
    targetDirty?: boolean | "unknown";
    warning?: string | null;
    truncated?: boolean;
    totalCount?: number;
  };
  summary?: JobResultSummary;
  usage?: JobUsage;
  resultState: string;
  totalChars: number;
  eventCount: number;
  lastEventAt: string | null;
  progress?: {
    model?: string | null;
    lastEventKind?: string | null;
    lastEventTitle?: string | null;
    lastEventStatus?: string | null;
    lastEventAt?: string | null;
    lastBusinessEventAt?: string | null;
    activityPhase?: string | null;
    activityLabel?: string | null;
    activitySource?: string | null;
    workerRssMB?: number | null;
    workerCpuTimeMs?: number | null;
    stepCount?: number;
    droppedEventCount?: number;
    overflowed?: boolean;
    truncated?: boolean;
  };
  activity?: JobActivityView;
  diagnostic?: JobDiagnostic | null;
  executionProfile?: ExecutionProfile;
  workspaceKey?: string;
  repoRootKey?: string;
  paramsSummary?: {
    model?: string | null;
    sandbox?: string | null;
    timeout_sec?: number;
    worktree?: boolean;
    worktree_path?: string;
  };
  meta?: {
    model?: string | null;
    effectiveSandbox?: string | null;
    worktree?: {
      path?: string;
      branch?: string;
      cleaned?: boolean;
      preserved?: boolean;
      changedFileCount?: number;
    };
  };
  boardItemId: string | null;
  boardLinkedItemId: string | null;
  error: string | null;
}

export interface MemberInstance {
  jobId: string;
  groupId: string | null;
  rootJobId: string;
  attempt: number;
  target: string;
  title: string;
  status: string;
  model: string | null;
  sandbox: string | null;
  worktreeBranch: string | null;
  worktreePath: string | null;
  stepCount: number;
  lastEventTitle: string | null;
  lastEventAt: string | null;
  heartbeatAgeMs: number | null;
  elapsedMs: number;
  resumable: boolean;
  hasWorktree: boolean;
  activity?: JobActivityView | null;
  diagnostic?: { category: string; headline: string } | null;
}

export interface MemberSummary {
  agentId: string;
  adapterId: string;
  displayName: string;
  activeCount: number;
  queuedCount: number;
  cancelFailedCount: number;
  completedCount: number;
  topRank: number;
  instances: MemberInstance[];
}

export interface AttentionItem {
  id: string;
  severity: "urgent" | "high" | "medium";
  kind: string;
  title: string;
  detail: string;
  jobId?: string;
  groupId?: string;
  boardItemId?: string;
  action?: string;
}

export interface DeliverySummary {
  reviewPending: number;
  rolledBack?: number;
  active: number;
  applied: number;
  cleanupRequired: number;
  cleaned: number;
  total: number;
}

export interface MonitorPolicy {
  applyApproval: "auto_after_verify" | "require_human";
  maxSandbox: string;
  corruptConfig: boolean;
  invalidApplyApproval: boolean;
}

export interface MonitorScope {
  kind: "recent" | "group" | "ungrouped";
  groupId: string | null;
  projectKey?: string | null;
  scopeConflict?: boolean;
}

export interface JobsStatusCounts {
  queued?: number;
  running?: number;
  cancelling?: number;
  cancel_failed?: number;
  succeeded?: number;
  failed?: number;
  timed_out?: number;
  cancelled?: number;
  interrupted?: number;
  [status: string]: number | undefined;
}

export interface ScopeJobsSummary {
  total: number;
  activeCount: number;
  counts: JobsStatusCounts;
}

export interface GlobalJobsSummary extends ScopeJobsSummary {
  storage?: string;
  maxConcurrent?: number;
}

export interface OverviewSnapshot {
  apiVersion: 2;
  server: { name: string; version: string };
  generatedAt: string;
  scope: MonitorScope;
  selectedJobId: string | null;
  activeJobs?: MonitorJob[];
  jobs: MonitorJob[];
  groups: GroupStats[];
  chains: ChainStats[];
  page: { nextCursor: string | null; hasMore: boolean };
  members: MemberSummary[];
  attention: AttentionItem[];
  workflowNotices?: Array<{
    groupId?: string;
    native?: string | null;
    quiet?: boolean;
    runId: string;
    kind: string;
    status: string;
    headline: string;
    jobs: number;
    completedMs: number;
  }>;
  actionQueue?: UnifiedActionItem[];
  deliverySummary: DeliverySummary;
  globalSummary?: GlobalJobsSummary;
  scopeSummary?: ScopeJobsSummary;
  summary?: GlobalJobsSummary | Record<string, unknown>;
  resources?: LightweightResourceSummary;
  projects?: ProjectSummaryItem[];
  recovery?: ProjectRecoverySnapshot;
  policy: MonitorPolicy;
  capabilities: {
    board: boolean;
    replay: boolean;
    delivery: boolean;
  };
}

export interface GroupListResult {
  groups: GroupStats[];
  ungroupedCount: number;
  totalGroups: number;
  nextCursor: string | null;
  hasMore: boolean;
}

export interface JobEventItem {
  seq: number;
  itemId?: string;
  ts: string;
  source?: string;
  kind: string;
  title: string;
  status?: string;
  text?: string;
  data?: unknown;
}

export interface JobEventsPayload {
  jobId: string;
  status: string;
  eventsExpired?: boolean;
  totalEvents: number;
  persistedEventCount: number;
  droppedEventCount: number;
  overflowed: boolean;
  afterSeq: number;
  nextSeq: number;
  byteOffset: number;
  nextByteOffset: number;
  hasMore: boolean;
  events: JobEventItem[];
}

export interface JobResultPayload {
  ok?: boolean;
  jobId: string;
  resultCommitted?: boolean;
  digestMismatch?: boolean;
  resultMissing?: boolean;
  resultExpired?: boolean;
  legacyUnverified?: boolean;
  error?: string;
  content?: string;
  offset?: number;
  limit?: number;
  totalChars?: number;
  hasMore?: boolean;
  nextOffset?: number;
}

export interface WorktreeDiffFile {
  code: string;
  relPath: string;
  openable?: boolean;
  absPath: string | null;
}

export interface WorktreeDiffPayload {
  available: boolean;
  reason?: string;
  path?: string;
  branch?: string;
  repoRoot?: string;
  baseCommit?: string;
  files?: WorktreeDiffFile[];
  totalFileCount?: number;
  filesTruncated?: boolean;
  diff?: string;
  truncated?: boolean;
  diffTruncated?: boolean;
}

export type JobDetailResult =
  | { part: "summary"; jobId: string; job: MonitorJob; chain: ChainStats; budgetUsage: BudgetUsage | null }
  | { part: "timeline"; jobId: string; events: JobEventsPayload }
  | { part: "output"; jobId: string; result: JobResultPayload }
  | { part: "diff"; jobId: string; worktreeDiff: WorktreeDiffPayload | null };

export interface CancelResult {
  jobId?: string;
  status: string;
  message?: string;
}

export interface ResumeResult {
  jobId?: string;
  status?: string;
  sessionId?: string;
}

export interface UserPreferences {
  theme: ThemePreference;
  fontScale: FontScale;
  reduceMotion: boolean;
}

export function fmtDuration(ms: number | null | undefined): string {
  const n = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  if (n < 60) return `${n}s`;
  const m = Math.floor(n / 60);
  const s = n % 60;
  if (m < 60) return `${m}m${String(s).padStart(2, "0")}s`;
  const h = Math.floor(m / 60);
  const rm = m % 60;
  return `${h}h${String(rm).padStart(2, "0")}m`;
}

export function fmtClock(iso: string | null | undefined): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toTimeString().slice(0, 8);
}

export function fmtTokens(usage: UsageTotals | JobUsage | null | undefined): string {
  const n = (v: number | null | undefined) => (v == null ? "未知" : v.toLocaleString());
  if (!usage) return "Token 未知";
  if ("source" in usage && usage.source === "unknown") return "Token 未知";
  const parts: string[] = [];
  if (usage.totalTokens != null) parts.push(`${n(usage.totalTokens)} tok`);
  if (usage.inputTokens != null || usage.outputTokens != null) {
    parts.push(`入 ${n(usage.inputTokens)} / 出 ${n(usage.outputTokens)}`);
  }
  return parts.join(" · ") || "Token 未知";
}

const flowLabels: Record<string, string> = {
  running: "执行中", paused: "已暂停", stopping: "停止中", cancelling: "取消中", pending: "等待依赖",
  succeeded: "已完成", skipped: "跳过", blocked: "需介入", failed: "失败", checking: "验证中",
  awaiting_delivery: "待人工交付", cancelled: "已取消", timed_out: "超时", interrupted: "已中断",
  passed: "验证通过", unknown: "未验证",
  applying: "交付待核对", rolling_back: "回滚待核对",
  held: "成果已暂存", revised: "已有返工版本", applied: "已交付", rolled_back: "已回滚",
};
export function flowLabel(status: string) {
  return Object.hasOwn(flowLabels, status) ? flowLabels[status] : status;
}

export function statusLabel(status: string): string {
  const map: Record<string, string> = {
    queued: "排队中",
    running: "运行中",
    cancelling: "取消中",
    cancel_failed: "取消未确认",
    succeeded: "已成功",
    failed: "失败",
    timed_out: "超时",
    interrupted: "中断",
    cancelled: "已取消",
  };
  return map[status] || status;
}

export function kindLabel(kind: string): string {
  const map: Record<string, string> = {
    status: "状态",
    reasoning: "思考",
    command: "命令",
    tool_call: "工具",
    tool_result: "返回",
    file_change: "改动",
    message: "回复",
    usage: "用量",
    worktree_baseline: "基线",
    raw: "原始",
  };
  return map[kind] || kind;
}

export function deliveryLabel(status: string | null | undefined): string {
  const map: Record<string, string> = {
    none: "无 Worktree",
    active: "执行中",
    preserved: "待审阅",
    reviewing: "审阅中",
    applied: "已应用",
    cleaned: "已清理",
    unknown: "状态未知",
  };
  return map[status || "none"] || String(status);
}

export function toSafeFileUri(absPath: string): string {
  const raw = String(absPath || "").trim();
  if (!raw || raw.includes("\0")) {
    throw new Error("Invalid file path.");
  }
  const norm = raw.replace(/\\/g, "/");
  const isWin = /^[A-Za-z]:\//.test(norm);
  const isPosix = norm.startsWith("/") && !norm.startsWith("//");
  if (!isWin && !isPosix) {
    throw new Error("Expected an absolute local file path.");
  }
  const parts = norm.split("/");
  if (parts.some((seg) => seg === "." || seg === "..")) {
    throw new Error("Refusing path traversal segments in file URI.");
  }
  const segs = parts.map((seg, idx) => (isWin && idx === 0 ? seg : encodeURIComponent(seg)));
  const encoded = segs.join("/");
  return encoded.startsWith("/") ? `file://${encoded}` : `file:///${encoded}`;
}

export function jobHasWorktree(job: MonitorJob | null | undefined): boolean {
  if (!job) return false;
  return Boolean(job.hasWorktree || (job.meta?.worktree?.path && !job.meta?.worktree?.cleaned));
}
