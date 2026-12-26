import fs from "node:fs";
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

export function resolveDshEntry(adapterCfg = null) {
  const cfg = adapterCfg || getAdapterConfig("dsh");
  const dshExe =
    process.env.AGENT_BRIDGE_DSH_EXE || cfg?.executable || "D:\\DSH\\App\\DeepSeek Harness.exe";
  const dshCli =
    process.env.AGENT_BRIDGE_DSH_CLI ||
    cfg?.script ||
    "D:\\DSH\\App\\resources\\app.asar\\dsh\\node_modules\\@deepseek-ai\\dsh-desktop-host\\lib\\cli.js";
  const dshHome = process.env.DSH_HOME || cfg?.home || "D:\\DSH\\data";

  if (fs.existsSync(dshExe)) {
    return {
      ok: true,
      mode: "electron-node",
      executable: dshExe,
      script: dshCli,
      dshHome,
    };
  }
  return {
    ok: false,
    code: "ENTRY_NOT_FOUND",
    error: `DSH executable not found at "${dshExe}". Configure adapters.dsh.executable in bridge.config.json or set AGENT_BRIDGE_DSH_EXE.`,
    dshHome,
  };
}

function getDesktopPatchPath(dshHome) {
  const desktopPatch = path.join(dshHome, "profiles", "desktop", "cordis.patch.yml");
  if (fs.existsSync(desktopPatch)) return desktopPatch;
  const webPatch = path.join(dshHome, "profiles", "web", "cordis.patch.yml");
  if (fs.existsSync(webPatch)) return webPatch;
  return null;
}

function stripYamlQuotes(str) {
  const t = (str || "").trim();
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
    return t.slice(1, -1);
  }
  return t;
}

export function inspectDshModelDefaults(adapterCfg = null) {
  const { dshHome } = resolveDshEntry(adapterCfg);
  const patchPath = getDesktopPatchPath(dshHome);
  if (!patchPath) {
    return { patchPath: null, provider: null, model: null, models: [] };
  }
  const raw = fs.readFileSync(patchPath, "utf8");
  const providerMatch = raw.match(
    /id:\s*["']?agent-default-model["']?[\s\S]*?provider:\s*([^\r\n]+)/
  );
  const modelMatch = raw.match(
    /id:\s*["']?agent-default-model["']?[\s\S]*?model:\s*([^\r\n]+)/
  );
  const models = [];
  for (const m of raw.matchAll(/^\s{10}-\s+id:\s*([^\r\n]+)/gm)) {
    models.push(stripYamlQuotes(m[1]));
  }
  return {
    patchPath,
    provider: providerMatch ? stripYamlQuotes(providerMatch[1]) : null,
    model: modelMatch ? stripYamlQuotes(modelMatch[1]) : null,
    models,
  };
}

function buildDshHeadlessPatch(dshHome, { provider, model } = {}) {
  const linesOut = [
    "- id: credentials",
    '  name: "@deepseek-ai/dsh-credentials-local"',
    "  disabled: false",
  ];

  const sourcePatchPath = getDesktopPatchPath(dshHome);
  let hasDefaultModelBlock = false;
  let inheritedProvider = null;
  let inheritedModel = null;

  if (sourcePatchPath) {
    const raw = fs.readFileSync(sourcePatchPath, "utf8");
    const lines = raw.split(/\r?\n/);
    let currentId = null;
    const llmBlock = [];
    const defaultModelBlock = [];

    for (const line of lines) {
      const m = line.match(/^- id:\s*["']?([^"'\s#]+)["']?/);
      if (m) currentId = m[1];
      if (currentId === "llm-pi-ai") {
        llmBlock.push(line);
      } else if (currentId === "agent-default-model") {
        defaultModelBlock.push(line);
        const pm = line.match(/^\s+provider:\s*(.+)$/);
        if (pm) inheritedProvider = stripYamlQuotes(pm[1]);
        const mm = line.match(/^\s+model:\s*(.+)$/);
        if (mm) inheritedModel = stripYamlQuotes(mm[1]);
      }
    }

    if (llmBlock.length > 0) linesOut.push(...llmBlock);

    const finalProvider = provider || inheritedProvider;
    const finalModel = model || inheritedModel;
    if (finalProvider && finalModel) {
      hasDefaultModelBlock = true;
      linesOut.push(
        "- id: agent-default-model",
        '  name: "@deepseek-ai/dsh-agent-default-model"',
        "  config:",
        `    provider: ${JSON.stringify(finalProvider)}`,
        `    model: ${JSON.stringify(finalModel)}`
      );
    } else if (defaultModelBlock.length > 0) {
      hasDefaultModelBlock = true;
      linesOut.push(...defaultModelBlock);
    }
  }

  if (!hasDefaultModelBlock && provider && model) {
    linesOut.push(
      "- id: agent-default-model",
      '  name: "@deepseek-ai/dsh-agent-default-model"',
      "  config:",
      `    provider: ${JSON.stringify(provider)}`,
      `    model: ${JSON.stringify(model)}`
    );
  }

  const tmpPath = createTempFilePath("dsh-patch", "yml");
  fs.writeFileSync(tmpPath, linesOut.join("\n") + "\n", "utf8");
  return tmpPath;
}

export async function runDshHeadless(params, runtimeOpts = {}) {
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
    "dsh",
    cleanSid,
    runtimeOpts.signal || null,
    ({ signal }) =>
      runDshHeadlessImpl(sanitizedParams, { ...runtimeOpts, signal, deadlineMs }),
    { deadlineMs }
  );
}

async function runDshHeadlessImpl(
  {
    prompt,
    cwd,
    session_id,
    model,
    provider,
    sandbox,
    permission_mode,
    worktree = false,
    add_dirs = [],
    timeout_sec,
  },
  runtimeOpts = {}
) {
  assertCallGuard("dsh");
  if (!prompt || typeof prompt !== "string" || !prompt.trim()) {
    throw new Error("`prompt` is required and must be a non-empty string.");
  }

  const requestedMode = sandbox || permission_mode || "read-only";
  const effectiveSandbox = enforceSandboxPolicy(requestedMode);
  if (worktree && effectiveSandbox === "read-only") {
    throw new Error(
      `worktree=true is disallowed in read-only sandbox. Pass sandbox="workspace-write" when delegating edits.`
    );
  }

  const baseWorkdir = resolveWorkingDir(cwd);
  const entry = resolveDshEntry();
  if (!entry.ok) {
    throw new Error(`${entry.code}: ${entry.error}`);
  }

  let effectiveCwd = baseWorkdir;
  let createdWorktree = null;
  let tmpPatch = null;
  const extraDirs = [];
  if (Array.isArray(add_dirs)) {
    for (const d of add_dirs) {
      if (d) extraDirs.push(resolveWorkingDir(String(d)));
    }
  }

  const parsed = {
    sessionId: null,
    sawFinal: false,
    errorMessage: null,
    finalText: null,
    reason: null,
    textChunks: [],
    textBytes: 0,
    usage: null,
  };

  const onStdoutLine = (rawLine) => {
    const line = rawLine.trim();
    if (!line || !line.startsWith("{")) return;
    try {
      const evt = JSON.parse(line);
      emitAgentEvent(runtimeOpts, "dsh", evt);
      if (evt.sessionId) {
        const cleanSid = String(evt.sessionId).trim();
        if (cleanSid) {
          if (!parsed.sessionId) parsed.sessionId = cleanSid;
          // P1-06: Always route observed sessionId through onSessionId guard!
          try {
            runtimeOpts.onSessionId?.(cleanSid, { resumable: true, resumeTarget: "dsh_run" });
          } catch {}
        }
      }
      if (evt.type === "error" && evt.message) {
        parsed.errorMessage = String(evt.message).slice(0, 8192);
      } else if (evt.type === "text" && typeof evt.text === "string") {
        const bytes = Buffer.byteLength(evt.text, "utf8");
        if (parsed.textBytes + bytes <= MAX_STDOUT_BYTES) {
          parsed.textChunks.push(evt.text);
          parsed.textBytes += bytes;
        }
      } else if (evt.type === "final") {
        parsed.sawFinal = true;
        if (evt.sessionId && !parsed.sessionId) parsed.sessionId = String(evt.sessionId).trim();
        if (typeof evt.text === "string") {
          parsed.finalText =
            Buffer.byteLength(evt.text, "utf8") <= MAX_STDOUT_BYTES
              ? evt.text
              : evt.text.slice(0, MAX_STDOUT_BYTES);
        }
        if (evt.reason) parsed.reason = evt.reason;
      } else if (evt.type === "status" && evt.phase === "step_end") {
        // A per-step field missing anywhere cannot establish a job-wide total.
        const totals = {};
        for (const key of ["inputTokens", "outputTokens", "totalTokens", "cacheReadTokens"]) {
          const value = evt.usage?.[key];
          const prior = parsed.usage === null ? 0 : parsed.usage[key];
          totals[key] = prior !== null && Number.isSafeInteger(value) && value >= 0 ? prior + value : null;
        }
        parsed.usage = totals;
      }
    } catch {}
  };

  try {
    if (worktree) {
      createdWorktree = await createManagedWorktree(baseWorkdir, "dsh", {
        signal: runtimeOpts.signal || null,
        jobId: runtimeOpts.jobId || null,
        onEvent: runtimeOpts.onEvent,
      });
      effectiveCwd = createdWorktree.path;
      if (!extraDirs.includes(createdWorktree.gitCommonDir)) {
        extraDirs.push(createdWorktree.gitCommonDir);
      }
    }

    tmpPatch = buildDshHeadlessPatch(entry.dshHome, { provider, model });

    const cliArgs = [
      "--profile",
      "headless",
      "--patch",
      tmpPatch,
      "--json",
      "--approval-policy",
      "never",
    ];
    if (session_id) cliArgs.push("--session-id", String(session_id));
    if (effectiveSandbox === "workspace-write" || effectiveSandbox === "danger-full-access") {
      cliArgs.push("--permission-mode", effectiveSandbox);
    }
    for (const dir of extraDirs) {
      cliArgs.push("--add-dir", dir);
    }
    cliArgs.push("-");

    const { maxTimeout, clampedTimeoutSec } = computeDeadline(
      timeout_sec,
      Boolean(runtimeOpts.allowLongTimeout)
    );
    const env = buildChildEnv("dsh", {
      DSH_HOME: entry.dshHome,
      DSH_PERMISSION_MODE: effectiveSandbox,
      ELECTRON_RUN_AS_NODE: "1",
    });

    const res = await runSubprocess({
      command: entry.executable,
      args: ["--expose-internals", entry.script, ...cliArgs],
      cwd: effectiveCwd,
      env,
      stdinText: prompt,
      timeoutSec: clampedTimeoutSec,
      maxTimeoutSec: maxTimeout,
      deadlineMs: runtimeOpts.deadlineMs || null,
      signal: runtimeOpts.signal || null,
      onSpawn: runtimeOpts.onSpawn || null,
      onStdoutLine,
    });

    const fullText =
      parsed.finalText !== null
        ? parsed.finalText
        : parsed.textChunks.join("").trim() || parsed.errorMessage || "";

    const completedCleanly = parsed.sawFinal && parsed.reason?.kind === "completed";
    const ok = res.exitCode === 0 && !res.timedOut && !res.cancelled && completedCleanly;
    const resumable = Boolean(parsed.sessionId || session_id);
    const worktreeInfo = await finalizeWorktreeAfterRun(createdWorktree, ok, {
      preserveIfResumable: Boolean(res.timedOut && resumable),
      terminationUnconfirmed: Boolean(res.terminationUnconfirmed),
    });
    const defaults = inspectDshModelDefaults();
    const effectiveModel = model || defaults.model;
    const { caller, depth } = getCallerInfo();

    const logFile = writeCallLog({
      timestamp: new Date().toISOString(),
      caller,
      depth,
      tool: "dsh_run",
      ok,
      exitCode: res.exitCode,
      timedOut: res.timedOut,
      cancelled: res.cancelled,
      stdoutOverflow: res.stdoutOverflow,
      durationMs: res.durationMs,
      cwd: effectiveCwd,
      requestedSandbox: requestedMode,
      effectiveSandbox,
      model: effectiveModel,
      sessionId: parsed.sessionId,
      sawFinal: parsed.sawFinal,
      reason: parsed.reason,
      usage: parsed.usage,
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
      requestedSandbox: requestedMode,
      effectiveSandbox,
      model: effectiveModel,
      sessionId: parsed.sessionId,
      sawFinal: parsed.sawFinal,
      reason: parsed.reason,
      usage: parsed.usage,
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
  } finally {
    try {
      if (tmpPatch && fs.existsSync(tmpPatch)) fs.unlinkSync(tmpPatch);
    } catch {}
  }
}

export const dshAdapter = {
  id: "dsh",
  agentName: "dsh",
  displayName: "DeepSeek Harness (DSH)",
  kind: "desktop-harness",
  version: "1.6.0",
  processNames: ["DeepSeek Harness", "node"],
  capabilities: {
    streaming: true,
    sessionResume: true,
    structuredOutput: false,
    fileEditing: true,
    worktree: true,
    usageReporting: true,
  },
  probe: (cfg) => ({
    ...resolveDshEntry(cfg),
    defaults: inspectDshModelDefaults(cfg),
  }),
  tools: [
    {
      name: "dsh_run",
      description:
        "Delegate a task to local DeepSeek Harness (`dsh --profile headless`) inside a detached worker with Wait-then-Promote (auto-promotes to background after `wait_sec`, up to `timeout_sec` 1800s). Defaults to enforced read-only sandbox; supports workspace-write, Bridge-managed Git worktree isolation, live JSONL event streaming, and SQLite-serialized `session_id` resume.",
      supportsAsyncJob: true,
      inputSchema: {
        type: "object",
        required: ["prompt"],
        properties: {
          prompt: { type: "string", description: "Task prompt for DeepSeek Harness." },
          cwd: { type: "string", description: "Absolute working directory path." },
          sandbox: {
            type: "string",
            enum: ["read-only", "workspace-write", "danger-full-access"],
            description:
              "Sandbox mode (default: read-only; danger-full-access disabled unless AGENT_BRIDGE_ALLOW_DANGEROUS=1).",
          },
          permission_mode: {
            type: "string",
            enum: ["read-only", "workspace-write", "danger-full-access"],
            description: "Backward-compatible alias for `sandbox`.",
          },
          worktree: {
            type: "boolean",
            description:
              "Create an isolated Bridge-managed Git worktree branch for DSH (requires sandbox='workspace-write').",
          },
          session_id: {
            type: "string",
            description:
              "Existing DSH sessionId to continue a prior conversation (serialized across all processes via SQLite Fencing lease).",
          },
          model: {
            type: "string",
            description:
              "Optional model override (e.g. deepseek-v4.1-flash-1214, deepseek-v4-pro, qwen4-max).",
          },
          provider: {
            type: "string",
            description: "Optional provider override (defaults to desktop profile provider).",
          },
          add_dirs: {
            type: "array",
            items: { type: "string" },
            description: "Additional absolute directories allowed under workspace-write.",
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
      run: runDshHeadless,
    },
  ],
};

export default dshAdapter;
