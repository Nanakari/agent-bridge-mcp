import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { redactSecrets } from "../lib/paths.mjs";
import { getAdapterConfig } from "../core/config.mjs";
import { emitAgentEvent } from "../core/events.mjs";
import {
  DEFAULT_SYNC_TIMEOUT_SEC,
  MAX_STDOUT_BYTES,
  MAX_DENIED_ACTIONS,
  assertCallGuard,
  enforceSandboxPolicy,
  resolveWorkingDir,
  buildChildEnv,
  computeDeadline,
  findExecutableInPath,
  runSubprocess,
  createManagedWorktree,
  safeCleanupEmptyWorktree,
  finalizeWorktreeAfterRun,
  writeCallLog,
  truncateIfNeeded,
  withCrossProcessSessionLock,
  getCallerInfo,
  createTempFilePath,
} from "../core/execution.mjs";

export const AGY_CAPABILITY_POLICIES = Object.freeze({
  "git.inspect": [
    "command(git status*)",
    "command(git diff*)",
    "command(git log*)",
    "command(git show*)",
    "command(git rev-parse*)",
    "command(git branch*)",
  ],
  "project.test": [
    "command(npm test*)",
    "command(npm run test*)",
    "command(pnpm test*)",
    "command(node --test*)",
    "command(pytest*)",
    "command(vitest*)",
    "command(jest*)",
  ],
  "project.build": [
    "command(npm run build*)",
    "command(pnpm build*)",
    "command(tsc*)",
    "command(vite build*)",
  ],
  "node.check": ["command(node --check*)"],
});

export function resolveAgyEntry(adapterCfg = null) {
  const cfg = adapterCfg || getAdapterConfig("antigravity");
  const envExe = process.env.AGENT_BRIDGE_AGY_EXE || cfg?.executable;
  if (envExe && fs.existsSync(envExe)) {
    if (/\.(m?js|cjs)$/i.test(envExe)) {
      return { ok: true, mode: "node-js", executable: process.execPath, script: envExe };
    }
    return { ok: true, mode: "native-exe", executable: envExe, script: null };
  }

  const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
  const candidates =
    process.platform === "win32"
      ? [path.join(localAppData, "agy", "bin", "agy.exe")]
      : [path.join(os.homedir(), ".local", "bin", "agy"), "/usr/local/bin/agy"];

  for (const c of candidates) {
    if (c && fs.existsSync(c)) {
      return { ok: true, mode: "native-exe", executable: c, script: null };
    }
  }

  const inPath = findExecutableInPath(process.platform === "win32" ? ["agy.exe"] : ["agy"]);
  if (inPath) {
    return { ok: true, mode: "native-exe", executable: inPath, script: null };
  }

  return {
    ok: false,
    code: "ENTRY_NOT_FOUND",
    error: `Antigravity CLI executable not found (checked AGENT_BRIDGE_AGY_EXE, bridge.config.json, default install dir, and PATH). Refusing shell fallback.`,
  };
}

function buildAgySettingsFile({
  effectiveSandbox,
  enableBridgeMcp = false,
  capabilities = [],
  allowCommands = [],
}) {
  const deny = [];
  const allow = [];

  if (!enableBridgeMcp) {
    deny.push("mcp(agent-bridge/*)");
  }

  if (effectiveSandbox === "read-only") {
    deny.push("write_file(*)", "edit_file(*)", "command(*)", "unsandboxed(*)");
  } else if (effectiveSandbox === "workspace-write") {
    for (const cap of capabilities) {
      const rules = AGY_CAPABILITY_POLICIES[String(cap)];
      if (!rules) {
        throw new Error(
          `Unknown capability "${cap}". Allowed capabilities: ${Object.keys(AGY_CAPABILITY_POLICIES).join(", ")}.`
        );
      }
      for (const r of rules) {
        if (!allow.includes(r)) allow.push(r);
      }
    }
    if (allowCommands.length > 0) {
      if (process.env.AGENT_BRIDGE_ALLOW_FREEFORM_COMMANDS !== "1") {
        throw new Error(
          `Free-form \`allow_commands\` is disabled by Bridge policy (AB-003). Use pre-approved \`capabilities\` (${Object.keys(AGY_CAPABILITY_POLICIES).join(", ")}) instead, or set AGENT_BRIDGE_ALLOW_FREEFORM_COMMANDS=1 explicitly.`
        );
      }
      for (const rawCmd of allowCommands) {
        const cmd = String(rawCmd || "").trim();
        if (!cmd) continue;
        if (/[\r\n()]/.test(cmd)) {
          throw new Error(
            `Invalid allow_commands entry "${cmd}": must not contain parentheses or newlines.`
          );
        }
        allow.push(`command(${cmd})`);
      }
    }
  }

  const settings = {
    permissions: {
      ...(allow.length > 0 ? { allow } : {}),
      ...(deny.length > 0 ? { deny } : {}),
    },
  };

  const tmpPath = createTempFilePath("agy-settings", "json");
  fs.writeFileSync(tmpPath, JSON.stringify(settings, null, 2) + "\n", "utf8");
  return tmpPath;
}

export async function runAgyHeadless(params, runtimeOpts = {}) {
  const cleanSid = params?.session_id ? String(params.session_id).trim() : "";
  const { deadlineMs: localDeadline } = computeDeadline(
    params?.timeout_sec,
    Boolean(runtimeOpts.allowLongTimeout)
  );
  const deadlineMs = Math.min(localDeadline, runtimeOpts.deadlineMs ?? Infinity);
  const sanitizedParams = { ...params };
  if (cleanSid) sanitizedParams.session_id = cleanSid;
  else delete sanitizedParams.session_id;
  return await withCrossProcessSessionLock(
    "antigravity",
    cleanSid,
    runtimeOpts.signal || null,
    ({ signal }) =>
      runAgyHeadlessImpl(sanitizedParams, { ...runtimeOpts, signal, deadlineMs }),
    { deadlineMs }
  );
}

async function runAgyHeadlessImpl(
  {
    prompt,
    cwd,
    sandbox = "read-only",
    model,
    effort,
    worktree = false,
    session_id,
    add_dirs = [],
    capabilities = [],
    allow_commands = [],
    output_schema,
    enable_bridge_mcp = false,
    timeout_sec,
  },
  runtimeOpts = {}
) {
  assertCallGuard("antigravity");
  if (!prompt || typeof prompt !== "string" || !prompt.trim()) {
    throw new Error("`prompt` is required and must be a non-empty string.");
  }

  const effectiveSandbox = enforceSandboxPolicy(sandbox);
  if (worktree && effectiveSandbox === "read-only") {
    throw new Error(
      `worktree=true is disallowed in read-only sandbox (creating a worktree writes Git metadata). Pass sandbox="workspace-write" when delegating edits.`
    );
  }
  if (
    ((Array.isArray(capabilities) && capabilities.length > 0) ||
      (Array.isArray(allow_commands) && allow_commands.length > 0)) &&
    effectiveSandbox === "read-only"
  ) {
    throw new Error(
      `\`capabilities\` / \`allow_commands\` are disallowed in read-only sandbox. Pass sandbox="workspace-write" when permitting specific command capabilities.`
    );
  }

  const validEfforts = new Set(["none", "low", "medium", "high", "xhigh", "max"]);
  if (effort !== undefined && !validEfforts.has(String(effort))) {
    throw new Error(
      `Invalid effort "${effort}". Expected one of: none, low, medium, high, xhigh, max.`
    );
  }

  const baseWorkdir = resolveWorkingDir(cwd);
  const entry = resolveAgyEntry();
  if (!entry.ok) {
    throw new Error(`${entry.code}: ${entry.error}`);
  }

  let effectiveCwd = baseWorkdir;
  let createdWorktree = null;
  let settingsFile = null;
  let schemaFile = null;
  const extraDirs = [];
  if (Array.isArray(add_dirs)) {
    for (const d of add_dirs) {
      if (d) extraDirs.push(resolveWorkingDir(String(d)));
    }
  }

  const parsed = {
    sessionId: session_id ? String(session_id) : null,
    model: model ? String(model) : null,
    observedModel: null,
    permissionMode: null,
    sawResult: false,
    status: null,
    responseText: null,
    structuredOutput: null,
    errorMessage: null,
    finishedReason: null,
    numTurns: null,
    usage: null,
    deniedActions: [],
    textChunks: [],
    textBytes: 0,
  };

  const onStdoutLine = (rawLine) => {
    const line = rawLine.trim();
    if (!line || !line.startsWith("{")) return;
    try {
      const evt = JSON.parse(line);
      emitAgentEvent(runtimeOpts, "antigravity", evt);
      const discoveredCid =
        evt.conversation_id ||
        evt.init?.conversation_id ||
        evt.step_update?.conversation_id ||
        evt.result?.conversation_id;
      if (discoveredCid) {
        const cleanDiscovered = String(discoveredCid).trim();
        if (cleanDiscovered) {
          if (!parsed.sessionId) {
            parsed.sessionId = cleanDiscovered;
          }
          // P1-06: Route EVERY observed sessionId (including late/changed IDs) through onSessionId guard!
          try {
            runtimeOpts.onSessionId?.(cleanDiscovered, { resumable: true, resumeTarget: "agy_run" });
          } catch {}
        }
      }
      if (evt.event === "init" && evt.init) {
        if (typeof evt.init.model === "string" && evt.init.model.trim()) {
          parsed.observedModel = evt.init.model.trim();
          parsed.model = parsed.observedModel;
        }
        if (evt.init.permission_mode) {
          parsed.permissionMode = String(evt.init.permission_mode);
        }
      } else if (evt.event === "step_update" && evt.step_update) {
        const su = evt.step_update;
        if (su.conversation_id && !parsed.sessionId) {
          parsed.sessionId = String(su.conversation_id);
        }
        if (su.step_type === "agent_response" && typeof su.text_delta === "string") {
          const bytes = Buffer.byteLength(su.text_delta, "utf8");
          if (parsed.textBytes + bytes <= MAX_STDOUT_BYTES) {
            parsed.textChunks.push(su.text_delta);
            parsed.textBytes += bytes;
          }
        }
      } else if (evt.event === "result" && evt.result) {
        const r = evt.result;
        parsed.sawResult = true;
        if (r.conversation_id) {
          const cleanR = String(r.conversation_id).trim();
          if (cleanR) {
            if (!parsed.sessionId) parsed.sessionId = cleanR;
            try {
              runtimeOpts.onSessionId?.(cleanR, { resumable: true, resumeTarget: "agy_run" });
            } catch {}
          }
        }
        if (r.status) parsed.status = String(r.status);
        if (typeof r.response === "string") {
          parsed.responseText =
            Buffer.byteLength(r.response, "utf8") <= MAX_STDOUT_BYTES
              ? r.response
              : r.response.slice(0, MAX_STDOUT_BYTES);
        }
        if (r.structured_output !== undefined) parsed.structuredOutput = r.structured_output;
        if (r.error) parsed.errorMessage = String(r.error).slice(0, 8192);
        if (r.finished_reason) parsed.finishedReason = String(r.finished_reason);
        if (typeof r.num_turns === "number") parsed.numTurns = r.num_turns;
        if (r.usage && typeof r.usage === "object") parsed.usage = r.usage;
        if (Array.isArray(r.denied_actions)) {
          parsed.deniedActions = r.denied_actions.slice(0, MAX_DENIED_ACTIONS);
        }
      }
    } catch {}
  };

  try {
    if (worktree) {
      createdWorktree = await createManagedWorktree(baseWorkdir, "agy", {
        signal: runtimeOpts.signal || null,
        jobId: runtimeOpts.jobId || null,
        onEvent: runtimeOpts.onEvent,
      });
      effectiveCwd = createdWorktree.path;
      if (!extraDirs.includes(createdWorktree.gitCommonDir)) {
        extraDirs.push(createdWorktree.gitCommonDir);
      }
    }

    settingsFile = buildAgySettingsFile({
      effectiveSandbox,
      enableBridgeMcp: Boolean(enable_bridge_mcp),
      capabilities: Array.isArray(capabilities) ? capabilities : [],
      allowCommands: Array.isArray(allow_commands) ? allow_commands : [],
    });

    const { maxTimeout, clampedTimeoutSec } = computeDeadline(
      timeout_sec,
      Boolean(runtimeOpts.allowLongTimeout)
    );

    const cliArgs = [
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--settings",
      settingsFile,
      "--disable-slash-commands",
      "--print-timeout",
      `${clampedTimeoutSec}s`,
    ];

    if (effectiveSandbox === "workspace-write") {
      cliArgs.push("--mode", "accept-edits");
    } else if (effectiveSandbox === "danger-full-access") {
      cliArgs.push("--dangerously-skip-permissions");
    }

    if (model) cliArgs.push("--model", String(model));
    if (effort) cliArgs.push("--effort", String(effort));
    if (session_id) cliArgs.push("--conversation", String(session_id));

    for (const dir of extraDirs) {
      cliArgs.push("--add-dir", dir);
    }

    if (output_schema && typeof output_schema === "object") {
      schemaFile = createTempFilePath("agy-schema", "json");
      fs.writeFileSync(schemaFile, JSON.stringify(output_schema, null, 2), "utf8");
      cliArgs.push("--json-schema", schemaFile);
    }

    const stdinLine =
      JSON.stringify({
        event: "user",
        message: { content: prompt },
      }) + "\n";

    const res = await runSubprocess({
      command: entry.executable,
      args: entry.script ? [entry.script, ...cliArgs] : cliArgs,
      cwd: effectiveCwd,
      env: buildChildEnv("antigravity"),
      stdinText: stdinLine,
      timeoutSec: clampedTimeoutSec,
      maxTimeoutSec: maxTimeout,
      deadlineMs: runtimeOpts.deadlineMs || null,
      signal: runtimeOpts.signal || null,
      onSpawn: runtimeOpts.onSpawn || null,
      onStdoutLine,
    });

    const fullText = (
      parsed.responseText !== null
        ? parsed.responseText
        : parsed.textChunks.join("") || parsed.errorMessage || ""
    ).trim();

    const completedCleanly = parsed.sawResult && parsed.status === "SUCCESS";
    const ok = res.exitCode === 0 && !res.timedOut && !res.cancelled && completedCleanly;

    const isolation = {
      policyVersion: "1.6",
      requestedSandbox: sandbox,
      effectiveSandbox,
      observedPermissionMode: parsed.permissionMode,
      // Truthful isolation disclosure (AB-002): CLI settings rules are configured, not OS-sandbox verified
      cliRulesConfigured: Boolean(settingsFile),
      isolationVerified: false,
      enforcement: {
        filesystem:
          effectiveSandbox === "read-only"
            ? "cli-deny-rules"
            : effectiveSandbox === "workspace-write"
              ? "cli-accept-edits-unverified-os-boundary"
              : "unrestricted",
        commands:
          effectiveSandbox === "read-only"
            ? "cli-deny-rules"
            : Array.isArray(capabilities) && capabilities.length > 0
              ? `policy-capabilities:${capabilities.join(",")}`
              : "headless-auto-denied",
        mcpBridge: enable_bridge_mcp ? "allowed" : "cli-deny-rules",
      },
    };

    const executionStatus = res.cancelled
      ? "cancelled"
      : res.timedOut
        ? "timed_out"
        : ok
          ? "succeeded"
          : "failed";
    const verificationStatus =
      parsed.deniedActions.length > 0 ? "soft_denied_actions_present" : "unverified";

    const resumable = Boolean(parsed.sessionId || session_id);
    const worktreeInfo = await finalizeWorktreeAfterRun(createdWorktree, ok, {
      preserveIfResumable: Boolean(res.timedOut && resumable),
      terminationUnconfirmed: Boolean(res.terminationUnconfirmed),
    });
    const { caller, depth } = getCallerInfo();

    const logFile = writeCallLog({
      timestamp: new Date().toISOString(),
      caller,
      depth,
      tool: "agy_run",
      ok,
      executionStatus,
      verificationStatus,
      exitCode: res.exitCode,
      timedOut: res.timedOut,
      cancelled: res.cancelled,
      stdoutOverflow: res.stdoutOverflow,
      durationMs: res.durationMs,
      cwd: effectiveCwd,
      requestedSandbox: sandbox,
      effectiveSandbox,
      isolation,
      model: parsed.model,
      observedModel: parsed.observedModel,
      effort: effort || null,
      sessionId: parsed.sessionId,
      status: parsed.status,
      numTurns: parsed.numTurns,
      usage: parsed.usage,
      deniedActions: parsed.deniedActions,
      worktree: worktreeInfo,
      promptChars: prompt.length,
      promptPreview: prompt.slice(0, 500),
      fullText,
      stderrTail: (res.stderrTail || "").trim().slice(-2000),
    });

    const clipped = runtimeOpts.noTruncate
      ? { text: fullText, truncated: false, totalChars: fullText.length }
      : truncateIfNeeded(fullText, logFile);

    return {
      ok,
      executionStatus,
      verificationStatus,
      exitCode: res.exitCode,
      timedOut: res.timedOut,
      cancelled: res.cancelled,
      stdoutOverflow: res.stdoutOverflow,
      childExitConfirmed: res.childExitConfirmed,
      terminationStatus: res.terminationStatus,
      ...(res.terminationUnconfirmed ? { terminationUnconfirmed: true } : {}),
      ...(res.treeUnconfirmed ? { treeUnconfirmed: true } : {}),
      durationMs: res.durationMs,
      cwd: effectiveCwd,
      sandbox: effectiveSandbox,
      requestedSandbox: sandbox,
      effectiveSandbox,
      isolation,
      model: parsed.model,
      observedModel: parsed.observedModel,
      sessionId: parsed.sessionId,
      status: parsed.status,
      numTurns: parsed.numTurns,
      usage: parsed.usage,
      ...(parsed.structuredOutput !== null ? { structuredOutput: parsed.structuredOutput } : {}),
      ...(parsed.deniedActions.length > 0 ? { deniedActions: parsed.deniedActions } : {}),
      ...(worktreeInfo ? { worktree: worktreeInfo } : {}),
      truncated: clipped.truncated,
      totalChars: clipped.totalChars,
      logFile,
      response: clipped.text,
      stderrTail: ok
        ? undefined
        : redactSecrets((parsed.errorMessage || (res.stderrTail || "").trim()).slice(-1200)),
    };
  } catch (err) {
    if (createdWorktree) {
      await safeCleanupEmptyWorktree(createdWorktree);
    }
    throw err;
  } finally {
    try {
      if (settingsFile && fs.existsSync(settingsFile)) fs.unlinkSync(settingsFile);
    } catch {}
    try {
      if (schemaFile && fs.existsSync(schemaFile)) fs.unlinkSync(schemaFile);
    } catch {}
  }
}

export const antigravityAdapter = {
  id: "antigravity",
  agentName: "antigravity",
  displayName: "Google Antigravity CLI",
  kind: "native-cli-agent",
  version: "1.6.0",
  processNames: ["agy", "node"],
  capabilities: {
    streaming: true,
    sessionResume: true,
    structuredOutput: true,
    fileEditing: true,
    worktree: true,
    usageReporting: true,
  },
  probe: (cfg) => resolveAgyEntry(cfg),
  tools: [
    {
      name: "agy_run",
      description:
        "Delegate a task to local Antigravity CLI (`agy` stream-json headless mode) inside a detached worker with Wait-then-Promote (auto-promotes to background after `wait_sec`, up to `timeout_sec` 1800s). Defaults to CLI-rule read-only enforcement; supports workspace-write, policy-managed command `capabilities`, Bridge-managed Git worktree isolation, live event streaming, conversation `session_id` resume, and model/effort overrides.",
      supportsAsyncJob: true,
      inputSchema: {
        type: "object",
        required: ["prompt"],
        properties: {
          prompt: { type: "string", description: "Complete task prompt for Antigravity CLI." },
          cwd: { type: "string", description: "Absolute working directory path." },
          sandbox: {
            type: "string",
            enum: ["read-only", "workspace-write", "danger-full-access"],
            description:
              "Sandbox policy (default: read-only; danger-full-access disabled unless AGENT_BRIDGE_ALLOW_DANGEROUS=1).",
          },
          model: {
            type: "string",
            description:
              "Optional Antigravity model ID (e.g. gemini-4-neon-high, gemini-4-hydrogen-low, claude-opus-5-5-high, claude-sonnet-5-5-high).",
          },
          effort: {
            type: "string",
            enum: ["none", "low", "medium", "high", "xhigh", "max"],
            description: "Optional reasoning effort override for Antigravity CLI.",
          },
          worktree: {
            type: "boolean",
            description:
              "Create an isolated Bridge-managed Git worktree branch for Antigravity (requires sandbox='workspace-write').",
          },
          session_id: {
            type: "string",
            description:
              "Existing Antigravity conversation ID to resume via `--conversation` (serialized across processes via SQLite Fencing lease).",
          },
          add_dirs: {
            type: "array",
            items: { type: "string" },
            description: "Additional absolute directories passed via `--add-dir`.",
          },
          capabilities: {
            type: "array",
            items: {
              type: "string",
              enum: ["git.inspect", "project.test", "project.build", "node.check"],
            },
            description:
              "Pre-approved command capability bundles for sandbox='workspace-write' (disallowed in read-only).",
          },
          allow_commands: {
            type: "array",
            items: { type: "string" },
            description:
              "Deprecated free-form command patterns (disabled by default; requires AGENT_BRIDGE_ALLOW_FREEFORM_COMMANDS=1). Prefer `capabilities`.",
          },
          output_schema: {
            type: "object",
            description: "Optional JSON Schema constraining Antigravity's final structured output.",
          },
          enable_bridge_mcp: {
            type: "boolean",
            description:
              "Allow child Antigravity to call agent-bridge MCP tools (default: false; denied via session settings).",
          },
          wait_sec: {
            type: "integer",
            minimum: 1,
            maximum: 150,
            description: "Foreground wait window in seconds before seamlessly promoting to background (Wait-then-Promote).",
          },
          request_key: {
            type: "string",
            description: "Optional idempotency key to prevent duplicate runs on client retry/disconnect.",
          },
          timeout_sec: {
            type: "integer",
            minimum: 5,
            maximum: 1800,
            description: "Total worker timeout in seconds (default: 600s, max: 1800s).",
          },
        },
        additionalProperties: false,
      },
      run: runAgyHeadless,
    },
  ],
};

export default antigravityAdapter;
