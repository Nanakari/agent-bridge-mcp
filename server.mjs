import readline from "node:readline";
import {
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
  getJobResult,
  cancelJob,
  listJobs,
  getJobsSummary,
  reconcileAllStaleActiveJobs,
} from "./lib/jobs.mjs";

const SERVER_INFO = {
  name: "agent-bridge",
  version: "1.6.3",
};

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
      "Inspect status, four-state verified process liveness, elapsed time, worktree metadata, notification status, and error state of an asynchronous background job.",
    annotations: { readOnlyHint: true, openWorldHint: false },
    inputSchema: {
      type: "object",
      required: ["job_id"],
      properties: {
        job_id: { type: "string", description: "Job ID returned by job_submit." },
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

const TOOLS = [...CORE_TOOLS, ...registry.getAllToolDefinitions()];
const TOOL_MAP = new Map(TOOLS.map((t) => [t.name, t]));

const SERVER_INSTRUCTIONS = [
  `Local Agent Bridge v1.6 (SQLite WAL + plugin Adapter Registry) exposing ${ASYNC_TARGETS.join(", ")}.`,
  "Discovery: call `agent_list` or `bridge_status` to inspect installed adapters, capabilities, and health.",
  "Timeouts & Long Tasks: synchronous adapter calls are capped at 150s. For deep reviews, high-reasoning models, or large refactors >2 min, ALWAYS use `job_submit` + `job_status` + `job_result`.",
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

async function handleToolCall(name, args = {}, signal = null) {
  const tool = TOOL_MAP.get(name);
  if (!tool) {
    throw new ProtocolError(-32602, `Unknown tool: ${name}`);
  }
  validateArgsAgainstSchema(tool, args);

  if (name === "job_submit") {
    const targetTool = TOOL_MAP.get(args.target);
    if (!targetTool) {
      throw new ProtocolError(-32602, `Invalid job_submit target: ${args.target}`);
    }
    validateArgsAgainstSchema(targetTool, args.params);
  }

  // Dynamic Adapter dispatch — zero hardcoded runner switches!
  if (registry.getToolEntry(name)) {
    return await registry.dispatchTool(name, args, { signal });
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
        nodeVersion: process.version,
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
    case "job_result":
      return await getJobResult(args.job_id, args);
    case "job_cancel":
      return await cancelJob(args.job_id);
    case "job_list":
      return { jobs: await listJobs(args) };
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
        connectionState = "INITIALIZED";
        const requestedVersion = params?.protocolVersion;
        const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(requestedVersion)
          ? requestedVersion
          : SUPPORTED_PROTOCOL_VERSIONS[0];
        sendResult(id, {
          protocolVersion,
          capabilities: {
            tools: { listChanged: false },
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
        sendResult(id, { tools: TOOLS });
        return;
      }
      case "resources/list": {
        if (!isAcceptingRpc()) {
          sendError(id, -32002, "Server not initialized. Call `initialize` first.");
          return;
        }
        sendResult(id, { resources: [] });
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

        try {
          const data = await handleToolCall(toolName, toolArgs, controller.signal);
          if (controller.signal.aborted) {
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

// Startup maintenance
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
