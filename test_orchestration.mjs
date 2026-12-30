import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { loadBridgeConfig } from "./core/config.mjs";
import { workflow } from "./lib/workflow/index.mjs";
import { codexLimits, quotaSnapshot } from "./core/quota.mjs";
import { loadPluginAdapter, getDefaultRegistry, resetDefaultRegistry } from "./adapters/index.mjs";
import { eligibleTarget } from "./lib/workflow/targets.mjs";
import { submitJob, waitForJob, getJobResult } from "./lib/jobs.mjs";
import { runInReadOnlyFsContext } from "./lib/paths.mjs";
import { closeAllDbs } from "./lib/db.mjs";

const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-policy-"));
for (const key of Object.keys(process.env)) if (key.startsWith("AGENT_BRIDGE_")) delete process.env[key];
process.env.AGENT_BRIDGE_DATA_DIR = cwd;
process.env.BRIDGE_CALLER = "test";
process.env.AGENT_BRIDGE_NOTIFY = "off";
const config = path.join(cwd, "bridge.config.json");
const set = obj => { resetDefaultRegistry(); fs.writeFileSync(config, JSON.stringify(obj)); };
const goal = "检查日志";
const decide = async options => (await workflow({ action: "decide", cwd, goal, ...options })).decision;
test.after(() => { closeAllDbs(); fs.rmSync(cwd, { recursive: true, force: true }); });

test("manual covers auto, direct start and legacy plans, regardless of goal keywords", async () => {
  set({ orchestration: { dispatchMode: "manual" } });
  assert.equal((await decide({ goal: "并行审查多个模块" })).route, "local");
  assert.equal((await workflow({ action: "auto", cwd, goal, write: true })).decision.route, "local");
  await assert.rejects(workflow({ action: "start", cwd, goal }), /user_requested/);
  await assert.rejects(workflow({ action: "start", plan: {} }), /user_requested/);
  await assert.rejects(decide({ user_requested: "true" }), /boolean/);
  assert.equal((await decide({ user_requested: true })).route, "research");
  assert.equal((await decide({ user_requested: true, delegate: false })).route, "local");
  const cli = execFileSync(process.execPath, ["bin/agent-bridge.mjs", "workflow", "decide", goal,
    "--cwd", cwd, "--user-requested", "--json"], { encoding: "utf8" });
  assert.equal(JSON.parse(cli).decision.dispatchMode, "manual");
});

test("eagerness does not grant writes, bypass budget or change explicit depth", async () => {
  set({});
  assert.equal((await decide()).route, "local");
  const rev = loadBridgeConfig()._meta.configRevision;
  set({ orchestration: { dispatchMode: "eager", defaultDepth: "deep" } });
  assert.notEqual(loadBridgeConfig()._meta.configRevision, rev);
  assert.equal((await decide()).analysts, 3);
  assert.equal((await decide({ goal: "你好" })).route, "local");
  assert.equal((await decide({ mode: "quick" })).analysts, 1);
  assert.equal((await decide({ goal: "解释日志" })).route, "local");
  assert.equal((await decide({ goal: "只读检查", write: true })).route, "local");
  assert.equal((await decide({ goal: "不要委派，检查代码" })).route, "local");
  set({ orchestration: { dispatchMode: "eager", defaultDepth: "deep" }, policy: { maxGroupJobs: 1 } });
  assert.equal((await decide()).route, "local");
  for (const orchestration of [{ dispatchMode: "always" }, { defaultDepth: "fast" }, { workflowTargets: ["*"] }, { typo: true }]) {
    set({ orchestration });
    assert.equal(loadBridgeConfig()._meta.corruptConfig, true);
    assert.equal((await decide({ goal: "全面审查代码", write: true })).route, "local");
  }
});

test("Codex windows are advisory and exclude unrelated buckets and expired values", () => {
  const primary = { usedPercent: 100, windowDurationMins: 300, resetsAt: 3000 };
  const result = { rateLimitsByLimitId: { codex: { primary } } };
  assert.equal(codexLimits(result, 1000).status, "exhausted");
  assert.equal(codexLimits(result, 3000000).status, "unknown");
  assert.equal(codexLimits({ rateLimits: { limitId: "other", primary } }, 1000).status, "unknown");
  assert.equal(codexLimits({ rateLimits: { primary: { ...primary, usedPercent: null } } }, 1000).status, "unknown");
});

test("no ambient probe, explicit refresh shares sanitized cache and disabled adapters never query", async () => {
  set({});
  const cfg = loadBridgeConfig();
  const script = path.join(cwd, "fake-server.mjs");
  const trace = path.join(cwd, "trace");
  fs.writeFileSync(script, `import fs from "node:fs";
    import { createInterface } from "node:readline";
    for await (const line of createInterface({ input: process.stdin })) {
      const {id,method} = JSON.parse(line);
      fs.appendFileSync(${JSON.stringify(trace)}, method + "\\n");
      if (id === 1) console.log(JSON.stringify({id,result:{}}));
      if (id === 2) console.log(JSON.stringify({id,result:{secret:"private-value",
        rateLimits:{ primary: { usedPercent: 37, windowDurationMins: 300 } }}}));
    }`);
  const adapter = { id: "codex", enabled: true, probe: { ok: true, executable: process.execPath, script } };
  const query = async refresh => (await quotaSnapshot([adapter], cfg, refresh)).codex;
  assert.equal((await query()).reason, "not_refreshed");
  assert.equal((await runInReadOnlyFsContext(() => query(true))).reason, "not_refreshed");
  adapter.enabled = false;
  assert.equal((await query(true)).reason, "disabled");
  assert.equal(fs.existsSync(trace), false);
  adapter.enabled = true;
  const [q] = await Promise.all([query(true), query(true)]);
  assert.equal(q.windows[0].remainingPercent, 63);
  assert.deepEqual(fs.readFileSync(trace, "utf8").trim().split("\n"), ["initialize", "initialized", "account/rateLimits/read"]);
  const file = path.join(cwd, fs.readdirSync(cwd).find(f => f.startsWith("quota-")));
  assert.doesNotMatch(fs.readFileSync(file, "utf8"), /private-value/);
  assert.equal((await query()).cached, true);
  const cached = JSON.parse(fs.readFileSync(file));
  fs.writeFileSync(file, JSON.stringify({ ...cached, at: Date.now() - 310000 }));
  assert.equal((await query()).reason, "stale");
  fs.writeFileSync(script, "process.exit(1)");
  assert.equal((await query(true)).status, "unknown");
  assert.equal((await quotaSnapshot([{ id: "other", enabled: true }], cfg, true)).other.reason, "unsupported");
});

test("headless runner needs integrity, read-only opt-in and an eligible schema, including detached jobs", async () => {
  const entry = path.join(cwd, "demo.headless.json");
  const script = path.join(cwd, "reader.mjs");
  fs.writeFileSync(script, `let text = ""; for await (const chunk of process.stdin) text += chunk;
    if (process.env.TEST_BRIDGE_PRIVATE) process.exit(42);
    console.log(JSON.stringify({ type: "text", part: { text } }));`);
  const spec = { executable: process.execPath, args: [script], isolation: "external-read-only", parser: "opencode" };
  fs.writeFileSync(entry, JSON.stringify(spec));
  const manifest = { id: "sample", entry, integrity: crypto.createHash("sha256").update(fs.readFileSync(entry)).digest("hex") };
  await assert.rejects(loadPluginAdapter(entry), /integrity/);
  await assert.rejects(loadPluginAdapter({ ...manifest, integrity: "bad" }), /mismatch/);
  const cfg = { pluginAdapters: [manifest], adapters: Object.fromEntries(["codex","dsh","antigravity","claude-code"].map(id => [id,{enabled:false}])) };
  set(cfg);
  const name = "sample_run";
  const plan = { kind: "research", cwd, nodes: [{ id: "proof", target: name, task: goal }] };
  await assert.rejects(workflow({ action: "preview", plan }), /disabled/);
  set({ ...cfg, orchestration: { workflowTargets: [name], dispatchMode: "manual" },
    presets: { "workflow-research": { target: name } } });
  const registry = await getDefaultRegistry();
  assert.equal(eligibleTarget(name, registry, loadBridgeConfig()), true);
  assert.equal(eligibleTarget(name, registry, loadBridgeConfig(), true), false);
  assert.equal((await workflow({ action: "preview", cwd, goal, mode: "quick" })).preview.nodes[0].target, name);
  assert.equal((await workflow({ action: "preview", plan })).preview.nodes[0].target, name);
  const params = { cwd, prompt: "--unsafe ; $env:HOME", sandbox: "read-only" };
  await assert.rejects(registry.dispatchTool(name, { ...params, sandbox: "workspace-write" }), /read-only/);
  process.env.TEST_BRIDGE_PRIVATE = "must-not-be-inherited";
  const run = await workflow({ action: "auto", user_requested: true, cwd, goal, mode: "quick",
    request_key: "headless-test", notify: "off", retries: 0 });
  assert.equal(run.preview.nodes[0].reason, "role preset");
  const done = await workflow({ action: "wait", run_id: run.runId, wait_sec: 20 });
  assert.equal(done.status, "succeeded");
  assert.match(done.report.results[0].text, /检查日志/);
  const { jobId } = await submitJob({ target: name, group_id: "reader", params });
  assert.equal((await waitForJob(jobId, { waitMs: 12000 })).jobView.status, "succeeded");
  assert.equal((await getJobResult(jobId)).content, params.prompt);
  delete process.env.TEST_BRIDGE_PRIVATE;
  const aborted = new AbortController();
  aborted.abort();
  assert.equal((await registry.dispatchTool(name, params, { signal: aborted.signal })).cancelled, true);
  assert.equal((await registry.dispatchTool(name, params, { deadlineMs: Date.now() - 10 })).timedOut, true);
  fs.writeFileSync(script, 'console.log("broken json")');
  assert.equal((await registry.dispatchTool(name, params)).ok, false);
  fs.writeFileSync(entry, JSON.stringify({ ...spec, args: ["--auto"] }));
  await assert.rejects(loadPluginAdapter({ ...manifest, integrity: crypto.createHash("sha256").update(fs.readFileSync(entry)).digest("hex") }), /Invalid headless/);
});
