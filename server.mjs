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
import { loadBridgeConfig, getAdapterConfig } from "./core/config.mjs";
import {
  getCallerInfo,
  getSandboxPolicyInfo,
  getWorktreesSummary,
  assertCallGuard,
} from "./core/execution.mjs";
import { getDefaultRegistry } from "./adapters/index.mjs";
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
  listJobs,
  getJobsSummary,
  reconcileAllStaleActiveJobs,
  runToolWithPromote,
  resumeJobSession,
  getDefaultSyncWaitSec,
} from "./lib/jobs.mjs";

const SERVER_INFO = {
  name: "agent-bridge",
  version: "1.7.2",
};

const MONITOR_APP_URI = "ui://agent-bridge/monitor.html";
const MONITOR_APP_MIME = "text/html;profile=mcp-app";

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
  if (process.env.AGENT_BRIDGE_ENABLE_UI === "0") return false;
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

const CORE_TOOLS = [
  {
    name: "bridge_status",
    description:
      "Inspect local Agent Bridge v1.6 health: SQLite WAL storage path, config metadata, log mode, caller identity, call-depth & sandbox policy, all registered Adapter probe results, and board/job/worktree summaries.",
    annotations: { readOnlyHint: true, openWorldHint: false },
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "agent_list",
    description:
      "List all registered Agent Bridge adapters (built-in and external plugins), their kinds (native-cli-agent, desktop-harness, model-provider), capabilities, exposed tools, and live probe health.",
    annotations: { readOnlyHint: true, openWorldHint: false },
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "job_submit",
    description:
      "Submit a persistent SQLite-backed asynchronous background job for any registered adapter tool running up to 1800s in a detached worker. Enforces target tool schema validation, scoped atomic idempotency_key + parameter fingerprint checking, concurrency cap, and one-time payload deletion.",
    inputSchema: {
      type: "object",
      required: ["target", "params"],
      properties: {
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
      "Safely cancel an active (or cancel_failed) asynchronous job: verifies process identity before killing to prevent PID-reuse mis-kills, and reports truthful `cancelled` or `cancel_failed` status.",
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
    name: "job_list",
    description:
      "List recent and active asynchronous background jobs with optional status/target filters.",
    annotations: { readOnlyHint: true, openWorldHint: false },
    inputSchema: {
      type: "object",
      properties: {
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
            "Markdown content including workspace path, branch/worktree, key changes, and verification commands.",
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
    description:
      "Open the live Agent Bridge Monitor side panel (MCP App) to watch cross-agent thinking, tool/command steps, final outputs, worktree diffs, cancel running jobs, or resume timed-out sessions in real time.",
    annotations: { readOnlyHint: true, openWorldHint: false },
    _meta: {
      ui: { resourceUri: MONITOR_APP_URI },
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
        job_id: {
          type: "string",
          description: "Optional job_id to focus immediately in the monitor panel.",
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
      "App-only polling endpoint for the Agent Bridge Monitor UI (hidden from model, zero model token overhead).",
    annotations: { readOnlyHint: true, openWorldHint: false },
    _meta: {
      ui: { visibility: ["app"] },
    },
    inputSchema: {
      type: "object",
      properties: {
        job_id: { type: "string", description: "Currently selected job ID." },
        after_seq: { type: "integer", minimum: 0, description: "Incremental event cursor." },
        limit: { type: "integer", minimum: 1, maximum: 100, description: "Recent jobs limit." },
        include_result: { type: "boolean", description: "Include paginated result for selected job." },
        result_offset: { type: "integer", minimum: 0, description: "Result pagination offset." },
        result_limit: { type: "integer", minimum: 100, maximum: 48000, description: "Result page size." },
        include_diff: { type: "boolean", description: "Include managed worktree git diff." },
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
        job_id: { type: "string", description: "Source job ID with captured session_id." },
        prompt: { type: "string", description: "Optional continuation prompt." },
        timeout_sec: { type: "integer", minimum: 5, maximum: 1800, description: "Optional timeout override." },
      },
      additionalProperties: false,
    },
  },
];

const BASE_TOOLS = [...CORE_TOOLS, ...registry.getAllToolDefinitions()];

function getActiveTools() {
  return isUiAppEnabled() ? [...CORE_TOOLS, ...UI_TOOLS, ...registry.getAllToolDefinitions()] : BASE_TOOLS;
}

function getActiveTool(name) {
  return getActiveTools().find((t) => t.name === name) || null;
}

const SERVER_INSTRUCTIONS = [
  `Local Agent Bridge v1.7 (SQLite WAL + plugin Adapter Registry + live event stream + Wait-then-Promote) exposing ${ASYNC_TARGETS.join(", ")}.`,
  "Discovery: call `agent_list` or `bridge_status` to inspect installed adapters, capabilities, and health.",
  "Wait-then-Promote & Live Visibility: all adapter calls run in detached workers and stream live thinking/tool/command events to JSONL. Direct calls wait up to ~110s (configurable via `wait_sec`); if still running, they seamlessly promote to background and return `jobId` without killing the process. Inspect live steps via `job_events(job_id)` or the `Agent Bridge` Monitor side panel (`bridge_monitor`).",
  "Session Resume: Codex (`codex_run`), DSH (`dsh_run`), Antigravity (`agy_run`), and Claude (`claude_run`) all capture `sessionId` immediately from live stream events—even on timeout—so you can resume work via `session_id` without losing context.",
  "Safety: all CLI adapters default to `read-only` and disable `danger-full-access`. Self-calls and recursion beyond `AGENT_BRIDGE_MAX_DEPTH` are blocked. For parallel file edits, pass `sandbox='workspace-write'` and `worktree=true`.",
  "Handoffs: use `board_post` / `board_update` with workspace path, worktree branch/path, changed files, and verification results.",
].join(" ");

function validateArgsAgainstSchema(tool, args) {
  if (args === null || typeof args !== "object" || Array.isArray(args)) {
    throw new ProtocolError(-32602, `Invalid arguments for ${tool.name}: expected JSON object.`);
  }
  const schema = tool.inputSchema || {};
  const props = schema.properties || {};
  const required = schema.required || [];

  for (const req of required) {
    if (args[req] === undefined || args[req] === null) {
      throw new ProtocolError(-32602, `Missing required argument "${req}" for ${tool.name}.`);
    }
  }
  if (schema.additionalProperties === false) {
    for (const key of Object.keys(args)) {
      if (!Object.prototype.hasOwnProperty.call(props, key)) {
        throw new ProtocolError(-32602, `Unknown argument "${key}" for ${tool.name}.`);
      }
    }
  }
  for (const [key, val] of Object.entries(args)) {
    if (val === undefined) continue;
    const def = props[key];
    if (!def) continue;
    if (def.type === "string" && typeof val !== "string") {
      throw new ProtocolError(-32602, `Argument "${key}" must be a string.`);
    }
    if (def.type === "integer") {
      if (typeof val !== "number" || !Number.isFinite(val) || !Number.isInteger(val)) {
        throw new ProtocolError(-32602, `Argument "${key}" must be an integer.`);
      }
      if (def.minimum !== undefined && val < def.minimum) {
        throw new ProtocolError(-32602, `Argument "${key}" must be >= ${def.minimum}.`);
      }
      if (def.maximum !== undefined && val > def.maximum) {
        throw new ProtocolError(-32602, `Argument "${key}" must be <= ${def.maximum}.`);
      }
    }
    if (def.type === "number") {
      if (typeof val !== "number" || !Number.isFinite(val)) {
        throw new ProtocolError(-32602, `Argument "${key}" must be a finite number.`);
      }
      if (def.minimum !== undefined && val < def.minimum) {
        throw new ProtocolError(-32602, `Argument "${key}" must be >= ${def.minimum}.`);
      }
      if (def.maximum !== undefined && val > def.maximum) {
        throw new ProtocolError(-32602, `Argument "${key}" must be <= ${def.maximum}.`);
      }
    }
    if (def.type === "boolean" && typeof val !== "boolean") {
      throw new ProtocolError(-32602, `Argument "${key}" must be a boolean.`);
    }
    if (def.type === "array") {
      if (!Array.isArray(val)) {
        throw new ProtocolError(-32602, `Argument "${key}" must be an array.`);
      }
      if (def.items?.type === "string") {
        for (const el of val) {
          if (typeof el !== "string") {
            throw new ProtocolError(-32602, `All items in "${key}" must be strings.`);
          }
          if (def.items.enum && !def.items.enum.includes(el)) {
            throw new ProtocolError(
              -32602,
              `Invalid item "${el}" in "${key}". Expected one of: ${def.items.enum.join(", ")}.`
            );
          }
        }
      }
    }
    if (def.type === "object" && (val === null || typeof val !== "object" || Array.isArray(val))) {
      throw new ProtocolError(-32602, `Argument "${key}" must be an object.`);
    }
    if (def.enum && !def.enum.includes(val)) {
      throw new ProtocolError(-32602, `Argument "${key}" must be one of: ${def.enum.join(", ")}.`);
    }
  }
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
  const effectiveResultOffset = switchedJob ? 0 : result_offset;

  let events = null;
  let result = null;
  let worktreeDiff = null;

  if (selectedJobId) {
    try {
      events = await getJobEvents(selectedJobId, { after_seq: effectiveAfterSeq, limit: 200 });
    } catch {}
    if (include_result) {
      try {
        result = await getJobResult(selectedJobId, {
          offset: effectiveResultOffset,
          limit: result_limit,
        });
      } catch {}
    }
    if (include_diff) {
      try {
        worktreeDiff = await getJobWorktreeDiff(selectedJobId);
      } catch {}
    }
  }

  return {
    server: SERVER_INFO,
    generatedAt: new Date().toISOString(),
    selectedJobId,
    switchedJob,
    jobs,
    events,
    result,
    worktreeDiff,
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
    const targetTool = getActiveTool(args.target);
    if (!targetTool) {
      throw new ProtocolError(-32602, `Invalid job_submit target: ${args.target}`);
    }
    validateArgsAgainstSchema(targetTool, args.params);
  }

  // Unified Wait-then-Promote execution for async-capable adapter tools;
  // P1-NEW-03 + P2-09: Sync-only external plugins (supportsAsyncJob === false) MUST still
  // pass unified config-health, recursion-depth, and self-call guards before executing!
  const adapterEntry = registry.getToolEntry(name);
  if (adapterEntry) {
    if (adapterEntry.tool.supportsAsyncJob === false) {
      assertCallGuard(adapterEntry.adapter.agentName);
      return await registry.dispatchTool(name, args, { signal });
    }
    return await runToolWithPromote(name, args, { signal, onProgress });
  }

  switch (name) {
    case "bridge_status": {
      const cfg = loadBridgeConfig();
      const probed = registry.probeAll((id) => getAdapterConfig(id));
      const byId = new Map(probed.map((a) => [a.id, a.probe]));
      return {
        server: SERVER_INFO,
        storage: "sqlite-wal",
        config: cfg._meta,
        logMode: getLogMode(cfg.policy?.logMode),
        caller: getCallerInfo(),
        policy: getSandboxPolicyInfo(),
        uiAppEnabled: isUiAppEnabled(),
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
        adapters: probed,
        pluginLoadErrors: registry.getLoadErrors(),
        board: getBoardSummary(),
        jobs: getJobsSummary(),
        worktrees: getWorktreesSummary(),
      };
    }
    case "agent_list": {
      return {
        adapters: registry.probeAll((id) => getAdapterConfig(id)),
      };
    }
    case "job_submit":
      return await submitJob(args);
    case "job_status":
      return await getJobStatus(args.job_id);
    case "job_events":
      return await getJobEvents(args.job_id, args);
    case "job_result":
      return await getJobResult(args.job_id, args);
    case "job_cancel":
      return await cancelJob(args.job_id);
    case "job_list":
      return { jobs: await listJobs(args) };
    case "bridge_monitor": {
      const snap = await buildMonitorSnapshot({
        job_id: args.job_id,
        limit: args.limit ?? 30,
        include_result: true,
        result_limit: 16000,
      });
      const activeCnt = snap.jobs.filter((j) =>
        ["queued", "running", "cancelling", "cancel_failed"].includes(j.status)
      ).length;
      return {
        _mcpStructured: {
          text: `Agent Bridge Monitor opened (${snap.jobs.length} recent job(s), ${activeCnt} active${
            snap.selectedJobId ? `, focused: ${snap.selectedJobId}` : ""
          }).`,
          structuredContent: snap,
        },
      };
    }
    case "app_monitor_snapshot": {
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
          instructions: SERVER_INSTRUCTIONS,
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
                  "Live side-pane monitor for Agent Bridge jobs: real-time thinking, command/tool execution steps, final output, worktree diffs, cancel, and session resume.",
                mimeType: MONITOR_APP_MIME,
                _meta: { ui: { prefersBorder: false } },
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
              _meta: { ui: { prefersBorder: false } },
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
        if (activeSyncRequests.size >= MAX_CONCURRENT_SYNC_CALLS) {
          sendError(id, -32000, `Server overloaded: max concurrent sync calls (${MAX_CONCURRENT_SYNC_CALLS}) reached.`);
          return;
        }
        const controller = new AbortController();
        activeSyncRequests.set(reqKey, controller);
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
          sendResult(id, {
            content: [
              {
                type: "text",
                text: typeof data === "string" ? data : JSON.stringify(data, null, 2),
              },
            ],
            ...(isError ? { isError: true } : {}),
          });
        } catch (err) {
          if (controller.signal.aborted) return;
          if (err instanceof ProtocolError) {
            sendError(id, err.code, err.message);
            return;
          }
          sendResult(id, {
            content: [
              {
                type: "text",
                text: `Tool error (${toolName}): ${err?.message || String(err)}`,
              },
            ],
            isError: true,
          });
        } finally {
          activeSyncRequests.delete(reqKey);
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
  } catch (err) {
    process.stderr.write(`[agent-bridge] Failed to parse JSON line: ${err.message}\n`);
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
