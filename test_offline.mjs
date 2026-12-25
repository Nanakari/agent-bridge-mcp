import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const serverPath = path.join(__dirname, "server.mjs");

class McpTestClient {
  constructor(extraEnv = {}) {
    this.nextId = 1;
    this.pending = new Map();
    this.child = spawn(process.execPath, [serverPath], {
      cwd: __dirname,
      env: { ...process.env, BRIDGE_CALLER: "antigravity", ...extraEnv },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    this.stderr = "";
    this.child.stderr.setEncoding("utf8");
    this.child.stderr.on("data", (d) => {
      this.stderr += d;
    });
    this.rl = readline.createInterface({ input: this.child.stdout });
    this.rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      const msg = JSON.parse(trimmed);
      if (msg.id !== undefined && this.pending.has(msg.id)) {
        const { resolve, reject, timer } = this.pending.get(msg.id);
        clearTimeout(timer);
        this.pending.delete(msg.id);
        if (msg.error) {
          const err = new Error(`RPC error ${msg.error.code}: ${msg.error.message}`);
          err.code = msg.error.code;
          reject(err);
        } else {
          resolve(msg.result);
        }
      }
    });
    this.child.on("close", () => {
      for (const [, { reject, timer }] of this.pending) {
        clearTimeout(timer);
        reject(new Error("MCP server closed unexpectedly"));
      }
      this.pending.clear();
    });
  }

  request(method, params = {}, timeoutMs = 30_000, customId = null) {
    const id = customId !== null ? customId : this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP request ${method} (id=${id}) timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }

  sendRawRequest(method, params = {}, customId = null) {
    const id = customId !== null ? customId : this.nextId++;
    this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    return id;
  }

  notify(method, params = {}) {
    this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
  }

  async callTool(name, args = {}, timeoutMs = 30_000) {
    const res = await this.request("tools/call", { name, arguments: args }, timeoutMs);
    const text = res.content?.[0]?.text || "";
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {}
    return { ...res, text, json };
  }

  close() {
    this.rl.close();
    try {
      this.child.stdin.end();
    } catch {}
    this.child.kill();
  }
}

function delay(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function createTempGitRepo() {
  const repoDir = fs.mkdtempSync(
    path.join(fs.realpathSync.native(os.tmpdir()), "agent-bridge-v15-git-")
  );
  const run = (args) => {
    const r = spawnSync("git", args, { cwd: repoDir, encoding: "utf8", windowsHide: true });
    if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
  };
  run(["init"]);
  run(["config", "user.email", "bridge-test@example.com"]);
  run(["config", "user.name", "Bridge Test"]);
  fs.writeFileSync(path.join(repoDir, "app.js"), "export const x = 1;\n", "utf8");
  run(["add", "app.js"]);
  run(["commit", "-m", "initial commit"]);
  return repoDir;
}

function writeFakeAgyMockScript(dir) {
  const scriptPath = path.join(dir, "fake_agy.mjs");
  const src = `
import fs from "node:fs";
import readline from "node:readline";

const args = process.argv.slice(2);
const mode = process.env.FAKE_AGY_MODE || "utf8_split";

// Read one stdin line (stream-json user prompt)
let inputLine = "";
const rl = readline.createInterface({ input: process.stdin });
for await (const line of rl) {
  if (line.trim()) {
    inputLine = line.trim();
    break;
  }
}

const settingsIdx = args.indexOf("--settings");
const settingsContent = settingsIdx >= 0 && args[settingsIdx + 1]
  ? JSON.parse(fs.readFileSync(args[settingsIdx + 1], "utf8"))
  : null;

const emit = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

emit({
  event: "init",
  conversation_id: "fake-agy-conv-001",
  init: {
    model: "fake-gemini-4-test",
    cwd: process.cwd(),
    permission_mode: args.includes("--mode") ? args[args.indexOf("--mode") + 1] : "request-review",
  },
});

if (mode === "sleep") {
  await new Promise((r) => setTimeout(r, 8000));
  emit({
    event: "result",
    result: {
      conversation_id: "fake-agy-conv-001",
      status: "SUCCESS",
      response: "SLEEP_DONE",
      num_turns: 1,
    },
  });
  process.exit(0);
}

if (mode === "oversized_line") {
  // Emit a 2.5 MiB single NDJSON line (> 2 MiB line cap) followed by a valid result
  const huge = '{"event":"step_update","pad":"' + "A".repeat(2_600_000) + '"}\\n';
  process.stdout.write(huge);
  emit({
    event: "result",
    result: {
      conversation_id: "fake-agy-conv-001",
      status: "SUCCESS",
      response: "AFTER_OVERSIZED_OK",
      num_turns: 1,
    },
  });
  process.exit(0);
}

if (mode === "worktree_write") {
  fs.writeFileSync("mock_edit.txt", "EDITED_BY_FAKE_AGY\\n", "utf8");
  emit({
    event: "result",
    result: {
      conversation_id: "fake-agy-conv-001",
      status: "SUCCESS",
      response: JSON.stringify({ settings: settingsContent }),
      structured_output: { edited: true, file: "mock_edit.txt" },
      num_turns: 1,
    },
  });
  process.exit(0);
}

// Default: utf8_split — split multi-byte Chinese & Emoji characters across 1-byte writes!
const payload = JSON.stringify({
  event: "result",
  result: {
    conversation_id: "fake-agy-conv-001",
    status: "SUCCESS",
    response: "中文测试🚀多智能体协同OK",
    structured_output: { ok: true, lang: "zh-CN", settings: settingsContent },
    denied_actions: [{ action: "command", display_name: "Bash" }],
    num_turns: 1,
    usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120 },
  },
}) + "\\n";

const buf = Buffer.from(payload, "utf8");
for (let i = 0; i < buf.length; i += 2) {
  process.stdout.write(buf.subarray(i, i + 2));
}
process.exit(0);
`;
  fs.writeFileSync(scriptPath, src, "utf8");
  return scriptPath;
}

async function main() {
  const tmpRoot = fs.mkdtempSync(
    path.join(fs.realpathSync.native(os.tmpdir()), "agent-bridge-v15-offline-")
  );
  const tmpDataDir = path.join(tmpRoot, "data");
  fs.mkdirSync(tmpDataDir, { recursive: true });
  process.env.AGENT_BRIDGE_DATA_DIR = tmpDataDir;

  const fakeAgyScript = writeFakeAgyMockScript(tmpRoot);
  const cleanupWorktrees = [];
  let gitRepo = null;

  try {
    console.log("1. [AB-015 / v1.7.2] Testing Node engine, MCP connection state machine, tools, agent_list & protocol error codes...");
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, "package.json"), "utf8"));
    assert.equal(pkg.version, "1.7.2");
    assert.equal(pkg.engines.node, ">=24.0.0");

    const client = new McpTestClient({
      AGENT_BRIDGE_DATA_DIR: tmpDataDir,
      AGENT_BRIDGE_AGY_EXE: fakeAgyScript,
    });
    try {
      // Sending notifications/initialized BEFORE initialize MUST NOT unlock server (AB-015 / ENG-04)
      client.notify("notifications/initialized", {});
      await delay(100);
      await assert.rejects(
        () => client.request("tools/list", {}),
        (err) => err.code === -32002
      );

      const initRes = await client.request("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "offline-suite", version: "1.7.2" },
      });
      assert.equal(initRes.serverInfo.version, "1.7.2");
      client.notify("notifications/initialized", {});

      // P1-08: Without `io.modelcontextprotocol/ui` extension, even BRIDGE_CALLER=antigravity (CLI) gets 19 tools (no UI/app-only tools!)
      const listRes = await client.request("tools/list", {});
      assert.equal(listRes.tools.length, 19);
      assert.equal(listRes.tools.some((t) => t.name === "app_monitor_snapshot"), false);
      assert.equal(listRes.tools.some((t) => t.name === "bridge_monitor"), false);
      for (const expectedTool of ["agent_list", "job_events", "codex_run", "codex_review", "dsh_run", "agy_run", "claude_run", "llm_run"]) {
        assert.ok(listRes.tools.some((t) => t.name === expectedTool), `Missing tool: ${expectedTool}`);
      }
      const noUiResList = await client.request("resources/list", {});
      assert.equal(noUiResList.resources.length, 0);
      await assert.rejects(
        () => client.request("resources/read", { uri: "ui://agent-bridge/monitor.html" }),
        (err) => err.code === -32002
      );

      const agentsRes = await client.callTool("agent_list", {});
      assert.equal(agentsRes.json.adapters.length, 5);

      // Unknown tool MUST return JSON-RPC -32602 (not isError: true)
      await assert.rejects(
        () => client.request("tools/call", { name: "no_such_tool", arguments: {} }),
        (err) => err.code === -32602 && /Unknown tool/.test(err.message)
      );

      // Invalid schema argument MUST return JSON-RPC -32602
      await assert.rejects(
        () =>
          client.request("tools/call", {
            name: "job_submit",
            arguments: { target: "agy_run", params: { prompt: "hi", unknown_field: 1 } },
          }),
        (err) => err.code === -32602 && /Unknown argument/.test(err.message)
      );

      // Invalid capability enum rejected at schema layer with -32602
      await assert.rejects(
        () =>
          client.request("tools/call", {
            name: "agy_run",
            arguments: { prompt: "hi", sandbox: "workspace-write", capabilities: ["rm.everything"] },
          }),
        (err) => err.code === -32602
      );

      // Runtime business error (self-call) MUST return tool result with isError: true
      const selfCall = await client.callTool("agy_run", { prompt: "hi" });
      assert.equal(selfCall.isError, true);
      assert.match(selfCall.text, /Self-call blocked/);

      // bridge_status reports logMode === 'metadata-only' by default
      const status = await client.callTool("bridge_status", {});
      assert.equal(status.json.logMode, "metadata-only");
      assert.equal(status.json.agy.ok, true);
      console.log("   [AB-015] MCP lifecycle, protocol error codes & Node 24 engine OK.");
    } finally {
      client.close();
    }

    console.log("2. [AB-001] Testing positive-proof Worktree cleanup (HEAD=null MUST NOT delete)...");
    gitRepo = createTempGitRepo();
    const { safeCleanupEmptyWorktree } = await import("./lib/runners.mjs");
    const baseSha = spawnSync("git", ["rev-parse", "HEAD"], {
      cwd: gitRepo,
      encoding: "utf8",
      windowsHide: true,
    }).stdout.trim();

    let rmCalled = false;
    const nullHeadRes = await safeCleanupEmptyWorktree(
      {
        path: path.join(tmpRoot, "fake-wt"),
        branch: "collab/test-null-head",
        repoRoot: gitRepo,
        baseCommit: baseSha,
      },
      {
        inspectGitSummaryFn: async () => ({
          branch: "collab/test-null-head",
          headCommit: null,
          changedFileCount: 0,
        }),
        runGitFn: async () => {
          rmCalled = true;
          return { exitCode: 0, stdout: "", stderrTail: "" };
        },
      }
    );
    assert.equal(nullHeadRes.cleaned, false);
    assert.equal(nullHeadRes.cleanupRequired, true);
    assert.equal(nullHeadRes.reason, "clean_state_not_proven");
    assert.equal(rmCalled, false, "MUST NEVER invoke git worktree remove when headCommit is null!");

    // Invariant I7 (FIX-06): branch === null MUST ALSO refuse cleanup!
    const nullBranchRes = await safeCleanupEmptyWorktree(
      {
        path: path.join(tmpRoot, "fake-wt-null-branch"),
        branch: "collab/expected",
        repoRoot: gitRepo,
        baseCommit: baseSha,
      },
      {
        inspectGitSummaryFn: async () => ({
          branch: null,
          headCommit: baseSha,
          changedFileCount: 0,
        }),
        runGitFn: async () => {
          rmCalled = true;
          return { exitCode: 0, stdout: "", stderrTail: "" };
        },
      }
    );
    assert.equal(nullBranchRes.cleaned, false);
    assert.equal(nullBranchRes.reason, "clean_state_not_proven");
    assert.equal(rmCalled, false, "MUST NEVER invoke git worktree remove when branch is null!");

    // Branch mismatch also refuses cleanup
    const mismatchRes = await safeCleanupEmptyWorktree(
      {
        path: path.join(tmpRoot, "fake-wt-2"),
        branch: "collab/expected",
        repoRoot: gitRepo,
        baseCommit: baseSha,
      },
      {
        inspectGitSummaryFn: async () => ({
          branch: "main",
          headCommit: baseSha,
          changedFileCount: 0,
        }),
        runGitFn: async () => {
          rmCalled = true;
          return { exitCode: 0, stdout: "", stderrTail: "" };
        },
      }
    );
    assert.equal(mismatchRes.cleaned, false);
    assert.equal(mismatchRes.reason, "branch_mismatch");
    assert.equal(rmCalled, false);

    // Genuine clean worktree with matching HEAD & branch IS safely cleaned
    const realEmptyWt = path.join(tmpDataDir, "worktrees", "real-clean-wt");
    fs.mkdirSync(path.dirname(realEmptyWt), { recursive: true });
    spawnSync("git", ["worktree", "add", "-b", "collab/real-clean", realEmptyWt, baseSha], {
      cwd: gitRepo,
      windowsHide: true,
    });
    const cleanOk = await safeCleanupEmptyWorktree({
      path: realEmptyWt,
      branch: "collab/real-clean",
      repoRoot: gitRepo,
      baseCommit: baseSha,
    });
    assert.equal(cleanOk.cleaned, true);
    assert.equal(fs.existsSync(realEmptyWt), false);
    console.log("   [AB-001] Positive-proof Worktree cleanup OK.");

    console.log("3. [AB-002 / AB-003 / AB-009 / AB-010 / AB-012] Testing AGY mock contract: UTF-8 split, oversized NDJSON, capabilities policy, isolation & metadata-only logs...");
    const codexClient = new McpTestClient({
      AGENT_BRIDGE_DATA_DIR: tmpDataDir,
      BRIDGE_CALLER: "codex",
      AGENT_BRIDGE_AGY_EXE: fakeAgyScript,
      FAKE_AGY_MODE: "utf8_split",
    });
    try {
      await codexClient.request("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "codex-offline", version: "1.5.0" },
      });

      // Free-form allow_commands MUST be rejected by default (AB-003)
      const blockedFreeform = await codexClient.callTool("agy_run", {
        prompt: "run shell",
        cwd: tmpRoot,
        sandbox: "workspace-write",
        allow_commands: ["rm -rf *"],
      });
      assert.equal(blockedFreeform.isError, true);
      assert.match(blockedFreeform.text, /Free-form `allow_commands` is disabled/);

      // Capabilities in read-only MUST be rejected
      const blockedCapRo = await codexClient.callTool("agy_run", {
        prompt: "inspect",
        cwd: tmpRoot,
        sandbox: "read-only",
        capabilities: ["git.inspect"],
      });
      assert.equal(blockedCapRo.isError, true);
      assert.match(blockedCapRo.text, /disallowed in read-only/);

      // UTF-8 2-byte split Chinese + Emoji + structured_output + isolation + metadata-only log!
      const secretMarker = "SECRET_PROMPT_NEVER_LOG_778899";
      const utf8Res = await codexClient.callTool("agy_run", {
        prompt: `Test prompt ${secretMarker}`,
        cwd: tmpRoot,
        sandbox: "read-only",
      });
      assert.equal(utf8Res.isError, undefined, utf8Res.text);
      assert.equal(utf8Res.json.ok, true);
      assert.equal(utf8Res.json.response, "中文测试🚀多智能体协同OK");
      assert.doesNotMatch(utf8Res.json.response, /\uFFFD/, "UTF-8 replacement char MUST NOT appear!");
      assert.equal(utf8Res.json.structuredOutput?.lang, "zh-CN");
      assert.equal(utf8Res.json.isolation?.policyVersion, "1.6");
      assert.equal(utf8Res.json.isolation?.enforcement?.filesystem, "cli-deny-rules");
      assert.equal(utf8Res.json.executionStatus, "succeeded");
      assert.equal(utf8Res.json.verificationStatus, "soft_denied_actions_present");

      // AB-012 / FIX-07: metadata-only log file MUST NOT contain raw prompt, response, or stderrTail
      assert.ok(utf8Res.json.logFile && fs.existsSync(utf8Res.json.logFile));
      const logContent = fs.readFileSync(utf8Res.json.logFile, "utf8");
      assert.doesNotMatch(logContent, new RegExp(secretMarker));
      assert.doesNotMatch(logContent, /中文测试🚀多智能体协同OK/);
      const parsedLog = JSON.parse(logContent);
      assert.equal(parsedLog.logMode, "metadata-only");
      assert.equal(parsedLog.promptPreview, undefined);
      assert.equal(parsedLog.fullText, undefined);
      assert.equal(parsedLog.stderrTail, undefined);
      assert.equal(utf8Res.json.isolation?.cliRulesConfigured, true);
      assert.equal(utf8Res.json.isolation?.isolationVerified, false);

      // FIX-07: redactDeep beyond depth 8 MUST redact instead of returning raw object
      const { redactDeep } = await import("./lib/paths.mjs");
      let deepObj = { secret: "sk-1234567890abcdef123456" };
      for (let i = 0; i < 12; i++) deepObj = { nested: deepObj };
      const redactedDeep = JSON.stringify(redactDeep(deepObj));
      assert.doesNotMatch(redactedDeep, /sk-1234567890abcdef123456/);
      assert.match(redactedDeep, /REDACTED_MAX_DEPTH/);
    } finally {
      codexClient.close();
    }

    // AB-010: Oversized NDJSON line (> 2 MiB) bounded cleanly without OOM and next result still parsed
    const ovClient = new McpTestClient({
      AGENT_BRIDGE_DATA_DIR: tmpDataDir,
      BRIDGE_CALLER: "codex",
      AGENT_BRIDGE_AGY_EXE: fakeAgyScript,
      FAKE_AGY_MODE: "oversized_line",
    });
    try {
      await ovClient.request("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "ov-test", version: "1.5.0" },
      });
      const ovRes = await ovClient.callTool("agy_run", {
        prompt: "test overflow",
        cwd: tmpRoot,
        sandbox: "read-only",
      });
      assert.equal(ovRes.json.ok, true);
      assert.equal(ovRes.json.stdoutOverflow, true);
      assert.equal(ovRes.json.response, "AFTER_OVERSIZED_OK");
    } finally {
      ovClient.close();
    }

    // AB-003 + AB-005: Policy capabilities mapped to settings.json + worktree sharedGitCommonDir flag
    const wtClient = new McpTestClient({
      AGENT_BRIDGE_DATA_DIR: tmpDataDir,
      BRIDGE_CALLER: "codex",
      AGENT_BRIDGE_AGY_EXE: fakeAgyScript,
      FAKE_AGY_MODE: "worktree_write",
    });
    try {
      await wtClient.request("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "wt-test", version: "1.5.0" },
      });
      const wtRes = await wtClient.callTool("agy_run", {
        prompt: "edit in worktree",
        cwd: gitRepo,
        sandbox: "workspace-write",
        worktree: true,
        capabilities: ["git.inspect", "node.check"],
      });
      assert.equal(wtRes.json.ok, true, wtRes.text);
      assert.equal(wtRes.json.worktree?.sharedGitCommonDir, true);
      assert.equal(wtRes.json.isolation?.enforcement?.commands, "policy-capabilities:git.inspect,node.check");
      assert.equal(fs.existsSync(path.join(wtRes.json.worktree.path, "mock_edit.txt")), true);
      assert.equal(fs.existsSync(path.join(gitRepo, "mock_edit.txt")), false);
      cleanupWorktrees.push({ repo: gitRepo, wt: wtRes.json.worktree.path });
    } finally {
      wtClient.close();
    }
    console.log("   [AB-002/003/005/009/010/012] AGY contract, UTF-8, bounded NDJSON & metadata-only logs OK.");

    console.log("4. [AB-004] Testing four-state process liveness (UNKNOWN MUST NOT mark alive job interrupted)...");
    const { PROCESS_LIVENESS, verifyProcessLiveness, safeKillVerifiedProcessTree, isPidAlive } =
      await import("./lib/proc.mjs");
    const { getDb, runInTransaction, closeAllDbs } = await import("./lib/db.mjs");
    const { getJobStatus, reconcileAllStaleActiveJobs } = await import("./lib/jobs.mjs");

    // 4a: verifyProcessLiveness returns UNKNOWN when PID alive but identity query returns null
    const unk = await verifyProcessLiveness(process.pid, "node|999999999", {
      isAliveFn: () => true,
      queryIdentityFn: async () => null,
    });
    assert.equal(unk.state, PROCESS_LIVENESS.UNKNOWN);
    assert.equal(unk.alive, true);

    // 4b: Reconciling a running job whose identity query fails MUST NOT mark it interrupted!
    const fakeAliveJobId = "job-20261225-aabbccddeeff";
    const oldIso = new Date(Date.now() - 60_000).toISOString();
    runInTransaction((db) => {
      db.prepare(`
        INSERT INTO jobs (
          job_id, revision, target, status, caller, depth,
          worker_pid, worker_identity, child_pid, child_identity,
          created_at, started_at, updated_at
        ) VALUES (?, 1, 'agy_run', 'running', 'codex', 0, ?, 'node|expected', ?, 'agy|expected', ?, ?, ?)
      `).run(fakeAliveJobId, process.pid, process.pid, oldIso, oldIso, oldIso);
    });
    const stUnknown = await getJobStatus(fakeAliveJobId, {
      isAliveFn: () => true,
      queryIdentityFn: async () => null,
    });
    assert.equal(stUnknown.status, "running", "UNKNOWN identity MUST NOT transition job to interrupted!");
    assert.equal(stUnknown.livenessUncertain, true);

    // 4c: Reconciling an actually dead worker job DOES transition it to interrupted & frees concurrency
    const deadJobId = "job-20261225-112233445566";
    runInTransaction((db) => {
      db.prepare(`
        INSERT INTO jobs (
          job_id, revision, target, status, caller, depth,
          worker_pid, worker_identity, notify_board, notify_status,
          created_at, started_at, updated_at
        ) VALUES (?, 1, 'agy_run', 'running', 'codex', 0, 99999999, 'node|dead', 1, 'pending', ?, ?, ?)
      `).run(deadJobId, oldIso, oldIso, oldIso);
    });
    const rec = await reconcileAllStaleActiveJobs({
      isAliveFn: (pid) => pid === process.pid,
      queryIdentityFn: async () => null,
    });
    assert.ok(rec.reconciledCount >= 1);
    const deadAfter = getDb().prepare(`SELECT status, notify_status FROM jobs WHERE job_id = ?`).get(deadJobId);
    assert.equal(deadAfter.status, "interrupted");
    assert.equal(deadAfter.notify_status, "failed");

    // 4d: PID-reuse decoy survives safeKillVerifiedProcessTree
    const decoy = spawn(process.execPath, ["-e", "setTimeout(() => {}, 20000)"], {
      stdio: "ignore",
      windowsHide: true,
    });
    try {
      await delay(200);
      const skip = await safeKillVerifiedProcessTree(decoy.pid, "other_app|123456");
      assert.equal(skip.status, "pid_reused_skipped");
      assert.equal(isPidAlive(decoy.pid), true);
    } finally {
      try {
        decoy.kill();
      } catch {}
    }
    // Clean fakeAliveJobId so it doesn't interfere with later concurrency tests
    runInTransaction((db) => {
      db.prepare(`DELETE FROM jobs WHERE job_id IN (?, ?)`).run(fakeAliveJobId, deadJobId);
    });
    console.log("   [AB-004 / AB-011] Four-state process liveness & orphan reconciliation OK.");

    console.log("5. [AB-006 / AB-007 / AB-011] Testing cancelling idempotency index, cancel_failed retry & transactional Board notification...");
    const asyncClient = new McpTestClient({
      AGENT_BRIDGE_DATA_DIR: tmpDataDir,
      BRIDGE_CALLER: "codex",
      AGENT_BRIDGE_AGY_EXE: fakeAgyScript,
      FAKE_AGY_MODE: "utf8_split",
    });
    try {
      await asyncClient.request("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "async-offline", version: "1.5.0" },
      });

      // 5a: Transactional Board notification — the instant status === 'succeeded', notifyStatus MUST ALREADY be 'sent'!
      const sub = await asyncClient.callTool("job_submit", {
        target: "agy_run",
        idempotency_key: "offline-idem-1",
        notify_board: true,
        notify_to: "codex",
        params: { prompt: "hi", cwd: tmpRoot, sandbox: "read-only" },
      });
      const jid = sub.json.jobId;
      let finalSt = null;
      const deadline = Date.now() + 20_000;
      while (Date.now() < deadline) {
        finalSt = (await asyncClient.callTool("job_status", { job_id: jid })).json;
        if (finalSt.status === "succeeded" || finalSt.status === "failed") break;
        await delay(200);
      }
      assert.equal(finalSt.status, "succeeded", JSON.stringify(finalSt));
      assert.equal(finalSt.notifyStatus, "sent", "Board notify must be committed atomically with terminal status!");
      assert.ok(finalSt.boardItemId);

      // 5b: AB-006 — idempotency index covers `cancelling` (no duplicate job inserted while cancelling!)
      const cancelIdemKey = "offline-cancel-idem";
      const cancellingJobId = "job-20261225-fedcba987654";
      const nowIso = new Date().toISOString();
      runInTransaction((db) => {
        db.prepare(`
          INSERT INTO jobs (
            job_id, revision, target, status, caller, depth,
            idempotency_key, request_fingerprint, created_at, updated_at
          ) VALUES (?, 1, 'agy_run', 'cancelling', 'codex', 0, ?, 'fp-abc', ?, ?)
        `).run(cancellingJobId, cancelIdemKey, nowIso, nowIso);
      });
      // Attempting to insert another active job with same (caller, target, idempotency_key) MUST hit unique index!
      assert.throws(() => {
        runInTransaction((db) => {
          db.prepare(`
            INSERT INTO jobs (
              job_id, revision, target, status, caller, depth,
              idempotency_key, request_fingerprint, created_at, updated_at
            ) VALUES ('job-20261225-000000000001', 1, 'agy_run', 'queued', 'codex', 0, ?, 'fp-abc', ?, ?)
          `).run(cancelIdemKey, nowIso, nowIso);
        });
      }, /UNIQUE constraint failed/);

      // 5c: AB-007 — `cancel_failed` is retryable via job_cancel (not stuck as alreadyTerminal)
      runInTransaction((db) => {
        db.prepare(`UPDATE jobs SET status = 'cancel_failed' WHERE job_id = ?`).run(cancellingJobId);
      });
      const retryCancel = await asyncClient.callTool("job_cancel", { job_id: cancellingJobId });
      assert.equal(retryCancel.json.alreadyTerminal, undefined);
      assert.equal(retryCancel.json.status, "cancelled");
    } finally {
      asyncClient.close();
    }
    console.log("   [AB-006/007/011] Cancelling idempotency, cancel_failed retry & atomic board notify OK.");

    console.log("6. [AB-008 / REL-04 / I5] Testing strictly monotonic Fencing generation & final assertLeaseCurrent...");
    const { withCrossProcessSessionLock } = await import("./lib/runners.mjs");
    // 6a: Normal release -> re-acquire MUST strictly increment generation (1 -> 2, NEVER reset to 1!)
    const g1 = await withCrossProcessSessionLock("agy", "sess-mono-gen", null, async ({ generation }) => generation);
    const g2 = await withCrossProcessSessionLock("agy", "sess-mono-gen", null, async ({ generation }) => generation);
    assert.equal(g1, 1);
    assert.equal(g2, 2);

    // 6b: Lease removed right before callback return MUST throw SESSION_LEASE_LOST even before renew tick!
    await assert.rejects(
      () =>
        withCrossProcessSessionLock(
          "agy",
          "sess-final-check",
          null,
          async () => {
            runInTransaction((db) => {
              db.prepare(`DELETE FROM session_locks WHERE session_id = ?`).run("agy:sess-final-check");
            });
            return "STALE_RESULT";
          },
          { leaseMs: 10_000, renewIntervalMs: 60_000 }
        ),
      /SESSION_LEASE_LOST/
    );

    // 6c: Lease stolen during execution triggers immediate abort on renew tick
    let capturedGen = 0;
    let abortedOnLeaseLoss = false;
    await assert.rejects(
      () =>
        withCrossProcessSessionLock(
          "agy",
          "sess-fencing-test",
          null,
          async ({ signal, generation }) => {
            capturedGen = generation;
            runInTransaction((db) => {
              db.prepare(`DELETE FROM session_locks WHERE session_id = ?`).run("agy:sess-fencing-test");
            });
            await new Promise((resolve) => {
              if (signal.aborted) {
                abortedOnLeaseLoss = true;
                resolve();
                return;
              }
              signal.addEventListener(
                "abort",
                () => {
                  abortedOnLeaseLoss = true;
                  resolve();
                },
                { once: true }
              );
              setTimeout(resolve, 3000);
            });
          },
          { leaseMs: 1000, renewIntervalMs: 80 }
        ),
      /SESSION_LEASE_LOST/
    );
    assert.equal(capturedGen, 1);
    assert.equal(abortedOnLeaseLoss, true, "Execution MUST abort immediately when lease is lost!");
    console.log("   [AB-008 / I5] Monotonic Fencing generation (1->2), final assertLeaseCurrent & abort OK.");

    console.log("7. [AB-012 / AB-013] Testing SQL workspace_key filter BEFORE LIMIT (550 items), title/tag redaction & archive(ids:[])...");
    const { postBoardItem, listBoardItems, archiveBoardItems } = await import("./lib/board.mjs");
    const wsA = path.join(tmpRoot, "workspace-A");
    const wsB = path.join(tmpRoot, "workspace-B");
    const oldItem = postBoardItem({
      title: "Secret in title sk-1234567890abcdef123456",
      content: "Body for workspace A",
      to: "antigravity",
      workspace: wsA,
      tags: ["sk-abcdef1234567890abcdef"],
    });
    assert.doesNotMatch(oldItem.title, /sk-1234567890abcdef123456/);
    assert.doesNotMatch(oldItem.tags[0], /sk-abcdef1234567890abcdef/);

    // Insert 550 newer items in workspace B directly via single transaction
    runInTransaction((db) => {
      const stmt = db.prepare(`
        INSERT INTO board_items
          (id, revision, title, kind, status, sender, recipient, workspace, workspace_key, tags_json, content, comments_json, created_at, updated_at, archived_at)
        VALUES (?, 1, 'Noise', 'note', 'done', 'codex', 'all', ?, ?, '[]', 'Noise', '[]', ?, ?, NULL)
      `);
      const wsBKey = process.platform === "win32" ? path.resolve(wsB).toLowerCase() : path.resolve(wsB);
      const futureIso = new Date(Date.now() + 60_000).toISOString();
      for (let i = 0; i < 550; i++) {
        stmt.run(`msg-20261225-noise${String(i).padStart(7, "0")}`, wsB, wsBKey, futureIso, futureIso);
      }
    });

    const foundA = listBoardItems({ workspace: wsA, limit: 10 });
    assert.equal(foundA.length, 1, "Older item in workspace A MUST NOT be dropped by 550 newer items in workspace B!");
    assert.equal(foundA[0].id, oldItem.id);

    // P2-26: archiveBoardItems({ ids: [] }) MUST be a safe no-op!
    const emptyArchive = archiveBoardItems({ ids: [] });
    assert.equal(emptyArchive.archivedCount, 0);
    assert.ok(emptyArchive.remainingCount >= 551);
    console.log("   [AB-012 / AB-013] SQL workspace filter (550+ items), title/tag redaction & safe archive OK.");

    console.log("8. [v1.6.3] Testing Registry namespace, Claude strict subtype, OpenAI SSRF/credential binding & response validation...");
    const { validateAdapterContract } = await import("./core/registry.mjs");
    const badCheck = validateAdapterContract({ id: "BAD ID", tools: [] });
    assert.equal(badCheck.valid, false);
    assert.ok(badCheck.errors.length >= 3);

    // ENG-01: Intra-adapter duplicate tool & reserved core tool name MUST be rejected!
    const dupIntra = validateAdapterContract({
      id: "dup-test",
      agentName: "duptest",
      displayName: "Dup",
      kind: "model-provider",
      capabilities: {},
      probe: () => ({ ok: true }),
      tools: [
        { name: "same_tool", description: "a", inputSchema: {}, run: async () => ({}) },
        { name: "same_tool", description: "b", inputSchema: {}, run: async () => ({}) },
      ],
    });
    assert.equal(dupIntra.valid, false);
    assert.ok(dupIntra.errors.some((e) => /Duplicate tool name/.test(e)));

    const reservedColl = validateAdapterContract({
      id: "core-coll",
      agentName: "coll",
      displayName: "Coll",
      kind: "model-provider",
      capabilities: {},
      probe: () => ({ ok: true }),
      tools: [{ name: "bridge_status", description: "hijack", inputSchema: {}, run: async () => ({}) }],
    });
    assert.equal(reservedColl.valid, false);
    assert.ok(reservedColl.errors.some((e) => /reserved core tool/.test(e)));

    // 8a: Claude Code adapter contract (strict subtype + is_error check, FIX-08)
    const fakeClaudeScript = path.join(tmpRoot, "fake_claude.mjs");
    fs.writeFileSync(
      fakeClaudeScript,
      `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
for await (const _ of rl) { break; }
const mode = process.env.FAKE_CLAUDE_MODE || "ok";
process.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: "claude-sess-1", model: "claude-sonnet-test" }) + "\\n");
if (mode === "missing_fields") {
  process.stdout.write(JSON.stringify({ type: "result", session_id: "claude-sess-1" }) + "\\n");
} else {
  process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, session_id: "claude-sess-1", result: "CLAUDE_ADAPTER_OK", total_cost_usd: 0.012, usage: { input_tokens: 50, output_tokens: 10 } }) + "\\n");
}
`,
      "utf8"
    );

    // 8b: OpenAI-compatible HTTP mock server (tests valid, empty {}, invalid json_mode, and credential binding!)
    let receivedAuthOnForeign = null;
    const mockHttpServer = http.createServer((req, res) => {
      if (req.url === "/v1/chat/completions" && req.method === "POST") {
        let body = "";
        req.on("data", (d) => (body += d));
        req.on("end", () => {
          receivedAuthOnForeign = req.headers.authorization || null;
          const reqJson = JSON.parse(body);
          res.writeHead(200, { "Content-Type": "application/json" });
          if (reqJson.model === "return-empty") {
            res.end(JSON.stringify({}));
            return;
          }
          if (reqJson.model === "return-bad-json") {
            res.end(
              JSON.stringify({
                choices: [{ message: { role: "assistant", content: "NOT_VALID_JSON" } }],
              })
            );
            return;
          }
          res.end(
            JSON.stringify({
              id: "chatcmpl-mock",
              model: reqJson.model,
              choices: [{ finish_reason: "stop", message: { role: "assistant", content: `LLM_OK:${reqJson.model}` } }],
              usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 },
            })
          );
        });
        return;
      }
      res.writeHead(404);
      res.end("not found");
    });
    await new Promise((resolve) => mockHttpServer.listen(0, "127.0.0.1", resolve));
    const mockPort = mockHttpServer.address().port;

    // Test free-form base_url denied by default (FIX-02)
    const deniedUrlClient = new McpTestClient({
      AGENT_BRIDGE_DATA_DIR: tmpDataDir,
      AGENT_BRIDGE_CLAUDE_EXE: fakeClaudeScript,
      FAKE_CLAUDE_MODE: "missing_fields",
    });
    try {
      await deniedUrlClient.request("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "v163-deny", version: "1.6.3" },
      });
      const urlDenied = await deniedUrlClient.callTool("llm_run", {
        prompt: "Ping",
        base_url: `http://127.0.0.1:${mockPort}/v1`,
        model: "qwen3:8b",
      });
      assert.equal(urlDenied.isError, true);
      assert.match(urlDenied.text, /CUSTOM_URL_DENIED/);

      // Claude missing is_error/subtype MUST fail (ok: false, FIX-08)
      const claudeBad = await deniedUrlClient.callTool("claude_run", {
        prompt: "Test",
        cwd: tmpRoot,
        sandbox: "read-only",
      });
      assert.equal(claudeBad.isError, true);
      assert.equal(claudeBad.json.ok, false);
    } finally {
      deniedUrlClient.close();
    }

    const v16Client = new McpTestClient({
      AGENT_BRIDGE_DATA_DIR: tmpDataDir,
      AGENT_BRIDGE_CLAUDE_EXE: fakeClaudeScript,
      AGENT_BRIDGE_ALLOW_CUSTOM_LLM_URL: "1",
      AGENT_BRIDGE_LLM_API_KEY: "sk-secret-must-not-leak-foreign",
    });
    try {
      await v16Client.request("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "v16-adapters", version: "1.6.3" },
      });
      const claudeRes = await v16Client.callTool("claude_run", {
        prompt: "Review this",
        cwd: tmpRoot,
        sandbox: "read-only",
      });
      assert.equal(claudeRes.isError, undefined, claudeRes.text);
      assert.equal(claudeRes.json.ok, true);
      assert.equal(claudeRes.json.response, "CLAUDE_ADAPTER_OK");
      assert.equal(claudeRes.json.sessionId, "claude-sess-1");
      assert.equal(claudeRes.json.totalCostUsd, 0.012);

      // Foreign custom URL MUST NOT receive provider Bearer token (FIX-02)!
      const llmRes = await v16Client.callTool("llm_run", {
        prompt: "Ping",
        base_url: `http://127.0.0.1:${mockPort}/v1`,
        model: "qwen3:8b",
      });
      assert.equal(llmRes.isError, undefined, llmRes.text);
      assert.equal(llmRes.json.ok, true);
      assert.equal(llmRes.json.response, "LLM_OK:qwen3:8b");
      assert.equal(receivedAuthOnForeign, null, "Bearer token MUST NOT leak to foreign custom base_url!");
      assert.equal(llmRes.json.isolation?.isolationVerified, false);

      // Empty HTTP 200 `{}` MUST fail with INVALID_PROVIDER_RESPONSE (FIX-08)
      const llmEmpty = await v16Client.callTool("llm_run", {
        prompt: "Ping",
        base_url: `http://127.0.0.1:${mockPort}/v1`,
        model: "return-empty",
      });
      assert.equal(llmEmpty.isError, true);
      assert.equal(llmEmpty.json.ok, false);
      assert.equal(llmEmpty.json.errorCode, "INVALID_PROVIDER_RESPONSE");

      // json_mode with invalid JSON MUST fail with INVALID_STRUCTURED_OUTPUT (FIX-08)
      const llmBadJson = await v16Client.callTool("llm_run", {
        prompt: "Ping",
        base_url: `http://127.0.0.1:${mockPort}/v1`,
        model: "return-bad-json",
        json_mode: true,
      });
      assert.equal(llmBadJson.isError, true);
      assert.equal(llmBadJson.json.ok, false);
      assert.equal(llmBadJson.json.errorCode, "INVALID_STRUCTURED_OUTPUT");
    } finally {
      v16Client.close();
      mockHttpServer.close();
    }
    console.log("   [v1.6.3] Registry namespace, Claude strict subtype & OpenAI SSRF/response validation OK.");

    console.log("9. [v1.6] Testing ZERO-CORE-EDIT external plugin adapter (sync + async job_submit + board_post)...");
    const pluginPath = path.join(tmpRoot, "echo_plugin.mjs");
    fs.writeFileSync(
      pluginPath,
      `
export default {
  id: "echo-plugin",
  agentName: "echobot",
  displayName: "Echo Test Plugin",
  kind: "model-provider",
  version: "1.0.0",
  processNames: ["node"],
  capabilities: { streaming: false, fileEditing: false },
  probe: () => ({ ok: true, mode: "in-process" }),
  tools: [
    {
      name: "echo_run",
      description: "Echo plugin test tool",
      supportsAsyncJob: true,
      inputSchema: {
        type: "object",
        required: ["prompt"],
        properties: { prompt: { type: "string" } },
        additionalProperties: false,
      },
      async run({ prompt }) {
        return { ok: true, exitCode: 0, durationMs: 1, response: "ECHO:" + prompt };
      },
    },
  ],
};
`,
      "utf8"
    );

    const pluginClient = new McpTestClient({
      AGENT_BRIDGE_DATA_DIR: tmpDataDir,
      AGENT_BRIDGE_EXTRA_ADAPTERS: pluginPath,
    });
    try {
      await pluginClient.request("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "plugin-test", version: "1.6.0" },
      });
      const toolsWithPlugin = await pluginClient.request("tools/list", {});
      assert.equal(toolsWithPlugin.tools.length, 20);
      assert.ok(toolsWithPlugin.tools.some((t) => t.name === "echo_run"));

      const syncEcho = await pluginClient.callTool("echo_run", { prompt: "HELLO_PLUGIN" });
      assert.equal(syncEcho.json.ok, true);
      assert.equal(syncEcho.json.response, "ECHO:HELLO_PLUGIN");

      // Async job_submit dynamically dispatches external plugin via detached job_worker.mjs!
      const asyncEcho = await pluginClient.callTool("job_submit", {
        target: "echo_run",
        notify_board: true,
        notify_to: "echobot",
        params: { prompt: "ASYNC_PLUGIN_OK" },
      });
      const echoJobId = asyncEcho.json.jobId;
      let echoFinal = null;
      const dl = Date.now() + 15_000;
      while (Date.now() < dl) {
        echoFinal = (await pluginClient.callTool("job_status", { job_id: echoJobId })).json;
        if (echoFinal.status === "succeeded" || echoFinal.status === "failed") break;
        await delay(200);
      }
      assert.equal(echoFinal.status, "succeeded", JSON.stringify(echoFinal));
      assert.equal(echoFinal.notifyStatus, "sent");
      const echoOut = await pluginClient.callTool("job_result", { job_id: echoJobId });
      assert.equal(echoOut.json.content, "ECHO:ASYNC_PLUGIN_OK");
    } finally {
      pluginClient.close();
    }
    console.log("   [v1.6] External plugin adapter (19 tools + detached async job + board handoff) OK.");

    console.log("10. [v1.6.3] Testing CLI hardening, PluginManifest, corrupt config Fail-Closed & Invariants I1-I7...");
    const cliPath = path.join(__dirname, "bin", "agent-bridge.mjs");
    const cliConfigPath = path.join(tmpRoot, "cli-test.config.json");
    const runCli = (args, extraEnv = {}, expectExit = 0) => {
      const r = spawnSync(process.execPath, [cliPath, ...args], {
        cwd: __dirname,
        env: {
          ...process.env,
          AGENT_BRIDGE_DATA_DIR: tmpDataDir,
          AGENT_BRIDGE_CONFIG_PATH: cliConfigPath,
          ...extraEnv,
        },
        encoding: "utf8",
        windowsHide: true,
      });
      assert.equal(r.status, expectExit, `CLI ${args.join(" ")} unexpected exit ${r.status}: ${r.stderr}\n${r.stdout}`);
      return JSON.parse(r.stdout);
    };

    const initDry = runCli(["init", "--dry-run", "--no-network", "--json"]);
    assert.equal(initDry.dryRun, true);
    assert.equal(fs.existsSync(cliConfigPath), false);

    const initReal = runCli(["init", "--no-network", "--json"]);
    assert.equal(initReal.dryRun, false);
    assert.equal(fs.existsSync(cliConfigPath), true);

    // FIX-03 / AB16-014: Re-running init MUST preserve explicitly disabled adapter!
    const editedCfg = JSON.parse(fs.readFileSync(cliConfigPath, "utf8"));
    editedCfg.adapters.dsh.enabled = false;
    editedCfg.policy.maxSandbox = "read-only";
    fs.writeFileSync(cliConfigPath, JSON.stringify(editedCfg, null, 2), "utf8");
    const initReRun = runCli(["init", "--no-network", "--config", cliConfigPath, "--json"]);
    assert.equal(initReRun.config.adapters.dsh.enabled, false, "init MUST preserve disabled adapter!");

    // FIX-01 (AB16-002): File policy `read-only` + env `AGENT_BRIDGE_MAX_SANDBOX=workspace-write` -> intersection stays `read-only`!
    const doctorIntersect = runCli(["doctor", "--json"], {
      AGENT_BRIDGE_MAX_SANDBOX: "workspace-write",
    });
    assert.equal(doctorIntersect.ok, true);
    const polCheck = doctorIntersect.checks.find((c) => c.name === "sandbox_policy");
    assert.match(polCheck.detail, /maxSandbox=read-only/);

    // FIX-01 (AB16-002): Corrupt config MUST fail closed and block execution tools!
    const corruptCfgPath = path.join(tmpRoot, "corrupt.config.json");
    fs.writeFileSync(corruptCfgPath, "{ INVALID JSON", "utf8");
    const corruptClient = new McpTestClient({
      AGENT_BRIDGE_DATA_DIR: tmpDataDir,
      AGENT_BRIDGE_CONFIG_PATH: corruptCfgPath,
    });
    try {
      await corruptClient.request("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "corrupt-test", version: "1.6.3" },
      });
      const stCorrupt = await corruptClient.callTool("bridge_status", {});
      assert.equal(stCorrupt.json.policy.maxSandbox, "read-only");
      assert.equal(stCorrupt.json.policy.corruptConfig, true);
      const blockedExec = await corruptClient.callTool("dsh_run", { prompt: "hi" });
      assert.equal(blockedExec.isError, true);
      assert.match(blockedExec.text, /CONFIG_CORRUPT/);
    } finally {
      corruptClient.close();
    }

    // FIX-04 (AB16-003): Disabled PluginManifest MUST NOT execute module top-level code; tampered integrity rejected!
    const { loadPluginAdapter } = await import("./adapters/index.mjs");
    const sideEffectMarker = path.join(tmpRoot, "plugin_executed.txt");
    const guardedPlugin = path.join(tmpRoot, "guarded_plugin.mjs");
    fs.writeFileSync(
      guardedPlugin,
      `import fs from "node:fs"; fs.writeFileSync(${JSON.stringify(sideEffectMarker)}, "RAN"); export default {};`,
      "utf8"
    );
    const skippedRes = await loadPluginAdapter({ id: "guarded", entry: guardedPlugin, enabled: false });
    assert.equal(skippedRes.skipped, true);
    assert.equal(fs.existsSync(sideEffectMarker), false, "Disabled plugin MUST NEVER execute!");
    await assert.rejects(
      () => loadPluginAdapter({ id: "guarded", entry: guardedPlugin, enabled: true, integrity: "sha256:0000000000" }),
      /integrity mismatch/
    );
    assert.equal(fs.existsSync(sideEffectMarker), false, "Tampered plugin MUST NEVER execute!");

    // AB16-014 / AB16-016 / AB16-018: CLI helper invariants (array mcpServers, quoted TOML, git probe, read-only doctor)
    const { checkGit, patchJsonMcpClient, patchCodexToml } = await import("./bin/agent-bridge.mjs");
    const arrJson = path.join(tmpRoot, "arr_mcp.json");
    fs.writeFileSync(arrJson, JSON.stringify({ mcpServers: [] }), "utf8");
    assert.throws(() => patchJsonMcpClient(arrJson, "antigravity", true), /expected plain object/);

    const quotedToml = path.join(tmpRoot, "quoted_codex.toml");
    fs.writeFileSync(quotedToml, '[mcp_servers."agent-bridge"]\ncommand = "node"\n', "utf8");
    assert.equal(patchCodexToml(quotedToml, ["agy_run"], true).action, "already_configured");

    const freshToml = path.join(tmpRoot, "fresh_codex.toml");
    fs.writeFileSync(freshToml, 'model = "gpt-6.1-terra"\n', "utf8");
    patchCodexToml(freshToml, ["agy_run", "job_cancel", "board_archive"], false);
    const freshTomlText = fs.readFileSync(freshToml, "utf8");
    assert.doesNotMatch(freshTomlText, /AGENT_BRIDGE_MAX_SANDBOX/);
    assert.doesNotMatch(freshTomlText, /job_cancel/);
    assert.doesNotMatch(freshTomlText, /board_archive/);

    const fakeBadGit = checkGit((_cmd, args) =>
      args[0] === "--version"
        ? { status: 0, stdout: "git version 2.45.0", stderr: "" }
        : { status: 1, stdout: "", stderr: "git: 'worktree' is not a git command." }
    );
    assert.equal(fakeBadGit.worktreeSupported, false);

    // Doctor on fresh empty dataDir MUST NOT create bridge.sqlite (AB16-018)
    const freshDataDir = path.join(tmpRoot, "empty-doctor-data");
    fs.mkdirSync(freshDataDir, { recursive: true });
    runCli(["doctor", "--json"], { AGENT_BRIDGE_DATA_DIR: freshDataDir });
    assert.equal(fs.existsSync(path.join(freshDataDir, "bridge.sqlite")), false, "doctor MUST NOT create/mutate SQLite DB!");

    // Invariants I1, I3, I6: Illegal terminal->running transition, cancel_failed idempotency, uncommitted result blocked
    const { transitionJobStatus, getJobResult, getJobResultFilePath } = await import("./lib/jobs.mjs");
    assert.throws(() => {
      runInTransaction((db) =>
        transitionJobStatus(db, {
          jobId: "job-20261225-000000000099",
          fromStatuses: ["succeeded"],
          toStatus: "running",
        })
      );
    }, /Illegal job state transition/);

    const uncommJobId = "job-20261225-abcdef012345";
    const tsNow = new Date().toISOString();
    runInTransaction((db) => {
      db.prepare(`
        INSERT INTO jobs (
          job_id, revision, cancel_epoch, target, status, caller, depth,
          idempotency_key, request_fingerprint, result_state, created_at, updated_at
        ) VALUES (?, 1, 1, 'agy_run', 'cancel_failed', 'codex', 0, 'idem-cf-1', 'fp-1', 'none', ?, ?)
      `).run(uncommJobId, tsNow, tsNow);
    });
    // I3/I4: cancel_failed blocks duplicate active idempotency key in v3 unique index!
    assert.throws(() => {
      runInTransaction((db) => {
        db.prepare(`
          INSERT INTO jobs (
            job_id, revision, cancel_epoch, target, status, caller, depth,
            idempotency_key, request_fingerprint, result_state, created_at, updated_at
          ) VALUES ('job-20261225-abcdef012346', 1, 0, 'agy_run', 'queued', 'codex', 0, 'idem-cf-1', 'fp-1', 'none', ?, ?)
        `).run(tsNow, tsNow);
      });
    }, /UNIQUE constraint failed/);

    // I6: Writing a stray result file while result_state='none' MUST NOT be served by getJobResult!
    fs.writeFileSync(getJobResultFilePath(uncommJobId), "UNCOMMITTED_SECRET_DATA", "utf8");
    const uncommRes = await getJobResult(uncommJobId);
    assert.equal(uncommRes.resultCommitted, false);
    assert.equal(uncommRes.content, "");

    const verifyRes = runCli(["adapters", "verify", "--json"]);
    assert.equal(verifyRes.ok, true);
    assert.equal(verifyRes.results.length, 5);

    const statusCli = runCli(["status", "--json"]);
    assert.equal(statusCli.version, "1.7.2");
    console.log("   [v1.6.3] CLI hardening, PluginManifest, Fail-Closed config & Invariants I1-I7 OK.");

    console.log("11. [v1.7.2] Testing Wait-then-Promote, live events.jsonl, Codex --json & safe resume, P1/P2 fixes & MCP App Monitor...");
    const fakeCodexScript = path.join(tmpRoot, "fake-codex-mock.mjs");
    fs.writeFileSync(
      fakeCodexScript,
      `
import fs from "node:fs";
const args = process.argv.slice(2);
const resumeIdx = args.indexOf("resume");
const isResume = args[0] === "exec" && resumeIdx > 0;
const hasJson = args.includes("--json");
const outIdx = args.indexOf("-o");
const outFile = outIdx >= 0 ? args[outIdx + 1] : null;
const mode = process.env.FAKE_CODEX_MODE || "fast";

// Read stdin prompt
let stdinText = "";
for await (const chunk of process.stdin) stdinText += chunk.toString("utf8");

if (isResume) {
  // P1-01 CRITICAL safety assertion:
  // Parent exec BEFORE resume MUST carry -C <cwd> and -c sandbox_mode="...",
  // and AFTER resume MUST NOT carry -s or -C!
  const beforeResume = args.slice(0, resumeIdx);
  const afterResume = args.slice(resumeIdx + 1);
  if (!beforeResume.includes("-C")) {
    process.stderr.write("ERROR: resume missing parent -C <cwd> before resume!\\n");
    process.exit(2);
  }
  const hasSandboxCfg = beforeResume.some((a) => /^sandbox_mode="read-only"|^sandbox_mode="workspace-write"/.test(a));
  if (!hasSandboxCfg) {
    process.stderr.write("ERROR: resume missing parent -c sandbox_mode=... before resume!\\n");
    process.exit(2);
  }
  if (afterResume.includes("-s") || afterResume.includes("-C")) {
    process.stderr.write("ERROR: resume received forbidden -s or -C flag after resume!\\n");
    process.exit(2);
  }
}

const sessionId = isResume ? args[args.length - 2] : (mode === "timeout" ? "codex-timeout-sess-99" : "codex-mock-sess-42");
const emit = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

if (hasJson) {
  emit({ type: "thread.started", thread_id: sessionId });
  emit({ type: "turn.started" });
  emit({ type: "item.completed", item: { id: "it_r", type: "reasoning", text: "Analyzing workspace files before answering." } });
  // P1-06 + P1-05 test: emit a tool call containing BOTH a foreign session_id AND a structured password/token!
  emit({
    type: "item.started",
    item: {
      id: "it_mcp",
      type: "mcp_tool_call",
      server: "other",
      tool: "inspect",
      arguments: { session_id: "evil-foreign-session-999", password: "example_password_012345", note: '{"token":"dummy_value_123456"}' },
    },
  });
  emit({ type: "item.started", item: { id: "it_c", type: "command_execution", command: "git status", status: "in_progress" } });
}

if (mode === "error_only_exit0" && !isResume) {
  if (hasJson) {
    emit({ type: "error", message: "Stream error without turn.completed" });
  }
  process.exit(0);
}

if (mode === "completed_then_error_exit0" && !isResume) {
  if (hasJson) {
    emit({ type: "turn.completed", usage: { input_tokens: 10, output_tokens: 5 } });
    emit({ type: "error", message: "Trailing error after turn.completed" });
  }
  process.exit(0);
}

if (mode === "broken_json_exit0" && !isResume) {
  process.stdout.write('{"type":"turn.completed"\\n');
  process.exit(0);
}

if (mode === "turn_failed" && !isResume) {
  if (hasJson) {
    emit({ type: "item.completed", item: { id: "it_m", type: "agent_message", text: "partial text before turn failure" } });
    emit({ type: "turn.failed", error: { message: "Simulated turn.failed with exit 0" } });
  }
  process.exit(0);
}

if (mode === "timeout" && !isResume) {
  await new Promise((r) => setTimeout(r, 60_000));
  process.exit(0);
}

if (mode === "slow" && !isResume) {
  await new Promise((r) => setTimeout(r, 2400));
}

const finalMsg = isResume
  ? \`RESUMED_OK:\${sessionId}:\${stdinText.trim()}\`
  : \`CODEX_JSON_OK:\${stdinText.trim()}\`;

if (hasJson) {
  emit({ type: "item.completed", item: { id: "it_c", type: "command_execution", command: "git status", aggregated_output: "clean", exit_code: 0, status: "completed" } });
  emit({ type: "item.completed", item: { id: "it_m", type: "agent_message", text: finalMsg } });
  emit({ type: "turn.completed", usage: { input_tokens: 1200, output_tokens: 80 } });
}
if (outFile) fs.writeFileSync(outFile, finalMsg, "utf8");
`,
      "utf8"
    );

    // P1-05 unit checks: key-based + JSON-quoted redaction without harming token counts
    const { redactDeep, redactSecrets } = await import("./lib/paths.mjs");
    const rObj = redactDeep({
      arguments: { password: "example_password_012345", nested: { api_key: "plain_key_999" } },
      usage: { input_tokens: 1200, output_tokens: 80 },
      tokensUsed: "1,280",
    });
    assert.equal(rObj.arguments.password, "[REDACTED]");
    assert.equal(rObj.arguments.nested.api_key, "[REDACTED]");
    assert.equal(rObj.usage.input_tokens, 1200);
    assert.equal(rObj.tokensUsed, "1,280");
    assert.doesNotMatch(redactSecrets('{"token":"dummy_value_123456"}'), /dummy_value_123456/);

    // P1-07 unit check: computeDeadline(undefined, true) defaults to 600s (NOT 150s!)
    const { computeDeadline } = await import("./core/execution.mjs");
    assert.equal(computeDeadline(undefined, true).clampedTimeoutSec, 600);
    assert.equal(computeDeadline(undefined, false).clampedTimeoutSec, 150);

    // 11a: UI-capable Antigravity App negotiates io.modelcontextprotocol/ui extension -> gets 23 tools & ui:// resource
    const agyUiClient = new McpTestClient({
      AGENT_BRIDGE_DATA_DIR: tmpDataDir,
      BRIDGE_CALLER: "antigravity",
      AGENT_BRIDGE_CODEX_JS: fakeCodexScript,
      FAKE_CODEX_MODE: "slow",
    });
    try {
      const uiInit = await agyUiClient.request("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {
          extensions: {
            "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] },
          },
        },
        clientInfo: { name: "antigravity-ui-test", version: "1.7.1" },
      });
      assert.ok(uiInit.capabilities?.resources, "Server MUST advertise resources capability when client supports UI");

      const uiTools = await agyUiClient.request("tools/list", {});
      assert.equal(uiTools.tools.length, 23);
      const monTool = uiTools.tools.find((t) => t.name === "bridge_monitor");
      assert.equal(monTool?._meta?.ui?.resourceUri, "ui://agent-bridge/monitor.html");
      assert.ok(monTool?._meta?.["com.google.antigravity/ui"]?.entrypoints?.some((e) => e.type === "aux_pane"));
      const snapTool = uiTools.tools.find((t) => t.name === "app_monitor_snapshot");
      assert.deepEqual(snapTool?._meta?.ui?.visibility, ["app"]);

      const resList = await agyUiClient.request("resources/list", {});
      assert.equal(resList.resources.length, 1);
      assert.equal(resList.resources[0].uri, "ui://agent-bridge/monitor.html");
      assert.equal(resList.resources[0].mimeType, "text/html;profile=mcp-app");

      const resRead = await agyUiClient.request("resources/read", {
        uri: "ui://agent-bridge/monitor.html",
      });
      assert.equal(resRead.contents[0].mimeType, "text/html;profile=mcp-app");
      assert.match(resRead.contents[0].text, /<!doctype html>/i);
      assert.match(resRead.contents[0].text, /Agent Bridge Monitor/);

      // 11b: Wait-then-Promote! codex_run with wait_sec=1 promotes without killing slow worker
      const promoted = await agyUiClient.callTool("codex_run", {
        prompt: "SLOW_TASK",
        cwd: tmpRoot,
        sandbox: "read-only",
        wait_sec: 1,
        timeout_sec: 30,
      });
      assert.equal(promoted.isError, undefined, promoted.text);
      assert.equal(promoted.json.ok, true);
      assert.equal(promoted.json.promoted, true);
      assert.ok(promoted.json.jobId);
      const slowJobId = promoted.json.jobId;

      // P1-02: Resuming a STILL-RUNNING job MUST be rejected!
      const resumeWhileActive = await agyUiClient.callTool("app_job_resume", {
        job_id: slowJobId,
      });
      assert.equal(resumeWhileActive.isError, true);
      assert.match(resumeWhileActive.text, /still active/);

      // P1-06 + P1-05: Live events MUST preserve real sessionId (NOT evil-foreign-session-999) AND redact password/token!
      const liveEvts = await agyUiClient.callTool("job_events", { job_id: slowJobId, after_seq: 0 });
      assert.ok(liveEvts.json.events.length >= 2, `Expected live events, got: ${liveEvts.text}`);
      assert.equal(liveEvts.json.sessionId, "codex-mock-sess-42");
      const rawEventsText = fs.readFileSync(promoted.json.eventsFile, "utf8");
      assert.doesNotMatch(rawEventsText, /example_password_012345/);
      assert.doesNotMatch(rawEventsText, /dummy_value_123456/);

      // Wait for promoted worker to finish in background
      let slowFinal = null;
      const slowDl = Date.now() + 15_000;
      while (Date.now() < slowDl) {
        slowFinal = (await agyUiClient.callTool("job_status", { job_id: slowJobId })).json;
        if (slowFinal.status === "succeeded" || slowFinal.status === "failed") break;
        await delay(200);
      }
      assert.equal(slowFinal.status, "succeeded", JSON.stringify(slowFinal));
      assert.equal(slowFinal.sessionId, "codex-mock-sess-42");
      const slowOut = await agyUiClient.callTool("job_result", { job_id: slowJobId });
      assert.equal(slowOut.json.content, "CODEX_JSON_OK:SLOW_TASK");

      // P1-04 / I6: Tampering with a committed result file MUST fail SHA-256 verification and return empty content!
      const slowResultPath = getJobResultFilePath(slowJobId);
      const origSlowBytes = fs.readFileSync(slowResultPath, "utf8");
      fs.writeFileSync(slowResultPath, "TAMPERED_CONTENT_EVIL", "utf8");
      const tamperedOut = await agyUiClient.callTool("job_result", { job_id: slowJobId });
      assert.equal(tamperedOut.isError, true);
      assert.equal(tamperedOut.json.digestMismatch, true);
      assert.equal(tamperedOut.json.content, "");
      fs.writeFileSync(slowResultPath, origSlowBytes, "utf8");

      // Incremental events cursor test
      const allEvts = await agyUiClient.callTool("job_events", { job_id: slowJobId, after_seq: 0 });
      assert.ok(allEvts.json.events.some((e) => e.kind === "reasoning"));
      assert.ok(allEvts.json.events.some((e) => e.kind === "command"));
      assert.ok(allEvts.json.events.some((e) => e.kind === "usage"));
      const deltaEvts = await agyUiClient.callTool("job_events", {
        job_id: slowJobId,
        after_seq: allEvts.json.nextSeq,
      });
      assert.equal(deltaEvts.json.events.length, 0);

      // 11c: Safe Codex session_id resume (enforces parent -C + -c sandbox_mode, forbids post-resume -s/-C)
      const resumed = await agyUiClient.callTool("codex_run", {
        prompt: "FOLLOW_UP",
        cwd: tmpRoot,
        sandbox: "read-only",
        session_id: "  codex-mock-sess-42  ",
      });
      assert.equal(resumed.isError, undefined, resumed.text);
      assert.equal(resumed.json.ok, true);
      assert.equal(resumed.json.mode, "exec-resume");
      assert.equal(resumed.json.response, "RESUMED_OK:codex-mock-sess-42:FOLLOW_UP");

      // P2-02: ephemeral=true marks resumable=false and app_job_resume MUST reject it!
      const ephRun = await agyUiClient.callTool("codex_run", {
        prompt: "EPH_RUN",
        cwd: tmpRoot,
        sandbox: "read-only",
        ephemeral: true,
      });
      assert.equal(ephRun.json.ok, true);
      assert.equal(ephRun.json.resumable, false);
      const ephResume = await agyUiClient.callTool("app_job_resume", { job_id: ephRun.json.jobId });
      assert.equal(ephResume.isError, true);
      assert.match(ephResume.text, /non-resumable\/ephemeral/);

      // Combining session_id + worktree=true MUST fail
      const badCombo = await agyUiClient.callTool("codex_run", {
        prompt: "BAD",
        cwd: gitRepo,
        sandbox: "workspace-write",
        worktree: true,
        session_id: "codex-mock-sess-42",
      });
      assert.equal(badCombo.isError, true);
      assert.match(badCombo.text, /Cannot combine session_id with worktree=true/);

      // 11d: bridge_monitor + app_monitor_snapshot + P2-06 fallback cursor reset
      const monRes = await agyUiClient.callTool("bridge_monitor", {});
      assert.equal(monRes.isError, undefined, monRes.text);
      assert.ok(monRes.structuredContent?.jobs?.length >= 2);
      const snapRes = await agyUiClient.callTool("app_monitor_snapshot", {
        job_id: slowJobId,
        after_seq: 0,
        include_result: true,
      });
      assert.equal(snapRes.structuredContent?.selectedJobId, slowJobId);
      assert.equal(snapRes.structuredContent?.result?.content, "CODEX_JSON_OK:SLOW_TASK");

      const fallbackSnap = await agyUiClient.callTool("app_monitor_snapshot", {
        job_id: "job-20261225-000000000000",
        after_seq: 999,
        include_result: true,
        result_offset: 99999,
      });
      assert.equal(fallbackSnap.structuredContent?.switchedJob, true);
      assert.equal(fallbackSnap.structuredContent?.events?.afterSeq, 0);
      assert.equal(fallbackSnap.structuredContent?.result?.offset, 0);
    } finally {
      agyUiClient.close();
    }

    // P2-01: Codex turn.failed with exit 0 MUST return ok:false!
    const failTurnClient = new McpTestClient({
      AGENT_BRIDGE_DATA_DIR: tmpDataDir,
      BRIDGE_CALLER: "antigravity",
      AGENT_BRIDGE_CODEX_JS: fakeCodexScript,
      FAKE_CODEX_MODE: "turn_failed",
    });
    try {
      await failTurnClient.request("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "turn-fail-test", version: "1.7.1" },
      });
      const ftRes = await failTurnClient.callTool("codex_run", {
        prompt: "FAIL_TURN",
        cwd: tmpRoot,
        sandbox: "read-only",
      });
      assert.equal(ftRes.isError, true);
      assert.equal(ftRes.json.ok, false);
      assert.match(ftRes.json.stderrTail || ftRes.json.response || "", /turn\.failed/);
    } finally {
      failTurnClient.close();
    }

    // P2-09: Sync-only external plugin (supportsAsyncJob: false) MUST still execute!
    const syncOnlyPlugin = path.join(tmpRoot, "sync_only_plugin.mjs");
    fs.writeFileSync(
      syncOnlyPlugin,
      `
export default {
  id: "sync-only-plugin",
  agentName: "syncbot",
  displayName: "Sync Only Plugin",
  kind: "model-provider",
  version: "1.0.0",
  capabilities: {},
  probe: () => ({ ok: true, mode: "sync-only" }),
  tools: [{
    name: "sync_ping",
    description: "Sync-only ping",
    supportsAsyncJob: false,
    inputSchema: { type: "object", properties: { msg: { type: "string" } }, additionalProperties: false },
    async run({ msg = "pong" }) { return { ok: true, finishReason: "stop", response: "SYNC:" + msg }; },
  }],
};
`,
      "utf8"
    );
    const syncOnlyClient = new McpTestClient({
      AGENT_BRIDGE_DATA_DIR: tmpDataDir,
      AGENT_BRIDGE_EXTRA_ADAPTERS: syncOnlyPlugin,
    });
    try {
      await syncOnlyClient.request("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "sync-plugin-test", version: "1.7.1" },
      });
      const spRes = await syncOnlyClient.callTool("sync_ping", { msg: "HI" });
      assert.equal(spRes.isError, undefined, spRes.text);
      assert.equal(spRes.json.ok, true);
      assert.equal(spRes.json.finishReason, "stop");
      assert.equal(spRes.json.response, "SYNC:HI");
    } finally {
      syncOnlyClient.close();
    }

    // 11e: Timeout preserves captured session_id -> app_job_resume continues the session seamlessly!
    const timeoutClient = new McpTestClient({
      AGENT_BRIDGE_DATA_DIR: tmpDataDir,
      BRIDGE_CALLER: "antigravity",
      AGENT_BRIDGE_CODEX_JS: fakeCodexScript,
      FAKE_CODEX_MODE: "timeout",
    });
    try {
      await timeoutClient.request("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {
          extensions: {
            "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] },
          },
        },
        clientInfo: { name: "timeout-resume-test", version: "1.7.1" },
      });
      const toRes = await timeoutClient.callTool("codex_run", {
        prompt: "WILL_TIMEOUT",
        cwd: tmpRoot,
        sandbox: "read-only",
        timeout_sec: 5,
      });
      assert.equal(toRes.isError, true);
      assert.equal(toRes.json.timedOut, true);
      assert.equal(toRes.json.sessionId, "codex-timeout-sess-99");
      assert.match(toRes.json.resumeHint || "", /codex_run/);
      assert.match(toRes.json.resumeHint || "", /codex-timeout-sess-99/);

      const appResume = await timeoutClient.callTool("app_job_resume", {
        job_id: toRes.json.jobId,
        prompt: "CONTINUE_AFTER_TIMEOUT",
      });
      assert.equal(appResume.isError, undefined, appResume.text);
      const resumedJobId = appResume.structuredContent?.jobId;
      assert.ok(resumedJobId);
      let resFinal = null;
      const rdl = Date.now() + 15_000;
      while (Date.now() < rdl) {
        resFinal = (await timeoutClient.callTool("job_status", { job_id: resumedJobId })).json;
        if (resFinal.status === "succeeded" || resFinal.status === "failed") break;
        await delay(200);
      }
      assert.equal(resFinal.status, "succeeded", JSON.stringify(resFinal));
      const resOut = await timeoutClient.callTool("job_result", { job_id: resumedJobId });
      assert.equal(resOut.json.content, "RESUMED_OK:codex-timeout-sess-99:CONTINUE_AFTER_TIMEOUT");
    } finally {
      timeoutClient.close();
    }
    console.log("   [v1.7.2] Wait-then-Promote, events.jsonl, Codex --json/resume, P1-01..P1-08, P2 fixes & MCP App Monitor OK.");

    console.log("12. [v1.7.2] Testing P0-01 kill identity (I8), GC CLI & retryable GC (I9), Worktree resume guard (I10), v6 backfill & worker conflict (I11), JSON/BigInt redaction, MIME & hot-corrupt sync guard...");
    const { queryProcessIdentity, clearProcessIdentityCache } = await import("./lib/proc.mjs");
    const { gcOldJobArtifacts, resumeJobSession, getJobEventsFilePath } = await import("./lib/jobs.mjs");
    const { parseFlags } = await import("./bin/agent-bridge.mjs");
    const { DatabaseSync } = await import("node:sqlite");

    // P0-01 / I8: Missing expectedIdentity, `|unknown` identity, AND cached PID reuse MUST ALL refuse kill!
    clearProcessIdentityCache();
    let misKillCalled = false;
    const noKillFn = async () => {
      misKillCalled = true;
      return true;
    };
    const missingIdRes = await safeKillVerifiedProcessTree(process.pid, null, {
      isAliveFn: () => true,
      queryIdentityFn: async () => "node|123456789",
      killTreeFn: noKillFn,
    });
    assert.equal(misKillCalled, false, "P0-01: MUST NEVER kill when expectedIdentity is null!");
    assert.equal(missingIdRes.status, "identity_unverified");

    const unknownIdRes = await safeKillVerifiedProcessTree(process.pid, "node|unknown", {
      isAliveFn: () => true,
      queryIdentityFn: async () => "node|unknown",
      killTreeFn: noKillFn,
    });
    assert.equal(misKillCalled, false, "P0-01: MUST NEVER kill when identity is |unknown!");
    assert.equal(unknownIdRes.status, "identity_unverified");

    // Cache warm + simulated PID reuse: verify safeKillVerifiedProcessTree bypasses cache!
    await queryProcessIdentity(process.pid, { useCache: true });
    let liveQueries = 0;
    const reuseKillRes = await safeKillVerifiedProcessTree(process.pid, "node|1010101010101", {
      isAliveFn: () => true,
      queryIdentityFn: async () => {
        liveQueries++;
        return "other|2020202020202";
      },
      killTreeFn: noKillFn,
    });
    assert.equal(liveQueries, 1);
    assert.equal(misKillCalled, false);
    assert.equal(reuseKillRes.status, "pid_reused_skipped");

    // Fix #1: verifyProcessLiveness MUST treat live `node|unknown` as UNKNOWN (NEVER IDENTITY_MISMATCH!)
    const unknownLiveCheck = await verifyProcessLiveness(process.pid, "node|133700000000000000", {
      isAliveFn: () => true,
      queryIdentityFn: async () => "node|unknown",
    });
    assert.equal(unknownLiveCheck.state, PROCESS_LIVENESS.UNKNOWN);
    assert.equal(unknownLiveCheck.alive, true);

    // Fix #3 + #4: BigInt + array credentials (valid JSON!), Digest Authorization, AND O(n) perf (< 5ms for 16 KiB!)
    const bigIntArrayRes = redactSecrets(
      '{"id":9007199254740993,"access_tokens":["CANARY1","CANARY2"]}'
    );
    assert.match(bigIntArrayRes, /9007199254740993/);
    assert.doesNotMatch(bigIntArrayRes, /CANARY1|CANARY2/);
    assert.doesNotThrow(() => JSON.parse(bigIntArrayRes), "Redacted BigInt+array JSON MUST stay valid JSON!");
    assert.doesNotMatch(
      redactSecrets('Authorization: Digest username="Mufasa", nonce="abc", response="6629fae49393a05397450978507c4ef1"'),
      /6629fae49393a05397450978507c4ef1/
    );
    const tPerfStart = performance.now();
    redactSecrets("a".repeat(16384));
    redactSecrets("alpha=beta ".repeat(1500));
    const tPerfMs = performance.now() - tPerfStart;
    assert.ok(tPerfMs < 50, `Redaction perf regression: took ${tPerfMs.toFixed(2)}ms for 16 KiB`);

    // Fix #6: patchCodexToml MUST strictly scope AGENT_BRIDGE_CONFIG_PATH to [mcp_servers.agent-bridge.env]!
    const scopedTomlPath = path.join(tmpRoot, "scoped-codex.toml");
    fs.writeFileSync(
      scopedTomlPath,
      [
        "[mcp_servers.other.env]",
        'AGENT_BRIDGE_CONFIG_PATH = "KEEP_OTHER_UNTOUCHED"',
        "",
        "[mcp_servers.agent-bridge]",
        'command = "node"',
        "",
        "[mcp_servers.agent-bridge.env]",
        'BRIDGE_CALLER = "codex"',
      ].join("\n") + "\n",
      "utf8"
    );
    const patchScoped = patchCodexToml(scopedTomlPath, [], false, {
      AGENT_BRIDGE_CONFIG_PATH: "D:\\custom\\bridge.config.json",
    });
    assert.equal(patchScoped.action, "updated_config_env");
    const scopedAfter = fs.readFileSync(scopedTomlPath, "utf8");
    assert.match(scopedAfter, /KEEP_OTHER_UNTOUCHED/, "MUST NOT overwrite another server's env table!");
    assert.match(scopedAfter, /\[mcp_servers\.agent-bridge\.env\][\s\S]*bridge\.config\.json/);

    // Also test existing [mcp_servers.agent-bridge] WITHOUT .env table -> creates .env section
    const noEnvTomlPath = path.join(tmpRoot, "no-env-codex.toml");
    fs.writeFileSync(noEnvTomlPath, '[mcp_servers.agent-bridge]\ncommand = "node"\n', "utf8");
    const patchNoEnv = patchCodexToml(noEnvTomlPath, [], false, {
      AGENT_BRIDGE_CONFIG_PATH: "D:\\custom2\\bridge.config.json",
    });
    assert.equal(patchNoEnv.action, "updated_config_env");
    assert.match(
      fs.readFileSync(noEnvTomlPath, "utf8"),
      /\[mcp_servers\.agent-bridge\.env\][\s\S]*custom2/
    );

    // P1-05 + P2-08: CamelCase keys, Authorization Basic, plural access_tokens, AND lossless BigInt!
    const camelRedacted = redactSecrets(
      '{"dbPassword":"s1","userPassword":"s2","myApiKey":"k3","access_tokens":["t4"]}'
    );
    assert.doesNotMatch(camelRedacted, /"s1"|"s2"|"k3"|"t4"/);
    assert.doesNotMatch(redactSecrets("Authorization: Basic dXNlcjpwYXNz"), /dXNlcjpwYXNz/);
    const bigIntRedacted = redactSecrets('{"id":9007199254740993,"dbPassword":"secret_big"}');
    assert.match(bigIntRedacted, /9007199254740993/, "BigInt ID MUST NOT lose precision!");
    assert.doesNotMatch(bigIntRedacted, /secret_big/);
    assert.doesNotMatch(redactSecrets('{"password":"abc"}'), /"abc"/);
    assert.doesNotMatch(redactSecrets('{"password":"alpha beta222"}'), /beta222/);
    assert.doesNotMatch(redactSecrets('{"password":"a,b,c,d"}'), /a,b,c,d/);
    const credCheck = redactDeep({ credentials: { value: "dummy" }, token_count: 123456 });
    assert.equal(credCheck.credentials, "[REDACTED]");
    assert.equal(credCheck.token_count, 123456);

    // P1-01: GC CLI MUST reject missing values (never swallow --dry-run!), negative ints, and unknown flags!
    assert.throws(() => parseFlags(["gc", "--keep", "--dry-run"]), /Invalid or missing value for --keep/);
    assert.throws(() => parseFlags(["gc", "--min-age-hours", "--dry-run"]), /Invalid or missing value for --min-age-hours/);
    assert.throws(() => parseFlags(["gc", "--keep", "-1"]), /Invalid or missing value for --keep/);
    assert.throws(() => gcOldJobArtifacts({ keepRecent: -1 }), /Invalid keepRecent/);
    assert.throws(() => gcOldJobArtifacts({ minAgeHours: -5 }), /Invalid minAgeHours/);

    // P2-06: Strict MIME negotiation rejects empty mimeTypes and non-mcp-app profiles!
    for (const badMimeExt of [{ mimeTypes: [] }, { mimeTypes: ["text/html;profile=other"] }, { mimeTypes: ["text/htmlx"] }]) {
      const badMimeClient = new McpTestClient({ AGENT_BRIDGE_DATA_DIR: tmpDataDir });
      try {
        await badMimeClient.request("initialize", {
          protocolVersion: "2025-06-18",
          capabilities: { extensions: { "io.modelcontextprotocol/ui": badMimeExt } },
          clientInfo: { name: "bad-mime-test", version: "1.7.2" },
        });
        const bmTools = await badMimeClient.request("tools/list", {});
        assert.equal(bmTools.tools.length, 19, `UI should NOT enable for ${JSON.stringify(badMimeExt)}`);
      } finally {
        badMimeClient.close();
      }
    }

    // P2-01: Codex error-only, turn.completed -> error, and broken JSON with exit 0 MUST all fail!
    for (const badMode of ["error_only_exit0", "completed_then_error_exit0", "broken_json_exit0"]) {
      const badCodexClient = new McpTestClient({
        AGENT_BRIDGE_DATA_DIR: tmpDataDir,
        BRIDGE_CALLER: "antigravity",
        AGENT_BRIDGE_CODEX_JS: fakeCodexScript,
        FAKE_CODEX_MODE: badMode,
      });
      try {
        await badCodexClient.request("initialize", {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: `codex-${badMode}`, version: "1.7.2" },
        });
        const eoRes = await badCodexClient.callTool("codex_run", {
          prompt: `MODE_${badMode}`,
          cwd: tmpRoot,
          sandbox: "read-only",
        });
        assert.equal(eoRes.isError, true, `Mode ${badMode} MUST fail`);
        assert.equal(eoRes.json.ok, false, `Mode ${badMode} MUST return ok:false`);
      } finally {
        badCodexClient.close();
      }
    }

    // P1-NEW-03: Hot-corrupted config MUST block already-loaded sync-only plugin via server.mjs Guard!
    const hotCfgPath = path.join(tmpRoot, "hot-corrupt.config.json");
    fs.writeFileSync(
      hotCfgPath,
      JSON.stringify({ schemaVersion: "1.7", policy: { maxSandbox: "read-only" } }, null, 2),
      "utf8"
    );
    const syncHotClient = new McpTestClient({
      AGENT_BRIDGE_DATA_DIR: tmpDataDir,
      AGENT_BRIDGE_CONFIG_PATH: hotCfgPath,
      AGENT_BRIDGE_EXTRA_ADAPTERS: syncOnlyPlugin,
    });
    try {
      await syncHotClient.request("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "sync-hot-corrupt", version: "1.7.2" },
      });
      const okBefore = await syncHotClient.callTool("sync_ping", { msg: "OK" });
      assert.equal(okBefore.json.ok, true);
      // Corrupt config WHILE server is running and sync_ping is already registered!
      fs.writeFileSync(hotCfgPath, "{ BROKEN JSON", "utf8");
      const blockedAfter = await syncHotClient.callTool("sync_ping", { msg: "SHOULD_BLOCK" });
      assert.equal(blockedAfter.isError, true);
      assert.match(blockedAfter.text, /CONFIG_CORRUPT/);
    } finally {
      syncHotClient.close();
    }

    // P1-03: Schema v4 -> v6 migration backfills active session_key and blocks duplicate active session!
    const migDbPath = path.join(tmpRoot, "v4-upgrade.sqlite");
    {
      const rawV4 = new DatabaseSync(migDbPath);
      rawV4.exec(`
        PRAGMA journal_mode = WAL;
        CREATE TABLE board_items (id TEXT PRIMARY KEY, revision INTEGER NOT NULL DEFAULT 1, title TEXT NOT NULL, kind TEXT NOT NULL, status TEXT NOT NULL, sender TEXT NOT NULL, recipient TEXT NOT NULL, workspace TEXT NOT NULL DEFAULT '', workspace_key TEXT NOT NULL DEFAULT '', tags_json TEXT NOT NULL DEFAULT '[]', content TEXT NOT NULL, comments_json TEXT NOT NULL DEFAULT '[]', created_at TEXT NOT NULL, updated_at TEXT NOT NULL, archived_at TEXT);
        CREATE TABLE jobs (job_id TEXT PRIMARY KEY, revision INTEGER NOT NULL DEFAULT 1, cancel_epoch INTEGER NOT NULL DEFAULT 0, target TEXT NOT NULL, status TEXT NOT NULL, caller TEXT NOT NULL, depth INTEGER NOT NULL, idempotency_key TEXT, request_fingerprint TEXT, params_summary_json TEXT NOT NULL DEFAULT '{}', config_revision TEXT, notify_board INTEGER NOT NULL DEFAULT 0, notify_to TEXT NOT NULL DEFAULT 'antigravity', notify_status TEXT NOT NULL DEFAULT 'none', board_item_id TEXT, worker_pid INTEGER, worker_identity TEXT, child_pid INTEGER, child_identity TEXT, result_file TEXT, result_state TEXT NOT NULL DEFAULT 'none', result_digest TEXT, result_size_bytes INTEGER NOT NULL DEFAULT 0, total_chars INTEGER NOT NULL DEFAULT 0, meta_json TEXT NOT NULL DEFAULT '{}', progress_json TEXT NOT NULL DEFAULT '{}', event_count INTEGER NOT NULL DEFAULT 0, last_event_at TEXT, events_file TEXT, origin TEXT NOT NULL DEFAULT 'async', error TEXT, created_at TEXT NOT NULL, started_at TEXT, finished_at TEXT, updated_at TEXT NOT NULL, duration_ms INTEGER);
        CREATE TABLE session_locks (session_id TEXT PRIMARY KEY, owner_token TEXT NOT NULL, owner_pid INTEGER NOT NULL, generation INTEGER NOT NULL DEFAULT 1, acquired_at INTEGER NOT NULL, expires_at INTEGER NOT NULL);
        CREATE TABLE session_generations (session_id TEXT PRIMARY KEY, generation INTEGER NOT NULL DEFAULT 0);
        CREATE TABLE worktrees (path TEXT PRIMARY KEY, branch TEXT NOT NULL, repo_root TEXT NOT NULL, base_commit TEXT NOT NULL, owner_job_id TEXT, owner_caller TEXT NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
        INSERT INTO jobs (job_id, target, status, caller, depth, progress_json, created_at, updated_at)
        VALUES ('job-20261225-aa1122334455', 'codex_run', 'running', 'antigravity', 0, '{"sessionId":"v4-live-sess"}', '2026-12-25T00:00:00Z', '2026-12-25T00:00:00Z');
        PRAGMA user_version = 4;
      `);
      rawV4.close();
    }
    const prevDbEnv = process.env.AGENT_BRIDGE_DB_PATH;
    process.env.AGENT_BRIDGE_DB_PATH = migDbPath;
    try {
      const upgradedDb = getDb();
      const backfilled = upgradedDb
        .prepare(`SELECT session_key FROM jobs WHERE job_id = 'job-20261225-aa1122334455'`)
        .get();
      assert.equal(backfilled?.session_key, "codex:v4-live-sess", "v6 migration MUST backfill active session_key!");
      assert.throws(() => {
        upgradedDb
          .prepare(
            `INSERT INTO jobs (job_id, target, status, caller, depth, session_key, created_at, updated_at) VALUES ('job-20261225-aa1122334456', 'codex_run', 'queued', 'antigravity', 0, 'codex:v4-live-sess', '2026-12-25T00:00:01Z', '2026-12-25T00:00:01Z')`
          )
          .run();
      }, /UNIQUE constraint failed/);
    } finally {
      closeAllDbs();
      if (prevDbEnv === undefined) delete process.env.AGENT_BRIDGE_DB_PATH;
      else process.env.AGENT_BRIDGE_DB_PATH = prevDbEnv;
    }

    // I10 (P1-NEW-02): Worktree job crashed before meta_json -> resumeJobSession MUST refuse main repo fallback!
    const wtCrashJobId = "job-20261225-cc0011223344";
    const nowIso12 = new Date().toISOString();
    runInTransaction((db) => {
      db.prepare(`
        INSERT INTO jobs (
          job_id, revision, cancel_epoch, target, status, caller, depth,
          params_summary_json, progress_json, meta_json, result_state, created_at, updated_at, finished_at
        ) VALUES (?, 1, 0, 'codex_run', 'interrupted', 'antigravity', 0, ?, ?, '{}', 'none', ?, ?, ?)
      `).run(
        wtCrashJobId,
        JSON.stringify({ cwd: gitRepo, sandbox: "workspace-write", worktree: true, ephemeral: false }),
        JSON.stringify({ sessionId: "wt-crash-sid-1", resumable: true, resumeTarget: "codex_run" }),
        nowIso12,
        nowIso12,
        nowIso12
      );
    });
    await assert.rejects(() => resumeJobSession(wtCrashJobId), /WORKTREE_MISSING/);

    // P1-04 / I11: Worker discovering a sessionId already owned by another active job MUST abort with SESSION_ALREADY_ACTIVE!
    const activeSessJob1 = "job-20261225-dd0011223344";
    runInTransaction((db) => {
      db.prepare(`
        INSERT INTO jobs (
          job_id, revision, cancel_epoch, target, status, caller, depth,
          session_key, result_state, created_at, updated_at
        ) VALUES (?, 1, 0, 'codex_run', 'running', 'antigravity', 0, 'codex:codex-mock-sess-42', 'none', ?, ?)
      `).run(activeSessJob1, nowIso12, nowIso12);
    });
    const conflictWorkerClient = new McpTestClient({
      AGENT_BRIDGE_DATA_DIR: tmpDataDir,
      BRIDGE_CALLER: "antigravity",
      AGENT_BRIDGE_CODEX_JS: fakeCodexScript,
      FAKE_CODEX_MODE: "fast",
    });
    try {
      await conflictWorkerClient.request("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "worker-conflict-test", version: "1.7.2" },
      });
      const conflictRes = await conflictWorkerClient.callTool("codex_run", {
        prompt: "DISCOVER_CONFLICT",
        cwd: tmpRoot,
        sandbox: "read-only",
      });
      assert.equal(conflictRes.isError, true, "Worker MUST abort on session_key UNIQUE conflict!");
      assert.match(conflictRes.text, /SESSION_ALREADY_ACTIVE/);
    } finally {
      conflictWorkerClient.close();
    }

    // P1-02 / I9: GC derives canonical paths (ignores poisoned DB path!) AND retries after EPERM!
    const legacyJobId = "job-20261225-ee0011223344";
    const legacyResFile = getJobResultFilePath(legacyJobId);
    const outsideDecoyFile = path.join(tmpRoot, "outside-must-not-delete.txt");
    fs.writeFileSync(legacyResFile, "LEGACY_OK", "utf8");
    fs.writeFileSync(outsideDecoyFile, "KEEP_SAFE", "utf8");
    runInTransaction((db) => {
      db.prepare(`
        INSERT INTO jobs (
          job_id, revision, cancel_epoch, target, status, caller, depth,
          result_file, result_state, result_digest, total_chars, created_at, updated_at, finished_at
        ) VALUES (?, 1, 0, 'codex_run', 'succeeded', 'antigravity', 0, ?, 'committed', NULL, 9, ?, ?, ?)
      `).run(
        legacyJobId,
        outsideDecoyFile, // poisoned DB path outside managed jobs dir!
        "2020-01-01T00:00:00.000Z",
        "2020-01-01T00:00:00.000Z",
        "2020-01-01T00:00:00.000Z"
      );
    });
    const legacyOut = await getJobResult(legacyJobId);
    assert.equal(legacyOut.legacyUnverified, true);
    assert.equal(legacyOut.content, "LEGACY_OK");

    const activeEvFile = getJobEventsFilePath(activeSessJob1);
    fs.writeFileSync(activeEvFile, '{"seq":1}\n', "utf8");

    // Simulate EPERM on first GC -> fails honestly AND remains retryable!
    const gcFail = gcOldJobArtifacts({
      keepRecent: 1,
      minAgeHours: 1,
      dryRun: false,
      unlinkFn: (p) => {
        if (p === legacyResFile) {
          const e = new Error("EPERM simulated");
          e.code = "EPERM";
          throw e;
        }
        fs.unlinkSync(p);
      },
    });
    assert.ok(gcFail.failedCount >= 1);
    assert.equal(gcFail.expiredJobIds.includes(legacyJobId), false);
    assert.equal(fs.existsSync(outsideDecoyFile), true, "Poisoned outside DB path MUST NEVER be deleted!");

    // Second GC retries and succeeds cleanly!
    const gcRetry = gcOldJobArtifacts({ keepRecent: 1, minAgeHours: 1, dryRun: false });
    assert.equal(gcRetry.failedCount, 0);
    assert.ok(gcRetry.expiredJobIds.includes(legacyJobId));
    assert.equal(fs.existsSync(outsideDecoyFile), true, "Outside decoy file MUST remain intact!");
    assert.equal(fs.existsSync(activeEvFile), true, "Active job events file MUST survive GC!");
    assert.equal(fs.existsSync(legacyResFile), false);
    const expiredRead = await getJobResult(legacyJobId);
    assert.equal(expiredRead.ok, false);
    assert.equal(expiredRead.resultExpired, true);
    assert.equal(expiredRead.content, "");
    console.log("   [v1.7.2] P0-01 (I8), P1-01..P1-06 (I9-I12), camelCase/BigInt redaction, MIME & hot-corrupt guard OK.");

    closeAllDbs();
    console.log("\nALL 12 OFFLINE DETERMINISTIC V1.7.2 SUITES (I1-I12 + RELEASE GATE HARDENING) PASSED!");
  } finally {
    for (const { repo, wt } of cleanupWorktrees) {
      spawnSync("git", ["worktree", "remove", "--force", wt], {
        cwd: repo,
        stdio: "ignore",
        windowsHide: true,
      });
    }
    try {
      if (gitRepo) fs.rmSync(gitRepo, { recursive: true, force: true });
    } catch {}
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    } catch {}
  }
}

main().catch((err) => {
  console.error("OFFLINE TEST FAILED:", err);
  process.exit(1);
});
