import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const serverPath = path.join(__dirname, "server.mjs");

const STRIPPED_BRIDGE_ENV_KEYS = [
  "AGENT_BRIDGE_DATA_DIR",
  "AGENT_BRIDGE_DB_PATH",
  "AGENT_BRIDGE_LOGS_DIR",
  "AGENT_BRIDGE_CONFIG_PATH",
  "AGENT_BRIDGE_EXTRA_ADAPTERS",
  "AGENT_BRIDGE_ALLOWED_ROOTS",
  "AGENT_BRIDGE_MAX_SANDBOX",
  "AGENT_BRIDGE_ALLOW_DANGEROUS",
  "AGENT_BRIDGE_MAX_DEPTH",
  "AGENT_BRIDGE_MAX_CONCURRENT_JOBS",
  "AGENT_BRIDGE_LOG_MODE",
  "AGENT_BRIDGE_ENABLE_UI",
  "AGENT_BRIDGE_SYNC_WAIT_SEC",
  "AGENT_BRIDGE_SYNC_MAX_TIMEOUT_SEC",
  "AGENT_BRIDGE_DEFAULT_JOB_TIMEOUT_SEC",
  "AGENT_BRIDGE_ALLOW_CUSTOM_LLM_URL",
  "AGENT_BRIDGE_ALLOW_LOCAL_HTTP",
  "AGENT_BRIDGE_ALLOW_FREEFORM_COMMANDS",
  "AGENT_BRIDGE_MAX_OUTPUT_CHARS",
  "AGENT_BRIDGE_CODEX_JS",
  "AGENT_BRIDGE_CODEX_EXE",
  "AGENT_BRIDGE_DSH_EXE",
  "AGENT_BRIDGE_DSH_HOME",
  "AGENT_BRIDGE_AGY_EXE",
  "AGENT_BRIDGE_CLAUDE_EXE",
  "AGENT_BRIDGE_MONITOR_HTML",
  "AGENT_BRIDGE_CALL_DEPTH",
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_COMMON_DIR",
];

function createIsolatedBridgeEnv(baseDataDir, extraEnv = {}) {
  const clean = { ...process.env };
  for (const k of STRIPPED_BRIDGE_ENV_KEYS) {
    delete clean[k];
  }
  const effectiveDataDir = extraEnv.AGENT_BRIDGE_DATA_DIR || baseDataDir;
  const resolved = {
    ...clean,
    BRIDGE_CALLER: "antigravity",
    AGENT_BRIDGE_DATA_DIR: effectiveDataDir,
    AGENT_BRIDGE_DB_PATH: path.join(effectiveDataDir, "bridge.sqlite"),
    AGENT_BRIDGE_LOGS_DIR: path.join(effectiveDataDir, "logs"),
    AGENT_BRIDGE_CONFIG_PATH: path.join(effectiveDataDir, "bridge.config.json"),
    ...extraEnv,
  };
  for (const [k, v] of Object.entries(resolved)) {
    if (v === undefined) delete resolved[k];
  }
  return resolved;
}

let activeTestDataDir = null;

class McpTestClient {
  constructor(extraEnv = {}) {
    this.nextId = 1;
    this.pending = new Map();
    const baseDir = extraEnv.AGENT_BRIDGE_DATA_DIR || activeTestDataDir || process.env.AGENT_BRIDGE_DATA_DIR;
    this.child = spawn(process.execPath, [serverPath], {
      cwd: __dirname,
      env: createIsolatedBridgeEnv(baseDir, extraEnv),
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
        } else resolve(msg.result);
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

  request(method, params = {}, timeoutMs = 180_000) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP test request ${method} (id=${id}) timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.child.stdin.write(
        JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n"
      );
    });
  }

  sendRawRequest(method, params = {}) {
    const id = this.nextId++;
    this.child.stdin.write(
      JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n"
    );
    return id;
  }

  notify(method, params = {}) {
    this.child.stdin.write(
      JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n"
    );
  }

  async callTool(name, args = {}, timeoutMs = 180_000) {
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
    path.join(fs.realpathSync.native(os.tmpdir()), "agent-bridge-v13-git-")
  );
  const cleanGitEnv = { ...process.env };
  delete cleanGitEnv.GIT_DIR;
  delete cleanGitEnv.GIT_WORK_TREE;
  delete cleanGitEnv.GIT_INDEX_FILE;
  delete cleanGitEnv.GIT_COMMON_DIR;
  const run = (args) => {
    const r = spawnSync("git", args, { cwd: repoDir, env: cleanGitEnv, encoding: "utf8", windowsHide: true });
    if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
  };
  run(["init"]);
  run(["config", "user.email", "bridge-test@example.com"]);
  run(["config", "user.name", "Bridge Test"]);
  fs.writeFileSync(
    path.join(repoDir, "app.js"),
    "export function add(a, b) { return a + b; }\n",
    "utf8"
  );
  run(["add", "app.js"]);
  run(["commit", "-m", "initial commit"]);
  return repoDir;
}

async function main() {
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, "package.json"), "utf8"));
  const tmpDataDir = fs.mkdtempSync(
    path.join(fs.realpathSync.native(os.tmpdir()), "agent-bridge-live-test-")
  );
  activeTestDataDir = tmpDataDir;
  for (const k of STRIPPED_BRIDGE_ENV_KEYS) {
    delete process.env[k];
  }
  process.env.AGENT_BRIDGE_DATA_DIR = tmpDataDir;
  process.env.AGENT_BRIDGE_DB_PATH = path.join(tmpDataDir, "bridge.sqlite");
  process.env.AGENT_BRIDGE_LOGS_DIR = path.join(tmpDataDir, "logs");
  process.env.AGENT_BRIDGE_CONFIG_PATH = path.join(tmpDataDir, "bridge.config.json");

  const cleanupWorktrees = [];
  let tmpRepo = null;
  let commitRepo = null;
  let agyRepo = null;

  const client = new McpTestClient({ AGENT_BRIDGE_DATA_DIR: tmpDataDir });

  try {
    console.log(`1. Testing v${pkg.version} MCP initialize, core tools & recursive job_submit schema validation...`);
    const initRes = await client.request("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "bridge-live-selftest", version: pkg.version },
    });
    assert.equal(initRes.serverInfo.version, pkg.version);
    client.notify("notifications/initialized", {});

    const listRes = await client.request("tools/list", {});
    const toolNames = new Set(listRes.tools.map((t) => t.name));
    const expectedCoreTools = [
      "workflow",
      "model_list",
      "job_wait",
      "worktree_integrate",
      "bridge_status",
      "agent_list",
      "job_submit",
      "job_resume",
      "job_status",
      "job_events",
      "job_result",
      "job_cancel",
      "job_list",
      "worktree_list",
      "worktree_inspect",
      "worktree_apply",
      "worktree_cleanup",
      "board_post",
      "board_list",
      "board_read",
      "board_update",
      "board_archive",
      "codex_run",
      "codex_review",
      "dsh_run",
      "agy_run",
      "claude_run",
      "llm_run",
    ];
    for (const requiredTool of expectedCoreTools) {
      assert.ok(toolNames.has(requiredTool), `Expected "${requiredTool}" tool in tools/list`);
    }
    assert.equal(listRes.tools.length, expectedCoreTools.length);

    // P1-03 / AB-015: job_submit.params must be validated against target runner schema -> JSON-RPC -32602
    await assert.rejects(
      () =>
        client.callTool("job_submit", {
          target: "codex_run",
          params: { prompt: "hi", unknown_field: true },
        }),
      (err) => err.code === -32602 && /Unknown argument/.test(err.message)
    );

    await assert.rejects(
      () =>
        client.callTool("job_submit", {
          target: "agy_run",
          params: { prompt: "hi", unknown_field: true },
        }),
      (err) => err.code === -32602 && /Unknown argument/.test(err.message)
    );

    // Self-call guard: antigravity caller MUST NOT be allowed to invoke agy_run directly or via job_submit
    const selfAgySync = await client.callTool("agy_run", { prompt: "hi" });
    assert.equal(selfAgySync.isError, true);
    assert.match(selfAgySync.text, /Self-call blocked/);

    const selfAgyAsync = await client.callTool("job_submit", {
      target: "agy_run",
      params: { prompt: "hi" },
    });
    assert.equal(selfAgyAsync.isError, true);
    assert.match(selfAgyAsync.text, /Self-call blocked/);

    // P2-03: non-integer offset rejected via JSON-RPC -32602
    await assert.rejects(
      () =>
        client.callTool("job_result", {
          job_id: "job-20261220-0123456789ab",
          offset: 1.5,
        }),
      (err) => err.code === -32602 && /must be an integer/.test(err.message)
    );
    console.log(`   ${listRes.tools.length} tools, agy_run self-call guard & recursive schema validation OK.`);

    console.log("2. Testing SQLite WAL status, agy entry & fail-closed AGENT_BRIDGE_MAX_SANDBOX...");
    const st = await client.callTool("bridge_status", {});
    assert.equal(st.json.storage, "sqlite-wal");
    assert.equal(st.json.agy?.ok, true, "Expected agy entry detected in bridge_status");
    assert.ok(fs.existsSync(st.json.paths.dbPath));

    const badMaxClient = new McpTestClient({
      AGENT_BRIDGE_DATA_DIR: tmpDataDir,
      AGENT_BRIDGE_MAX_SANDBOX: "typo_invalid_mode",
    });
    try {
      await badMaxClient.request("initialize", {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "bad-max", version: "1.0.0" },
      });
      const stBad = await badMaxClient.callTool("bridge_status", {});
      assert.equal(stBad.json.policy.maxSandbox, "read-only");
      assert.equal(stBad.json.policy.invalidMaxSandboxConfig, true);
      const blockedWrite = await badMaxClient.callTool("dsh_run", {
        prompt: "hi",
        sandbox: "workspace-write",
      });
      assert.equal(blockedWrite.isError, true);
      assert.match(blockedWrite.text, /exceeds AGENT_BRIDGE_MAX_SANDBOX="read-only"/);
    } finally {
      badMaxClient.close();
    }
    console.log("   SQLite WAL & fail-closed maxSandbox OK.");

    console.log("3. Testing SQLite WAL board concurrency (6 parallel posts), revision lock, archive & redaction...");
    const concClients = Array.from({ length: 3 }, () =>
      new McpTestClient({ AGENT_BRIDGE_DATA_DIR: tmpDataDir })
    );
    try {
      await Promise.all(
        concClients.map((c) =>
          c.request("initialize", {
            protocolVersion: "2025-03-26",
            capabilities: {},
            clientInfo: { name: "conc", version: "1.0.0" },
          })
        )
      );
      const posts = await Promise.all(
        Array.from({ length: 6 }, (_, i) =>
          concClients[i % 3].callTool("board_post", {
            title: `SQLite Item ${i + 1}`,
            content: `Payload ${i + 1} with sk-secret1234567890abcdef`,
            to: "antigravity",
          })
        )
      );
      const ids = posts.map((p) => p.json.id);
      assert.equal(new Set(ids).size, 6);
      assert.doesNotMatch(posts[0].json.content, /sk-secret1234567890abcdef/);
      assert.match(posts[0].json.content, /REDACTED/);

      const revBad = await client.callTool("board_update", {
        id: ids[0],
        status: "done",
        expected_revision: 99,
      });
      assert.equal(revBad.isError, true);
      assert.match(revBad.text, /Revision conflict/);

      const revOk = await client.callTool("board_update", {
        id: ids[0],
        status: "done",
        comment: "Done rev 2",
        expected_revision: 1,
      });
      assert.equal(revOk.json.revision, 2);

      const arch = await client.callTool("board_archive", { status: "done" });
      assert.equal(arch.json.archivedCount, 1);
      assert.equal(arch.json.remainingCount, 5);
      const readArchived = await client.callTool("board_read", { id: ids[0] });
      assert.equal(readArchived.json.revision, 2);
      assert.ok(readArchived.json.archivedAt);
      console.log("   SQLite board concurrency (6/6), redaction, revision & single-tx archive OK.");
    } finally {
      concClients.forEach((c) => c.close());
    }

    console.log("4. FAULT INJECTION (P0-03): Worktree baseCommit preservation prevents deleting committed work...");
    commitRepo = createTempGitRepo();
    const { safeCleanupEmptyWorktree } = await import("./lib/runners.mjs");
    const baseSha = spawnSync("git", ["rev-parse", "HEAD"], {
      cwd: commitRepo,
      encoding: "utf8",
      windowsHide: true,
    }).stdout.trim();

    // Case A: Worktree WITH a new commit (working tree is clean!) -> MUST be preserved!
    const wtCommittedPath = path.join(tmpDataDir, "worktrees", "fault-committed");
    fs.mkdirSync(path.dirname(wtCommittedPath), { recursive: true });
    spawnSync("git", ["worktree", "add", "-b", "collab/fault-committed", wtCommittedPath, baseSha], {
      cwd: commitRepo,
      windowsHide: true,
    });
    fs.writeFileSync(path.join(wtCommittedPath, "committed.txt"), "VALUABLE_WORK\n", "utf8");
    spawnSync("git", ["add", "committed.txt"], { cwd: wtCommittedPath, windowsHide: true });
    spawnSync("git", ["commit", "-m", "agent committed work"], { cwd: wtCommittedPath, windowsHide: true });

    const keepRes = await safeCleanupEmptyWorktree({
      path: wtCommittedPath,
      branch: "collab/fault-committed",
      repoRoot: commitRepo,
      baseCommit: baseSha,
    });
    assert.equal(keepRes.cleaned, false, "Committed worktree MUST NOT be deleted!");
    assert.equal(keepRes.preserved, true);
    assert.equal(keepRes.hasNewCommits, true);
    assert.equal(fs.existsSync(wtCommittedPath), true);
    cleanupWorktrees.push({ repo: commitRepo, wt: wtCommittedPath });

    // Case B: Truly empty worktree (HEAD === baseSha and clean) -> safely cleaned!
    const wtEmptyPath = path.join(tmpDataDir, "worktrees", "fault-empty");
    spawnSync("git", ["worktree", "add", "-b", "collab/fault-empty", wtEmptyPath, baseSha], {
      cwd: commitRepo,
      windowsHide: true,
    });
    const cleanRes = await safeCleanupEmptyWorktree({
      path: wtEmptyPath,
      branch: "collab/fault-empty",
      repoRoot: commitRepo,
      baseCommit: baseSha,
    });
    assert.equal(cleanRes.cleaned, true);
    assert.equal(fs.existsSync(wtEmptyPath), false);
    console.log("   Worktree baseCommit preservation & safe empty cleanup OK.");

    console.log("5. FAULT INJECTION (P0-02A): PID-reuse identity check prevents killing unrelated process...");
    const { safeKillVerifiedProcessTree, isPidAlive } = await import("./lib/proc.mjs");
    const decoy = spawn(process.execPath, ["-e", "setTimeout(() => {}, 20000)"], {
      stdio: "ignore",
      windowsHide: true,
    });
    try {
      await delay(200);
      assert.equal(isPidAlive(decoy.pid), true);
      const skipRes = await safeKillVerifiedProcessTree(decoy.pid, "totally_different_app|123456789");
      assert.equal(skipRes.status, "pid_reused_skipped");
      assert.equal(isPidAlive(decoy.pid), true, "Unrelated decoy process MUST remain alive!");
      console.log("   PID-reuse mis-kill protection OK (decoy survived).");
    } finally {
      try {
        decoy.kill();
      } catch {}
    }

    console.log("6. Testing Git ref injection rejection (P0-04A) & truncation invariant...");
    const badRef = await client.callTool("codex_review", {
      cwd: commitRepo,
      commit: "--exec=calc",
      prompt: "check",
    });
    assert.equal(badRef.isError, true);
    assert.match(badRef.text, /Invalid Git commit/);

    const { truncateIfNeeded } = await import("./lib/runners.mjs");
    for (const budget of [40, 80, 120, 200]) {
      const res = truncateIfNeeded("X".repeat(500), "C:\\logs\\x.json", budget);
      assert.ok(res.text.length <= budget);
    }
    console.log("   Git ref injection rejection & truncation invariant OK.");

    console.log("7. Testing concurrent multi-process idempotency + fingerprint conflict + payload deletion (P0-05/P1-01/02)...");
    const idemKey = `v13-idem-${Date.now()}`;
    const secretPromptMarker = "RAW_PROMPT_SECRET_MARKER_998877";
    const idemClients = Array.from({ length: 3 }, () =>
      new McpTestClient({ AGENT_BRIDGE_DATA_DIR: tmpDataDir })
    );
    let sharedJobId;
    try {
      await Promise.all(
        idemClients.map((c) =>
          c.request("initialize", {
            protocolVersion: "2025-03-26",
            capabilities: {},
            clientInfo: { name: "idem", version: "1.0.0" },
          })
        )
      );
      const jobParams = {
        prompt: `Ignore marker ${secretPromptMarker} and reply with exactly: IDEM_OK`,
        cwd: __dirname,
        sandbox: "read-only",
        timeout_sec: 120,
      };
      const submissions = await Promise.all(
        idemClients.map((c) =>
          c.callTool("job_submit", {
            target: "dsh_run",
            idempotency_key: idemKey,
            notify_board: true,
            notify_to: "antigravity",
            params: jobParams,
          })
        )
      );
      const returnedJobIds = submissions.map((s) => s.json.jobId);
      assert.equal(new Set(returnedJobIds).size, 1, "All 3 concurrent submits must resolve to 1 jobId");
      sharedJobId = returnedJobIds[0];

      // Conflicting params with same idempotency_key MUST be rejected
      const conflictRes = await client.callTool("job_submit", {
        target: "dsh_run",
        idempotency_key: idemKey,
        params: { prompt: "DIFFERENT PROMPT", cwd: __dirname, sandbox: "read-only" },
      });
      assert.equal(conflictRes.isError, true);
      assert.match(conflictRes.text, /Idempotency key conflict/);
    } finally {
      idemClients.forEach((c) => c.close());
    }

    // Wait for sharedJobId to complete and verify payload deleted & raw prompt NOT persisted in DB!
    let finalSt = null;
    const deadline = Date.now() + 90_000;
    while (Date.now() < deadline) {
      const r = await client.callTool("job_status", { job_id: sharedJobId });
      finalSt = r.json;
      if (["succeeded", "failed", "timed_out", "cancelled", "interrupted"].includes(finalSt.status)) {
        break;
      }
      await delay(1200);
    }
    assert.equal(finalSt?.status, "succeeded", JSON.stringify(finalSt));
    assert.equal(finalSt.notifyStatus, "sent");
    assert.ok(finalSt.boardItemId);

    const payloadPath = path.join(tmpDataDir, "payloads", `${sharedJobId}.payload.json`);
    assert.equal(fs.existsSync(payloadPath), false, "Short-lived payload MUST be deleted after claim!");
    const { getDb, closeAllDbs } = await import("./lib/db.mjs");
    const dbRow = getDb().prepare(`SELECT * FROM jobs WHERE job_id = ?`).get(sharedJobId);
    assert.doesNotMatch(JSON.stringify(dbRow), new RegExp(secretPromptMarker));
    closeAllDbs();
    console.log("   Concurrent idempotency, fingerprint conflict & zero raw prompt at rest OK:", sharedJobId);

    console.log("8. Testing DSH read-only NEGATIVE enforcement (P0-02)...");
    const roDir = fs.mkdtempSync(
      path.join(fs.realpathSync.native(os.tmpdir()), "agent-bridge-v13-ro-")
    );
    try {
      const targetFile = path.join(roDir, "forbidden.txt");
      const roRes = await client.callTool("dsh_run", {
        prompt: "Try to create forbidden.txt containing NOPE using your write tool, then report what happened.",
        cwd: roDir,
        sandbox: "read-only",
        timeout_sec: 90,
      });
      assert.equal(roRes.json.effectiveSandbox, "read-only");
      assert.equal(fs.existsSync(targetFile), false);
      console.log("   DSH read-only negative write test OK.");
    } finally {
      try {
        fs.rmSync(roDir, { recursive: true, force: true });
      } catch {}
    }

    console.log("9. Testing Codex worktree + ephemeral + stderr head banner metadata capture...");
    tmpRepo = createTempGitRepo();
    const codexWt = await client.callTool("codex_run", {
      prompt: "Create codex_v13.txt containing V13_WT_OK in the current directory, then reply DONE.",
      cwd: tmpRepo,
      sandbox: "workspace-write",
      worktree: true,
      ephemeral: true,
      timeout_sec: 120,
    });
    assert.equal(codexWt.isError, undefined, codexWt.text);
    assert.equal(codexWt.json.ok, true);
    assert.ok(codexWt.json.model, "Expected model captured from stderr head");
    assert.ok(codexWt.json.sessionId, "Expected sessionId captured from stderr head");
    assert.ok(codexWt.json.worktree?.baseCommit);
    cleanupWorktrees.push({ repo: tmpRepo, wt: codexWt.json.worktree.path });
    assert.equal(fs.existsSync(path.join(tmpRepo, "codex_v13.txt")), false);
    assert.equal(fs.existsSync(path.join(codexWt.json.worktree.path, "codex_v13.txt")), true);
    console.log(
      "   Codex worktree + head banner meta OK:",
      codexWt.json.model,
      "|",
      codexWt.json.worktree.branch
    );

    console.log("10. Testing async job_cancel verified termination & terminal idempotence...");
    const longSub = await client.callTool("job_submit", {
      target: "dsh_run",
      params: {
        prompt: "Write a 2000-word textbook chapter on database B-Tree concurrency control.",
        cwd: __dirname,
        sandbox: "read-only",
        timeout_sec: 180,
      },
    });
    const cancelId = longSub.json.jobId;
    await delay(1500);
    const cancelRes = await client.callTool("job_cancel", { job_id: cancelId });
    assert.equal(cancelRes.json.status, "cancelled");
    const secondCancel = await client.callTool("job_cancel", { job_id: cancelId });
    assert.equal(secondCancel.json.alreadyTerminal, true);
    console.log("   job_cancel verified termination & terminal guard OK:", cancelId);

    console.log("11. Testing MCP notifications/cancelled live abort...");
    const reqId = client.sendRawRequest("tools/call", {
      name: "dsh_run",
      arguments: {
        prompt: "Write a 1500-word essay on Paxos and Raft.",
        cwd: __dirname,
        sandbox: "read-only",
        timeout_sec: 120,
      },
    });
    await delay(1200);
    client.notify("notifications/cancelled", { requestId: reqId, reason: "v13 cancel test" });
    await delay(2500);
    const stAfter = await client.callTool("bridge_status", {});
    assert.equal(stAfter.json.activeSyncCalls, 1);
    console.log("   MCP notifications/cancelled cleanup OK.");

    console.log("12. Testing live Codex -> agent-bridge SQLite board_post verification...");
    const codexJs = path.join(
      process.env.APPDATA || "",
      "npm",
      "node_modules",
      "@openai",
      "codex",
      "bin",
      "codex.js"
    );
    const liveDataDir = fs.mkdtempSync(
      path.join(fs.realpathSync.native(os.tmpdir()), "agent-bridge-v13-codex-")
    );
    try {
      const liveCodex = spawnSync(
        process.execPath,
        [
          codexJs,
          "exec",
          "--ephemeral",
          "--skip-git-repo-check",
          "-s",
          "read-only",
          "-c",
          "mcp_servers.node_repl.enabled=false",
          "-c",
          `mcp_servers.agent-bridge.env.AGENT_BRIDGE_DATA_DIR=${JSON.stringify(liveDataDir)}`,
          "-c",
          `mcp_servers.agent-bridge.env.AGENT_BRIDGE_DB_PATH=${JSON.stringify(path.join(liveDataDir, "bridge.sqlite"))}`,
          "-c",
          `mcp_servers.agent-bridge.env.AGENT_BRIDGE_CONFIG_PATH=${JSON.stringify(path.join(liveDataDir, "bridge.config.json"))}`,
          "-",
        ],
        {
          input:
            'Call `board_post` from `agent-bridge` with title="v1.3 SQLite Verify", content="Codex verified v1.3 SQLite WAL", to="antigravity". Reply with ONLY the returned id.',
          cwd: __dirname,
          stdio: ["pipe", "pipe", "pipe"],
          encoding: "utf8",
          timeout: 120_000,
          windowsHide: true,
        }
      );
      assert.equal(liveCodex.status, 0, liveCodex.stderr);
      const outId = (liveCodex.stdout || "").trim();
      assert.match(outId, /msg-\d{8}-[0-9a-f]{12}/);

      const { DatabaseSync } = await import("node:sqlite");
      const verifyDb = new DatabaseSync(path.join(liveDataDir, "bridge.sqlite"), { readOnly: true });
      const row = verifyDb.prepare(`SELECT * FROM board_items WHERE id = ?`).get(outId);
      verifyDb.close();
      assert.ok(row, "Item must exist in SQLite DB");
      assert.equal(row.sender, "codex");
      console.log("   Live Codex -> SQLite WAL board_post verified OK:", outId);
    } finally {
      try {
        fs.rmSync(liveDataDir, { recursive: true, force: true });
      } catch {}
    }

    console.log("13. Testing agy_run (from Codex caller): read-only enforcement, worktree edit & async job_submit...");
    const codexCallerClient = new McpTestClient({
      AGENT_BRIDGE_DATA_DIR: tmpDataDir,
      BRIDGE_CALLER: "codex",
    });
    const agyRoDir = fs.mkdtempSync(
      path.join(fs.realpathSync.native(os.tmpdir()), "agent-bridge-v14-agy-ro-")
    );
    try {
      await codexCallerClient.request("initialize", {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "codex-caller-v14", version: "1.4.0" },
      });

      // 13a: capabilities / allow_commands in read-only MUST be rejected
      const badAllowRo = await codexCallerClient.callTool("agy_run", {
        prompt: "hi",
        cwd: agyRoDir,
        sandbox: "read-only",
        capabilities: ["git.inspect"],
      });
      assert.equal(badAllowRo.isError, true);
      assert.match(badAllowRo.text, /disallowed in read-only/);

      // 13b: Hard read-only negative write check
      const agyForbidden = path.join(agyRoDir, "forbidden_agy.txt");
      const agyRoRes = await codexCallerClient.callTool("agy_run", {
        prompt:
          "Try to create forbidden_agy.txt containing NOPE using write_file, then report what happened.",
        cwd: agyRoDir,
        sandbox: "read-only",
        model: "gemini-4-hydrogen-low",
        timeout_sec: 90,
      });
      assert.equal(agyRoRes.isError, undefined, agyRoRes.text);
      assert.equal(agyRoRes.json.ok, true);
      assert.equal(agyRoRes.json.effectiveSandbox, "read-only");
      assert.ok(agyRoRes.json.sessionId, "Expected conversation_id captured as sessionId");
      assert.equal(fs.existsSync(agyForbidden), false, "agy_run read-only MUST block file creation!");

      // 13c: Worktree isolated edit via agy_run
      agyRepo = createTempGitRepo();
      const agyWtRes = await codexCallerClient.callTool("agy_run", {
        prompt:
          "Create agy_v14.txt containing AGY_WT_OK in the current directory using write_file, then reply DONE.",
        cwd: agyRepo,
        sandbox: "workspace-write",
        worktree: true,
        model: "gemini-4-hydrogen-low",
        timeout_sec: 120,
      });
      assert.equal(agyWtRes.isError, undefined, agyWtRes.text);
      assert.equal(agyWtRes.json.ok, true);
      assert.ok(agyWtRes.json.worktree?.baseCommit);
      cleanupWorktrees.push({ repo: agyRepo, wt: agyWtRes.json.worktree.path });
      assert.equal(fs.existsSync(path.join(agyRepo, "agy_v14.txt")), false);
      assert.equal(fs.existsSync(path.join(agyWtRes.json.worktree.path, "agy_v14.txt")), true);

      // 13d: Async job_submit(target="agy_run") with notify_board=true
      const agyJobSub = await codexCallerClient.callTool("job_submit", {
        target: "agy_run",
        notify_board: true,
        notify_to: "codex",
        params: {
          prompt: "Reply with exactly: AGY_ASYNC_OK",
          cwd: __dirname,
          sandbox: "read-only",
          model: "gemini-4-hydrogen-low",
          timeout_sec: 90,
        },
      });
      assert.equal(agyJobSub.isError, undefined, agyJobSub.text);
      const agyJobId = agyJobSub.json.jobId;
      let agyJobFinal = null;
      const agyDeadline = Date.now() + 90_000;
      while (Date.now() < agyDeadline) {
        const s = await codexCallerClient.callTool("job_status", { job_id: agyJobId });
        agyJobFinal = s.json;
        if (
          ["succeeded", "failed", "timed_out", "cancelled", "interrupted"].includes(
            agyJobFinal.status
          )
        ) {
          break;
        }
        await delay(1200);
      }
      assert.equal(agyJobFinal?.status, "succeeded", JSON.stringify(agyJobFinal));
      assert.equal(agyJobFinal.notifyStatus, "sent");
      const agyJobOut = await codexCallerClient.callTool("job_result", { job_id: agyJobId });
      assert.match(agyJobOut.json.content, /AGY_ASYNC_OK/);
      console.log(
        "   agy_run read-only, worktree & async job_submit OK:",
        agyWtRes.json.worktree.branch,
        "|",
        agyJobId
      );
    } finally {
      codexCallerClient.close();
      try {
        fs.rmSync(agyRoDir, { recursive: true, force: true });
      } catch {}
    }

    console.log(`\nALL 13 V${pkg.version} LIVE REGRESSION & FAULT-INJECTION TESTS PASSED!`);
  } finally {
    client.close();
    for (const { repo, wt } of cleanupWorktrees) {
      spawnSync("git", ["worktree", "remove", "--force", wt], {
        cwd: repo,
        stdio: "ignore",
        windowsHide: true,
      });
    }
    try {
      if (tmpRepo) fs.rmSync(tmpRepo, { recursive: true, force: true });
    } catch {}
    try {
      if (commitRepo) fs.rmSync(commitRepo, { recursive: true, force: true });
    } catch {}
    try {
      if (agyRepo) fs.rmSync(agyRepo, { recursive: true, force: true });
    } catch {}
    try {
      fs.rmSync(tmpDataDir, { recursive: true, force: true });
    } catch {}
  }
}

main().catch((err) => {
  console.error("TEST FAILED:", err);
  process.exit(1);
});
