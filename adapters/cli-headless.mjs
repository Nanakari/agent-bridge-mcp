import fs from "node:fs";
import path from "node:path";
import { assertCallGuard, enforceSandboxPolicy, resolveWorkingDir, buildChildEnv,
  computeDeadline, runSubprocess, MAX_STDOUT_BYTES } from "../core/execution.mjs";
import { emitBridgeEvent } from "../core/events.mjs";
import { redactSecrets } from "../lib/paths.mjs";

// Trusted local wrappers must enforce read-only access themselves. No shell,
// interpolated argv, inherited worktrees or caller-selected executable.
export function createHeadlessAdapter(id, spec) {
  if (!/^[a-z][a-z0-9_-]{1,31}$/.test(id) || !spec ||
      Object.keys(spec).some(k => !["executable", "args", "parser", "isolation"].includes(k)) ||
      typeof spec.executable !== "string" || !path.isAbsolute(spec.executable) ||
      (process.platform === "win32" && !/\.exe$/i.test(spec.executable)) ||
      !["text", "jsonl", "opencode"].includes(spec.parser) ||
      spec.isolation !== "external-read-only" ||
      !Array.isArray(spec.args) || spec.args.length > 64 ||
      spec.args.some(arg => typeof arg !== "string" || arg.includes("\0") || arg.includes("{prompt}") ||
        /^(--auto|--yolo|--dangerously-skip-permissions)(=|$)/i.test(arg)))
    throw Error("Invalid headless definition or missing external read-only isolation");
  const { executable, parser } = spec;
  const args = [...spec.args];
  const probe = () => {
    try {
      fs.accessSync(executable, fs.constants.X_OK);
      if (fs.statSync(executable).isFile()) return { ok: true, isolationVerified: false };
    } catch {}
    return { ok: false, code: "ENTRY_NOT_FOUND" };
  };
  return {
    id, agentName: id, displayName: id + " (headless)", kind: "native-cli-agent",
    processNames: [path.parse(executable).name],
    capabilities: { workflowReadOnly: true, budgetEnforced: true, worktree: false, fileEditing: false,
      sessionResume: false, streaming: parser !== "text", usageReporting: false, isolationVerified: false },
    probe,
    tools: [{
      name: id + "_run",
      description: "One-shot read-only task via a trusted locally configured CLI wrapper. No session or write support.",
      supportsAsyncJob: true,
      inputSchema: {
        type: "object", additionalProperties: false, required: ["cwd", "prompt"],
        properties: {
          cwd: { type: "string" }, prompt: { type: "string" },
          sandbox: { type: "string", enum: ["read-only"] },
          timeout_sec: { type: "integer", minimum: 5, maximum: 1800 },
        },
      },
      async run(params, opts = {}) {
        assertCallGuard(id);
        if ((params.sandbox ?? "read-only") !== "read-only" || params.worktree || params.session_id ||
            !path.isAbsolute(params.cwd) || typeof params.prompt !== "string" || !params.prompt.trim())
          throw Error("Expected a read-only headless task with an absolute cwd and a prompt");
        enforceSandboxPolicy("read-only");
        const cwd = resolveWorkingDir(params.cwd);
        const limits = computeDeadline(params.timeout_sec, opts.allowLongTimeout);
        const chunks = [];
        let invalid = false;
        let bytes = 0;
        const consume = line => {
          if (!line.trim() || invalid) return;
          try {
            const evt = JSON.parse(line);
            if (evt.type === "error" || evt.error || evt.is_error) { invalid = true; return; }
            const value = parser === "opencode" ? evt.type === "text" && evt.part?.text : evt.text;
            if (typeof value !== "string") {
              if (parser !== "opencode" || !["step_start", "step_finish", "tool_use", "reasoning"].includes(evt.type))
                invalid = true;
              return;
            }
            bytes += Buffer.byteLength(value);
            if (bytes > MAX_STDOUT_BYTES || chunks.length >= 100_000) { invalid = true; return; }
            chunks.push(value);
            if (chunks.length <= 100) emitBridgeEvent(opts, "status", "Received CLI output", { data: { chunk: chunks.length } });
          } catch { invalid = true; }
        };
        // Keep host provider credentials and Bridge management tokens out of generic wrappers.
        const env = Object.fromEntries(Object.entries(buildChildEnv(id)).filter(([key]) =>
          /^(PATH|HOME|USERPROFILE|APPDATA|LOCALAPPDATA|SYSTEMROOT|WINDIR|TEMP|TMP|TMPDIR|LANG|LC_ALL|BRIDGE_CALLER|AGENT_BRIDGE_CALL_DEPTH)$/i.test(key)));
        const result = await runSubprocess({
          command: executable, args, cwd, stdinText: params.prompt, env,
          timeoutSec: limits.clampedTimeoutSec, maxTimeoutSec: limits.maxTimeout,
          deadlineMs: Math.min(limits.deadlineMs, opts.deadlineMs ?? Infinity),
          signal: opts.signal, onSpawn: opts.onSpawn, onStdoutLine: parser === "text" ? null : consume,
        });
        const { stdout, stderrHead, stderrTail, ...meta } = result;
        const text = (parser === "text" ? stdout : chunks.join("")).trim();
        const ok = !invalid && !!text && result.exitCode === 0 && !result.cancelled &&
          !result.timedOut && !result.stdoutOverflow && result.childExitConfirmed;
        return { ...meta, ok, sandbox: "read-only", isolationVerified: false, resumable: false,
          response: ok ? redactSecrets(text) : "", stderrTail: ok ? "" : "CLI failed or returned incomplete output" };
      },
    }],
  };
}
