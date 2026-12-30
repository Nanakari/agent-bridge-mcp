import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { supervise } from "./lib/workflow/supervisor.mjs";
import { deliver, enqueueNotification } from "./lib/workflow/notify.mjs";
import { retryChoice } from "./lib/workflow/retry.mjs";
import { applyManagedWorktree, approveManagedWorktree } from "./lib/worktrees.mjs";
import { listMonitorWorktrees } from "./lib/monitor/delivery.mjs";
import { runChecks } from "./lib/workflow/checks.mjs";
import { workflow } from "./lib/workflow/index.mjs";
import { updateNode, claim, checkLease, release, createRun, viewRun, transition } from "./lib/workflow/store.mjs";
import { compilePlan, contextHash, researchGraph } from "./lib/workflow/plan.mjs";
import { runScheduler } from "./lib/workflow/scheduler.mjs";
import { getDb, closeAllDbs } from "./lib/db.mjs";
import { submitJob, resumeJobSession } from "./lib/jobs.mjs";
import { buildProjectRecoverySnapshot } from "./lib/monitor/recovery.mjs";
import { buildOverviewSnapshot } from "./lib/monitor/queries.mjs";
import { snapshot, parseVerdict, verificationProfile } from "./lib/workflow/verification.mjs";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-workflow-test-"));
const cwd = path.join(dir, "repo");
const data = path.join(dir, "data");
fs.mkdirSync(cwd);
fs.mkdirSync(data);
fs.writeFileSync(
  path.join(data, "bridge.config.json"),
  JSON.stringify({
    adapters: { dsh: { enabled: false }, "claude-code": { enabled: false } },
  }),
);
for (const k of Object.keys(process.env)) if (/^AGENT_BRIDGE_|^BRIDGE_CALLER$/.test(k)) delete process.env[k];
Object.assign(process.env, {
  AGENT_BRIDGE_DATA_DIR: data,
  AGENT_BRIDGE_NOTIFY: "off",
  BRIDGE_CALLER: "workflow-test",
  AGENT_BRIDGE_CODEX_JS: path.join(dir, "coder.mjs"),
  AGENT_BRIDGE_AGY_EXE: path.join(dir, "reviewer.mjs"),
});
const git = (...args) => execFileSync("git", args, { cwd, stdio: "pipe" });
git("init", "-q");
fs.writeFileSync(path.join(cwd, "entry.txt"), "original");
git("add", ".");
git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "base");

fs.writeFileSync(
  process.env.AGENT_BRIDGE_CODEX_JS,
  `
import fs from "node:fs";
import {randomUUID} from "node:crypto";
let input = "";
for await (const chunk of process.stdin) input += chunk;
const emit = x=>console.log(JSON.stringify(x));
const repair = process.argv.includes("resume");
emit({type:"thread.started",thread_id:repair ? process.argv.at(-2) : randomUUID()});
if (input.includes("isolated worktree") || repair) fs.writeFileSync("entry.txt",repair?"good":"bad");
if(input.includes("fixture-ready")) fs.writeFileSync("entry.txt","good");
if(input.includes("fixture-extra") && !repair) fs.writeFileSync("other.txt","extra content");
if(input.includes("fixture-overreach") && repair) fs.writeFileSync("other.txt","not authorized");
if(input.includes("fixture-drop") && repair) fs.unlinkSync("other.txt");
if (input.includes("expect-upstream") && !input.includes("hello from parent")) process.exit(1);
if(input.includes("fixture-network") || (input.includes("fixture-once") && !fs.existsSync(process.env.AGENT_BRIDGE_DATA_DIR+"/retry.done"))){
 fs.writeFileSync(process.env.AGENT_BRIDGE_DATA_DIR+"/retry.done","1");
 emit({type:"turn.failed",error:{message:"ECONNRESET socket hang up"}});
 process.exit(1);
}
if(input.includes("require-amendment")&&!input.includes("extra-constraint"))process.exit(7);
if (input.includes("sleep-node")) await new Promise(r=>setTimeout(r,2500));
emit({type:"item.completed", item:{type:"agent_message",id:"1",text:"hello from parent"}});
emit({type:"turn.completed",usage:{input_tokens:10,output_tokens:1}});
`,
);
fs.writeFileSync(
  process.env.AGENT_BRIDGE_AGY_EXE,
  `
import fs from "node:fs";
import {randomUUID} from "node:crypto";
for await (const chunk of process.stdin) {
  if (chunk.toString().includes("Work read-only.")) break;
  if (!chunk.toString().includes("entry.txt") || !chunk.toString().includes("complete changed file list")) process.exit(4);
  break;
}
const conversation_id = randomUUID();
const emit = x=>console.log(JSON.stringify(x));
emit({event:"init",conversation_id,init:{model:"fixture",cwd:process.cwd()}});
const bad = fs.readFileSync("entry.txt","utf8")==="bad";
const response = JSON.stringify({verdict:bad?"changes":"pass",reviewedPaths:fs.existsSync("other.txt")?["entry.txt","other.txt"]:["entry.txt"],unverified:[],
  findings:bad?[{severity:"P1",path:"entry.txt",line:1,evidence:"Wrong content"}]:[]});
const denied = !!process.env.FIXTURE_DENIED;
emit({event:"result",result:{conversation_id,status:"SUCCESS",response:denied?"":response,num_turns:1,
  denied_actions:denied||process.env.FIXTURE_DENIED_TEXT?[{action:"read_file",display_name:"ReadFile"}]:[]}});
`,
);
const script = path.join(data, "check.mjs");
fs.writeFileSync(
  script,
  `
import fs from "node:fs";
if (fs.existsSync(".git") || process.env.AGENT_BRIDGE_DATA_DIR) process.exit(3);
const good = fs.readFileSync("entry.txt","utf8")==="good";
console.log(good?"BRIDGE_CHECK_PASS":"BRIDGE_CHECK_FAIL");
process.exitCode = good?0:1;
`,
);
fs.writeFileSync(path.join(data, "workflow-checks.json"), JSON.stringify({ fixture: { repo: cwd, script } }));
const node = (id, depends_on = [], task = id) => ({ id, depends_on, target: "codex_run", task });
const research = { kind: "research", cwd, nodes: [node("first"), node("second", ["first"], "expect-upstream")] };
const feature = {
  kind: "feature",
  cwd,
  task: "Fix content",
  coder: "codex_run",
  reviewer: "agy_run",
  profile: "fixture",
  autoRework: true,
};
const jobs = (id) => getDb().prepare("SELECT * FROM jobs WHERE group_id=?").all(id);

test.after(() => {
  closeAllDbs();
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
});

test("migrate v15 and retain existing rows", () => {
  const db = getDb();
  db.exec(
    "CREATE TABLE previous(id INTEGER); INSERT INTO previous VALUES(7); DROP TABLE workflow_nodes; DROP TABLE workflow_runs; PRAGMA user_version=15",
  );
  closeAllDbs();
  assert.equal(getDb().prepare("SELECT id FROM previous").get().id, 7);
  assert.equal(getDb().prepare("PRAGMA user_version").get().user_version, 16);
  assert.equal(getDb().prepare("SELECT COUNT(*) AS n FROM workflow_runs").get().n, 0);
});

test("validate DAG, reviewer evidence, profile, adapter and caller restrictions", async () => {
  assert.throws(() => researchGraph([node("x", ["y"]), node("y", ["x"])]), /cycle/);
  assert.throws(() => researchGraph([node("x", ["y"])]), /Missing/);
  assert.throws(() => researchGraph([node("x"), node("x")]), /duplicate/);
  assert.throws(() => parseVerdict('{"verdict":"pass","findings":[],"unverified":["gap"]}', cwd));
  assert.throws(
    () => parseVerdict('{"verdict":"pass","reviewedPaths":[],"findings":[],"unverified":[]}', cwd, ["entry.txt"]),
    /manifest/,
  );
  await assert.rejects(compilePlan({ ...feature, profile: "missing" }));
  await assert.rejects(compilePlan({ ...feature, reviewer: feature.coder }));
  await assert.rejects(compilePlan({ ...research, nodes: [{ ...node("x"), target: "custom" }] }));
  process.env.BRIDGE_CALLER = "codex";
  try {
    await assert.rejects(compilePlan(research), /Self-call/);
  } finally {
    process.env.BRIDGE_CALLER = "workflow-test";
  }
});

test("goal planning is read-only by default, admits only eligible agents and separates writers", async () => {
  const input = { action: "preview", goal: "并行分析代码和评审风险，给出修复建议", cwd };
  const count = () => getDb().prepare("SELECT count(*) n FROM workflow_runs").get().n;
  const before = count();
  const { preview } = await workflow(input);
  assert.equal(preview.kind, "research");
  assert.deepEqual(
    preview.nodes.map((n) => n.role),
    ["code", "review", "synthesis"],
  );
  assert.deepEqual(
    preview.nodes.map((n) => n.target),
    ["codex_run", "agy_run", "codex_run"],
  );
  assert.deepEqual(preview.nodes.at(-1).depends_on, ["code-1", "review-2"]);
  assert.equal((await workflow({ ...input, mode: "quick" })).preview.nodes.length, 1);
  assert.equal((await workflow({ ...input, mode: "deep" })).preview.nodes.length, 4);
  const custom = await workflow({ ...input, briefs: [{ role: "ui", task: "Review layout" }] });
  assert.equal(custom.preview.nodes[0].target, "agy_run");
  await assert.rejects(workflow({ ...input, autoRework: true }));
  await assert.rejects(workflow({ ...input, briefs: [{ role: "code", task: "x", target: "evil" }] }));
  const dev = await workflow({ ...input, write: true });
  assert.equal(dev.preview.profile, "fixture");
  assert.equal(dev.preview.nodes[0].access, "isolated-write");
  assert.notEqual(dev.preview.nodes[0].target, dev.preview.nodes[1].target);
  process.env.BRIDGE_CALLER = "codex";
  try {
    const limited = (await workflow(input)).preview;
    assert.ok(limited.nodes.every((n) => n.target === "agy_run"));
    assert.equal(limited.warnings.length, 1);
    await assert.rejects(workflow({ ...input, write: true }), /eligible/);
  } finally {
    process.env.BRIDGE_CALLER = "workflow-test";
  }
  assert.equal(count(), before);
});

test("policy chooses local, parallel, preview, explicit write and scoped continuation without duplicate jobs", async () => {
  const auto = (goal) => workflow({ action: "auto", goal, cwd });
  assert.equal((await auto("解释一下这个函数")).decision.route, "local");
  assert.equal((await auto("不要委派，全面分析项目")).decision.route, "local");
  assert.equal((await auto("只看分工，全面分析代码")).preview.kind, "research");
  const decide = (goal, extra = {}) => workflow({ action: "decide", goal, cwd, ...extra }).then((v) => v.decision);
  assert.equal((await decide("排查跨模块并发问题")).analysts, 2);
  const projected = await workflow({ action: "auto", goal: "排查跨模块并发问题", cwd, preview_only: true });
  assert.equal(projected.preview.nodes.length, 3);
  assert.equal(projected.runId, undefined);
  process.env.AGENT_BRIDGE_MAX_GROUP_JOBS = "2";
  try {
    assert.equal((await decide("排查跨模块并发问题")).route, "local");
  } finally {
    delete process.env.AGENT_BRIDGE_MAX_GROUP_JOBS;
  }
  assert.equal((await decide("全面检查项目", { delegate: false })).modelCalls, 0);
  assert.equal((await decide("实现登录功能", { write: true })).route, "feature");
  assert.equal((await decide("只读分析", { write: true })).route, "local");
  const id = createRun(await compilePlan(research), contextHash());
  transition(id, "pause", contextHash());
  assert.equal((await decide("继续上次的工作流")).matches[0].runId, id);
  assert.equal((await auto("如何使用多智能体协作")).decision.route, "local");
  assert.equal((await auto("是否需要继续上次的工作流")).runId, undefined);
  assert.deepEqual((await decide("继续昨天的任务", { cwd: data })).matches, []);
  assert.equal(jobs(id).length, 0);
  assert.equal((await auto("继续上次的工作流")).runId, id);
  assert.equal((await workflow({ action: "wait", run_id: id, wait_sec: 30 })).status, "succeeded");
  assert.equal(jobs(id).length, 2);
});

test("automatic fan-in, durable replay, progress, scoped notices and acknowledgement", async () => {
  const args = { action: "start", goal: "parallel code review sleep-node", cwd, request_key: "test-retry" };
  const [first, retry] = await Promise.all([workflow(args), workflow(args)]);
  const id = first.runId;
  assert.equal(retry.runId, id);
  assert.ok(first.replayed || retry.replayed);
  await assert.rejects(workflow({ ...args, goal: "a different goal" }), /IDEMPOTENCY_CONFLICT/);
  const wait = { action: "wait", run_id: id };
  assert.equal((await workflow({ ...wait, wait_sec: 0 })).waitExpired, true);
  const progress = [];
  const done = await workflow({ ...wait, wait_sec: 60 }, { onProgress: (x) => progress.push(x) });
  assert.ok(progress.length > 0);
  assert.match(progress.at(-1).message, /已完成/);
  assert.ok(progress.every((p, i) => !i || p.progress > progress[i - 1].progress));
  assert.equal(done.status, "succeeded", JSON.stringify(done));
  assert.equal(done.conditionMet, true);
  assert.equal(done.report.jobs, 3);
  assert.equal(done.report.results[0].node, "summary");
  assert.equal(done.report.results[0].text, "hello from parent");
  const cli = (...args) =>
    JSON.parse(
      execFileSync(process.execPath, ["bin/agent-bridge.mjs", "workflow", ...args], { encoding: "utf8" }),
    );
  assert.equal(cli("run", args.goal, "--cwd", cwd, "--request-key", args.request_key, "--async").runId, id);
  assert.equal(jobs(id).length, 3);
  assert.equal(cli("inbox", "--cwd", cwd).unread[0].runId, id);
  assert.equal((await workflow({ action: "inbox", cwd: data })).unread.length, 0);
  const notices = (workspace) =>
    buildOverviewSnapshot({ group_id: id, workspace }, { strictProjectIsolation: true }).workflowNotices;
  assert.equal(notices(cwd)[0].runId, id);
  assert.ok(!JSON.stringify(notices(cwd)).includes("hello from parent"));
  assert.deepEqual(notices(data), []);
  cli("ack", id);
  assert.deepEqual(notices(cwd), []);
  assert.ok((await workflow({ ...wait, wait_sec: 0 })).report);
});

test("MCP supports natural language, project recovery, wait and ack", { timeout: 45000 }, async (t) => {
  const proc = spawn(process.execPath, ["server.mjs"], { windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
  const lines = createInterface({ input: proc.stdout });
  t.after(async () => {
    lines.close();
    if (proc.exitCode === null && proc.signalCode === null) {
      const exited = new Promise((resolve) => proc.once("exit", resolve));
      proc.kill();
      await exited;
    }
  });
  const iterator = lines[Symbol.asyncIterator]();
  let next = 0;
  const request = async (method, params) => {
    const id = ++next;
    proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    for (;;) {
      const { done, value } = await iterator.next();
      assert.ok(!done);
      const msg = JSON.parse(value);
      if (msg.id !== id) continue;
      assert.ok(!msg.error, JSON.stringify(msg.error));
      return msg.result;
    }
  };
  const call = async (args, name = "workflow") => {
    const res = await request("tools/call", { name, arguments: args });
    assert.ok(!res.isError, res.content[0].text);
    return JSON.parse(res.content[0].text);
  };
  const hello = await request("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "workflow-test", version: "1" },
  });
  proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} }) + "\n");
  assert.match(hello.instructions, /dispatchMode|manual/);
  assert.match(hello.instructions, /refresh_quota/);
  for (const name of ["agent_list", "bridge_status", "model_list"]) {
    const info = await call({ refresh_quota: false }, name);
    assert.equal(info.orchestration.dispatchMode, "auto");
    assert.equal(info.quotas.codex.status, "unknown");
    assert.equal(info.quotas.dsh.reason, "disabled");
  }
  const input = { cwd, goal: "read this project", briefs: [{ role: "code", task: "find entry" }] };
  assert.equal((await call({ action: "auto", goal: "explain this code", cwd })).decision.route, "local");
  const preview = await call({ ...input, action: "preview" });
  assert.equal(preview.preview.nodes[0].target, "codex_run");
  const { runId } = await call({ ...input, action: "start", request_key: "rpc-retry" });
  const { report } = await call({ action: "wait", run_id: runId, wait_sec: 30 });
  assert.equal(report.results[0].text, "hello from parent");
  const recovery = (await call({ workspace: cwd, include_recovery: true }, "bridge_status")).recovery;
  assert.equal(recovery.workflowNotices[0].runId, runId);
  await call({ action: "ack", run_id: runId });
  assert.ok(!(await call({ action: "inbox", cwd })).unread.some((n) => n.runId === runId));
});

test("automatic read-only recovery schedules backoff once and can switch to an allowed runner", async () => {
  const start = async (goal, extra = {}) => {
    const result = await workflow({ action: "auto", cwd, goal, mode: "quick", ...extra });
    const done = await workflow({ action: "wait", run_id: result.runId, wait_sec: 30 });
    assert.equal(done.status, "succeeded", JSON.stringify(done));
    assert.equal(done.report.jobs, 2);
    return done;
  };
  const same = await start("code fixture-once");
  assert.equal(same.report.recoveryAttempts[0].kind, "retry");
  const switched = await start("code fixture-network", { retries: 0, fallback: ["agy_run"] });
  assert.equal(switched.report.recoveryAttempts[0].kind, "fallback");
  assert.equal(switched.report.assignments[0].target, "agy_run");
  assert.equal(
    jobs(switched.runId).find((j) => j.target === "agy_run").parent_job_id,
    switched.report.recoveryAttempts[0].jobId,
  );
  const tail = await workflow({ action: "progress", run_id: switched.runId, after: switched.progress.cursor });
  assert.deepEqual(tail.events, []);
  const def = { assignment: { target: "codex_run" }, backup: { target: "agy_run" } };
  const job = { status: "failed", diagnostic: { category: "model_network_timeout" } };
  assert.equal(retryChoice({ kind: "feature", retries: 1 }, def, job, []), null);
  assert.equal(
    retryChoice({ kind: "research", retries: 1 }, def, { ...job, error: "401 unauthorized" }, []),
    null,
  );
  assert.equal(retryChoice({ kind: "research", retries: 1 }, def, job, [{ kind: "fallback" }]), null);
});

test("partial analysis preserves successful siblings and marks the synthesis incomplete", async () => {
  const { runId } = await workflow({
    action: "auto",
    cwd,
    goal: "parallel analysis",
    briefs: [
      { role: "code", task: "fixture-network" },
      { role: "review", task: "review evidence" },
    ],
    retries: 0,
  });
  const r = await workflow({ action: "wait", run_id: runId, wait_sec: 30 });
  assert.equal(r.status, "blocked", JSON.stringify(r));
  assert.equal(r.report.partial, true);
  assert.equal(r.report.results[0].node, "summary");
  assert.equal(r.nodes[1].status, "succeeded");
  assert.equal(jobs(runId).length, 3);
});

test("pending only updates, monitor-free notification outbox and scheduler recovery", async () => {
  const id = createRun(
    await compilePlan({ ...research, nodes: [node("only", [], "require-amendment")] }),
    contextHash(),
  );
  const update = { action: "update", run_id: id, note: "extra-constraint" };
  assert.deepEqual((await workflow(update)).pending, ["only"]);
  assert.equal((await workflow(update)).replayed, true);
  let runs = 0;
  await supervise(
    id,
    async (key) => {
      if (++runs === 1) throw Error("scheduler failed");
      await runScheduler(key);
      return 0;
    },
    async () => {},
  );
  assert.equal(runs, 2);
  assert.equal(viewRun(id).status, "succeeded");
  assert.equal(jobs(id).length, 1);
  await assert.rejects(workflow(update));
  const db = getDb();
  const { report } = await workflow({ action: "status", run_id: id });
  process.env.AGENT_BRIDGE_NOTIFY = "all";
  try {
    enqueueNotification(db, { notify: "attention" }, report);
    assert.equal(viewRun(id).notification, null);
    enqueueNotification(db, { notify: "all" }, report);
    db.prepare("UPDATE workflow_push SET state='queued' WHERE run_id=?").run(id);
    const sent = [];
    const fake = async (msg) => {
      sent.push(msg);
    };
    await Promise.all([deliver(id, fake), deliver(id, fake)]);
    assert.equal(sent.length, 1);
    assert.ok(!sent[0].includes("require-amendment"));
    assert.equal(viewRun(id).notification.state, "submitted");
  } finally {
    process.env.AGENT_BRIDGE_NOTIFY = "off";
  }
});

test("stale lease and concurrent submit roll back job admission atomically", async () => {
  const context = contextHash();
  const id = createRun(await compilePlan(research), context);
  const old = claim(id, context);
  assert.equal(claim(id, context), null);
  getDb().prepare("UPDATE workflow_runs SET expires_ms=0 WHERE run_id=?").run(id);
  const current = claim(id, context);
  assert.throws(() => checkLease(old, getDb()), /lease/);
  await assert.rejects(
    submitJob({
      target: "codex_run",
      params: { cwd, prompt: "never run" },
      group_id: id,
      _bindWorkflowTx: (db) => checkLease(old, db),
    }),
    /lease/,
  );
  assert.equal(jobs(id).length, 0);
  release(old);
  checkLease(current, getDb());
  release(current);
  transition(id, "pause", context);
  await runScheduler(id);
  assert.equal(viewRun(id).status, "paused");
  transition(id, "cancel", context);
  await runScheduler(id);
  assert.equal(viewRun(id).status, "cancelled");
  assert.equal(jobs(id).length, 0);
});

test("CLI exits before independent DAG scheduler, fan-in and duplicate recovery", async () => {
  const plan = path.join(dir, "research.json");
  fs.writeFileSync(
    plan,
    JSON.stringify({
      ...research,
      nodes: [node("left"), node("right"), node("join", ["left", "right"], "expect-upstream")],
    }),
  );
  const started = JSON.parse(
    execFileSync(process.execPath, ["bin/agent-bridge.mjs", "workflow", "start", plan], { encoding: "utf8" }),
  );
  const id = started.runId;
  assert.equal(started.status, "running");
  await workflow({ action: "recover", run_id: id });
  for (let i = 0; i < 160 && viewRun(id).status === "running"; i++) await sleep(250);
  const r = viewRun(id);
  assert.equal(r.status, "succeeded", JSON.stringify(r));
  assert.equal(jobs(id).length, 3);
  const group = buildOverviewSnapshot({ group_id: id, workspace: cwd }).groups[0];
  assert.equal(group.workflow.nodes.length, 3);
  assert.equal(group.workflow.status, "succeeded");
  assert.equal(group.workflow.nodes[0].target, "codex_run");
  assert.ok(!JSON.stringify(group.workflow).includes("expect-upstream"));
  assert.ok(
    !buildOverviewSnapshot({ group_id: id, workspace: data }, { strictProjectIsolation: true }).groups.length,
  );
  const [a, b, c] = r.nodes.map((n) => jobs(id).find((j) => j.job_id === n.jobId));
  assert.ok(c.created_at >= a.finished_at && c.created_at >= b.finished_at);
});

test("real Git worktree and Job workers, failed check, single repair, repeat review, no apply", async () => {
  const id = createRun(await compilePlan(feature), contextHash());
  await runScheduler(id);
  const r = viewRun(id);
  assert.equal(r.status, "awaiting_delivery", JSON.stringify(r));
  const { report } = await workflow({ action: "status", run_id: id });
  assert.equal(report.verification, "passed");
  assert.equal(report.review, "pass");
  assert.equal(report.reworkAttempts, 1);
  assert.deepEqual(report.files, ["entry.txt"]);
  assert.equal(r.nodes[2].evidence.result, "failed");
  assert.equal(r.nodes[5].evidence.result, "passed");
  assert.notEqual(r.nodes[2].evidence.fingerprint, r.nodes[5].evidence.fingerprint);
  assert.equal(jobs(id).filter((j) => j.resume_of).length, 1);
  assert.equal(fs.readFileSync(path.join(cwd, "entry.txt"), "utf8"), "original");
  assert.equal(git("status", "--porcelain").length, 0);
  const plan = await compilePlan(feature);
  assert.equal((await workflow({ action: "status", run_id: id })).snapshotCurrent, true);
  const candidate = await snapshot(plan, r.nodes[3].jobId, r.nodes[5].evidence.fingerprint);
  fs.writeFileSync(path.join(candidate.cwd, "entry.txt"), "drift");
  assert.equal((await workflow({ action: "status", run_id: id })).snapshotCurrent, false);
  await assert.rejects(snapshot(plan, r.nodes[3].jobId, r.nodes[5].evidence.fingerprint), /changed/);
});

test("blocking review cannot trigger a repair without opt-in", async () => {
  const id = createRun(await compilePlan({ ...feature, autoRework: false }), contextHash());
  await runScheduler(id);
  const r = viewRun(id);
  assert.equal(r.status, "blocked", JSON.stringify(r));
  const result = await workflow({ action: "wait", run_id: id, wait_sec: 0 });
  assert.equal(result.report.nextAction, "inspect_failure");
  assert.equal(result.report.verification, "failed");
  assert.equal(r.nodes[2].evidence?.result, "failed", JSON.stringify(r));
  assert.equal(jobs(id).length, 2);
});

test("restart adopts an already submitted worker, pause preserves the next pending node", async () => {
  const context = contextHash();
  const id = createRun(await compilePlan(research), context);
  const owner = claim(id, context);
  const first = viewRun(id).nodes[0];
  const sub = await submitJob({
    group_id: id,
    target: "codex_run",
    params: { cwd, prompt: "sleep-node" },
    _bindWorkflowTx: (db, jobId) => {
      checkLease(owner, db);
      updateNode(db, owner, first, "running", null, jobId);
    },
  });
  transition(id, "pause", context);
  release(owner);
  await runScheduler(id);
  assert.equal(viewRun(id).nodes[1].status, "pending");
  transition(id, "resume", context);
  await Promise.all([runScheduler(id), runScheduler(id)]);
  const r = viewRun(id);
  assert.equal(r.status, "succeeded", JSON.stringify(r));
  assert.equal(r.nodes[0].jobId, sub.jobId);
  assert.equal(jobs(id).length, 2);
});

test("cancel drains a running worker and suppresses downstream dispatch", async () => {
  const plan = await compilePlan({ ...research, nodes: [node("sleep-node"), node("next", ["sleep-node"])] });
  const id = createRun(plan, contextHash());
  const running = runScheduler(id);
  for (let i = 0; i < 80 && !jobs(id)[0]?.child_pid; i++) await sleep(50);
  transition(id, "cancel", contextHash());
  await running;
  assert.equal(viewRun(id).status, "cancelled", JSON.stringify(viewRun(id)));
  assert.equal(jobs(id).length, 1);
  assert.equal(viewRun(id).nodes[1].status, "skipped");
});

test("permission-denied review blocks verification even when the adapter reports success", async () => {
  const id = createRun(await compilePlan(feature), contextHash());
  process.env.FIXTURE_DENIED = "1";
  try {
    await runScheduler(id);
  } finally {
    delete process.env.FIXTURE_DENIED;
  }
  const r = viewRun(id);
  assert.equal(r.status, "blocked", JSON.stringify(r));
  assert.match(r.reason, /Permission denied for read_file/);
  assert.equal(r.nodes[1].status, "failed");
  assert.equal(r.nodes[2].status, "skipped");
  assert.equal(jobs(id).length, 2);
});

test("a second negative verdict ends the workflow instead of opening another repair", async () => {
  const stub = process.env.AGENT_BRIDGE_CODEX_JS;
  const original = fs.readFileSync(stub, "utf8");
  fs.writeFileSync(stub, original.replace('repair?"good":"bad"', 'repair?"bad":"bad"'));
  try {
    const id = createRun(await compilePlan(feature), contextHash());
    await runScheduler(id);
    const result = viewRun(id);
    assert.equal(result.status, "blocked", JSON.stringify(result));
    assert.equal(result.nodes[5].evidence?.result, "failed");
    assert.equal(jobs(id).filter((j) => j.resume_of).length, 1);
  } finally {
    fs.writeFileSync(stub, original);
  }
});

test("v119 discovery, trusted test execution, empty suites and invalid project data", async () => {
  const sample = fs.mkdtempSync(path.join(dir, "checks-"));
  fs.writeFileSync(path.join(sample, "package.json"), JSON.stringify({ scripts: { test: "node --test" } }));
  const suggested = await workflow({ action: "discover", cwd: sample });
  assert.equal(suggested.executed, false);
  assert.ok(suggested.checks.some((x) => x.id === "node-test" && x.requiresTrustedProcess));
  const run = (checks) =>
    runChecks(
      checks,
      fs.realpathSync.native(sample),
      { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
      null,
      null,
      25,
    );
  assert.equal((await run(["node-test"])).result, "unknown");
  fs.writeFileSync(path.join(sample, "ok.test.mjs"), 'import test from "node:test"; test("ok",()=>{});');
  assert.equal((await run(["node-test", "json"])).result, "passed");
  fs.writeFileSync(path.join(sample, "broken.json"), "bad");
  assert.equal((await run(["json"])).result, "failed");
  fs.writeFileSync(path.join(sample, "README.md"), "[missing](missing.md)");
  assert.equal((await run(["markdown"])).result, "failed");
});

test("v119 acceptance, session rework, hold, explicit delivery, drift guards and rollback", async () => {
  const id = createRun(await compilePlan({ ...feature, autoRework: false }), contextHash());
  await runScheduler(id);
  const parent = await workflow({ action: "acceptance", run_id: id });
  assert.equal(parent.gate, "blocked", JSON.stringify(parent));
  assert.equal(parent.issues[0].severity, "P1");
  await assert.rejects(applyManagedWorktree({ job_id: parent.writer, dry_run: false }));
  const revise = {
    action: "rework",
    run_id: id,
    scope: ["entry.txt"],
    note: "请只修复内容",
    confirm: true,
    request_key: "v119-revision",
  };
  await assert.rejects(workflow({ ...revise, scope: ["../other"] }));
  const rev = await workflow(revise);
  assert.equal((await workflow(revise)).runId, rev.runId);
  const action = (name, extra = {}) => workflow({ action: name, run_id: rev.runId, ...extra });
  const ready = await action("wait", { wait_sec: 60 });
  assert.equal(ready.status, "awaiting_delivery", JSON.stringify(ready));
  const a = await action("acceptance");
  assert.equal(a.gate, "ready", JSON.stringify(a));
  assert.equal(a.snapshotCurrent, true);
  assert.equal(a.history[1].archived, true);
  const snapshot = buildOverviewSnapshot({ group_id: id, workspace: cwd });
  assert.equal(snapshot.groups[0].workflow.status, "awaiting_delivery");
  assert.equal(snapshot.groups[0].workflow.nodes[0].id, "revise");
  assert.ok(snapshot.workflowNotices.some((n) => n.runId === rev.runId && n.groupId === id));
  await assert.rejects(
    applyManagedWorktree({ job_id: a.writer, dry_run: false, strategy: "patch" }),
    /fresh delivery preview/,
  );
  await assert.rejects(action("hold", { preview_only: true }));
  const comparison = await action("compare");
  assert.match(comparison.before.diff, /\+bad/);
  assert.match(comparison.after.diff, /\+good/);
  assert.deepEqual(a.delta, ["entry.txt"]);
  assert.equal(a.checks, "passed");
  const monitor = listMonitorWorktrees({ group_id: id });
  assert.equal(monitor.items[0].acceptance.runId, rev.runId);
  assert.equal(monitor.items[0].verification.status, "passed");
  assert.equal(a.files[0].added, 1);
  assert.equal(a.files[0].deleted, 1);
  assert.equal(jobs(id).filter((x) => x.resume_of === parent.writer).length, 1);
  await action("hold");
  const held = await action("status");
  assert.equal(held.currentStatus, "held");
  assert.equal(held.report.nextAction, "release_or_rework");
  const notices = buildOverviewSnapshot({ group_id: id, workspace: cwd });
  assert.equal(notices.groups[0].workflow.status, "held");
  assert.match(notices.workflowNotices.find((n) => n.runId === rev.runId).headline, /暂存/);
  const notifications = [];
  process.env.AGENT_BRIDGE_NOTIFY = "all";
  try {
    enqueueNotification(getDb(), { notify: "all" }, ready.report);
    getDb().prepare("UPDATE workflow_push SET state='queued' WHERE run_id=?").run(rev.runId);
    await deliver(rev.runId, async (message) => notifications.push(message));
    assert.equal(notifications.length, 1);
    assert.match(notifications[0], /暂存/);
  } finally {
    process.env.AGENT_BRIDGE_NOTIFY = "off";
  }
  const old = await workflow({ action: "status", run_id: id });
  assert.equal(old.currentStatus, "revised");
  assert.equal(old.report.nextRunId, rev.runId);
  await assert.rejects(action("deliver"));
  await action("release");
  await assert.rejects(action("deliver", { confirm: true }));
  const deliverCli = (...args) =>
    JSON.parse(
      execFileSync(process.execPath, ["bin/agent-bridge.mjs", "workflow", "deliver", rev.runId, ...args], {
        encoding: "utf8",
        windowsHide: true,
      }),
    );
  const stale = await action("deliver");
  const target = path.join(cwd, "entry.txt");
  fs.writeFileSync(target, "unrelated");
  const drifted = await action("status");
  assert.equal(drifted.acceptance.gate, "blocked");
  assert.equal(drifted.report.nextAction, "repeat_review_and_verification");
  await assert.rejects(action("deliver", { confirm: true, review_id: stale.reviewId }));
  fs.writeFileSync(target, "original");
  await assert.rejects(action("deliver", { confirm: true, review_id: stale.reviewId }), /Repeat workflow deliver/);
  const superseded = await action("deliver");
  const preview = deliverCli();
  assert.equal(preview.canApplyCleanly, true);
  assert.equal(preview.verification.status, "passed");
  const saved = getDb().prepare("SELECT * FROM workflow_previews WHERE run_id=?").get(rev.runId);
  assert.ok(!JSON.stringify(saved).includes(preview.reviewId));
  await assert.rejects(
    action("deliver", { confirm: true, review_id: superseded.reviewId }),
    /Repeat workflow deliver/,
  );
  // Two independent CLI processes exercise the real preflight/confirmation boundary.
  const result = deliverCli("--confirm", "--review-id", preview.reviewId);
  assert.equal(result.applied, true);
  const appliedOverview = buildOverviewSnapshot({ group_id: id, workspace: cwd }).groups[0].workflow;
  const appliedStatus = await action("status");
  const file = path.join(cwd, "entry.txt");
  assert.equal(fs.readFileSync(file, "utf8"), "good");
  await assert.rejects(action("deliver", { confirm: true, review_id: preview.reviewId }));
  const rollback = await action("rollback");
  fs.writeFileSync(file, "user changes");
  const undo = () => action("rollback", { confirm: true, review_id: rollback.reviewId });
  await assert.rejects(undo());
  assert.equal(fs.readFileSync(file, "utf8"), "user changes");
  fs.writeFileSync(file, "good");
  await assert.rejects(undo(), /preview/);
  const fresh = await action("rollback");
  assert.equal((await action("rollback", { confirm: true, review_id: fresh.reviewId })).state, "rolled_back");
  const rolled = await action("status");
  assert.equal(appliedOverview.status, "applied");
  assert.equal(appliedStatus.currentStatus, "applied");
  assert.equal(rolled.currentStatus, "rolled_back");
  const retained = listMonitorWorktrees({ group_id: id });
  assert.equal(retained.counts.total, 1);
  assert.equal(retained.counts.rolledBack, 1);
  assert.equal(retained.counts.reviewPending, 0);
  assert.equal(retained.items[0].status, "preserved");
  assert.equal(listMonitorWorktrees({ group_id: id, status: "review_pending" }).items.length, 0);
  assert.equal(buildOverviewSnapshot({ group_id: id }).deliverySummary.reviewPending, 0);
  assert.equal(buildProjectRecoverySnapshot({ group_id: id }).counts.pendingDeliveries, 0);
  assert.equal(buildOverviewSnapshot({ group_id: id, workspace: cwd }).groups[0].workflow.status, "rolled_back");
  assert.equal(
    (await workflow({ action: "list" })).workflows.find((w) => w.runId === rev.runId).currentStatus,
    "rolled_back",
  );
  assert.match(rolled.report.headline, /已回滚/);
  assert.equal(
    JSON.parse(
      getDb().prepare("SELECT report_json FROM workflow_receipts WHERE run_id=?").get(rev.runId).report_json,
    ).status,
    "awaiting_delivery",
  );
  assert.equal(appliedStatus.report.nextAction, "none");
  assert.equal(rolled.report.nextAction, "none");
  assert.equal(fs.readFileSync(file, "utf8"), "original");
  assert.equal(git("status", "--porcelain").length, 0);
  await assert.rejects(undo());
});

test("v119 exact subset must be re-reviewed, original archived, cross-scope writes blocked", async () => {
  const id = createRun(await compilePlan({ ...feature, task: "fixture-extra", autoRework: false }), contextHash());
  await runScheduler(id);
  const parent = await workflow({ action: "acceptance", run_id: id });
  assert.equal(parent.fileCount, 2, JSON.stringify(parent));
  const child = await workflow({
    action: "rework",
    run_id: id,
    confirm: true,
    note: "fixture-drop",
    keep: ["entry.txt"],
  });
  const blocked = await workflow({ action: "wait", run_id: child.runId, wait_sec: 50 });
  assert.equal(blocked.status, "blocked");
  assert.match(blocked.reason, /Selected files differ/);
  const rejected = await workflow({ action: "acceptance", run_id: child.runId });
  assert.equal(rejected.gate, "blocked");
  assert.ok(rejected.writer);
  await assert.rejects(workflow({ action: "deliver", run_id: child.runId }));
  assert.equal(git("status", "--porcelain").length, 0);
});

test("v119 human approval, untracked files, rollback preview key and clean round-trip", async () => {
  process.env.AGENT_BRIDGE_APPLY_APPROVAL = "require_human";
  try {
    const id = createRun(
      await compilePlan({ ...feature, task: "fixture-ready fixture-extra", autoRework: false }),
      contextHash(),
    );
    await runScheduler(id);
    const act = (action, extra = {}, runtime = {}) => workflow({ action, run_id: id, ...extra }, runtime);
    const card = await act("acceptance");
    assert.equal(card.gate, "ready", JSON.stringify(card));
    const preview = await act("deliver");
    assert.equal(preview.requiresHumanApproval, true);
    await assert.rejects(act("deliver", { review_id: preview.reviewId, confirm: true }), /human operator/);
    const token = await approveManagedWorktree({ job_id: card.writer, strategy: "patch" });
    const valid = await act("deliver");
    await act("deliver", { review_id: valid.reviewId, confirm: true, approval_token: token.approval_token });
    assert.equal(fs.readFileSync(path.join(cwd, "other.txt"), "utf8"), "extra content");
    const undo = await act("rollback");
    const args = { review_id: undo.reviewId, confirm: true };
    await assert.rejects(act("rollback", args), /Human rollback/);
    await assert.rejects(act("rollback", { ...args, review_id: "invalid" }, { operator: true }), /preview/);
    await act("rollback", args, { operator: true });
    assert.equal(fs.existsSync(path.join(cwd, "other.txt")), false);
    assert.equal(git("status", "--porcelain").length, 0);
  } finally {
    delete process.env.AGENT_BRIDGE_APPLY_APPROVAL;
  }
});

test("v119 selects only requested content and runs fresh checks", async () => {
  const id = createRun(
    await compilePlan({ ...feature, task: "fixture-extra fixture-ready", autoRework: false }),
    contextHash(),
  );
  await runScheduler(id);
  const child = await workflow({
    action: "rework",
    run_id: id,
    confirm: true,
    note: "fixture-drop",
    keep: ["entry.txt"],
  });
  const done = await workflow({ action: "wait", run_id: child.runId, wait_sec: 60 });
  assert.equal(done.status, "awaiting_delivery", JSON.stringify(done));
  const card = await workflow({ action: "acceptance", run_id: child.runId });
  assert.equal(card.gate, "ready");
  assert.deepEqual(
    card.files.map((f) => f.path),
    ["entry.txt"],
  );
  assert.deepEqual(card.delta, ["other.txt"]);
  assert.equal(card.checks, "passed");
});

test("verification profile drift blocks execution before a write", async () => {
  const plan = await compilePlan(feature);
  const id = createRun(plan, contextHash());
  fs.appendFileSync(script, "\n// changed");
  assert.throws(() => verificationProfile(plan), /changed/);
  await runScheduler(id);
  assert.equal(viewRun(id).status, "blocked");
  assert.equal(jobs(id).length, 0);
});

test("read-only policy rejects write submissions before registering jobs", async () => {
  const before = getDb().prepare("SELECT count(*) AS n FROM jobs").get().n;
  const policy = process.env.AGENT_BRIDGE_MAX_SANDBOX;
  process.env.AGENT_BRIDGE_MAX_SANDBOX = "read-only";
  try {
    await assert.rejects(
      submitJob({
        target: "codex_run",
        params: { cwd, sandbox: "workspace-write", prompt: "fixture", worktree: true },
      }),
      /exceeds AGENT_BRIDGE_MAX_SANDBOX/,
    );
    assert.equal(getDb().prepare("SELECT count(*) AS n FROM jobs").get().n, before);
  } finally {
    if (policy === undefined) delete process.env.AGENT_BRIDGE_MAX_SANDBOX;
    else process.env.AGENT_BRIDGE_MAX_SANDBOX = policy;
  }
});

test("audit: repeated CLI continuation cannot resume another paused workflow", async (t) => {
  const caller = process.env.BRIDGE_CALLER;
  t.after(() => {
    process.env.BRIDGE_CALLER = caller;
  });
  process.env.BRIDGE_CALLER = "workflow-continuation-test";
  const plan = await compilePlan({ ...research, nodes: [node("first")] });
  const paused = () => {
    const id = createRun(plan, contextHash());
    transition(id, "pause", contextHash());
    return id;
  };
  const cont = (...extra) =>
    JSON.parse(
      execFileSync(
        process.execPath,
        [
          "bin/agent-bridge.mjs",
          "workflow",
          "auto",
          "继续上次的工作流",
          "--cwd",
          cwd,
          "--request-key",
          "resume-once",
          "--async",
          ...extra,
        ],
        { encoding: "utf8" },
      ),
    );
  const first = paused();
  assert.equal(cont("--dry-run").runId, undefined);
  assert.equal(cont().runId, first);
  assert.equal((await workflow({ action: "wait", run_id: first, wait_sec: 45 })).status, "succeeded");
  const second = paused();
  const again = cont();
  await assert.rejects(
    workflow({ action: "auto", cwd, goal: "继续昨天的任务", request_key: "resume-once" }),
    /IDEMPOTENCY_CONFLICT/,
  );
  const state = viewRun(second).status;
  if (state !== "paused") await workflow({ action: "wait", run_id: second, wait_sec: 45 });
  else {
    transition(second, "cancel", contextHash());
    await runScheduler(second);
  }
  assert.equal(again.runId, first);
  assert.equal(again.replayed, true);
  assert.deepEqual(
    again.decision.matches.map((m) => m.runId),
    [first],
  );
  assert.equal(jobs(second).length, 0);
});

test("audit: nonempty results with denied tools cannot become a complete analysis", async () => {
  process.env.FIXTURE_DENIED_TEXT = "1";
  try {
    const start = await workflow({
      action: "auto",
      goal: "parallel code review",
      cwd,
      briefs: [
        { role: "code", task: "read code" },
        { role: "review", task: "review evidence" },
      ],
      retries: 0,
    });
    const done = await workflow({ action: "wait", run_id: start.runId, wait_sec: 50 });
    assert.equal(done.status, "blocked");
    assert.equal(done.report.partial, true);
    assert.equal(done.report.nextAction, "inspect_permissions");
    assert.match(done.reason, /permission_denied/);
    assert.ok(done.report.results.some((n) => n.node === "code-1"));
    assert.ok(!done.report.results.some((n) => n.node === "review-2"));
  } finally {
    delete process.env.FIXTURE_DENIED_TEXT;
  }
});

test("audit: rejected edits outside scope cannot silently survive another scoped revision", async () => {
  const id = createRun(await compilePlan({ ...feature, autoRework: false }), contextHash());
  await runScheduler(id);
  const revise = async (run_id, note) => {
    const r = await workflow({ action: "rework", run_id, note, scope: ["entry.txt"], confirm: true });
    return workflow({ action: "wait", run_id: r.runId, wait_sec: 50 });
  };
  const bad = await revise(id, "fixture-overreach");
  assert.match(bad.reason, /outside the approved scope/);
  const next = await revise(bad.runId, "Keep fixing the main entry");
  assert.equal(next.status, "blocked");
  assert.equal(next.acceptance.corrections, 1);
  assert.match(next.reason, /outside the approved scope/);
  await assert.rejects(workflow({ action: "deliver", run_id: next.runId }));
  const restored = await revise(next.runId, "fixture-drop");
  assert.equal(restored.status, "awaiting_delivery", JSON.stringify(restored));
  assert.equal(restored.acceptance.gate, "ready");
  assert.deepEqual(restored.report.files, ["entry.txt"]);
  assert.equal(git("status", "--porcelain").length, 0);
});

test("audit: single-use CLI previews survive process boundaries but never timeouts, races or observed drift", async () => {
  const id = createRun(
    await compilePlan({ ...feature, task: "fixture-ready fixture-extra", autoRework: false }),
    contextHash(),
  );
  await runScheduler(id);
  const step = (action, extra = {}) => workflow({ action, run_id: id, ...extra });
  const confirm = (review) => ({ confirm: true, review_id: review.reviewId });
  const db = getDb();
  const target = path.join(cwd, "entry.txt");
  const other = path.join(cwd, "other.txt");
  const pair = async (action, preview) => {
    const launch = () =>
      new Promise((resolve, reject) => {
        const proc = spawn(
          process.execPath,
          ["bin/agent-bridge.mjs", "workflow", action, id, "--review-id", preview.reviewId, "--confirm"],
          { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] },
        );
        let stdout = "",
          stderr = "";
        proc.stdout.on("data", (b) => (stdout += b));
        proc.stderr.on("data", (b) => (stderr += b));
        proc.once("error", reject);
        proc.once("close", (code) => resolve({ code, stdout, stderr }));
      });
    const runs = await Promise.all([launch(), launch()]);
    assert.equal(runs.filter((r) => r.code === 0).length, 1, JSON.stringify(runs));
    const rejected = runs.find((r) => r.code !== 0);
    assert.match(
      rejected.stderr,
      /expired|used delivery preview|busy|already|applied|rollback preview|Delivery record changed/i,
    );
    return JSON.parse(runs.find((r) => r.code === 0).stdout);
  };
  const gone = await step("deliver");
  db.prepare("UPDATE workflow_previews SET expires_ms=0 WHERE run_id=?").run(id);
  await assert.rejects(step("deliver", confirm(gone)), /Expired/);
  const paused = await step("deliver");
  await step("hold");
  await step("release");
  await assert.rejects(step("deliver", confirm(paused)), /Repeat workflow deliver/);
  const now = await step("deliver");
  await assert.rejects(step("deliver", { confirm: true, review_id: "wrong" }));
  assert.equal((await pair("deliver", now)).applied, true);
  assert.equal(fs.readFileSync(target, "utf8"), "good");
  assert.equal(fs.readFileSync(other, "utf8"), "extra content");
  assert.equal(db.prepare("SELECT count(*) n FROM workflow_previews WHERE run_id=?").get(id).n, 0);
  const timed = await step("rollback");
  db.prepare("UPDATE workflow_acceptance SET expires_ms=0 WHERE run_id=?").run(id);
  await assert.rejects(step("rollback", confirm(timed)), /preview/);
  const stale = await step("rollback");
  git("add", "entry.txt");
  await assert.rejects(step("rollback", confirm(stale)), /index changed/);
  assert.equal(fs.readFileSync(target, "utf8"), "good");
  git("restore", "--staged", "entry.txt");
  await assert.rejects(step("rollback", confirm(stale)), /preview/);
  const undo = await step("rollback");
  assert.equal((await pair("rollback", undo)).state, "rolled_back");
  await assert.rejects(step("rollback", confirm(undo)));
  assert.equal(fs.readFileSync(target, "utf8"), "original");
  assert.equal(fs.existsSync(other), false);
  assert.equal(git("status", "--porcelain").length, 0);
  for (const kind of ["applied", "rolled_back"])
    assert.equal(
      db.prepare("SELECT count(*) n FROM workflow_events WHERE run_id=? AND kind=?").get(id, kind).n,
      1,
    );
});

// Inject exits only in fixture children, with a fresh database and Git project.
// No production fault switches or termination of other processes.
const hookPath = path.join(dir, "fault-hook.mjs");
fs.writeFileSync(
  hookPath,
  String.raw`import {registerHooks} from "node:module";
const points={
 "pre-apply":["lib/worktrees.mjs","    const result = await deliverSnapshot(source, snap, method, root, before, dry_run, null, recheck);"],
 "post-apply":["lib/worktrees.mjs","    issueProof(row, token, snap, result.targetHeadAfter, method,"],
 "post-rollback":["lib/workflow/acceptance.mjs","    finishRollback(id, row, token);"],
 "before-launch":["lib/workflow/acceptance.mjs","  if (created === child) await launch(child);"],
 "after-submit":["lib/workflow/scheduler.mjs","    else await dispatch(owner, def, node, nodes);","after"]
};
const point=points[process.env.BRIDGE_FIXTURE_POINT];
if(point)registerHooks({load(url,context,next){
 const result=next(url,context);
 if(!url.endsWith(point[0]))return result;
 const original=String(result.source);
 if(!original.includes(point[1]))throw Error("fault site missing");
 const exit=process.env.BRIDGE_FIXTURE_POINT==="pre-apply" ? "await recheck();process.exit(73);" : "process.exit(73);";
 return {...result,source:original.replace(point[1],point[2]?point[1]+"\n"+exit:exit+"\n"+point[1])};
}});
`,
);
function interrupt(point, ...args) {
  const result = spawnSync(process.execPath, ["--import", pathToFileURL(hookPath).href, ...args], {
    encoding: "utf8",
    windowsHide: true,
    env: { ...process.env, BRIDGE_FIXTURE_POINT: point },
    timeout: 55000,
  });
  assert.equal(result.status, 73, point + " " + result.stderr?.slice(-600));
}
const action = (id, action, extra = {}) => workflow({ run_id: id, action, ...extra });
const cli = (id, op, ...args) => ["bin/agent-bridge.mjs", "workflow", op, id, ...args];
const age = (id) => {
  const db = getDb();
  db.prepare(
    "UPDATE worktrees SET operation_started_at='2001-01-01' WHERE current_job_id=(SELECT writer FROM workflow_acceptance WHERE run_id=?)",
  ).run(id);
  db.prepare("UPDATE repo_delivery_locks SET started_at='2001-01-01'").run();
};
test("fixture: crash after commit of revision before scheduler launch", async () => {
  const id = createRun(await compilePlan({ ...feature, autoRework: false }), contextHash());
  await runScheduler(id);
  const req = {
    action: "rework",
    run_id: id,
    confirm: true,
    scope: ["entry.txt"],
    note: "fixture-overreach",
    request_key: "revision-once",
  };
  interrupt(
    "before-launch",
    ...cli(
      id,
      "rework",
      "--confirm",
      "--scope",
      "entry.txt",
      "--note",
      req.note,
      "--request-key",
      req.request_key,
    ),
  );
  const replay = await workflow(req);
  assert.equal(replay.replayed, true);
  assert.equal(jobs(id).length, 2);
  const child = replay.runId;
  const s = await action(child, "status");
  assert.match(s.reason, /workflow recover/);
  await action(child, "recover");
  const result = await action(child, "wait", { wait_sec: 60 });
  assert.equal(result.status, "blocked");
  assert.equal(result.acceptance.corrections, 1);
  assert.equal(jobs(id).length, 3);
  assert.equal(git("status", "--porcelain").length, 0);
});
test("fixture: crash in scheduler with a bound job, repeat recovery, then notification interruption", async () => {
  const id = createRun(await compilePlan(research), contextHash());
  interrupt("after-submit", "lib/workflow/scheduler.mjs", id);
  assert.equal(jobs(id).length, 1);
  getDb().prepare("UPDATE workflow_runs SET expires_ms=0,updated_ms=0 WHERE run_id=?").run(id);
  assert.equal((await action(id, "wait", { wait_sec: 0 })).attention, "lease_expired");
  await Promise.all([action(id, "recover"), action(id, "recover")]);
  const result = await action(id, "wait", { wait_sec: 55 });
  assert.equal(result.status, "succeeded");
  assert.equal(jobs(id).length, 2);
  process.env.AGENT_BRIDGE_NOTIFY = "all";
  try {
    enqueueNotification(getDb(), { notify: "all" }, result.report);
    getDb().prepare("UPDATE workflow_push SET state='queued' WHERE run_id=?").run(id);
    const marker = path.join(data, "sink");
    interrupt(
      "after-sink",
      "--input-type=module",
      "-e",
      'import {deliver} from "./lib/workflow/notify.mjs";import fs from "node:fs"; await deliver("' +
        id +
        '",async()=>{fs.appendFileSync(' +
        JSON.stringify(marker) +
        ',"1");process.exit(73)})',
    );
    getDb().prepare("UPDATE workflow_push SET due_ms=0 WHERE run_id=?").run(id);
    await deliver(id, async () => fs.appendFileSync(marker, "2"));
    assert.equal((await workflow({ action: "inbox", cwd })).unread.filter((n) => n.runId === id).length, 1);
    assert.equal(fs.readFileSync(marker, "utf8"), "1");
    assert.equal(viewRun(id).notification.reason, "unconfirmed_delivery");
  } finally {
    process.env.AGENT_BRIDGE_NOTIFY = "off";
  }
});
test("fixture: crash after delivery before receipt", async () => {
  const id = createRun(
    await compilePlan({ ...feature, task: "fixture-ready fixture-extra", autoRework: false }),
    contextHash(),
  );
  await runScheduler(id);
  const pre = await action(id, "deliver");
  interrupt("pre-apply", ...cli(id, "deliver", "--confirm", "--review-id", pre.reviewId));
  assert.equal(git("status", "--porcelain").length, 0);
  await assert.rejects(action(id, "recover"), /busy/);
  age(id);
  assert.equal((await action(id, "recover")).currentStatus, "awaiting_delivery");
  const fresh = await action(id, "deliver");
  interrupt("post-apply", ...cli(id, "deliver", "--confirm", "--review-id", fresh.reviewId));
  assert.equal(fs.readFileSync(path.join(cwd, "entry.txt"), "utf8"), "good");
  assert.equal(fs.readFileSync(path.join(cwd, "other.txt"), "utf8"), "extra content");
  await assert.rejects(action(id, "deliver", { confirm: true, review_id: pre.reviewId }));
  const status = await action(id, "status");
  age(id);
  await assert.rejects(
    resumeJobSession(status.acceptance.writer, { prompt: "must not run", async: true }),
    /workflow recover/,
  );
  const other = path.join(cwd, "other.txt");
  fs.unlinkSync(other);
  await assert.rejects(action(id, "recover"), /目标内容/);
  assert.equal(fs.existsSync(other), false);
  fs.writeFileSync(other, "user-edit");
  await assert.rejects(action(id, "recover"), /目标内容/);
  assert.equal(fs.readFileSync(other, "utf8"), "user-edit");
  fs.writeFileSync(other, "extra content");
  const recovery = await action(id, "recover");
  assert.equal(recovery.currentStatus, "applied");
  assert.equal(status.report.nextAction, "recover_delivery");
  assert.equal(status.acceptance.gate, "blocked");
  const undo = await action(id, "rollback");
  interrupt("post-rollback", ...cli(id, "rollback", "--confirm", "--review-id", undo.reviewId));
  assert.equal(git("status", "--porcelain").length, 0);
  assert.equal((await action(id, "status")).currentStatus, "rolling_back");
  age(id);
  assert.equal((await action(id, "recover")).currentStatus, "rolled_back");
  assert.equal(jobs(id).length, 2);
  for (const kind of ["applied", "rolled_back"]) {
    assert.equal(
      getDb().prepare("SELECT count(*) n FROM workflow_events WHERE run_id=? AND kind=?").get(id, kind).n,
      1,
    );
  }
});
