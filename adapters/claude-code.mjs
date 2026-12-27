import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { redactSecrets } from "../lib/paths.mjs";
import { getAdapterConfig } from "../core/config.mjs";
import { emitAgentEvent } from "../core/events.mjs";
import {
  DEFAULT_SYNC_TIMEOUT_SEC,
  MAX_STDOUT_BYTES,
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
} from "../core/execution.mjs";

export function resolveClaudeCodeEntry(adapterCfg = null) {
  const cfg = adapterCfg || getAdapterConfig("claude-code");
  const envExe = process.env.AGENT_BRIDGE_CLAUDE_EXE || cfg?.executable;
  if (envExe && fs.existsSync(envExe)) {
    if (/\.(m?js|cjs)$/i.test(envExe)) {
      return { ok: true, mode: "node-js", executable: process.execPath, script: envExe };
    }
    return { ok: true, mode: "native-exe", executable: envExe, script: null };
  }

  const appData = process.env.APPDATA || "";
  const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
  const jsCandidates = [
    path.join(appData, "npm", "node_modules", "@anthropic-ai", "claude-code", "cli.js"),
    path.join(
      os.homedir(),
      ".npm-global",
      "lib",
      "node_modules",
      "@anthropic-ai",
      "claude-code",
      "cli.js"
    ),
    "/usr/local/lib/node_modules/@anthropic-ai/claude-code/cli.js",
  ];
  for (const c of jsCandidates) {
    if (c && fs.existsSync(c)) {
      return { ok: true, mode: "node-js", executable: process.execPath, script: c };
    }
  }

  const nativeCandidates =
    process.platform === "win32"
      ? [
          path.join(localAppData, "Programs", "claude", "claude.exe"),
          path.join(os.homedir(), ".claude", "local", "claude.exe"),
        ]
      : [path.join(os.homedir(), ".local", "bin", "claude"), "/usr/local/bin/claude"];
  for (const c of nativeCandidates) {
    if (c && fs.existsSync(c)) {
      return { ok: true, mode: "native-exe", executable: c, script: null };
    }
  }

  const inPath = findExecutableInPath(process.platform === "win32" ? ["claude.exe"] : ["claude"]);
  if (inPath) {
    return { ok: true, mode: "native-exe", executable: inPath, script: null };
  }

  return {
    ok: false,
    code: "ENTRY_NOT_FOUND",
    error: `Claude Code CLI not found (checked AGENT_BRIDGE_CLAUDE_EXE, bridge.config.json, npm global dir, and PATH). Refusing shell fallback.`,
  };
}

export async function runClaudeCodeHeadless(params, runtimeOpts = {}) {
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
    "claude-code",
    cleanSid,
    runtimeOpts.signal || null,
    ({ signal }) =>
      runClaudeCodeImpl(sanitizedParams, { ...runtimeOpts, signal, deadlineMs }),
    { deadlineMs }
  );
}

async function runClaudeCodeImpl(
  {
    prompt,
    cwd,
    sandbox = "read-only",
    model,
    worktree = false,
    session_id,
    add_dirs = [],
    max_turns,
    timeout_sec,
  },
  runtimeOpts = {}
) {
  assertCallGuard("claude");
  if (!prompt || typeof prompt !== "string" || !prompt.trim()) {
    throw new Error("`prompt` is required and must be a non-empty string.");
  }

  const effectiveSandbox = enforceSandboxPolicy(sandbox);
  if (worktree && effectiveSandbox === "read-only") {
    throw new Error(
      `worktree=true is disallowed in read-only sandbox. Pass sandbox="workspace-write" when delegating edits.`
    );
  }

  const baseWorkdir = resolveWorkingDir(cwd);
  const entry = resolveClaudeCodeEntry();
  if (!entry.ok) {
    throw new Error(`${entry.code}: ${entry.error}`);
  }

  let effectiveCwd = baseWorkdir;
  let createdWorktree = null;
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
    sawResult: false,
    isError: false,
    subtype: null,
    resultText: null,
    usage: null,
    totalCostUsd: null,
    textChunks: [],
    textBytes: 0,
  };

  const onStdoutLine = (rawLine) => {
    const line = rawLine.trim();
    if (!line || !line.startsWith("{")) return;
    try {
      const evt = JSON.parse(line);
      emitAgentEvent(runtimeOpts, "claude", evt);
      if (evt.session_id) {
        const cleanSid = String(evt.session_id).trim();
        if (cleanSid) {
          if (!parsed.sessionId) parsed.sessionId = cleanSid;
          // P1-06: Always invoke onSessionId so late/conflicting session switches are caught!
          try {
            runtimeOpts.onSessionId?.(cleanSid, {
              resumable: true,
              resumeTarget: "claude_run",
            });
          } catch {}
        }
      }
      if (evt.type === "system" && evt.subtype === "init") {
        if (typeof evt.model === "string" && evt.model.trim()) {
          parsed.observedModel = evt.model.trim();
          parsed.model = parsed.observedModel;
        }
      } else if (evt.type === "assistant" && Array.isArray(evt.message?.content)) {
        for (const block of evt.message.content) {
          if (block?.type === "text" && typeof block.text === "string") {
            const bytes = Buffer.byteLength(block.text, "utf8");
            if (parsed.textBytes + bytes <= MAX_STDOUT_BYTES) {
              parsed.textChunks.push(block.text);
              parsed.textBytes += bytes;
            }
          }
        }
      } else if (evt.type === "result") {
        parsed.sawResult = true;
        // Strict completion validation (FIX-08 / AB16-012): missing is_error is NOT assumed false!
        parsed.isError = typeof evt.is_error === "boolean" ? evt.is_error : true;
        if (evt.subtype) parsed.subtype = String(evt.subtype);
        if (evt.session_id && !parsed.sessionId) parsed.sessionId = String(evt.session_id).trim();
        if (typeof evt.result === "string") {
          parsed.resultText =
            Buffer.byteLength(evt.result, "utf8") <= MAX_STDOUT_BYTES
              ? evt.result
              : evt.result.slice(0, MAX_STDOUT_BYTES);
        }
        if (evt.usage && typeof evt.usage === "object") parsed.usage = evt.usage;
        if (typeof evt.total_cost_usd === "number") parsed.totalCostUsd = evt.total_cost_usd;
      }
    } catch {}
  };

  try {
    if (worktree) {
      createdWorktree = await createManagedWorktree(baseWorkdir, "claude", {
        signal: runtimeOpts.signal || null,
        jobId: runtimeOpts.jobId || null,
        onEvent: runtimeOpts.onEvent,
      });
      effectiveCwd = createdWorktree.path;
      if (!extraDirs.includes(createdWorktree.gitCommonDir)) {
        extraDirs.push(createdWorktree.gitCommonDir);
      }
    }

    const { maxTimeout, clampedTimeoutSec } = computeDeadline(
      timeout_sec,
      Boolean(runtimeOpts.allowLongTimeout)
    );

    const cliArgs = [
      "-p",
      "--output-format",
      "stream-json",
      "--verbose",
    ];

    if (effectiveSandbox === "read-only") {
      cliArgs.push(
        "--permission-mode",
        "plan",
        "--disallowedTools",
        "Edit,Write,Bash,NotebookEdit"
      );
    } else if (effectiveSandbox === "workspace-write") {
      cliArgs.push("--permission-mode", "acceptEdits");
    } else if (effectiveSandbox === "danger-full-access") {
      cliArgs.push("--dangerously-skip-permissions");
    }

    if (model) cliArgs.push("--model", String(model));
    if (session_id) cliArgs.push("--resume", String(session_id));
    if (typeof max_turns === "number" && Number.isInteger(max_turns) && max_turns > 0) {
      cliArgs.push("--max-turns", String(max_turns));
    }
    for (const dir of extraDirs) {
      cliArgs.push("--add-dir", dir);
    }

    const res = await runSubprocess({
      command: entry.executable,
      args: entry.script ? [entry.script, ...cliArgs] : cliArgs,
      cwd: effectiveCwd,
      env: buildChildEnv("claude"),
      stdinText: prompt,
      timeoutSec: clampedTimeoutSec,
      maxTimeoutSec: maxTimeout,
      deadlineMs: runtimeOpts.deadlineMs || null,
      signal: runtimeOpts.signal || null,
      onSpawn: runtimeOpts.onSpawn || null,
      onStdoutLine,
    });

    const fullText = (
      parsed.resultText !== null ? parsed.resultText : parsed.textChunks.join("")
    ).trim();

    const completedCleanly =
      parsed.sawResult && parsed.isError === false && parsed.subtype === "success";
    const ok = res.exitCode === 0 && !res.timedOut && !res.cancelled && completedCleanly;

    const isolation = {
      policyVersion: "1.6",
      requestedSandbox: sandbox,
      effectiveSandbox,
      isolationVerified: false,
      enforcement: {
        filesystem:
          effectiveSandbox === "read-only"
            ? "cli-plan-and-disallowed-tools"
            : effectiveSandbox === "workspace-write"
              ? "cli-accept-edits"
              : "unrestricted",
        commands: effectiveSandbox === "read-only" ? "cli-disallowed-bash" : "cli-managed",
      },
    };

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
      tool: "claude_run",
      ok,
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
      sessionId: parsed.sessionId,
      usage: parsed.usage,
      totalCostUsd: parsed.totalCostUsd,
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
      usage: parsed.usage,
      ...(parsed.totalCostUsd !== null ? { totalCostUsd: parsed.totalCostUsd } : {}),
      ...(worktreeInfo ? { worktree: worktreeInfo } : {}),
      truncated: clipped.truncated,
      totalChars: clipped.totalChars,
      logFile,
      response: clipped.text,
      stderrTail: ok ? undefined : redactSecrets((res.stderrTail || "").trim().slice(-1200)),
    };
  } catch (err) {
    if (createdWorktree) {
      await safeCleanupEmptyWorktree(createdWorktree);
    }
    throw err;
  }
}

export const claudeCodeAdapter = {
  id: "claude-code",
  agentName: "claude",
  displayName: "Anthropic Claude Code CLI",
  kind: "native-cli-agent",
  version: "1.6.0",
  processNames: ["claude", "node"],
  capabilities: {
    streaming: true,
    sessionResume: true,
    structuredOutput: false,
    fileEditing: true,
    worktree: true,
    usageReporting: true,
  },
  probe: (cfg) => resolveClaudeCodeEntry(cfg),
  tools: [
    {
      name: "claude_run",
      description:
        "Delegate a task to local Claude Code CLI (`claude -p --output-format stream-json`) inside a detached worker with Wait-then-Promote (auto-promotes to background after `wait_sec`, up to `timeout_sec` 1800s). Defaults to read-only (`plan` + disallowed write/bash tools); supports `workspace-write`, Bridge-managed Git worktree isolation, live event streaming, and `session_id` resume.",
      supportsAsyncJob: true,
      inputSchema: {
        type: "object",
        required: ["prompt"],
        properties: {
          prompt: { type: "string", description: "Complete task prompt for Claude Code." },
          cwd: { type: "string", description: "Absolute working directory path." },
          sandbox: {
            type: "string",
            enum: ["read-only", "workspace-write", "danger-full-access"],
            description:
              "Sandbox policy (default: read-only; danger-full-access disabled unless AGENT_BRIDGE_ALLOW_DANGEROUS=1).",
          },
          model: { type: "string", description: "Optional Claude model override." },
          worktree: {
            type: "boolean",
            description:
              "Create an isolated Bridge-managed Git worktree branch for Claude Code (requires sandbox='workspace-write').",
          },
          session_id: {
            type: "string",
            description: "Existing Claude Code session ID to resume via `--resume`.",
          },
          add_dirs: {
            type: "array",
            items: { type: "string" },
            description: "Additional absolute directories passed via `--add-dir`.",
          },
          max_turns: {
            type: "integer",
            minimum: 1,
            maximum: 100,
            description: "Optional max agentic turns.",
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
      run: runClaudeCodeHeadless,
    },
  ],
};

export default claudeCodeAdapter;
