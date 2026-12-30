import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import {
  PROJECT_ROOT,
  getDataDir,
  getDbPath,
  getLogsDir,
  getJobsDir,
  getWorktreesDir,
  getLogMode,
  cleanupStaleTmpFiles,
  parsePositiveIntEnv,
} from "./lib/paths.mjs";
import { closeAllDbs } from "./lib/db.mjs";
import { GROUP_PATTERN } from "./lib/job_budget.mjs";
import {
  BUDGET_FIELDS,
  loadBridgeConfig,
  resolveUiConfig,
  getAdapterConfig,
  isAdapterEnabledInConfig,
} from "./core/config.mjs";
import { discoverModelsCatalog } from "./core/models.mjs";
import { validateArgsAgainstSchema as validateSchemaShared } from "./core/schema.mjs";
import {
  getCallerInfo,
  getSandboxPolicyInfo,
  getWorktreesSummary,
  assertCallGuard,
} from "./core/execution.mjs";
import { monitorStats } from "./lib/job_observation.mjs";
import {
  buildOverviewSnapshot,
  listMonitorGroups,
  getMonitorJobDetail,
} from "./lib/monitor/queries.mjs";
import { buildProjectRecoverySnapshot } from "./lib/monitor/recovery.mjs";
import { validateRecoveryArgs } from "./lib/monitor/contracts.mjs";
import { buildDetailedResourceSnapshot } from "./lib/monitor/resources.mjs";
import { listMonitorBoardItems, readMonitorBoardItem } from "./lib/monitor/board_queries.mjs";
import { appBoardPost, appBoardUpdate } from "./lib/monitor/commands.mjs";
import { buildGraphTimeline } from "./lib/monitor/replay.mjs";
import {
  listMonitorWorktrees,
  inspectMonitorWorktree,
  applyMonitorWorktree,
  integrateMonitorWorktrees,
  returnMonitorWorktree,
  cleanupMonitorWorktree,
} from "./lib/monitor/delivery.mjs";
import {
  buildMonitorModelsSnapshot,
  previewQuickDispatch,
  executeQuickDispatch,
  managePresetsFromMonitor,
  executeJobIntervention,
} from "./lib/monitor/intervene.mjs";
import {
  ensureSharedWebMonitor,
  getSharedWebMonitorStatus,
  buildTaskMonitorLinks,
} from "./lib/monitor/web_daemon.mjs";
import { BUILTIN_ADAPTERS, getDefaultRegistry } from "./adapters/index.mjs";
import {
  migrateLegacyJsonBoardToSqlite,
  getBoardSummary,
  postBoardItem,
  listBoardItems,
  readBoardItem,
  updateBoardItem,
  archiveBoardItems,
} from "./lib/board.mjs";
import {
  submitJob,
  getJobStatus,
  getJobEvents,
  getJobResult,
  getJobWorktreeDiff,
  cancelJob,
  cancelJobs,
  waitForJobs,
  listJobs,
  getJobsSummary,
  reconcileAllStaleActiveJobs,
  runToolWithPromote,
  resumeJobSession,
  getDefaultSyncWaitSec,
} from "./lib/jobs.mjs";
import {
  listManagedWorktrees,
  inspectManagedWorktree,
  integrateManagedWorktrees,
  applyManagedWorktree,
  cleanupManagedWorktree,
} from "./lib/worktrees.mjs";
import { BridgeError, buildStructuredErrorPayload } from "./lib/errors.mjs";

const SERVER_VERSION = (() => {
  try {
    return JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, "package.json"), "utf8")).version || "1.7.3";
  } catch {
    return "1.7.3";
  }
})();

const SERVER_INFO = {
  name: "agent-bridge",
  version: SERVER_VERSION,
};

const MONITOR_APP_URI = "ui://agent-bridge/monitor.html";
const MONITOR_APP_MIME = "text/html;profile=mcp-app";
const MONITOR_RESOURCE_META = {
  ui: { prefersBorder: false },
  "openai/ui": { availableDisplayModes: ["inline", "fullscreen"], preferredDisplayMode: "inline" },
};

// P1-08 + P2-R13: Negotiate MCP Apps UI support once during initial `initialize`
// from `capabilities.extensions["io.modelcontextprotocol/ui"]` (verifying mimeTypes if present).
let clientAdvertisedUiExtension = false;

function isCompatibleMcpAppMime(rawMime) {
  if (typeof rawMime !== "string") return false;
  const parts = rawMime
    .split(";")
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length === 0) return false;
  if (parts[0].toLowerCase() !== "text/html") return false;
  for (const param of parts.slice(1)) {
    const eq = param.indexOf("=");
    if (eq <= 0) continue;
    const key = param.slice(0, eq).trim().toLowerCase();
    const val = param
      .slice(eq + 1)
      .trim()
      .replace(/^["']|["']$/g, "")
      .toLowerCase();
    if (key === "profile" && val !== "mcp-app") {
      return false;
    }
  }
  return true;
}

function matchesMcpAppMime(uiExt) {
  if (!uiExt || typeof uiExt !== "object") return false;
  if (Array.isArray(uiExt.mimeTypes)) {
    if (uiExt.mimeTypes.length === 0) return false;
    return uiExt.mimeTypes.some((m) => isCompatibleMcpAppMime(m));
  }
  return true;
}

function detectClientUiExtension(initParams) {
  const exts = initParams?.capabilities?.extensions;
  if (exts && typeof exts === "object" && matchesMcpAppMime(exts["io.modelcontextprotocol/ui"])) {
    return true;
  }
  const exp = initParams?.capabilities?.experimental;
  if (exp && typeof exp === "object" && matchesMcpAppMime(exp["io.modelcontextprotocol/ui"])) {
    return true;
  }
  return false;
}

function isUiAppEnabled() {
  const uiCfg = resolveUiConfig();
  if (!uiCfg.enabled) return false;
  if (process.env.AGENT_BRIDGE_ENABLE_UI === "1") return true;
  return clientAdvertisedUiExtension;
}

function loadMonitorHtml() {
  const overridePath = process.env.AGENT_BRIDGE_MONITOR_HTML;
  const htmlPath = overridePath
    ? path.resolve(overridePath)
    : path.join(PROJECT_ROOT, "ui", "dist", "monitor.html");
  if (!fs.existsSync(htmlPath)) {
    throw new Error(
      `Monitor UI bundle not found at "${htmlPath}". Run \`npm --prefix ui run build\` to generate it.`
    );
  }
  return fs.readFileSync(htmlPath, "utf8");
}

const MAX_STDIN_LINE_BYTES = 4 * 1024 * 1024;
const MAX_CONCURRENT_SYNC_CALLS = 16;
const CONTROL_RESERVE = 4;
const CONTROL_TOOLS = new Set([
  "job_cancel", "app_job_cancel", "job_status", "bridge_status", "agent_list", "model_list", "job_list",
  "job_events", "job_result", "app_monitor_snapshot", "app_group_list", "bridge_monitor",
]);

class ProtocolError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

// Explicit MCP connection lifecycle state machine (ENG-04 / AB-015):
// NEW -> INITIALIZED -> READY -> DRAINING -> CLOSED
// Sending `notifications/initialized` while in NEW is ignored (never bypasses `initialize`!).
let connectionState = "NEW";
const activeSyncRequests = new Map();
let activeGeneralSyncCount = 0;

function isAcceptingRpc() {
  return connectionState === "INITIALIZED" || connectionState === "READY";
}

const SUPPORTED_PROTOCOL_VERSIONS = [
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
];

function makeRequestKey(id) {
  return `${typeof id}:${String(id)}`;
}

// Initialize dynamic Adapter Registry before accepting MCP requests (v1.6)
const registry = await getDefaultRegistry();
const ASYNC_TARGETS = registry.getAsyncTargetNames();
const AGENT_RECIPIENTS = [...registry.getValidAgentNames(), "all"];

const GROUP_ID = {
  type: "string", pattern: GROUP_PATTERN,
  description: "Explicit, case-sensitive local group. Resumes inherit the original group.",
};
const JOB_OPTIONS = {
  group_id: GROUP_ID,
  job_title: {
    type: "string",
    maxLength: 120,
    description:
      "Recommended short human-readable Bridge display title shown in Monitor and job summaries (sanitized; does not collide with adapter params like codex_review.title). Reuse the same job_title and group_id on idempotent retries.",
  },
  budget: {
    type: "object", additionalProperties: false,
    description: "Tighten execution limits. Accepted limits persist for the group or resume lineage.",
    properties: Object.fromEntries(Object.entries(BUDGET_FIELDS).map(([key, field]) =>
      [key, { type: "integer", minimum: field.minimum, maximum: 31536000 }])),
  },
};
import { rules as orchestrationRules } from "./core/orchestration.generated.mjs";
import { quotaSnapshot } from "./core/quota.mjs";
import { workflow, workflowTool } from "./lib/workflow/index.mjs";

const refreshQuotaSchema = {
  type: "boolean",
  description: "Explicitly ask the local Codex CLI for account rate limits. Default only reads cached quota. Unknown never means exhausted.",
};

const CORE_TOOLS = [
  workflowTool,
  {
    name: "bridge_status",
    description:
      "Inspect local Agent Bridge health: SQLite WAL storage path, config metadata, log mode, caller identity, call-depth & sandbox policy, all registered Adapter probe results, board/job/worktree summaries, and optional project cross-session recovery snapshot.",
    annotations: { readOnlyHint: true, openWorldHint: true },
    inputSchema: {
      type: "object",
      properties: {
        refresh_quota: refreshQuotaSchema,
        workspace: {
          type: "string",
          description: "Optional project/workspace path to include cross-session recovery context (unread workflow notices, active jobs, resumable failures, pending deliveries, blocked board items).",
        },
        include_recovery: {
          type: "boolean",
          description: "Set true to include cross-session recovery snapshot even without specifying workspace.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "agent_list",
    description:
      "List all registered Agent Bridge adapters (built-in and external plugins), their kinds (native-cli-agent, desktop-harness, model-provider), capabilities, exposed tools, and live probe health.",
    annotations: { readOnlyHint: true, openWorldHint: true },
    inputSchema: {
      type: "object",
      properties: { refresh_quota: refreshQuotaSchema },
      additionalProperties: false,
    },
  },
  {
    name: "model_list",
    description:
      "Discover available collaboration models across DSH (including imported third-party subscriptions with provider mapping), Codex, Antigravity, Claude Code, and OpenAI-compatible providers, together with configured static `@preset` aliases, favorites, recent successful models, capabilities, and caller-aware availability. Uses local config/cache by default (`refresh=false`); set `refresh=true` to explicitly probe configured HTTP/CLI endpoints.",
    annotations: { readOnlyHint: true, openWorldHint: true },
    inputSchema: {
      type: "object",
      properties: {
        adapter: {
          type: "string",
          description: "Optional adapter filter (e.g. dsh, codex, antigravity, claude-code, openai-compatible).",
        },
        capability: {
          type: "string",
          enum: ["review", "edit", "worktree", "resume", "streaming", "vision", "reasoning"],
          description: "Optional capability filter.",
        },
        refresh_quota: refreshQuotaSchema,
        refresh: {
          type: "boolean",
          description: "Explicitly refresh HTTP /models and CLI model catalogs (default: false; uses local config + cache).",
        },
        include_unavailable: {
          type: "boolean",
          description: "Include disabled, self-call blocked, or unreachable entries with explanation (default: false).",
        },
        detail: {
          type: "string",
          enum: ["compact", "full"],
          description: "Output density (default: compact).",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "job_submit",
    description:
      "Submit a persistent SQLite-backed asynchronous background job for any registered adapter tool running up to 1800s in a detached worker. Always pass a concise `job_title`; when dispatching 2+ related tasks in parallel, assign one shared semantic `group_id` (e.g. grp-<topic>-<ts>), use `worktree: true` for parallel writes, wait via `job_wait(group_id=...)`, and reuse the same `group_id`/`job_title` on idempotent retries.",
    inputSchema: {
      type: "object",
      required: ["target", "params"],
      properties: {
        ...JOB_OPTIONS,
        target: {
          type: "string",
          enum: ASYNC_TARGETS,
          description: "Target adapter runner to execute asynchronously.",
        },
        params: {
          type: "object",
          description:
            "Arguments validated against the target runner schema (supports timeout_sec up to 1800).",
        },
        idempotency_key: {
          type: "string",
          description:
            "Optional deduplication key scoped to (caller, target); conflicting params with the same key are rejected.",
        },
        notify_board: {
          type: "boolean",
          description:
            "If true, automatically post a summary report to the shared board inside the same SQLite transaction as committing terminal state.",
        },
        notify_to: {
          type: "string",
          enum: AGENT_RECIPIENTS,
          description: "Board recipient when notify_board=true (default: antigravity).",
        },
        board_item_id: {
          type: "string",
          description:
            "Optional existing Shared Board item ID to link with this job (automatically appends result/error comment on terminal state).",
        },
        allow_write_mark_done: { type: "boolean", description: "Explicitly allow mark_done for a write-capable job. Defaults to false." },
        on_success: {
          type: "string",
          enum: ["append_report", "mark_done"],
          description: "Action on linked `board_item_id` when job succeeds (default: append_report).",
        },
        on_failure: {
          type: "string",
          enum: ["append_report", "mark_blocked"],
          description: "Action on linked `board_item_id` when job fails/times out (default: append_report).",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "job_resume",
    description:
      "Safely resume a timed-out or completed job's session (automatically restoring adapter, session_id, managed worktree isolation, sandbox, model, Git common dir, lineage, and linked Board item). Supports Wait-then-Promote by default or immediate background submission via `async: true`.",
    inputSchema: {
      type: "object",
      required: ["job_id"],
      properties: {
        ...JOB_OPTIONS,
        job_id: { type: "string", description: "Source terminal job ID with captured session_id." },
        prompt: {
          type: "string",
          description: "Continuation instruction for the resumed session.",
        },
        timeout_sec: {
          type: "integer",
          minimum: 5,
          maximum: 1800,
          description: "Optional execution timeout override (timed-out jobs auto-escalate budget if omitted).",
        },
        wait_sec: {
          type: "integer",
          minimum: 1,
          maximum: 150,
          description: "Foreground wait window before promoting to background (ignored when async=true).",
        },
        async: {
          type: "boolean",
          description: "If true, immediately return queued jobId without foreground waiting (default: false).",
        },
        request_key: {
          type: "string",
          description: "Optional idempotency key to prevent duplicate resumes on retry/disconnect.",
        },
        notify_board: {
          type: "boolean",
          description: "Post a board summary report upon completion (default: false).",
        },
        notify_to: {
          type: "string",
          enum: AGENT_RECIPIENTS,
          description: "Board recipient when notify_board=true (default: antigravity).",
        },
        board_item_id: {
          type: "string",
          description: "Optional Board item ID to link (defaults to parent job's linked item if any).",
        },
        allow_write_mark_done: { type: "boolean", description: "Explicitly allow mark_done for a write-capable resume. Defaults to false." },
        on_success: {
          type: "string",
          enum: ["append_report", "mark_done"],
          description: "Action on linked board item upon success.",
        },
        on_failure: {
          type: "string",
          enum: ["append_report", "mark_blocked"],
          description: "Action on linked board item upon failure.",
        },
        unlink_board: {
          type: "boolean",
          description:
            "If true, do not inherit the parent job's linked board_item_id (useful if the old board item was archived).",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "job_wait",
    description: "Wait for any/all terminal states in job_ids or a frozen group snapshot. Returns summaries only. Timeout or disconnect never cancels jobs.",
    annotations: { readOnlyHint: true, openWorldHint: false },
    inputSchema: {
      type: "object",
      oneOf: [{ required: ["job_ids"] }, { required: ["group_id"] }],
      properties: {
        job_ids: { type: "array", items: { type: "string" }, minItems: 1 },
        group_id: GROUP_ID,
        mode: { type: "string", enum: ["all", "any"], default: "all" },
        wait_sec: { type: "integer", minimum: 1, maximum: 150, default: 90 },
      },
      additionalProperties: false,
    },
  },
  {
    name: "job_status",
    description:
      "Inspect status, live progress summary, captured sessionId, four-state verified process liveness, elapsed time, worktree metadata, notification status, and error state of a job.",
    annotations: { readOnlyHint: true, openWorldHint: false },
    inputSchema: {
      type: "object",
      required: ["job_id"],
      properties: {
        job_id: { type: "string", description: "Job ID returned by job_submit or a Wait-then-Promote call." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "job_events",
    description:
      "Read incremental live execution events (thinking/reasoning, commands, tool calls, file changes, token usage, status) for a running or completed job from its JSONL event stream.",
    annotations: { readOnlyHint: true, openWorldHint: false },
    inputSchema: {
      type: "object",
      required: ["job_id"],
      properties: {
        job_id: { type: "string", description: "Job ID to inspect." },
        after_seq: {
          type: "integer",
          minimum: 0,
          description: "Return only events with seq > after_seq (default: 0).",
        },
        byte_offset: {
          type: "integer",
          minimum: 0,
          description:
            "Optional incremental byte cursor (pass previous `nextByteOffset` to read only newly appended JSONL bytes).",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 500,
          description: "Max events per call (default: 100, max: 500).",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "job_result",
    description:
      "Read paginated full output text and metadata of a completed (or failed) asynchronous background job.",
    annotations: { readOnlyHint: true, openWorldHint: false },
    inputSchema: {
      type: "object",
      required: ["job_id"],
      properties: {
        job_id: { type: "string", description: "Job ID returned by job_submit." },
        offset: {
          type: "integer",
          minimum: 0,
          description: "Character offset for pagination (default: 0).",
        },
        limit: {
          type: "integer",
          minimum: 100,
          maximum: 48000,
          description: "Max characters to return per page (default: 16000, max: 48000).",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "job_cancel",
    description:
      "Cancel one job or a group snapshot with per-job results and partial failures. For each job, verifies process identity before killing to prevent PID-reuse mis-kills, and reports truthful `cancelled` or `cancel_failed` status.",
    inputSchema: {
      type: "object",
      oneOf: [{ required: ["job_id"] }, { required: ["group_id"] }],
      properties: {
        group_id: GROUP_ID,
        job_id: { type: "string", description: "Job ID to cancel." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "job_list",
    description:
      "List recent and active asynchronous background jobs with optional status/target and exact group_id filters.",
    annotations: { readOnlyHint: true, openWorldHint: false },
    inputSchema: {
      type: "object",
      properties: {
        group_id: GROUP_ID,
        status: {
          type: "string",
          enum: [
            "queued",
            "running",
            "cancelling",
            "succeeded",
            "failed",
            "timed_out",
            "cancelled",
            "cancel_failed",
            "interrupted",
          ],
          description: "Optional status filter.",
        },
        target: {
          type: "string",
          enum: ASYNC_TARGETS,
          description: "Optional target filter.",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 100,
          description: "Max items to return (default: 20, max: 100).",
        },
        detail: {
          type: "string",
          enum: ["minimal", "normal", "full"],
          description:
            "Response verbosity: 'minimal' returns compact job summaries to save tokens; 'normal' omits bulky progress/meta blobs; 'full' (default) returns complete job views.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "worktree_list",
    description:
      "List Bridge-managed Git worktrees with lifecycle status (active, preserved, reviewing, applied, cleanup_required, cleaned), disk presence, and active job occupancy.",
    annotations: { readOnlyHint: true, openWorldHint: false },
    inputSchema: {
      type: "object",
      properties: {
        status: {
          type: "string",
          enum: ["active", "preserved", "reviewing", "applied", "cleanup_required", "cleaned"],
          description: "Optional status filter.",
        },
        repo_root: { type: "string", description: "Optional source repository path filter." },
        limit: { type: "integer", minimum: 1, maximum: 200, description: "Max items (default: 50)." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "worktree_inspect",
    description:
      "Inspect a Bridge-managed Git worktree for review/delivery: commits since baseCommit, changed files, bounded patch diff, safe previews of untracked new files, and target repository merge/apply conflict preflight.",
    annotations: { readOnlyHint: true, openWorldHint: false },
    inputSchema: {
      type: "object",
      properties: {
        job_id: { type: "string", description: "Job ID associated with the worktree." },
        worktree_path: { type: "string", description: "Absolute managed worktree path." },
        include_patch: { type: "boolean", description: "Include unified diff patch (default: true)." },
        include_untracked: { type: "boolean", description: "Include safe previews of untracked new files (default: true)." },
        max_files: { type: "integer", minimum: 1, maximum: 500, description: "Max files listed (default: 100)." },
        max_diff_chars: { type: "integer", minimum: 1000, maximum: 120000, description: "Max diff characters (default: 48000)." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "worktree_integrate",
    description: "Rehearse ordered changes from one repository or create an isolated integration worktree for joint tests. Deliver separately with worktree_apply after verification.",
    inputSchema: {
      type: "object",
      oneOf: ["worktree_paths", "job_ids", "group_id"].map((key) => ({ required: [key] })),
      properties: {
        worktree_paths: { type: "array", minItems: 1, items: { type: "string", minLength: 1 } },
        job_ids: { type: "array", minItems: 1, items: { type: "string", minLength: 1 } },
        group_id: { type: "string", pattern: GROUP_PATTERN },
        strategy: { type: "string", enum: ["auto", "merge", "patch"], default: "auto" },
        dry_run: { type: "boolean", default: true },
      },
      additionalProperties: false,
    },
  },
  {
    name: "worktree_apply",
    description:
      "Preview or apply changes from a Bridge-managed Git worktree back into its source repository. Defaults to `dry_run: true` (preflight conflict check only); pass `dry_run: false` to apply and mark worktree `applied`. Requires clean target repo, no active jobs, and workspace-write policy. For v1.19 workflow candidates use workflow action=deliver instead.",
    inputSchema: {
      type: "object",
      properties: {
        job_id: { type: "string", description: "Job ID associated with the worktree." },
        worktree_path: { type: "string", description: "Absolute managed worktree path." },
        approval_token: { type: "string", description: "One-time token from the human operator's local CLI, required for formal apply under require_human." },
        strategy: {
          type: "string",
          enum: ["auto", "merge", "patch"],
          description: "Apply strategy: 'auto' (merge commits or apply patch + untracked files), 'merge', or 'patch'.",
        },
        dry_run: {
          type: "boolean",
          description: "If true (default), run conflict preflight and return plan without modifying target repo.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "worktree_cleanup",
    description:
      "Safely remove a Bridge-managed Git worktree and its collab/* branch. Refuses if active jobs occupy it, or if unapplied changes remain (unless status is `applied` or `force: true`).",
    inputSchema: {
      type: "object",
      properties: {
        job_id: { type: "string", description: "Job ID associated with the worktree." },
        worktree_path: { type: "string", description: "Absolute managed worktree path." },
        force: {
          type: "boolean",
          description: "Force discard unapplied changes and remove worktree/branch (default: false).",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "board_post",
    description:
      "Post a task, handoff, research report, or code review onto the SQLite WAL shared collaboration board. Sender identity is enforced server-side and title/tags/content are secret-redacted.",
    inputSchema: {
      type: "object",
      required: ["title", "content"],
      properties: {
        title: { type: "string", description: "Short descriptive title." },
        content: {
          type: "string",
          description:
            "Markdown content including workspace path, branch/worktree, key changes, and verification commands. For structured handoffs, include an optional `<!-- agent-bridge:handoff:v1 -->` fenced JSON block with goal, completed, changed_files, verification, remaining, and suggested_next_agent.",
        },
        to: {
          type: "string",
          enum: AGENT_RECIPIENTS,
          description: "Target agent (default: all).",
        },
        kind: {
          type: "string",
          enum: ["task", "handoff", "review", "report", "note"],
          description: "Item category (default: handoff).",
        },
        workspace: { type: "string", description: "Optional associated workspace path." },
        tags: { type: "array", items: { type: "string" }, description: "Optional tags." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "board_list",
    description:
      "List items on the SQLite WAL shared collaboration board with indexed workspace filtering.",
    annotations: { readOnlyHint: true, openWorldHint: false },
    inputSchema: {
      type: "object",
      properties: {
        to: { type: "string", description: "Filter by recipient agent or all." },
        from: { type: "string", description: "Filter by sender." },
        status: {
          type: "string",
          enum: ["open", "in_progress", "blocked", "done"],
          description: "Filter by status.",
        },
        kind: {
          type: "string",
          enum: ["task", "handoff", "review", "report", "note"],
          description: "Filter by category.",
        },
        workspace: { type: "string", description: "Filter by workspace path." },
        include_archived: {
          type: "boolean",
          description: "Include archived items (default: false).",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 100,
          description: "Max items to return (default: 20, max: 100).",
        },
        detail: {
          type: "string",
          enum: ["minimal", "normal", "full"],
          description:
            "Response verbosity: 'minimal' returns compact job summaries to save tokens; 'normal' omits bulky progress/meta blobs; 'full' (default) returns complete job views.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "board_read",
    description:
      "Read the full content and comment thread of a specific shared board item by ID.",
    annotations: { readOnlyHint: true, openWorldHint: false },
    inputSchema: {
      type: "object",
      required: ["id"],
      properties: {
        id: { type: "string", description: "Board item ID." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "board_update",
    description:
      "Atomically update status, reassign recipient, or append a comment to a shared board item. Supports optimistic-lock expected_revision check.",
    inputSchema: {
      type: "object",
      required: ["id"],
      properties: {
        id: { type: "string", description: "Board item ID." },
        status: {
          type: "string",
          enum: ["open", "in_progress", "blocked", "done"],
          description: "New status.",
        },
        to: {
          type: "string",
          enum: AGENT_RECIPIENTS,
          description: "Optionally reassign recipient.",
        },
        comment: {
          type: "string",
          description: "Optional progress update, result summary, or review note to append.",
        },
        expected_revision: {
          type: "integer",
          minimum: 1,
          description: "Optional optimistic concurrency check against item.revision.",
        },
        claim: {
          type: "boolean",
          description:
            "Atomically claim this board item for the calling agent (sets claimed_by/claimed_at and status='in_progress'; rejects if already claimed by another active agent).",
        },
        release_claim: {
          type: "boolean",
          description:
            "Release the active claim on this board item (only allowed by the current claim holder unless paired with status reassignment).",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "board_archive",
    description:
      "Atomically archive completed or specified board items inside a single SQLite WAL transaction.",
    inputSchema: {
      type: "object",
      properties: {
        ids: {
          type: "array",
          items: { type: "string" },
          description: "Optional explicit list of board item IDs to archive (empty array is a safe no-op).",
        },
        status: {
          type: "string",
          enum: ["done", "open", "in_progress", "blocked", "all"],
          description: "Status filter when `ids` is not provided (default: done).",
        },
        older_than_days: {
          type: "integer",
          minimum: 0,
          description: "Only archive items older than this many days (default: 0).",
        },
      },
      additionalProperties: false,
    },
  },
];

const UI_TOOLS = [
  {
    name: "bridge_monitor",
    title: "Agent Bridge · 任务动态",
    description:
      "Open a live task view in an MCP App. Pass group_id once after submitting related jobs to show just that group. Pass job_id to focus a specific task. View published summaries, tool steps and results, or open the workbench for delivery and intervention.",
    annotations: { readOnlyHint: true, openWorldHint: false },
    _meta: {
      ui: { resourceUri: MONITOR_APP_URI },
      "openai/ui": { entrypoints: [{ type: "thread" }] },
      "com.google.antigravity/ui": {
        entrypoints: [
          { type: "aux_pane", title: "Agent Bridge", hideFloatingComposer: true },
          { type: "global", title: "Agent Bridge" },
        ],
      },
    },
    inputSchema: {
      type: "object",
      properties: {
        group_id: { type: "string", pattern: GROUP_PATTERN, description: "Show only the tasks in this group." },
        job_id: {
          type: "string",
          description: "Focus a single task. With group_id, the task must belong to that group.",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 100,
          description: "Number of recent jobs to load initially (default: 30).",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "app_monitor_snapshot",
    description:
      "App-only polling endpoint for the Agent Bridge Monitor UI (hidden from model, zero model token overhead). Supports mode='overview' (zero-Git lightweight SQLite projection) and mode='legacy' (default for backward compatibility).",
    annotations: { readOnlyHint: true, openWorldHint: false },
    _meta: {
      ui: { visibility: ["app"] },
    },
    inputSchema: {
      type: "object",
      properties: {
        mode: {
          type: "string",
          enum: ["legacy", "overview", "resources", "recovery", "models", "dispatch_preview"],
          description: "Snapshot projection mode (default: legacy).",
        },
        group_id: { type: "string", pattern: GROUP_PATTERN, description: "Filter by exact case-sensitive group_id (overview mode)." },
        ungrouped: { type: "boolean", description: "Show only jobs without a group_id (mutually exclusive with group_id)." },
        project_key: { type: "string", description: "Optional canonical project/repo key filter (overview/recovery mode)." },
        workspace: { type: "string", description: "Optional workspace path filter (overview/recovery mode)." },
        force_disk_refresh: { type: "boolean", description: "Force fresh disk scan when mode='resources'." },
        adapter: { type: "string", description: "Optional adapter filter when mode='models'." },
        capability: { type: "string", description: "Optional capability filter when mode='models'." },
        refresh_quota: refreshQuotaSchema,
        refresh: { type: "boolean", description: "Force live model catalog probe when mode='models'." },
        include_unavailable: { type: "boolean", description: "Include unavailable models when mode='models'." },
        spec: { type: "string", description: "Selector shortcut (@preset[:intensity]|runner[:intensity]|model) when mode='dispatch_preview'." },
        prompt: { type: "string", description: "Draft prompt when mode='dispatch_preview'." },
        target: { type: "string", description: "Explicit target tool when mode='dispatch_preview'." },
        model: { type: "string", description: "Explicit model override when mode='dispatch_preview'." },
        provider: { type: "string", description: "Explicit provider override when mode='dispatch_preview'." },
        intensity: { type: "string", description: "Requested semantic or native intensity when mode='dispatch_preview'." },
        explicit_auto_override: { type: "boolean", description: "Explicitly override spec/preset intensity back to runner default when intensity='auto'." },
        write: { type: "boolean", description: "Preview isolated-write mode when mode='dispatch_preview'." },
        cwd: { type: "string", description: "Target working directory when mode='dispatch_preview'." },
        timeout_sec: { type: "integer", minimum: 5, maximum: 1800, description: "Optional timeout override when mode='dispatch_preview'." },
        job_title: { type: "string", description: "Optional job title when mode='dispatch_preview'." },
        allow_default_intensity: { type: "boolean", description: "Explicitly allow runner default fallback on unsupported intensity when mode='dispatch_preview'." },
        cursor: { type: "string", description: "Keyset pagination cursor returned by previous overview snapshot." },
        job_id: { type: "string", description: "Currently selected job ID." },
        after_seq: { type: "integer", minimum: 0, description: "Incremental event cursor (legacy mode)." },
        byte_offset: { type: "integer", minimum: 0, description: "Incremental JSONL byte cursor (legacy mode)." },
        limit: { type: "integer", minimum: 1, maximum: 100, description: "Recent jobs limit." },
        include_result: { type: "boolean", description: "Include paginated result for selected job (legacy mode)." },
        result_offset: { type: "integer", minimum: 0, description: "Result pagination offset (legacy mode)." },
        result_limit: { type: "integer", minimum: 100, maximum: 48000, description: "Result page size (legacy mode)." },
        include_diff: { type: "boolean", description: "Include managed worktree git diff (legacy mode)." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "app_group_list",
    description: "App-only paginated group directory with full group metrics and budget projections.",
    annotations: { readOnlyHint: true, openWorldHint: false },
    _meta: {
      ui: { visibility: ["app"] },
    },
    inputSchema: {
      type: "object",
      properties: {
        cursor: { type: "string", description: "Keyset pagination cursor." },
        limit: { type: "integer", minimum: 1, maximum: 100, description: "Page size (default: 30)." },
        query: { type: "string", description: "Optional case-insensitive group_id filter." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "app_job_detail",
    description: "App-only on-demand job detail endpoint (part: summary | timeline | output | diff).",
    annotations: { readOnlyHint: true, openWorldHint: false },
    _meta: {
      ui: { visibility: ["app"] },
    },
    inputSchema: {
      type: "object",
      required: ["job_id", "part"],
      properties: {
        job_id: { type: "string", description: "Target job ID." },
        part: { type: "string", enum: ["summary", "timeline", "output", "diff"], description: "Detail slice to fetch." },
        after_seq: { type: "integer", minimum: 0, description: "Incremental event cursor (timeline)." },
        byte_offset: { type: "integer", minimum: 0, description: "Incremental JSONL byte cursor (timeline)." },
        offset: { type: "integer", minimum: 0, description: "Character offset (output)." },
        limit: { type: "integer", minimum: 1, maximum: 48000, description: "Page size (events or output chars)." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "app_board_list",
    description: "App-only Shared Board list with group linkage union, search, filters, and persistent seq watermark.",
    annotations: { readOnlyHint: true, openWorldHint: false },
    _meta: { ui: { visibility: ["app"] } },
    inputSchema: {
      type: "object",
      properties: {
        group_id: { type: "string", pattern: GROUP_PATTERN },
        ungrouped: { type: "boolean" },
        project_key: { type: "string" },
        from: { type: "string" },
        to: { type: "string" },
        status: { type: "string", enum: ["open", "in_progress", "blocked", "done"] },
        kind: { type: "string", enum: ["task", "handoff", "review", "report", "note"] },
        workspace: { type: "string" },
        query: { type: "string" },
        include_archived: { type: "boolean" },
        after_seq: { type: "integer", minimum: 0 },
        through_seq: { type: "integer", minimum: 0 },
        scope_signature: { type: "string" },
        cursor: { type: "string" },
        limit: { type: "integer", minimum: 1, maximum: 100 },
      },
      additionalProperties: false,
    },
  },
  {
    name: "app_board_read",
    description: "App-only Shared Board item reader with full content, comments, board_events history, and linked jobs.",
    annotations: { readOnlyHint: true, openWorldHint: false },
    _meta: { ui: { visibility: ["app"] } },
    inputSchema: {
      type: "object",
      required: ["id"],
      properties: {
        id: { type: "string" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "app_board_post",
    description: "App-only idempotent Shared Board post command with strict parameter allowlist.",
    _meta: { ui: { visibility: ["app"] } },
    inputSchema: {
      type: "object",
      required: ["title", "content", "request_key"],
      properties: {
        title: { type: "string" },
        content: { type: "string" },
        to: { type: "string", enum: AGENT_RECIPIENTS },
        kind: { type: "string", enum: ["task", "handoff", "review", "report", "note"] },
        tags: { type: "array", items: { type: "string" } },
        workspace: { type: "string" },
        job_id: { type: "string" },
        request_key: { type: "string" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "app_board_update",
    description: "App-only Shared Board update command requiring expected_revision optimistic lock.",
    _meta: { ui: { visibility: ["app"] } },
    inputSchema: {
      type: "object",
      required: ["id", "expected_revision"],
      properties: {
        id: { type: "string" },
        expected_revision: { type: "integer", minimum: 1 },
        comment: { type: "string" },
        status: { type: "string", enum: ["open", "in_progress", "blocked", "done"] },
        to: { type: "string", enum: AGENT_RECIPIENTS },
        claim: { type: "boolean" },
        release_claim: { type: "boolean" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "app_graph_timeline",
    description: "App-only factual collaboration graph and deterministic replay event timeline.",
    annotations: { readOnlyHint: true, openWorldHint: false },
    _meta: { ui: { visibility: ["app"] } },
    inputSchema: {
      type: "object",
      properties: {
        group_id: { type: "string", pattern: GROUP_PATTERN },
        ungrouped: { type: "boolean" },
        project_key: { type: "string" },
        root_job_id: { type: "string" },
        job_id: { type: "string" },
        until: { type: "string" },
        window: { type: "string", enum: ["oldest", "latest"] },
        after_event_id: { type: "string" },
        window_fingerprint: { type: "string" },
        known_total: { type: "integer", minimum: 0 },
        offset: { type: "integer", minimum: 0 },
        limit: { type: "integer", minimum: 1, maximum: 500 },
      },
      additionalProperties: false,
    },
  },
  {
    name: "app_worktree_list",
    description: "App-only zero-Git metadata projection of managed worktrees with delivery counts and policy summary.",
    annotations: { readOnlyHint: true, openWorldHint: false },
    _meta: { ui: { visibility: ["app"] } },
    inputSchema: {
      type: "object",
      properties: {
        group_id: { type: "string", pattern: GROUP_PATTERN },
        ungrouped: { type: "boolean" },
        project_key: { type: "string" },
        status: { type: "string", enum: ["review_pending", "active", "preserved", "reviewing", "applied", "cleanup_required", "cleaned"] },
        cursor: { type: "string" },
        limit: { type: "integer", minimum: 1, maximum: 100 },
      },
      additionalProperties: false,
    },
  },
  {
    name: "app_worktree_inspect",
    description: "App-only explicit managed worktree inspection returning diffs, commits, untracked previews, preflight, snapshotFingerprint, and (when not observe_only) cleanup review_id.",
    annotations: { readOnlyHint: false, openWorldHint: false },
    _meta: { ui: { visibility: ["app"] } },
    inputSchema: {
      type: "object",
      required: ["worktree_path"],
      properties: {
        worktree_path: { type: "string" },
        include_patch: { type: "boolean" },
        include_untracked: { type: "boolean" },
        observe_only: { type: "boolean" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "app_worktree_apply",
    description: "App-only preflight (dry_run=true -> issues review_id) or formal delivery (dry_run=false -> enforces review_id & policy.applyApproval).",
    _meta: { ui: { visibility: ["app"] } },
    inputSchema: {
      type: "object",
      required: ["worktree_path"],
      properties: {
        worktree_path: { type: "string" },
        strategy: { type: "string", enum: ["auto", "merge", "patch"] },
        dry_run: { type: "boolean" },
        review_id: { type: "string" },
        approval_token: { type: "string" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "app_worktree_integrate",
    description: "App-only ordered multi-worktree integration dry-run preview (issues review_id) or formal Integration Worktree assembly (not yet applied to target).",
    _meta: { ui: { visibility: ["app"] } },
    inputSchema: {
      type: "object",
      required: ["worktree_paths"],
      properties: {
        worktree_paths: { type: "array", items: { type: "string" }, minItems: 1 },
        strategy: { type: "string", enum: ["auto", "merge", "patch"] },
        dry_run: { type: "boolean" },
        review_id: { type: "string" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "app_worktree_return",
    description: "App-only atomic review return: records review comment on linked Board item (with expected_revision) and resumes session in original worktree.",
    _meta: { ui: { visibility: ["app"] } },
    inputSchema: {
      type: "object",
      required: ["job_id", "comment", "request_key"],
      properties: {
        job_id: { type: "string" },
        comment: { type: "string" },
        request_key: { type: "string" },
        expected_revision: { type: "integer", minimum: 1 },
        timeout_sec: { type: "integer", minimum: 5, maximum: 1800 },
      },
      additionalProperties: false,
    },
  },
  {
    name: "app_worktree_cleanup",
    description: "App-only safe managed worktree cleanup (strictly force=false, requires review_id).",
    _meta: { ui: { visibility: ["app"] } },
    inputSchema: {
      type: "object",
      required: ["worktree_path", "review_id"],
      properties: {
        worktree_path: { type: "string" },
        review_id: { type: "string" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "app_job_cancel",
    description: "App-only endpoint to cancel an active job from the Monitor UI.",
    _meta: {
      ui: { visibility: ["app"] },
    },
    inputSchema: {
      type: "object",
      required: ["job_id"],
      properties: {
        job_id: { type: "string", description: "Job ID to cancel." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "app_job_resume",
    description: "App-only endpoint to resume a timed-out or finished job's session from the Monitor UI.",
    _meta: {
      ui: { visibility: ["app"] },
    },
    inputSchema: {
      type: "object",
      required: ["job_id"],
      properties: {
        ...JOB_OPTIONS,
        request_key: { type: "string" },
        job_id: { type: "string", description: "Source job ID with captured session_id." },
        prompt: { type: "string", description: "Optional continuation prompt." },
        timeout_sec: { type: "integer", minimum: 5, maximum: 1800, description: "Optional timeout override." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "app_preset_manage",
    description: "App-only locked, hash-checked preset and favorite editor for the Monitor UI.",
    _meta: {
      ui: { visibility: ["app"] },
    },
    inputSchema: {
      type: "object",
      required: ["action"],
      properties: {
        action: { type: "string", enum: ["upsert", "delete", "favorite"] },
        name: { type: "string", description: "Preset name (without @) for upsert/delete." },
        spec: {
          type: "object",
          properties: {
            target: { type: "string" },
            provider: { type: "string" },
            model: { type: "string" },
            intensity: { type: "string" },
            reasoning_effort: { type: "string" },
            effort: { type: "string" },
            label: { type: "string" },
            description: { type: "string" },
            favorite: { type: "boolean" },
          },
          additionalProperties: false,
        },
        entry: { type: "string", description: "Favorite entry (@preset or canonicalId) for favorite action." },
        enabled: { type: "boolean", description: "Set favorite on/off (default: true)." },
        clear_inherited_presets: {
          type: "array",
          items: { type: "string" },
          description: "Optional list of preset names/aliases whose favorite star should also be cleared when unstarring a model.",
        },
        expected_raw_hash: { type: "string", description: "Optimistic concurrency hash from latest models/presets read." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "app_quick_dispatch",
    description: "App-only Quick Dispatch endpoint using shared core/dispatch.mjs (default read-only, optional isolated-write).",
    _meta: {
      ui: { visibility: ["app"] },
    },
    inputSchema: {
      type: "object",
      required: ["prompt"],
      properties: {
        spec: { type: "string" },
        prompt: { type: "string" },
        target: { type: "string" },
        model: { type: "string" },
        provider: { type: "string" },
        intensity: { type: "string" },
        explicit_auto_override: { type: "boolean" },
        reasoning_effort: { type: "string" },
        effort: { type: "string" },
        write: { type: "boolean" },
        cwd: { type: "string" },
        timeout_sec: { type: "integer", minimum: 5, maximum: 1800 },
        group_id: { type: "string", pattern: GROUP_PATTERN },
        job_title: { type: "string" },
        allow_default_intensity: { type: "boolean" },
        expected_raw_hash: { type: "string", description: "Optimistic config rawHash captured at preview time." },
        expected_plan_digest: { type: "string", description: "Resolved dispatch plan digest captured at preview time." },
        request_key: { type: "string" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "app_job_intervene",
    description: "App-only 4-action real-time intervention endpoint (resume | redirect | retry | handoff).",
    _meta: {
      ui: { visibility: ["app"] },
    },
    inputSchema: {
      type: "object",
      required: ["action", "job_id"],
      properties: {
        action: { type: "string", enum: ["resume", "redirect", "retry", "handoff"] },
        job_id: { type: "string" },
        prompt: { type: "string" },
        spec: { type: "string" },
        target: { type: "string" },
        model: { type: "string" },
        provider: { type: "string" },
        intensity: { type: "string" },
        explicit_auto_override: { type: "boolean" },
        reasoning_effort: { type: "string" },
        effort: { type: "string" },
        write: { type: "boolean" },
        cwd: { type: "string" },
        timeout_sec: { type: "integer", minimum: 5, maximum: 1800 },
        group_id: { type: "string", pattern: GROUP_PATTERN },
        job_title: { type: "string" },
        to: { type: "string", enum: AGENT_RECIPIENTS },
        goal: { type: "string" },
        dispatch_followup: { type: "boolean" },
        fallback_relaunch: { type: "boolean" },
        allow_default_intensity: { type: "boolean" },
        expected_raw_hash: { type: "string", description: "Optimistic config rawHash captured at preview time." },
        expected_plan_digest: { type: "string", description: "Resolved dispatch plan digest captured at preview time." },
        request_key: { type: "string" },
      },
      additionalProperties: false,
    },
  },
];

// These controls belong to the bridge, never to the adapter payload.
const RUNNER_TOOLS = registry.getAllToolDefinitions().map((tool) => {
  if (!BUILTIN_ADAPTERS.includes(registry.getToolEntry(tool.name).adapter)) return tool;
  const schema = tool.inputSchema;
  return { ...tool, inputSchema: { ...schema, properties: { ...schema.properties, ...JOB_OPTIONS } } };
});
const BASE_TOOLS = [...CORE_TOOLS, ...RUNNER_TOOLS];

const TASK_VIEW_TOOLS = new Set([
  "job_submit", "job_resume",
  ...RUNNER_TOOLS.filter((tool) => ASYNC_TARGETS.includes(tool.name) &&
    BUILTIN_ADAPTERS.includes(registry.getToolEntry(tool.name).adapter)).map((tool) => tool.name),
]);

function shouldAttachTaskViewResource() {
  if (!isUiAppEnabled()) return false;
  const uiCfg = resolveUiConfig();
  return uiCfg.taskDisplay === "inline" || uiCfg.taskDisplay === "auto";
}

function getActiveTools() {
  if (!isUiAppEnabled()) return BASE_TOOLS;
  const attachTaskView = shouldAttachTaskViewResource();
  return [...CORE_TOOLS, ...UI_TOOLS, ...RUNNER_TOOLS].map((tool) => {
    if (!attachTaskView || !TASK_VIEW_TOOLS.has(tool.name)) return tool;
    return { ...tool, _meta: { ...tool._meta, ui: { ...tool._meta?.ui, resourceUri: MONITOR_APP_URI } } };
  });
}

function getActiveTool(name) {
  return getActiveTools().find((t) => t.name === name) || null;
}

const SERVER_INSTRUCTIONS = [
  orchestrationRules,
  `Local Agent Bridge v${SERVER_VERSION} (SQLite WAL + plugin Adapter Registry + Wait-then-Promote + job_resume + Worktree delivery loop + Board linkage) exposing ${ASYNC_TARGETS.join(", ")}.`,
  "Discovery: call `model_list` (unified model catalog, DSH third-party subscriptions, `@preset` aliases & caller-aware availability) or `agent_list` / `bridge_status` to inspect adapters and health.",
  "Wait-then-Promote & Live Visibility: all adapter calls run in detached workers with 15s heartbeats and JSONL event streaming. Direct calls wait up to ~110s (`wait_sec`), support `request_key` idempotency, and seamlessly promote to background returning `jobId` without killing the worker. Use `job_events(job_id, after_seq, byte_offset)` to inspect progress.",
  "Autonomous Recovery: call `job_resume(job_id, prompt)` to safely resume timed-out or completed sessions while automatically restoring adapter, managed worktree, sandbox, model, lineage, and linked board items.",
  "For feature workflows use workflow action=acceptance, rework only on request, then compare. Use deliver or rollback in two phases, preview first and confirm with review_id only after explicit approval. Never self-approve.",
  "Worktree Delivery Closed-Loop: after delegating parallel edits with `sandbox='workspace-write'` and `worktree=true`, use `worktree_list`, `worktree_inspect` and `worktree_apply(dry_run=true/false)` for sequential commits. For parallel patches use `worktree_integrate`, verify the combined worktree, then apply it before `worktree_cleanup`.",
  "Board Linkage: pass `board_item_id`, `on_success`, `on_failure` to `job_submit`/`job_resume`, and use `board_update(claim=true)` for atomic multi-agent task claiming.",
].join(" ");

function validateArgsAgainstSchema(tool, args) {
  return validateSchemaShared(tool, args, (msg) => new ProtocolError(-32602, msg));
}

function sendMessage(msg) {
  try {
    process.stdout.write(JSON.stringify(msg) + "\n");
  } catch (err) {
    process.stderr.write(`[agent-bridge] stdout write error: ${err.message}\n`);
  }
}

function sendResult(id, result) {
  sendMessage({ jsonrpc: "2.0", id, result });
}

function sendError(id, code, message, data) {
  const error = { code, message };
  if (data !== undefined) error.data = data;
  sendMessage({ jsonrpc: "2.0", id, error });
}

async function buildMonitorSnapshot({
  job_id,
  after_seq = 0,
  byte_offset = 0,
  limit = 30,
  include_result = false,
  result_offset = 0,
  result_limit = 24000,
  include_diff = false,
} = {}) {
  // P2-04: compact=true strips bulky structuredOutput/deniedActions from list rows
  const jobs = await listJobs({ limit, compact: true });
  const activeStatuses = new Set(["queued", "running", "cancelling", "cancel_failed"]);

  let selectedJobId = null;
  if (job_id) {
    if (jobs.some((j) => j.jobId === job_id)) {
      selectedJobId = job_id;
    } else {
      // P2-06: Explicitly requested job outside top `limit` — fetch directly if it exists
      try {
        const fetched = await getJobStatus(job_id);
        if (fetched) {
          jobs.unshift(fetched);
          selectedJobId = fetched.jobId;
        }
      } catch {}
    }
  }
  if (!selectedJobId) {
    selectedJobId =
      jobs.find((j) => activeStatuses.has(j.status))?.jobId || jobs[0]?.jobId || null;
  }

  // P2-06: If fallback switched to a different job than requested, NEVER reuse old cursors!
  const switchedJob = Boolean(job_id) && selectedJobId !== job_id;
  const effectiveAfterSeq = switchedJob ? 0 : after_seq;
  const effectiveByteOffset = switchedJob ? 0 : byte_offset;
  const effectiveResultOffset = switchedJob ? 0 : result_offset;

  let events = null;
  let result = null;
  let worktreeDiff = null;
  const errors = { events: null, result: null, diff: null };

  if (selectedJobId) {
    try {
      events = await getJobEvents(selectedJobId, {
        after_seq: effectiveAfterSeq,
        byte_offset: effectiveByteOffset,
        limit: 200,
      });
    } catch (err) {
      errors.events = err?.message || String(err);
    }
    if (include_result) {
      try {
        result = await getJobResult(selectedJobId, {
          offset: effectiveResultOffset,
          limit: result_limit,
        });
      } catch (err) {
        errors.result = err?.message || String(err);
      }
    }
    if (include_diff) {
      try {
        worktreeDiff = await getJobWorktreeDiff(selectedJobId);
        // Enrich with untracked previews & mergePreflight from v1.8 inspectManagedWorktree when available
        if (worktreeDiff?.available && worktreeDiff?.path) {
          try {
            const inspected = await inspectManagedWorktree({
              worktree_path: worktreeDiff.path,
              include_patch: false,
              include_untracked: true,
              max_files: 100,
            });
            if (inspected?.ok) {
              worktreeDiff = {
                ...worktreeDiff,
                status: inspected.status,
                commitCount: inspected.commitCount,
                commits: inspected.commits,
                untrackedCount: inspected.untrackedCount,
                untrackedPreviews: inspected.untrackedPreviews,
                mergePreflight: inspected.mergePreflight,
              };
            }
          } catch {}
        }
      } catch (err) {
        errors.diff = err?.message || String(err);
      }
    }
  }

  return {
    server: SERVER_INFO,
    generatedAt: new Date().toISOString(),
    selectedJobId,
    switchedJob,
    jobs,
    ...monitorStats(jobs),
    events,
    result,
    worktreeDiff,
    errors,
    summary: getJobsSummary(),
  };
}

async function handleToolCall(name, args = {}, { signal = null, onProgress = null } = {}) {
  const tool = getActiveTool(name);
  if (!tool) {
    throw new ProtocolError(-32602, `Unknown tool: ${name}`);
  }
  validateArgsAgainstSchema(tool, args);

  if (name === "job_submit") {
    const targetTool = registry.getToolEntry(args.target)?.tool;
    if (!targetTool) {
      throw new ProtocolError(-32602, `Invalid job_submit target: ${args.target}`);
    }
    validateArgsAgainstSchema(targetTool, args.params);
  }

  // Unified Wait-then-Promote execution for async-capable adapter tools;
  // P1-NEW-03 + P2-09 + P1-01: Sync-only external plugins (supportsAsyncJob === false) MUST still
  // pass unified config-health, LIVE adapter/manifest enabled check, recursion-depth, and self-call guards!
  const adapterEntry = registry.getToolEntry(name);
  if (adapterEntry) {
    const liveCfg = loadBridgeConfig();
    const adapterRec = registry.getAdapterRecord(adapterEntry.adapter.id);
    if (
      !adapterRec?.enabled ||
      liveCfg._meta?.corruptConfig ||
      !isAdapterEnabledInConfig(adapterEntry.adapter.id, liveCfg, {
        pluginEntry: adapterRec?.pluginEntry || null,
      })
    ) {
      throw new BridgeError(
        liveCfg._meta?.corruptConfig ? "CONFIG_CORRUPT" : "ADAPTER_DISABLED",
        liveCfg._meta?.corruptConfig
          ? `Refusing execution while bridge config "${liveCfg._meta.configPath}" is invalid (${liveCfg._meta.loadError}).`
          : `Adapter "${adapterEntry.adapter.id}" is disabled in bridge.config.json.`
      );
    }
    if (adapterEntry.tool.supportsAsyncJob === false) {
      assertCallGuard(adapterEntry.adapter.agentName);
      return await registry.dispatchTool(name, args, { signal });
    }
    return await runToolWithPromote(name, args, { signal, onProgress });
  }

  switch (name) {
    case "workflow":
      return await workflow(args, { signal, onProgress });
    case "bridge_status": {
      const cfg = loadBridgeConfig();
      const corruptConfig = Boolean(cfg._meta?.corruptConfig);
      const probed = registry.probeAll((id) => getAdapterConfig(id), {
        corruptConfig,
        isEnabled: (id, meta) => isAdapterEnabledInConfig(id, cfg, meta),
      });
      const byId = new Map(probed.map((a) => [a.id, a.probe]));
      return {
        server: SERVER_INFO,
        storage: "sqlite-wal",
        config: cfg._meta,
        logMode: getLogMode(cfg.policy?.logMode),
        caller: getCallerInfo(),
        policy: getSandboxPolicyInfo(),
        uiAppEnabled: isUiAppEnabled(),
        ui: resolveUiConfig(cfg),
        webMonitor: resolveUiConfig(cfg).enabled
          ? await getSharedWebMonitorStatus({ timeoutMs: 400 }).catch(() => ({ running: false }))
          : { running: false, disabled: true },
        nodeVersion: process.version,
        syncWaitSec: getDefaultSyncWaitSec(),
        syncMaxTimeoutSec: parsePositiveIntEnv("AGENT_BRIDGE_SYNC_MAX_TIMEOUT_SEC", 150, {
          min: 10,
          max: 600,
        }),
        maxInlineChars: parsePositiveIntEnv("AGENT_BRIDGE_MAX_OUTPUT_CHARS", 24000, {
          min: 40,
          max: 200_000,
        }),
        paths: {
          dataDir: getDataDir(),
          dbPath: getDbPath(),
          logsDir: getLogsDir(),
          jobsDir: getJobsDir(),
          worktreesDir: getWorktreesDir(),
        },
        activeSyncCalls: activeSyncRequests.size,
        // Backward-compatible top-level entries
        codex: byId.get("codex") || null,
        dsh: byId.get("dsh") || null,
        agy: byId.get("antigravity") || null,
        orchestration: cfg.orchestration,
        quotas: await quotaSnapshot(probed, cfg, args.refresh_quota, signal),
        adapters: probed,
        pluginLoadErrors: registry.getLoadErrors(),
        board: getBoardSummary(),
        jobs: getJobsSummary(),
        worktrees: getWorktreesSummary(),
        ...(args?.workspace || args?.include_recovery
          ? {
              recovery: buildProjectRecoverySnapshot(
                { workspace: args.workspace || null },
                { registry }
              ),
            }
          : {}),
      };
    }
    case "agent_list": {
      const cfg = loadBridgeConfig();
      const corruptConfig = Boolean(cfg._meta?.corruptConfig);
      const adapters = registry.probeAll((id) => getAdapterConfig(id), {
        corruptConfig,
        isEnabled: (id, meta) => isAdapterEnabledInConfig(id, cfg, meta),
      });
      return { adapters, orchestration: cfg.orchestration, quotas: await quotaSnapshot(adapters, cfg, args.refresh_quota, signal) };
    }
    case "model_list": {
      return await discoverModelsCatalog({
        registry,
        adapter: args.adapter || null,
        capability: args.capability || null,
        refresh: Boolean(args.refresh),
        refreshQuota: args.refresh_quota === true,
        include_unavailable: Boolean(args.include_unavailable),
        detail: args.detail === "full" ? "full" : "compact",
        signal,
      });
    }
    case "job_submit":
      return await submitJob(args);
    case "job_resume":
      return await resumeJobSession(args.job_id, {
        ...args,
        async: Boolean(args.async),
        signal,
        onProgress,
      });
    case "job_wait":
      return await waitForJobs(args, { signal });
    case "job_status":
      return await getJobStatus(args.job_id);
    case "job_events":
      return await getJobEvents(args.job_id, args);
    case "job_result":
      return await getJobResult(args.job_id, args);
    case "job_cancel":
      return await cancelJobs(args);
    case "job_list":
      return { jobs: await listJobs(args) };
    case "worktree_list":
      return listManagedWorktrees(args);
    case "worktree_inspect":
      return await inspectManagedWorktree(args);
    case "worktree_integrate":
      return await integrateManagedWorktrees(args);
    case "worktree_apply":
      return await applyManagedWorktree(args);
    case "worktree_cleanup":
      return await cleanupManagedWorktree(args);
    case "bridge_monitor": {
      const snap = buildOverviewSnapshot(
        {
          group_id: args.group_id,
          job_id: args.job_id,
          limit: args.limit ?? 30,
        },
        { serverInfo: SERVER_INFO, registry }
      );
      const activeCnt = snap.scopeSummary.activeCount;
      const total = snap.scopeSummary.total;
      const label = snap.scope.groupId ? `任务组 ${snap.scope.groupId}` : "任务动态";
      return {
        _mcpStructured: {
          text: `${label} · ${total} 项，${activeCnt} 项进行中${snap.selectedJobId ? ` · ${snap.selectedJobId}` : ""}`,
          structuredContent: snap,
        },
      };
    }
    case "app_monitor_snapshot": {
      if (args.mode === "models") {
        const out = await buildMonitorModelsSnapshot(args, { registry, signal });
        return {
          _mcpStructured: {
            text: JSON.stringify({
              returnedCount: out.returnedCount,
              presetCount: out.presets?.length || 0,
              rawHash: out.rawHash,
            }),
            structuredContent: out,
          },
        };
      }
      if (args.mode === "dispatch_preview") {
        const out = await previewQuickDispatch(args, { registry, signal });
        return {
          _mcpStructured: {
            text: JSON.stringify({
              ok: out.ok,
              target: out.target || null,
              callable: out.callable ?? false,
              errorCode: out.errorCode || null,
            }),
            structuredContent: out,
          },
        };
      }
      if (args.mode === "resources") {
        const out = await buildDetailedResourceSnapshot({
          forceDiskRefresh: Boolean(args.force_disk_refresh),
          globalSummary: getJobsSummary(),
          signal,
        });
        return {
          _mcpStructured: {
            text: JSON.stringify({
              serverRssMB: out.serverRssMB,
              workerTotalRssMB: out.workers.totalRssMB,
              childTotalRssMB: out.children.totalRssMB,
              diskTotalMB: out.disk?.totalMB ?? null,
            }),
            structuredContent: out,
          },
        };
      }
      if (args.mode === "recovery") {
        const clean = validateRecoveryArgs(args);
        const out = buildProjectRecoverySnapshot(
          {
            workspace: clean.workspace,
            project_key: clean.projectKey,
            group_id: clean.groupId,
            ungrouped: clean.ungrouped,
            limit: clean.limit,
          },
          { registry }
        );
        return {
          _mcpStructured: {
            text: JSON.stringify({
              projectLabel: out.projectLabel,
              counts: out.counts,
            }),
            structuredContent: out,
          },
        };
      }
      if (args.mode === "overview") {
        const snap = buildOverviewSnapshot(args, { serverInfo: SERVER_INFO, registry });
        return {
          _mcpStructured: {
            text: JSON.stringify({
              apiVersion: snap.apiVersion,
              scope: snap.scope,
              jobCount: snap.jobs.length,
              groupCount: snap.groups.length,
            }),
            structuredContent: snap,
          },
        };
      }
      const snap = await buildMonitorSnapshot(args);
      return {
        _mcpStructured: {
          text: JSON.stringify({
            selectedJobId: snap.selectedJobId,
            jobCount: snap.jobs.length,
            eventCount: snap.events?.events?.length || 0,
          }),
          structuredContent: snap,
        },
      };
    }
    case "app_group_list": {
      const out = listMonitorGroups(args);
      return {
        _mcpStructured: {
          text: JSON.stringify({
            groupCount: out.groups.length,
            totalGroups: out.totalGroups,
            ungroupedCount: out.ungroupedCount,
          }),
          structuredContent: out,
        },
      };
    }
    case "app_job_detail": {
      const out = await getMonitorJobDetail(args, { registry });
      return {
        _mcpStructured: {
          text: JSON.stringify({ part: out.part, jobId: out.jobId }),
          structuredContent: out,
        },
      };
    }
    case "app_board_list": {
      const out = listMonitorBoardItems(args);
      return {
        _mcpStructured: {
          text: JSON.stringify({ itemCount: out.items.length, watermark: out.watermark }),
          structuredContent: out,
        },
      };
    }
    case "app_board_read": {
      const out = readMonitorBoardItem(args.id);
      return {
        _mcpStructured: {
          text: JSON.stringify({ id: out.item.id, revision: out.item.revision }),
          structuredContent: out,
        },
      };
    }
    case "app_board_post": {
      const out = appBoardPost(args);
      return {
        _mcpStructured: {
          text: JSON.stringify({ id: out.item.id, deduplicated: out.deduplicated }),
          structuredContent: out,
        },
      };
    }
    case "app_board_update": {
      const out = appBoardUpdate(args);
      return {
        _mcpStructured: {
          text: JSON.stringify({ id: out.item.id, revision: out.item.revision }),
          structuredContent: out,
        },
      };
    }
    case "app_graph_timeline": {
      const out = buildGraphTimeline(args, { registry });
      return {
        _mcpStructured: {
          text: JSON.stringify({ events: out.events.length, totalEvents: out.page.totalEvents }),
          structuredContent: out,
        },
      };
    }
    case "app_worktree_list": {
      const out = listMonitorWorktrees(args);
      return {
        _mcpStructured: {
          text: JSON.stringify({ count: out.items.length, reviewPending: out.counts.reviewPending }),
          structuredContent: out,
        },
      };
    }
    case "app_worktree_inspect": {
      const out = await inspectMonitorWorktree(args);
      return {
        _mcpStructured: {
          text: JSON.stringify({ path: out.path, status: out.status, commitCount: out.commitCount }),
          structuredContent: out,
        },
      };
    }
    case "app_worktree_apply": {
      const out = await applyMonitorWorktree(args);
      return {
        _mcpStructured: {
          text: JSON.stringify({ applied: Boolean(out.applied), dryRun: Boolean(out.dryRun), status: out.status }),
          structuredContent: out,
        },
      };
    }
    case "app_worktree_integrate": {
      const out = await integrateMonitorWorktrees(args);
      return {
        _mcpStructured: {
          text: JSON.stringify({ ok: out.ok !== false, dryRun: Boolean(out.dryRun), appliedToTarget: false }),
          structuredContent: out,
        },
      };
    }
    case "app_worktree_return": {
      const out = await returnMonitorWorktree(args);
      return {
        _mcpStructured: {
          text: JSON.stringify({ ok: true, jobId: out.jobId, boardCommentRecorded: out.boardCommentRecorded }),
          structuredContent: out,
        },
      };
    }
    case "app_worktree_cleanup": {
      const out = await cleanupMonitorWorktree(args);
      return {
        _mcpStructured: {
          text: JSON.stringify({ cleaned: Boolean(out.cleaned), path: out.path }),
          structuredContent: out,
        },
      };
    }
    case "app_job_cancel": {
      const out = await cancelJob(args.job_id);
      return {
        _mcpStructured: {
          text: JSON.stringify(out),
          structuredContent: out,
        },
      };
    }
    case "app_job_resume": {
      const out = await resumeJobSession(args.job_id, args);
      return {
        _mcpStructured: {
          text: JSON.stringify(out),
          structuredContent: out,
        },
      };
    }
    case "app_preset_manage": {
      const out = managePresetsFromMonitor(args);
      return {
        _mcpStructured: {
          text: JSON.stringify({ ok: out.ok, rawHash: out.rawHash }),
          structuredContent: out,
        },
      };
    }
    case "app_quick_dispatch": {
      const out = await executeQuickDispatch(args, { registry, signal });
      return {
        _mcpStructured: {
          text: JSON.stringify({ ok: out.ok, jobId: out.jobId, status: out.status }),
          structuredContent: out,
        },
      };
    }
    case "app_job_intervene": {
      const out = await executeJobIntervention(args, { registry, signal });
      return {
        _mcpStructured: {
          text: JSON.stringify({ ok: out.ok, action: out.action, mode: out.mode, jobId: out.jobId || null }),
          structuredContent: out,
        },
      };
    }
    case "board_post":
      return postBoardItem(args);
    case "board_list":
      return { items: listBoardItems(args) };
    case "board_read":
      return readBoardItem(args.id);
    case "board_update":
      return updateBoardItem(args);
    case "board_archive":
      return archiveBoardItems(args);
    default:
      throw new ProtocolError(-32602, `Unknown tool: ${name}`);
  }
}

function handleNotification(method, params) {
  if (method === "notifications/initialized") {
    // Only transition INITIALIZED -> READY; ignore if `initialize` request was never processed!
    if (connectionState === "INITIALIZED") {
      connectionState = "READY";
    }
    return;
  }
  if (method === "notifications/cancelled") {
    const reqId = params?.requestId;
    if (reqId !== undefined && reqId !== null) {
      const exactKey = makeRequestKey(reqId);
      const controller = activeSyncRequests.get(exactKey);
      if (controller) {
        process.stderr.write(
          `[agent-bridge] Cancelling active request ${exactKey} (${params?.reason || "client cancelled"})\n`
        );
        controller.abort();
      }
    }
  }
}

async function handleRequest(msg) {
  if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
    if (msg && msg.id !== undefined && msg.id !== null) {
      sendError(msg.id, -32600, "Invalid Request");
    }
    return;
  }

  const { id, method, params } = msg;
  if (id === undefined || id === null) {
    handleNotification(method, params);
    return;
  }

  // Validate JSON-RPC request ID type (must be string or finite number, AB-015)
  if (typeof id !== "string" && !(typeof id === "number" && Number.isFinite(id))) {
    sendError(null, -32600, "Invalid Request: id must be a string or finite number.");
    return;
  }

  if (connectionState === "DRAINING" || connectionState === "CLOSED") {
    sendError(id, -32000, "Server is shutting down.");
    return;
  }

  try {
    switch (method) {
      case "initialize": {
        if (params !== undefined && (params === null || typeof params !== "object" || Array.isArray(params))) {
          sendError(id, -32602, "Invalid params for initialize: expected object.");
          return;
        }
        // P2-R13: Only lock UI extension capability on the first initialize handshake
        if (connectionState === "NEW") {
          connectionState = "INITIALIZED";
          clientAdvertisedUiExtension = detectClientUiExtension(params);
        }
        const requestedVersion = params?.protocolVersion;
        const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(requestedVersion)
          ? requestedVersion
          : SUPPORTED_PROTOCOL_VERSIONS[0];
        sendResult(id, {
          protocolVersion,
          capabilities: {
            tools: { listChanged: false },
            ...(isUiAppEnabled() ? { resources: { subscribe: false, listChanged: false } } : {}),
          },
          serverInfo: SERVER_INFO,
          instructions: (() => {
            const uiCfg = resolveUiConfig();
            if (!uiCfg.enabled) return SERVER_INSTRUCTIONS;
            return isUiAppEnabled()
              ? SERVER_INSTRUCTIONS + " Task tools return clean local monitorUrl deep links (#job=... / #group=...); present one concise link per delegated agent in the main conversation and keep jobId/job_result as fallback for remote workspaces. Call bridge_monitor(group_id=... or job_id=...) on demand when you need the interactive MCP App panel or intervention/delivery workbench."
              : SERVER_INSTRUCTIONS + " Task tools return clean local monitorUrl deep links (#job=... / #group=...); present one concise link per delegated agent in the main conversation (first-time local browser auth: `agent-bridge ui --auth`) and keep jobId/job_result as fallback for remote workspaces.";
          })(),
        });
        return;
      }
      case "ping": {
        sendResult(id, {});
        return;
      }
      case "tools/list": {
        if (!isAcceptingRpc()) {
          sendError(id, -32002, "Server not initialized. Call `initialize` first.");
          return;
        }
        sendResult(id, { tools: getActiveTools() });
        return;
      }
      case "resources/list": {
        if (!isAcceptingRpc()) {
          sendError(id, -32002, "Server not initialized. Call `initialize` first.");
          return;
        }
        const resources = isUiAppEnabled()
          ? [
              {
                uri: MONITOR_APP_URI,
                name: "Agent Bridge Monitor",
                description:
                  "Live task activity: published summaries, tool steps, results and a workbench for intervention and review.",
                mimeType: MONITOR_APP_MIME,
                _meta: MONITOR_RESOURCE_META,
              },
            ]
          : [];
        sendResult(id, { resources });
        return;
      }
      case "resources/read": {
        if (!isAcceptingRpc()) {
          sendError(id, -32002, "Server not initialized. Call `initialize` first.");
          return;
        }
        const uri = params?.uri;
        // P1-08: Enforce isUiAppEnabled() consistently on resources/read!
        if (!isUiAppEnabled() || uri !== MONITOR_APP_URI) {
          sendError(id, -32002, `Resource not found: ${String(uri || "")}`);
          return;
        }
        const html = loadMonitorHtml();
        sendResult(id, {
          contents: [
            {
              uri: MONITOR_APP_URI,
              mimeType: MONITOR_APP_MIME,
              text: html,
              _meta: MONITOR_RESOURCE_META,
            },
          ],
        });
        return;
      }
      case "prompts/list": {
        if (!isAcceptingRpc()) {
          sendError(id, -32002, "Server not initialized. Call `initialize` first.");
          return;
        }
        sendResult(id, { prompts: [] });
        return;
      }
      case "tools/call": {
        if (!isAcceptingRpc()) {
          sendError(id, -32002, "Server not initialized. Call `initialize` first.");
          return;
        }
        const toolName = params?.name;
        const toolArgs = params?.arguments ?? {};
        if (typeof toolName !== "string" || !toolName.trim()) {
          sendError(id, -32602, "Invalid params: `name` must be a non-empty string.");
          return;
        }
        const reqKey = makeRequestKey(id);
        if (activeSyncRequests.has(reqKey)) {
          sendError(id, -32600, `Duplicate in-flight request id: ${String(id)}`);
          return;
        }
        // Reserve at admission, before dispatch, including Wait-then-Promote
        // and any blocking plugin. Control calls may use all 16 slots.
        // P1-12 / P1-10: External network/CLI probes, Git write previews, and forced disk scans MUST use the general pool,
        // NEVER consuming the 4 reserved control slots needed by `job_cancel` / `job_status`!
        const generalLimit = MAX_CONCURRENT_SYNC_CALLS - CONTROL_RESERVE;
        const isHeavyMonitorOp =
          toolName === "app_monitor_snapshot" &&
          ((toolArgs?.mode === "models" && Boolean(toolArgs?.refresh)) ||
            (toolArgs?.mode === "dispatch_preview" && Boolean(toolArgs?.write)) ||
            (toolArgs?.mode === "resources" && Boolean(toolArgs?.force_disk_refresh)));
        const isControlCall =
          (CONTROL_TOOLS.has(toolName) || (toolName === "workflow" &&
            ["pause", "cancel", "list", "inbox", "ack", "progress", "update"].includes(toolArgs?.action))) &&
          !(toolName === "model_list" && Boolean(toolArgs?.refresh)) &&
          !toolArgs?.refresh_quota && !isHeavyMonitorOp;
        const general = !isControlCall;
        if (general && activeGeneralSyncCount >= generalLimit) {
          sendError(id, -32000, `${toolName} overloaded: general sync capacity (${generalLimit}) reached. ${CONTROL_RESERVE} slots reserved for control requests. Retry later.`);
          return;
        }
        if (activeSyncRequests.size >= MAX_CONCURRENT_SYNC_CALLS) {
          sendError(id, -32000, `Server overloaded: max concurrent sync calls (${MAX_CONCURRENT_SYNC_CALLS}) reached.`);
          return;
        }
        const controller = new AbortController();
        activeSyncRequests.set(reqKey, controller);
        if (general) activeGeneralSyncCount++;
        const progressToken = params?._meta?.progressToken;
        const onProgress =
          progressToken !== undefined && progressToken !== null
            ? ({ progress, total, message }) => {
                sendMessage({
                  jsonrpc: "2.0",
                  method: "notifications/progress",
                  params: {
                    progressToken,
                    progress,
                    ...(total !== undefined ? { total } : {}),
                    ...(message ? { message } : {}),
                  },
                });
              }
            : null;

        try {
          const data = await handleToolCall(toolName, toolArgs, {
            signal: controller.signal,
            onProgress,
          });
          if (controller.signal.aborted) {
            return;
          }
          if (data && typeof data === "object" && data._mcpStructured) {
            const { text, structuredContent, isError } = data._mcpStructured;
            sendResult(id, {
              content: [{ type: "text", text: String(text ?? "") }],
              structuredContent,
              ...(isError ? { isError: true } : {}),
            });
            return;
          }
          const isError = data && typeof data === "object" && data.ok === false;
          let normalizedData = data;
          let structuredErrPayload = null;
          if (isError) {
            const errCode = data.errorCode || (data.resultExpired ? "RESULT_EXPIRED" : null);
            const errMsg =
              (typeof data.error === "string" ? data.error : data.error?.message) ||
              data.stderrTail ||
              data.reason ||
              `Tool ${toolName} returned ok=false.`;
            structuredErrPayload = buildStructuredErrorPayload(
              {
                errorCode: errCode,
                message: errMsg,
                jobId: data.jobId || null,
              },
              { toolName }
            );
            if (!data.nextAction && structuredErrPayload.nextAction) {
              normalizedData = { ...data, nextAction: structuredErrPayload.nextAction };
            }
          }
          if (
            TASK_VIEW_TOOLS.has(toolName) &&
            normalizedData &&
            typeof normalizedData === "object" &&
            typeof normalizedData.jobId === "string"
          ) {
            try {
              const uiCfg = resolveUiConfig();
              if (uiCfg.enabled) {
                const monStatus = uiCfg.webMonitor.autoStart
                  ? await ensureSharedWebMonitor({ port: uiCfg.webMonitor.port, startupTimeoutMs: 2500 })
                  : await getSharedWebMonitorStatus({ timeoutMs: 400 });
                if (monStatus?.running && monStatus.baseUrl) {
                  const links = buildTaskMonitorLinks(monStatus.baseUrl, {
                    jobId: normalizedData.jobId,
                    groupId: normalizedData.groupId ?? null,
                  });
                  normalizedData = {
                    ...normalizedData,
                    ...links,
                    monitorAuthCommand: "agent-bridge ui --auth",
                  };
                }
              }
            } catch {}
          }
          sendResult(id, {
            content: [
              {
                type: "text",
                text:
                  typeof normalizedData === "string"
                    ? normalizedData
                    : JSON.stringify(normalizedData, null, 2),
              },
            ],
            ...(structuredErrPayload ? { structuredContent: structuredErrPayload } :
              shouldAttachTaskViewResource() && TASK_VIEW_TOOLS.has(toolName) && typeof data?.jobId === "string"
                ? { structuredContent: { jobId: data.jobId, groupId: data.groupId ?? null } }
                : {}),
            ...(isError ? { isError: true } : {}),
          });
        } catch (err) {
          if (controller.signal.aborted) return;
          if (err instanceof ProtocolError) {
            sendError(id, err.code, err.message);
            return;
          }
          const structuredErr = buildStructuredErrorPayload(err, { toolName });
          sendResult(id, {
            content: [
              {
                type: "text",
                text: `Tool error (${toolName}): ${structuredErr.error.message}\n${JSON.stringify(structuredErr)}`,
              },
            ],
            structuredContent: structuredErr,
            isError: true,
          });
        } finally {
          activeSyncRequests.delete(reqKey);
          if (general) activeGeneralSyncCount--;
        }
        return;
      }
      default: {
        sendError(id, -32601, `Method not found: ${method}`);
        return;
      }
    }
  } catch (err) {
    sendError(id, -32603, err?.message || "Internal error");
  }
}

function abortAllSyncRequests(reason) {
  if (activeSyncRequests.size === 0) return;
  process.stderr.write(
    `[agent-bridge] ${reason}: cancelling ${activeSyncRequests.size} active sync request(s)\n`
  );
  for (const controller of activeSyncRequests.values()) {
    try {
      controller.abort();
    } catch {}
  }
}

async function gracefulShutdown(reason) {
  connectionState = "DRAINING";
  abortAllSyncRequests(reason);
  const deadline = Date.now() + 1800;
  while (activeSyncRequests.size > 0 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 100));
  }
  connectionState = "CLOSED";
  closeAllDbs();
  process.exit(0);
}

// Startup maintenance (P1-NEW-01: artifact GC is SQLite-driven via `agent-bridge gc`, never blind mtime prune!)
cleanupStaleTmpFiles();
try {
  migrateLegacyJsonBoardToSqlite();
} catch (err) {
  process.stderr.write(`[agent-bridge] Legacy board migration warning: ${err?.message || err}\n`);
}
reconcileAllStaleActiveJobs().catch((err) => {
  process.stderr.write(`[agent-bridge] Startup job reconciliation warning: ${err?.message || err}\n`);
});

const rl = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
});

rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  if (Buffer.byteLength(trimmed, "utf8") > MAX_STDIN_LINE_BYTES) {
    sendError(null, -32600, `Message too large (max ${MAX_STDIN_LINE_BYTES} bytes).`);
    return;
  }
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    // P1-03: Never log raw JSON.parse error message (may echo sensitive approval_token fragments)
    process.stderr.write(`[agent-bridge] Failed to parse JSON line (bytes=${Buffer.byteLength(trimmed, "utf8")})\n`);
    sendError(null, -32700, "Parse error");
    return;
  }
  handleRequest(parsed).catch((err) => {
    process.stderr.write(`[agent-bridge] Unhandled request error: ${err.stack || err.message}\n`);
  });
});

rl.on("close", () => {
  abortAllSyncRequests("stdin closed");
  setTimeout(() => closeAllDbs(), 1200).unref();
});

process.on("SIGINT", () => {
  gracefulShutdown("SIGINT");
});
process.on("SIGTERM", () => {
  gracefulShutdown("SIGTERM");
});
process.on("uncaughtException", (err) => {
  process.stderr.write(`[agent-bridge] uncaughtException: ${err.stack || err.message}\n`);
});
process.on("unhandledRejection", (err) => {
  process.stderr.write(`[agent-bridge] unhandledRejection: ${err}\n`);
});
