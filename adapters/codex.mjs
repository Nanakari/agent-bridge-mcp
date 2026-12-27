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
  runGitAsync,
  resolveStrictGitCommitRef,
  createManagedWorktree,
  safeCleanupEmptyWorktree,
  finalizeWorktreeAfterRun,
  writeCallLog,
  truncateIfNeeded,
  withCrossProcessSessionLock,
  getCallerInfo,
  createTempFilePath,
} from "../core/execution.mjs";

export function resolveCodexEntry(adapterCfg = null) {
  const cfg = adapterCfg || getAdapterConfig("codex");
  const envPath = process.env.AGENT_BRIDGE_CODEX_JS || cfg?.script;
  if (envPath && fs.existsSync(envPath)) {
    return { ok: true, mode: "node-js", executable: process.execPath, script: envPath };
  }
  const appData = process.env.APPDATA || "";
  const candidates = [
    path.join(appData, "npm", "node_modules", "@openai", "codex", "bin", "codex.js"),
    path.join(os.homedir(), ".npm-global", "lib", "node_modules", "@openai", "codex", "bin", "codex.js"),
    "/usr/local/lib/node_modules/@openai/codex/bin/codex.js",
  ];
  for (const c of candidates) {
    if (c && fs.existsSync(c)) {
      return { ok: true, mode: "node-js", executable: process.execPath, script: c };
    }
  }
  const binNames = process.platform === "win32" ? ["codex.exe"] : ["codex"];
  const binExe = cfg?.executable && fs.existsSync(cfg.executable)
    ? cfg.executable
    : findExecutableInPath(binNames);
  if (binExe) {
    return { ok: true, mode: "native-exe", executable: binExe, script: null };
  }
  return {
    ok: false,
    code: "ENTRY_NOT_FOUND",
    error: `Codex CLI entry not found (checked AGENT_BRIDGE_CODEX_JS, bridge.config.json, npm global dir, and PATH). Refusing shell fallback.`,
  };
}

function detectCodexConfigMcps() {
  const codexHome = process.env.CODEX_HOME
    ? path.resolve(process.env.CODEX_HOME)
    : path.join(os.homedir(), ".codex");
  const configPath = path.join(codexHome, "config.toml");
  if (!fs.existsSync(configPath)) return new Set();
  try {
    const raw = fs.readFileSync(configPath, "utf8");
    const names = new Set();
    for (const m of raw.matchAll(
      /^\s*\[mcp_servers\.(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_-]+))\]\s*(?:#.*)?$/gm
    )) {
      const name = m[1] || m[2] || m[3];
      if (name) names.add(name);
    }
    return names;
  } catch {
    return new Set();
  }
}

function buildCodexTrimmedMcpFlags(enableBridgeMcp = false) {
  const existing = detectCodexConfigMcps();
  const flags = [];
  if (existing.has("node_repl")) {
    flags.push("-c", "mcp_servers.node_repl.enabled=false");
  }
  if (!enableBridgeMcp && existing.has("agent-bridge")) {
    flags.push("-c", "mcp_servers.agent-bridge.enabled=false");
  }
  return flags;
}

function parseCodexStderrMeta(stderrHead, stderrTail) {
  const meta = {};
  const head = stderrHead || "";
  const tail = stderrTail || "";
  const mModel = head.match(/^model:[ \t]*([^\r\n]+)$/m) || tail.match(/^model:[ \t]*([^\r\n]+)$/m);
  meta.observedModel = mModel?.[1].trim() || null;
  if (meta.observedModel) meta.model = meta.observedModel;
  const mSession = head.match(/^session id:\s*(.+)$/m) || tail.match(/^session id:\s*(.+)$/m);
  if (mSession) meta.sessionId = mSession[1].trim();
  const mTokens =
    tail.match(/tokens used\r?\n\s*([0-9,]+)/m) || head.match(/tokens used\r?\n\s*([0-9,]+)/m);
  if (mTokens) meta.tokensUsed = mTokens[1].trim();
  return meta;
}

function normalizeCodexSessionId(raw) {
  if (raw === undefined || raw === null) return "";
  const clean = String(raw).trim();
  if (!clean || clean.startsWith("-") || /\s/.test(clean)) {
    throw new Error(
      `Invalid session_id "${raw}": must be a non-empty ID without whitespace or leading "-".`
    );
  }
  return clean;
}

export async function runCodexExec(params, runtimeOpts = {}) {
  const cleanSessionId =
    params?.session_id !== undefined && params?.session_id !== null
      ? normalizeCodexSessionId(params.session_id)
      : "";
  const { deadlineMs: localDeadline } = computeDeadline(
    params?.timeout_sec,
    Boolean(runtimeOpts.allowLongTimeout)
  );
  const deadlineMs = Math.min(localDeadline, runtimeOpts.deadlineMs ?? Infinity);
  return await withCrossProcessSessionLock(
    "codex",
    cleanSessionId,
    runtimeOpts.signal || null,
    ({ signal }) =>
      runCodexExecImpl(
        { ...params, ...(cleanSessionId ? { session_id: cleanSessionId } : {}) },
        { ...runtimeOpts, signal, deadlineMs }
      ),
    { deadlineMs }
  );
}

async function runCodexExecImpl(
  {
    prompt,
    cwd,
    sandbox = "read-only",
    model,
    reasoning_effort,
    worktree = false,
    session_id,
    ephemeral = false,
    skip_git_repo_check = true,
    output_schema,
    enable_bridge_mcp = false,
    timeout_sec,
  },
  runtimeOpts = {}
) {
  assertCallGuard("codex");
  if (!prompt || typeof prompt !== "string" || !prompt.trim()) {
    throw new Error("`prompt` is required and must be a non-empty string.");
  }
  const cleanSessionId =
    session_id !== undefined && session_id !== null ? normalizeCodexSessionId(session_id) : "";
  const effectiveSandbox = enforceSandboxPolicy(sandbox);
  if (worktree && effectiveSandbox === "read-only") {
    throw new Error(
      `worktree=true is disallowed in read-only sandbox (creating a worktree writes Git metadata). Pass sandbox="workspace-write" when delegating edits.`
    );
  }
  if (worktree && cleanSessionId) {
    throw new Error(
      `Cannot combine session_id with worktree=true. Pass the existing worktree directory as \`cwd\` when resuming a session.`
    );
  }
  const validEfforts = new Set(["low", "medium", "high", "xhigh"]);
  if (reasoning_effort !== undefined && !validEfforts.has(String(reasoning_effort))) {
    throw new Error(
      `Invalid reasoning_effort "${reasoning_effort}". Expected one of: low, medium, high, xhigh.`
    );
  }

  const baseWorkdir = resolveWorkingDir(cwd);
  const entry = resolveCodexEntry();
  if (!entry.ok) {
    throw new Error(`${entry.code}: ${entry.error}`);
  }

  const { maxTimeout, clampedTimeoutSec, deadlineMs: localDeadlineMs } = computeDeadline(
    timeout_sec,
    Boolean(runtimeOpts.allowLongTimeout)
  );
  const deadlineMs = runtimeOpts.deadlineMs || localDeadlineMs;

  let effectiveCwd = baseWorkdir;
  let createdWorktree = null;
  const outFile = createTempFilePath("codex-out", "txt");
  let schemaFile = null;

  const parsed = {
    sessionId: cleanSessionId || null,
    lastAgentMessage: null,
    usage: null,
    errorMessage: null,
    sawJsonEvent: false,
    lastTurnState: null, // null | "started" | "completed" | "failed"
    errorAfterCompleted: false,
    invalidJsonLines: 0,
    plainLines: [],
    plainBytes: 0,
  };

  if (cleanSessionId) {
    try {
      runtimeOpts.onSessionId?.(cleanSessionId, {
        resumable: !ephemeral,
        resumeTarget: "codex_run",
      });
    } catch {}
  }

  const onStdoutLine = (rawLine) => {
    const line = rawLine.trim();
    if (!line) return;
    if (line.startsWith("{")) {
      try {
        const evt = JSON.parse(line);
        parsed.sawJsonEvent = true;
        emitAgentEvent(runtimeOpts, "codex", evt);
        if (evt.type === "thread.started" && evt.thread_id) {
          parsed.sessionId = String(evt.thread_id);
          try {
            runtimeOpts.onSessionId?.(parsed.sessionId, {
              resumable: !ephemeral,
              resumeTarget: "codex_run",
            });
          } catch {}
        } else if (evt.type === "item.completed" && evt.item) {
          const itType = evt.item.type || evt.item.item_type;
          if (
            (itType === "agent_message" || itType === "assistant_message") &&
            typeof evt.item.text === "string"
          ) {
            parsed.lastAgentMessage =
              Buffer.byteLength(evt.item.text, "utf8") <= MAX_STDOUT_BYTES
                ? evt.item.text
                : evt.item.text.slice(0, MAX_STDOUT_BYTES);
          }
        } else if (evt.type === "turn.started") {
          parsed.lastTurnState = "started";
        } else if (evt.type === "turn.completed") {
          parsed.lastTurnState = "completed";
          parsed.errorAfterCompleted = false;
          if (evt.usage && typeof evt.usage === "object") {
            parsed.usage = evt.usage;
          }
        } else if (evt.type === "turn.failed") {
          parsed.lastTurnState = "failed";
          const msg = typeof evt.error === "object" ? evt.error?.message : evt.error || evt.message;
          if (msg) parsed.errorMessage = String(msg).slice(0, 8192);
        } else if (evt.type === "error") {
          parsed.errorAfterCompleted = true;
          const msg = typeof evt.error === "object" ? evt.error?.message : evt.error || evt.message;
          parsed.errorMessage = String(msg || "Codex emitted error event.").slice(0, 8192);
        }
        return;
      } catch {
        parsed.invalidJsonLines++;
        return;
      }
    }
    const bytes = Buffer.byteLength(line, "utf8");
    if (parsed.plainBytes + bytes <= MAX_STDOUT_BYTES) {
      parsed.plainLines.push(line);
      parsed.plainBytes += bytes;
    }
  };

  try {
    if (worktree) {
      createdWorktree = await createManagedWorktree(baseWorkdir, "codex", {
        signal: runtimeOpts.signal || null,
        jobId: runtimeOpts.jobId || null,
        onEvent: runtimeOpts.onEvent,
      });
      effectiveCwd = createdWorktree.path;
    }

    // P1-01: Pass parent `-C <effectiveCwd>` and `-c sandbox_mode=...` BEFORE `resume`
    // so Codex v0.174+ receives an explicit cwd override instead of silently reusing an old cwd!
    const cliArgs = cleanSessionId
      ? [
          "exec",
          "-C",
          effectiveCwd,
          "-c",
          `sandbox_mode=${JSON.stringify(effectiveSandbox)}`,
          "-c",
          'model_reasoning_summary="detailed"',
          ...buildCodexTrimmedMcpFlags(Boolean(enable_bridge_mcp)),
          "resume",
          "--json",
          "-o",
          outFile,
        ]
      : [
          "exec",
          "--json",
          "-s",
          effectiveSandbox,
          "-C",
          effectiveCwd,
          "-o",
          outFile,
          "-c",
          'model_reasoning_summary="detailed"',
          ...buildCodexTrimmedMcpFlags(Boolean(enable_bridge_mcp)),
        ];
    if (ephemeral) cliArgs.push("--ephemeral");
    if (skip_git_repo_check) cliArgs.push("--skip-git-repo-check");
    if (model) cliArgs.push("-m", String(model));
    if (reasoning_effort) {
      cliArgs.push("-c", `model_reasoning_effort=${JSON.stringify(String(reasoning_effort))}`);
    }
    if (output_schema && typeof output_schema === "object") {
      schemaFile = createTempFilePath("codex-schema", "json");
      fs.writeFileSync(schemaFile, JSON.stringify(output_schema, null, 2), "utf8");
      cliArgs.push("--output-schema", schemaFile);
    }
    if (cleanSessionId) {
      cliArgs.push(cleanSessionId, "-");
    } else {
      cliArgs.push("-");
    }

    const res = await runSubprocess({
      command: entry.executable,
      args: entry.script ? [entry.script, ...cliArgs] : cliArgs,
      cwd: effectiveCwd,
      env: buildChildEnv("codex"),
      stdinText: prompt,
      timeoutSec: clampedTimeoutSec,
      maxTimeoutSec: maxTimeout,
      deadlineMs,
      signal: runtimeOpts.signal || null,
      onSpawn: runtimeOpts.onSpawn || null,
      onStdoutLine,
    });

    // P2-01: Codex exec always runs with `--json`; require a valid, complete final turn:
    // - must have received at least one JSONL event,
    // - final turn must be "completed" (rejects turn.failed, turn.completed -> turn.started, empty stream),
    // - no error event after final turn.completed,
    // - no truncated/corrupt JSONL lines!
    const turnFailed = parsed.lastTurnState === "failed" || parsed.errorAfterCompleted;
    let finalMessage = "";
    if (!turnFailed && fs.existsSync(outFile)) {
      finalMessage = fs.readFileSync(outFile, "utf8").trim();
    }
    if (!finalMessage && !turnFailed && parsed.lastAgentMessage) {
      finalMessage = parsed.lastAgentMessage.trim();
    }
    if (!finalMessage && parsed.plainLines.length > 0) {
      finalMessage = parsed.plainLines.join("\n").trim();
    }
    if (!finalMessage && parsed.errorMessage) {
      finalMessage = parsed.errorMessage;
    }

    const jsonStreamClean =
      parsed.sawJsonEvent &&
      parsed.lastTurnState === "completed" &&
      !parsed.errorAfterCompleted &&
      parsed.invalidJsonLines === 0;
    const ok = res.exitCode === 0 && !res.timedOut && !res.cancelled && jsonStreamClean;
    if (!ok && !parsed.errorMessage && !res.timedOut && !res.cancelled) {
      if (parsed.invalidJsonLines > 0) {
        parsed.errorMessage = `Codex JSON stream contained ${parsed.invalidJsonLines} invalid/truncated JSON line(s).`;
      } else if (!parsed.sawJsonEvent) {
        parsed.errorMessage = "Codex JSON stream produced no valid JSONL events.";
      } else if (parsed.lastTurnState !== "completed") {
        parsed.errorMessage = `Codex JSON stream ended in non-completed turn state (${parsed.lastTurnState || "none"}).`;
      }
    }
    const stderrMeta = parseCodexStderrMeta(res.stderrHead, res.stderrTail);
    const meta = {
      ...stderrMeta,
      ...(model && !stderrMeta.model ? { model: String(model) } : {}),
      ...(parsed.sessionId ? { sessionId: parsed.sessionId } : {}),
      ...(parsed.usage ? { usage: parsed.usage } : {}),
    };
    const resumable = !ephemeral && Boolean(meta.sessionId);
    if (!meta.tokensUsed && Number.isSafeInteger(parsed.usage?.input_tokens) &&
        Number.isSafeInteger(parsed.usage?.output_tokens)) {
      meta.tokensUsed = (parsed.usage.input_tokens + parsed.usage.output_tokens).toLocaleString("en-US");
    }
    const worktreeInfo = await finalizeWorktreeAfterRun(createdWorktree, ok, {
      preserveIfResumable: Boolean(res.timedOut && resumable),
      terminationUnconfirmed: Boolean(res.terminationUnconfirmed),
    });
    const { caller, depth } = getCallerInfo();

    const logFile = writeCallLog({
      timestamp: new Date().toISOString(),
      caller,
      depth,
      tool: "codex_run",
      ok,
      mode: cleanSessionId ? "exec-resume" : "exec-json",
      exitCode: res.exitCode,
      timedOut: res.timedOut,
      cancelled: res.cancelled,
      stdoutOverflow: res.stdoutOverflow,
      durationMs: res.durationMs,
      cwd: effectiveCwd,
      requestedSandbox: sandbox,
      effectiveSandbox,
      worktree: worktreeInfo,
      promptChars: prompt.length,
      promptPreview: prompt.slice(0, 500),
      ...meta,
      fullText: finalMessage,
      stderrTail: (res.stderrTail || "").trim().slice(-2000),
    });

    const clipped = runtimeOpts.noTruncate
      ? { text: finalMessage, truncated: false, totalChars: finalMessage.length }
      : truncateIfNeeded(finalMessage, logFile);

    return {
      ok,
      mode: cleanSessionId ? "exec-resume" : "exec-json",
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
      resumable,
      resumeTarget: "codex_run",
      ...meta,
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
      if (fs.existsSync(outFile)) fs.unlinkSync(outFile);
    } catch {}
    try {
      if (schemaFile && fs.existsSync(schemaFile)) fs.unlinkSync(schemaFile);
    } catch {}
  }
}

async function buildDiffContextForCustomReview(workdir, { uncommitted, base, commit }, signal = null) {
  const parts = [];
  let truncatedDiff = false;

  if (commit) {
    const resolved = await resolveStrictGitCommitRef(commit, workdir, "commit", signal);
    const showRes = await runGitAsync(["show", "--stat", "--patch", resolved.sha, "--"], workdir, {
      signal,
    });
    if (showRes.exitCode !== 0) {
      throw new Error(`git show ${resolved.sha} failed: ${(showRes.stderrTail || "").trim()}`);
    }
    parts.push(`=== git show ${resolved.original} (${resolved.sha}) ===\n${showRes.stdout || ""}`);
  } else if (base) {
    const resolved = await resolveStrictGitCommitRef(base, workdir, "base", signal);
    const diffRes = await runGitAsync(["diff", `${resolved.sha}...HEAD`, "--"], workdir, {
      signal,
    });
    if (diffRes.exitCode !== 0) {
      throw new Error(`git diff ${resolved.sha}...HEAD failed: ${(diffRes.stderrTail || "").trim()}`);
    }
    parts.push(
      `=== git diff ${resolved.original} (${resolved.sha})...HEAD ===\n${diffRes.stdout || ""}`
    );
  } else if (uncommitted) {
    const statusRes = await runGitAsync(["status", "--short"], workdir, { signal });
    if (statusRes.exitCode !== 0) {
      throw new Error(`git status failed: ${(statusRes.stderrTail || "").trim()}`);
    }
    const diffRes = await runGitAsync(["diff", "HEAD", "--"], workdir, { signal });
    if (diffRes.exitCode !== 0) {
      throw new Error(`git diff HEAD failed: ${(diffRes.stderrTail || "").trim()}`);
    }
    parts.push(`=== git status --short ===\n${statusRes.stdout || ""}`);
    parts.push(`=== git diff HEAD ===\n${diffRes.stdout || ""}`);
  }

  let combined = parts.join("\n\n").trim();
  const DIFF_BUDGET = 28_000;
  if (combined.length > DIFF_BUDGET) {
    truncatedDiff = true;
    combined =
      combined.slice(0, DIFF_BUDGET) +
      `\n\n...[Diff truncated at ${DIFF_BUDGET} chars; inspect remaining files directly in ${workdir}]...`;
  }
  return {
    diffContext: combined || "(No tracked diff output; inspect working tree directly.)",
    coverage: truncatedDiff ? "partial_diff_truncated" : "full_diff",
  };
}

export async function runCodexReview(
  {
    cwd,
    prompt,
    base,
    commit,
    uncommitted = false,
    title,
    model,
    reasoning_effort,
    timeout_sec,
  },
  runtimeOpts = {}
) {
  assertCallGuard("codex");
  const workdir = resolveWorkingDir(cwd);

  const scopeCount = [Boolean(uncommitted), Boolean(base), Boolean(commit)].filter(Boolean).length;
  if (scopeCount > 1) {
    throw new Error(
      "Only one of `uncommitted`, `base`, or `commit` may be specified per codex_review call."
    );
  }
  const hasScopeFlag = scopeCount === 1;
  const hasPrompt = Boolean(prompt && typeof prompt === "string" && prompt.trim());

  if (hasScopeFlag && hasPrompt) {
    const { diffContext, coverage } = await buildDiffContextForCustomReview(
      workdir,
      { uncommitted, base, commit },
      runtimeOpts.signal || null
    );
    const reviewPrompt = [
      "You are performing a focused code review in read-only mode.",
      title ? `Review title: ${title}` : "",
      `Custom review focus:\n${prompt.trim()}`,
      "Identify concrete bugs, regressions, security issues, and missing tests with file/line references.",
      `Scoped Git changes:\n${diffContext}`,
    ]
      .filter(Boolean)
      .join("\n\n");

    const execRes = await runCodexExec(
      {
        prompt: reviewPrompt,
        cwd: workdir,
        sandbox: "read-only",
        model,
        reasoning_effort,
        ephemeral: true,
        skip_git_repo_check: false,
        timeout_sec,
      },
      runtimeOpts
    );
    return {
      ok: execRes.ok,
      mode: "exec-custom-review",
      coverage,
      exitCode: execRes.exitCode,
      timedOut: execRes.timedOut,
      cancelled: execRes.cancelled,
      childExitConfirmed: execRes.childExitConfirmed,
      terminationStatus: execRes.terminationStatus,
      ...(execRes.terminationUnconfirmed ? { terminationUnconfirmed: true } : {}),
      ...(execRes.treeUnconfirmed ? { treeUnconfirmed: true } : {}),
      durationMs: execRes.durationMs,
      cwd: workdir,
      effectiveSandbox: "read-only",
      resumable: false,
      model: execRes.model,
      observedModel: execRes.observedModel,
      sessionId: execRes.sessionId,
      tokensUsed: execRes.tokensUsed,
      truncated: execRes.truncated,
      totalChars: execRes.totalChars,
      logFile: execRes.logFile,
      review: execRes.response,
      stderrTail: execRes.stderrTail,
    };
  }

  const entry = resolveCodexEntry();
  if (!entry.ok) {
    throw new Error(`${entry.code}: ${entry.error}`);
  }

  let safeBase = base;
  let safeCommit = commit;
  if (base) {
    const r = await resolveStrictGitCommitRef(base, workdir, "base", runtimeOpts.signal || null);
    safeBase = r.original;
  }
  if (commit) {
    const r = await resolveStrictGitCommitRef(commit, workdir, "commit", runtimeOpts.signal || null);
    safeCommit = r.sha;
  }

  const cliArgs = [
    "review",
    "-c",
    'sandbox_mode="read-only"',
    ...buildCodexTrimmedMcpFlags(false),
  ];
  if (model) cliArgs.push("-c", `model=${JSON.stringify(String(model))}`);
  if (reasoning_effort) {
    cliArgs.push("-c", `model_reasoning_effort=${JSON.stringify(String(reasoning_effort))}`);
  }
  if (uncommitted) cliArgs.push("--uncommitted");
  if (safeBase) cliArgs.push("--base", safeBase);
  if (safeCommit) cliArgs.push("--commit", safeCommit);
  if (title) cliArgs.push("--title", String(title));

  let stdinText = "";
  if (hasPrompt) {
    cliArgs.push("-");
    stdinText = prompt;
  }

  const { maxTimeout, clampedTimeoutSec, deadlineMs } = computeDeadline(
    timeout_sec,
    Boolean(runtimeOpts.allowLongTimeout)
  );
  const res = await runSubprocess({
    command: entry.executable,
    args: entry.script ? [entry.script, ...cliArgs] : cliArgs,
    cwd: workdir,
    env: buildChildEnv("codex"),
    stdinText,
    timeoutSec: clampedTimeoutSec,
    maxTimeoutSec: maxTimeout,
    deadlineMs: Math.min(deadlineMs, runtimeOpts.deadlineMs ?? Infinity),
    signal: runtimeOpts.signal || null,
    onSpawn: runtimeOpts.onSpawn || null,
  });

  const meta = parseCodexStderrMeta(res.stderrHead, res.stderrTail);
  const fullOutput = (res.stdout || "").trim() || (res.stderrTail || "").trim();
  const ok = res.exitCode === 0 && !res.timedOut && !res.cancelled;
  const { caller, depth } = getCallerInfo();
  const logFile = writeCallLog({
    timestamp: new Date().toISOString(),
    caller,
    depth,
    tool: "codex_review",
    ok,
    mode: "native-review",
    effectiveSandbox: "read-only",
    exitCode: res.exitCode,
    timedOut: res.timedOut,
    cancelled: res.cancelled,
    durationMs: res.durationMs,
    cwd: workdir,
    ...meta,
    fullText: fullOutput,
    stderrTail: (res.stderrTail || "").trim().slice(-2000),
  });

  const clipped = runtimeOpts.noTruncate
    ? { text: fullOutput, truncated: false, totalChars: fullOutput.length }
    : truncateIfNeeded(fullOutput, logFile);

  return {
    ok,
    mode: "native-review",
    effectiveSandbox: "read-only",
    resumable: false,
    exitCode: res.exitCode,
    timedOut: res.timedOut,
    cancelled: res.cancelled,
    childExitConfirmed: res.childExitConfirmed,
    terminationStatus: res.terminationStatus,
    ...(res.terminationUnconfirmed ? { terminationUnconfirmed: true } : {}),
    ...(res.treeUnconfirmed ? { treeUnconfirmed: true } : {}),
    durationMs: res.durationMs,
    cwd: workdir,
    ...meta,
    truncated: clipped.truncated,
    totalChars: clipped.totalChars,
    logFile,
    review: clipped.text,
    stderrTail: ok ? undefined : redactSecrets((res.stderrTail || "").trim().slice(-1200)),
  };
}

export const codexAdapter = {
  id: "codex",
  agentName: "codex",
  displayName: "OpenAI Codex CLI",
  kind: "native-cli-agent",
  version: "1.7.0",
  processNames: ["node", "codex"],
  capabilities: {
    streaming: true,
    sessionResume: true,
    structuredOutput: true,
    fileEditing: true,
    worktree: true,
    codeReview: true,
    usageReporting: true,
  },
  probe: (cfg) => resolveCodexEntry(cfg),
  tools: [
    {
      name: "codex_run",
      description:
        "Delegate a task to local Codex CLI (`codex exec --json` / `codex exec resume`). Runs inside a detached worker with Wait-then-Promote (auto-promotes to background if exceeding wait_sec without killing the process), streams live thinking/command/file events, and captures resumable `session_id` (default ephemeral=false).",
      supportsAsyncJob: true,
      inputSchema: {
        type: "object",
        required: ["prompt"],
        properties: {
          prompt: { type: "string", description: "Complete task prompt for Codex." },
          cwd: { type: "string", description: "Absolute working directory path." },
          sandbox: {
            type: "string",
            enum: ["read-only", "workspace-write", "danger-full-access"],
            description:
              "Sandbox policy (default: read-only; danger-full-access disabled unless AGENT_BRIDGE_ALLOW_DANGEROUS=1).",
          },
          model: {
            type: "string",
            description: "Optional model override (e.g. gpt-6.3-astra, gpt-6.1-terra).",
          },
          reasoning_effort: {
            type: "string",
            enum: ["low", "medium", "high", "xhigh"],
            description: "Optional reasoning effort override for Codex.",
          },
          worktree: {
            type: "boolean",
            description:
              "Create an isolated Bridge-managed Git worktree (requires sandbox='workspace-write').",
          },
          session_id: {
            type: "string",
            description:
              "Existing Codex session/thread ID to resume via `codex exec resume` (sandbox enforced via `-c sandbox_mode`, serialized via SQLite Fencing lease).",
          },
          ephemeral: {
            type: "boolean",
            description:
              "Run without persisting Codex session files (default: false so sessions can be resumed if a run times out or needs follow-up).",
          },
          skip_git_repo_check: {
            type: "boolean",
            description: "Allow running outside a Git repository (default: true).",
          },
          output_schema: {
            type: "object",
            description: "Optional JSON Schema constraining Codex's final JSON response.",
          },
          enable_bridge_mcp: {
            type: "boolean",
            description: "Allow child Codex to access agent-bridge MCP (default: false).",
          },
          wait_sec: {
            type: "integer",
            minimum: 1,
            maximum: 150,
            description:
              "Foreground wait window in seconds before seamlessly promoting to background (default: 110s).",
          },
          request_key: {
            type: "string",
            description: "Optional idempotency key to prevent duplicate runs on client retry/disconnect.",
          },
          timeout_sec: {
            type: "integer",
            minimum: 5,
            maximum: 1800,
            description:
              "Total worker execution timeout in seconds (default: 600s, max: 1800s).",
          },
        },
        additionalProperties: false,
      },
      run: runCodexExec,
    },
    {
      name: "codex_review",
      description:
        "Run a read-only code review using local Codex CLI on a Git repository (Wait-then-Promote supported). Supports uncommitted, base, or commit (mutually exclusive, strict Git ref validated) plus optional custom focus prompt.",
      annotations: { readOnlyHint: true, openWorldHint: false },
      supportsAsyncJob: true,
      inputSchema: {
        type: "object",
        required: ["cwd"],
        properties: {
          cwd: { type: "string", description: "Absolute path to the Git repository." },
          prompt: { type: "string", description: "Optional custom review focus." },
          uncommitted: { type: "boolean", description: "Review uncommitted changes." },
          base: { type: "string", description: "Review changes against base branch." },
          commit: { type: "string", description: "Review a specific commit SHA." },
          title: { type: "string", description: "Optional title for review summary." },
          model: { type: "string", description: "Optional Codex model override." },
          reasoning_effort: {
            type: "string",
            enum: ["low", "medium", "high", "xhigh"],
            description: "Optional reasoning effort override.",
          },
          wait_sec: {
            type: "integer",
            minimum: 1,
            maximum: 150,
            description: "Foreground wait window in seconds before seamlessly promoting to background.",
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
      run: runCodexReview,
    },
  ],
};

export default codexAdapter;
