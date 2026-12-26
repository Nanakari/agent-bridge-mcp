import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  createInitialState,
  lruSet,
  monitorReducer,
  MonitorStore,
} from "../src/state/store.ts";
import { QueryScheduler } from "../src/state/scheduler.ts";
import {
  computeAgentLayout,
  findEventIndexForBoardItem,
  findEventIndexForJob,
  ReplayIndex,
} from "../src/graph/replayEngine.ts";
import { nextFontScale, nextThemePreference, resolveEffectiveTheme } from "../src/visual/theme.ts";
import { fmtDuration, fmtTokens, toSafeFileUri } from "../src/contracts/monitor.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const uiDir = path.resolve(__dirname, "..");

function makeJob(overrides = {}) {
  return {
    jobId: "job-20261226-aaaaaaaa1111",
    groupId: "grp-a",
    deadlineMs: null,
    rootJobId: "job-20261226-aaaaaaaa1111",
    parentJobId: null,
    resumeOf: null,
    attempt: 1,
    revision: 1,
    cancelEpoch: 0,
    target: "codex_run",
    status: "running",
    origin: "async",
    caller: "antigravity",
    createdAt: "2026-12-26T10:00:00.000Z",
    startedAt: "2026-12-26T10:00:01.000Z",
    finishedAt: null,
    updatedAt: "2026-12-26T10:00:05.000Z",
    lastHeartbeatAt: "2026-12-26T10:00:05.000Z",
    elapsedMs: 4000,
    sessionId: "sid-1",
    resumable: true,
    resumeTarget: "codex_run",
    hasWorktree: false,
    resultState: "none",
    totalChars: 0,
    eventCount: 0,
    lastEventAt: null,
    boardItemId: null,
    boardLinkedItemId: null,
    error: null,
    ...overrides,
  };
}

function makeSnapshot(jobs, overrides = {}) {
  return {
    apiVersion: 2,
    server: { name: "agent-bridge", version: "1.10.0" },
    generatedAt: "2026-12-26T10:00:10.000Z",
    scope: { kind: "recent", groupId: null },
    selectedJobId: null,
    jobs,
    groups: [],
    chains: [],
    page: { nextCursor: null, hasMore: false },
    members: [],
    attention: [],
    deliverySummary: { reviewPending: 0, active: 0, applied: 0, cleanupRequired: 0, cleaned: 0, total: 0 },
    summary: {},
    policy: { applyApproval: "auto_after_verify", maxSandbox: "workspace-write", corruptConfig: false, invalidApplyApproval: false },
    capabilities: { board: false, replay: false, delivery: false },
    ...overrides,
  };
}

test("store drops stale APPLY_OVERVIEW from previous scopeEpoch", () => {
  let state = createInitialState({ theme: "auto", fontScale: "normal", reduceMotion: false });
  state = monitorReducer(state, { type: "SET_SCOPE", scope: { kind: "group", groupId: "grp-a" } });
  const epochA = state.scopeEpoch;
  state = monitorReducer(state, { type: "SET_SCOPE", scope: { kind: "group", groupId: "grp-b" } });
  const epochB = state.scopeEpoch;
  assert.equal(epochB, epochA + 1);

  const staleJob = makeJob({ jobId: "job-stale", groupId: "grp-a" });
  const afterStale = monitorReducer(state, {
    type: "APPLY_OVERVIEW",
    snapshot: makeSnapshot([staleJob]),
    scopeEpoch: epochA,
  });
  assert.equal(afterStale.jobOrder.length, 0, "Stale scope response MUST be ignored");

  const freshJob = makeJob({ jobId: "job-fresh", groupId: "grp-b" });
  const afterFresh = monitorReducer(afterStale, {
    type: "APPLY_OVERVIEW",
    snapshot: makeSnapshot([freshJob]),
    scopeEpoch: epochB,
  });
  assert.deepEqual(afterFresh.jobOrder, ["job-fresh"]);
});

test("terminal job status never regresses to active on stale response", () => {
  let state = createInitialState({ theme: "auto", fontScale: "normal", reduceMotion: false });
  const doneJob = makeJob({ jobId: "job-1", status: "succeeded", totalChars: 120 });
  state = monitorReducer(state, {
    type: "APPLY_OVERVIEW",
    snapshot: makeSnapshot([doneJob]),
    scopeEpoch: state.scopeEpoch,
  });
  assert.equal(state.jobsById.get("job-1")?.status, "succeeded");

  const regressed = makeJob({ jobId: "job-1", status: "running", totalChars: 0 });
  state = monitorReducer(state, {
    type: "APPLY_OVERVIEW",
    snapshot: makeSnapshot([regressed]),
    scopeEpoch: state.scopeEpoch,
  });
  assert.equal(state.jobsById.get("job-1")?.status, "succeeded", "Terminal state MUST NOT regress");
});

test("incremental events deduplicate by seq and advance cursors cleanly", () => {
  let state = createInitialState({ theme: "auto", fontScale: "normal", reduceMotion: false });
  state = monitorReducer(state, { type: "OPEN_DRAWER", jobId: "job-ev" });
  const ep = state.selectionEpoch;

  state = monitorReducer(state, {
    type: "APPLY_JOB_EVENTS",
    jobId: "job-ev",
    selectionEpoch: ep,
    events: [
      { seq: 2, ts: "2026-12-26T10:00:02Z", kind: "command", title: "step 2" },
      { seq: 1, ts: "2026-12-26T10:00:01Z", kind: "status", title: "step 1" },
    ],
    nextSeq: 2,
    nextByteOffset: 128,
    hasMore: true,
  });
  state = monitorReducer(state, {
    type: "APPLY_JOB_EVENTS",
    jobId: "job-ev",
    selectionEpoch: ep,
    events: [
      { seq: 2, ts: "2026-12-26T10:00:02Z", kind: "command", title: "step 2 dup" },
      { seq: 3, ts: "2026-12-26T10:00:03Z", kind: "message", title: "step 3" },
    ],
    nextSeq: 3,
    nextByteOffset: 256,
    hasMore: false,
  });
  const ev = state.eventsByJob.get("job-ev");
  assert.deepEqual(ev?.events.map((e) => e.seq), [1, 2, 3]);
  assert.equal(ev?.nextSeq, 3);
  assert.equal(ev?.nextByteOffset, 256);
  assert.equal(ev?.hasMore, false);
});

test("output pagination merge is idempotent by offset", () => {
  let state = createInitialState({ theme: "auto", fontScale: "normal", reduceMotion: false });
  state = monitorReducer(state, { type: "OPEN_DRAWER", jobId: "job-out", drawerTab: "output" });
  const ep = state.selectionEpoch;

  state = monitorReducer(state, {
    type: "APPLY_JOB_RESULT",
    jobId: "job-out",
    selectionEpoch: ep,
    payload: { jobId: "job-out", resultCommitted: true, content: "hello ", offset: 0, totalChars: 11, hasMore: true, nextOffset: 6 },
  });
  // Duplicate page at offset 0 must not duplicate content
  state = monitorReducer(state, {
    type: "APPLY_JOB_RESULT",
    jobId: "job-out",
    selectionEpoch: ep,
    append: true,
    payload: { jobId: "job-out", resultCommitted: true, content: "hello ", offset: 0, totalChars: 11, hasMore: true, nextOffset: 6 },
  });
  assert.equal(state.resultsByJob.get("job-out")?.payload?.content, "hello ");

  // Contiguous page at offset 6 appends cleanly
  state = monitorReducer(state, {
    type: "APPLY_JOB_RESULT",
    jobId: "job-out",
    selectionEpoch: ep,
    append: true,
    payload: { jobId: "job-out", resultCommitted: true, content: "world", offset: 6, totalChars: 11, hasMore: false },
  });
  assert.equal(state.resultsByJob.get("job-out")?.payload?.content, "hello world");
});

test("lruSet enforces strict cache capacity", () => {
  let m = new Map();
  for (let i = 1; i <= 7; i++) m = lruSet(m, `k${i}`, i, 5);
  assert.equal(m.size, 5);
  assert.equal(m.has("k1"), false);
  assert.equal(m.has("k2"), false);
  assert.equal(m.has("k7"), true);
});

test("QueryScheduler deduplicates in-flight overview requests and makes zero Git calls on overview", async () => {
  const calls = [];
  let resolveReq;
  const mockTransport = {
    async connect() { return { canOpenFile: false, canAttachContext: false, canSendMessage: false }; },
    request(op, input) {
      calls.push({ op, input });
      return new Promise((resolve) => {
        resolveReq = () => resolve(makeSnapshot([makeJob({ status: "succeeded" })]));
      });
    },
    subscribe() { return () => {}; },
    dispose() {},
  };
  const store = new MonitorStore(createInitialState({ theme: "auto", fontScale: "normal", reduceMotion: false }));
  const scheduler = new QueryScheduler(mockTransport, store, { idleOverviewMs: 60_000, activeOverviewMs: 60_000 });

  const p1 = scheduler.pollOverview();
  const p2 = scheduler.pollOverview();
  assert.equal(calls.length, 1, "Identical in-flight overview queries MUST deduplicate");
  assert.equal(calls[0].op, "overview");
  assert.equal(calls[0].input.mode, "overview");
  resolveReq();
  await Promise.all([p1, p2]);
  scheduler.stop();
  assert.equal(calls.some((c) => c.op === "jobDetail"), false, "Overview poll MUST NOT trigger jobDetail/diff");
});

test("theme and formatting helpers behave deterministically", () => {
  assert.equal(nextThemePreference("auto"), "light");
  assert.equal(nextThemePreference("light"), "dark");
  assert.equal(nextThemePreference("dark"), "auto");
  assert.equal(resolveEffectiveTheme("auto", "light"), "light");
  assert.equal(resolveEffectiveTheme("dark", "light"), "dark");
  assert.equal(nextFontScale("compact"), "normal");
  assert.equal(nextFontScale("normal"), "large");
  assert.equal(nextFontScale("large"), "compact");
  assert.equal(fmtDuration(65_000), "1m05s");
  assert.equal(fmtTokens({ source: "unknown", inputTokens: null, outputTokens: null, totalTokens: null }), "Token 未知");
});

test("built ui/dist/monitor.html passes static security, localization, and budget gates", () => {
  const htmlPath = path.join(uiDir, "dist", "monitor.html");
  assert.ok(fs.existsSync(htmlPath), "ui/dist/monitor.html MUST exist");
  const html = fs.readFileSync(htmlPath, "utf8");
  const bytes = Buffer.byteLength(html, "utf8");
  assert.ok(bytes <= 850 * 1024, `Phase 3 bundle MUST stay <= 850 KiB (actual ${(bytes / 1024).toFixed(1)} KiB)`);
  assert.match(html, /^<!doctype html>/i);
  assert.doesNotMatch(html, /<script[^>]+src=["']https?:/i, "Must NOT reference external scripts");
  assert.doesNotMatch(html, /<link[^>]+href=["']https?:/i, "Must NOT reference external CSS/fonts");
  assert.ok(!html.includes("Token ??"), "Must NOT contain mojibake 'Token ??'");
  assert.ok(!html.includes("MockTransport"), "Must NOT bundle test mocks");
  assert.ok(!html.includes("app_worktree_approve"), "UI MUST NEVER reference or call app_worktree_approve");

  const hasLabel = (zh) => {
    const escaped = [...zh].map((ch) => `\\u${ch.codePointAt(0).toString(16).padStart(4, "0")}`).join("");
    return html.includes(zh) || html.toLowerCase().includes(escaped.toLowerCase());
  };
  for (const label of [
    "概览", "协同板", "成员", "关系图", "交付台", "未分组", "已知用量",
    "成员连线", "任务分组", "任务流程", "业务验收完成",
    "预检交付", "附批注打回", "安全清理", "预演集成", "组装集成工作区",
  ]) {
    assert.ok(hasLabel(label), `monitor.html MUST contain localized label "${label}"`);
  }

  // Verify approval token is NEVER stored in MonitorStore state shape
  const storeSrc = fs.readFileSync(path.join(uiDir, "src", "state", "store.ts"), "utf8");
  assert.ok(!storeSrc.includes("approvalToken") && !storeSrc.includes("approval_token"), "Store MUST NEVER persist approval tokens");
});

test("ReplayIndex checkpoints produce identical frames on random seeks", () => {
  const events = [];
  for (let i = 1; i <= 125; i++) {
    events.push({
      id: `job:submitted:j${i}`,
      ts: new Date(1700000000000 + i * 1000).toISOString(),
      source: "job",
      kind: i % 3 === 0 ? "finished" : i % 3 === 2 ? "started" : "submitted",
      jobId: `j${Math.ceil(i / 3)}`,
      from: "antigravity",
      to: "codex",
      label: `step ${i} (succeeded)`,
      fidelity: "recorded",
    });
  }
  const idx = new ReplayIndex(events);
  const f110a = idx.at(110);
  const f20 = idx.at(20);
  const f110b = idx.at(110);
  assert.equal(f20.position, 20);
  assert.equal(f110a.currentEvent?.id, f110b.currentEvent?.id);
  assert.equal(f110a.seenJobStatus.size, f110b.seenJobStatus.size);
  assert.deepEqual(f110a.pulseEdge, { from: "antigravity", to: "codex", kind: "delegate" });
  assert.equal(findEventIndexForJob({ events }, "j1"), 3);
  assert.equal(findEventIndexForBoardItem({ events }, "missing"), null);

  const layout = computeAgentLayout(["codex", "dsh", "antigravity"], 640, 340);
  assert.equal(layout.get("antigravity")?.x, 320, "antigravity should anchor at top center");
});

test("board delta merge tracks unreadCount when unfollowed and graph freezes position during replay", () => {
  let state = createInitialState({ theme: "auto", fontScale: "normal", reduceMotion: false });
  state = monitorReducer(state, {
    type: "APPLY_BOARD_LIST",
    items: [
      {
        id: "msg-1", revision: 1, firstSeq: 1, latestSeq: 1, historicalOnly: false,
        title: "First", kind: "task", status: "open", from: "antigravity", to: "codex",
        workspace: "", tags: [], commentCount: 0, preview: "p1", linkedGroups: [],
        createdAt: "2026-12-26T10:00:00Z", updatedAt: "2026-12-26T10:00:00Z",
      },
    ],
    watermark: 1, nextCursor: null, hasMore: false, totalMatched: 1, mode: "replace", scopeEpoch: state.scopeEpoch,
  });
  state = monitorReducer(state, { type: "SET_BOARD_FOLLOW", follow: false });
  state = monitorReducer(state, {
    type: "APPLY_BOARD_LIST",
    items: [
      {
        id: "msg-2", revision: 1, firstSeq: 2, latestSeq: 2, historicalOnly: false,
        title: "Second", kind: "report", status: "open", from: "codex", to: "antigravity",
        workspace: "", tags: [], commentCount: 0, preview: "p2", linkedGroups: [],
        createdAt: "2026-12-26T10:01:00Z", updatedAt: "2026-12-26T10:01:00Z",
      },
    ],
    watermark: 2, nextCursor: null, hasMore: false, totalMatched: 2, mode: "delta", scopeEpoch: state.scopeEpoch,
  });
  assert.equal(state.board.items.length, 2);
  assert.equal(state.board.unreadCount, 1);

  const mkGraph = (n) => ({
    scope: { groupId: null, rootJobId: null, until: null },
    nodes: { agents: [], jobs: [], boards: [] },
    edges: [],
    events: Array.from({ length: n }, (_, i) => ({
      id: `e${i}`, ts: `2026-12-26T10:00:0${i}Z`, source: "job", kind: "submitted", label: `e${i}`, fidelity: "recorded",
    })),
    page: { offset: 0, limit: 300, totalEvents: n, hasMore: false, nextOffset: null },
    coverage: { complete: true, eventsExpiredJobIds: [], overflowedJobIds: [], historicalBoardPartial: false, truncated: false, totalEvents: n },
  });
  state = monitorReducer(state, { type: "APPLY_GRAPH_TIMELINE", payload: mkGraph(3), scopeEpoch: state.scopeEpoch });
  assert.equal(state.graph.position, 3);
  state = monitorReducer(state, { type: "SET_REPLAY_STATE", patch: { replayMode: "paused", position: 1, frozenTotal: 3 } });
  state = monitorReducer(state, { type: "APPLY_GRAPH_TIMELINE", payload: mkGraph(5), scopeEpoch: state.scopeEpoch });
  assert.equal(state.graph.position, 1, "Paused replay position MUST NOT jump when new events arrive");
  assert.equal(state.graph.pendingNewCount, 2);
});

test("ReplayIndex reads structured status, full-width Chinese fallback, and defaults missing status to unknown (P1-13)", () => {
  const idx = new ReplayIndex([
    {
      id: "e1", ts: "2026-12-26T10:00:01Z", source: "job", kind: "finished",
      jobId: "j-struct", status: "failed", label: "Codex 结束 Task（failed）", fidelity: "recorded",
    },
    {
      id: "e2", ts: "2026-12-26T10:00:02Z", source: "job", kind: "finished",
      jobId: "j-zh", label: "Codex 结束 Task（timed_out）", fidelity: "recorded",
    },
    {
      id: "e3", ts: "2026-12-26T10:00:03Z", source: "job", kind: "finished",
      jobId: "j-missing", label: "Codex finished without status tag", fidelity: "recorded",
    },
  ]);
  const frame = idx.at(3);
  assert.equal(frame.seenJobStatus.get("j-struct"), "failed");
  assert.equal(frame.seenJobStatus.get("j-zh"), "timed_out");
  assert.equal(frame.seenJobStatus.get("j-missing"), "unknown");
});

test("MonitorStore enforces strict A->B->A selectionEpoch, delivery scope reset, filter epochs, and board detail invalidation (P1-10 / P1-12)", () => {
  let state = createInitialState({ theme: "auto", fontScale: "normal", reduceMotion: false });
  state = monitorReducer(state, { type: "OPEN_DRAWER", jobId: "job-A" });
  const epochA1 = state.selectionEpoch;
  state = monitorReducer(state, { type: "OPEN_DRAWER", jobId: "job-B" });
  state = monitorReducer(state, { type: "OPEN_DRAWER", jobId: "job-A" });
  const epochA2 = state.selectionEpoch;
  assert.ok(epochA2 > epochA1);

  // Stale response for job-A from epochA1 MUST be dropped even though selectedJobId is job-A again!
  state = monitorReducer(state, {
    type: "APPLY_JOB_EVENTS",
    jobId: "job-A",
    selectionEpoch: epochA1,
    events: [{ seq: 1, ts: "2026-12-26T10:00:00Z", kind: "status", title: "stale" }],
    nextSeq: 1,
    nextByteOffset: 10,
    hasMore: false,
  });
  assert.equal(state.eventsByJob.has("job-A"), false, "Stale A->B->A response MUST be rejected by selectionEpoch");

  // Board detail cache MUST invalidate when list item revision advances & removedIds MUST prune item
  const baseItem = {
    id: "msg-inv", revision: 1, firstSeq: 1, latestSeq: 1, historicalOnly: false,
    title: "Item", kind: "task", status: "open", from: "antigravity", to: "codex",
    workspace: "", tags: [], commentCount: 0, preview: "p", linkedGroups: [],
    createdAt: "2026-12-26T10:00:00Z", updatedAt: "2026-12-26T10:00:00Z",
  };
  state = monitorReducer(state, {
    type: "APPLY_BOARD_LIST",
    items: [baseItem], watermark: 1, nextCursor: null, hasMore: false, totalMatched: 1, mode: "replace", scopeEpoch: state.scopeEpoch,
  });
  state = monitorReducer(state, {
    type: "APPLY_BOARD_DETAIL",
    detail: { item: { ...baseItem, content: "v1", comments: [] }, events: [], linkedJobs: [] },
  });
  assert.equal(state.board.detailsById.has("msg-inv"), true);

  state = monitorReducer(state, {
    type: "APPLY_BOARD_LIST",
    items: [{ ...baseItem, revision: 2, latestSeq: 2 }], watermark: 2, nextCursor: null, hasMore: false, totalMatched: 1, mode: "delta", scopeEpoch: state.scopeEpoch,
  });
  assert.equal(state.board.detailsById.has("msg-inv"), false, "Revision bump MUST invalidate cached board detail");

  state = monitorReducer(state, {
    type: "APPLY_BOARD_LIST",
    items: [], removedIds: ["msg-inv"], watermark: 3, nextCursor: null, hasMore: false, totalMatched: 0, mode: "delta", scopeEpoch: state.scopeEpoch,
  });
  assert.equal(state.board.items.length, 0, "Delta removedIds MUST prune archived/filter-exited items");

  // SET_SCOPE clears delivery items cleanly
  state = monitorReducer(state, {
    type: "APPLY_DELIVERY_LIST",
    items: [{ path: "/tmp/wt1", branch: "b1", repoRoot: "/tmp/r", baseCommit: "abc", ownerJobId: null, ownerCaller: null, groupId: null, jobTarget: null, jobStatus: null, jobAttempt: null, status: "preserved", kind: "task", changedFileCount: 1, sourceCount: 0, appliedTargetHead: null, appliedStrategy: null, appliedAt: null, createdAt: "", updatedAt: "", linkedBoard: null, verification: { status: "unknown", source: "none" }, discardGuidance: { canForceDiscardInUi: false, hint: "" } }],
    counts: { reviewPending: 1, active: 0, applied: 0, cleanupRequired: 0, cleaned: 0, total: 1 },
    policy: state.policy, nextCursor: null, hasMore: false, scopeEpoch: state.scopeEpoch,
  });
  assert.equal(state.delivery.items.length, 1);
  state = monitorReducer(state, { type: "SET_SCOPE", scope: { kind: "ungrouped", groupId: null } });
  assert.equal(state.delivery.items.length, 0, "SET_SCOPE MUST clear previous scope delivery items");
});

test("QueryScheduler queues interactive fetches when read slots are full instead of silently dropping them (P1-11)", async () => {
  const resolvers = [];
  const calls = [];
  const mockTransport = {
    async connect() { return { canOpenFile: false, canAttachContext: false, canSendMessage: false }; },
    request(op, input) {
      calls.push({ op, input });
      return new Promise((resolve) => {
        resolvers.push(() => {
          if (op === "overview") resolve(makeSnapshot([]));
          else resolve({ scope: { groupId: null, rootJobId: null, until: null }, nodes: { agents: [], jobs: [], boards: [] }, edges: [], events: [], page: { offset: 0, limit: 400, totalEvents: 0, hasMore: false, nextOffset: null }, coverage: { complete: true, eventsExpiredJobIds: [], overflowedJobIds: [], historicalBoardPartial: false, truncated: false, totalEvents: 0 } });
        });
      });
    },
    subscribe() { return () => {}; },
    dispose() {},
  };
  const store = new MonitorStore(createInitialState({ theme: "auto", fontScale: "normal", reduceMotion: false }));
  const scheduler = new QueryScheduler(mockTransport, store, { maxParallelReads: 1, idleOverviewMs: 60_000, activeOverviewMs: 60_000 });

  const bgOverview = scheduler.pollOverview({ interactive: false });
  const userGraph = scheduler.fetchGraphTimeline();
  await Promise.resolve();
  assert.equal(calls.length, 1, "Second request waits while maxParallelReads=1 is occupied");
  resolvers.shift()();
  await bgOverview;
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(calls.length, 2, "Queued interactive graph fetch MUST run once slot frees (never dropped!)");
  assert.equal(calls[1].op, "graphTimeline");
  resolvers.shift()();
  await userGraph;
  scheduler.stop();
  assert.ok(store.getState().graph.payload, "Graph payload MUST be populated");
});

test("toSafeFileUri validates absolute paths and blocks traversal (P1-05)", () => {
  assert.equal(toSafeFileUri("D:\\repo\\file name.ts"), "file:///D:/repo/file%20name.ts");
  assert.equal(toSafeFileUri("/tmp/repo/a.txt"), "file:///tmp/repo/a.txt");
  assert.throws(() => toSafeFileUri("relative/path.txt"));
  assert.throws(() => toSafeFileUri("/tmp/../etc/passwd"));
});
