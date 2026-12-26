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
import {
  McpAppTransport,
  redactSecretDeep,
  sanitizeErrorCode,
  sanitizeSensitiveText,
} from "../src/transport/McpAppTransport.ts";
import * as esbuild from "esbuild";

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
  const f109 = idx.at(109);
  const f110a = idx.at(110);
  const f111 = idx.at(111);
  const f20 = idx.at(20);
  const f110b = idx.at(110);
  assert.equal(f20.position, 20);
  assert.equal(f110a.currentEvent?.id, f110b.currentEvent?.id);
  assert.equal(f110a.seenJobStatus.size, f110b.seenJobStatus.size);
  // P2-N11: Only factual edge-generating events (submitted/resumed) emit delegate pulses; started/finished do NOT!
  assert.deepEqual(f109.pulseEdge, { from: "antigravity", to: "codex", kind: "delegate" });
  assert.equal(f110a.pulseEdge, null);
  assert.equal(f111.pulseEdge, null);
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

test("G26: approval_token is scrubbed from host onerror, TransportError.code, nested keys/values, and Store (P1-N06)", async () => {
  const fakeToken = "a".repeat(64);
  const fakeApp = {
    onhostcontextchanged: null,
    ontoolinput: null,
    ontoolresult: null,
    onerror: null,
    async connect() {},
    getHostContext() { return { theme: "dark" }; },
    getHostCapabilities() { return {}; },
    async callServerTool() {
      // Simulate host firing async onerror echoing the token during request
      fakeApp.onerror?.(new Error(`host crash echoing ${fakeToken}`));
      return {
        isError: true,
        structuredContent: {
          ok: false,
          error: {
            code: fakeToken,
            message: `Rejected approval_token=${fakeToken}`,
            details: { [fakeToken]: `nested ${fakeToken}` },
          },
          nextAction: { tool: "worktree_inspect", arguments: { worktree_path: "/tmp/wt" } },
        },
      };
    },
    close() {},
  };

  const store = new MonitorStore(createInitialState({ theme: "auto", fontScale: "normal", reduceMotion: false }));
  const transport = new McpAppTransport("1.12.1", fakeApp);
  const events = [];
  transport.subscribe((ev) => {
    events.push(ev);
    if (ev.type === "disconnected") {
      store.dispatch({ type: "SET_CONNECTION", patch: { syncStatus: "error", lastError: ev.reason } });
    }
  });
  await transport.connect();

  let caught = null;
  try {
    await transport.request("worktreeApply", {
      worktree_path: "/tmp/wt",
      dry_run: false,
      review_id: "rev-1",
      approval_token: fakeToken,
    });
  } catch (err) {
    caught = err;
  }
  assert.ok(caught, "Expected TransportError");
  assert.equal(caught.code, "TOOL_ERROR", "Malformed/token error code MUST be replaced with safe TOOL_ERROR");
  assert.ok(!caught.message.includes(fakeToken), "Error message MUST NOT contain token");
  assert.ok(!JSON.stringify(caught.details).includes(fakeToken), "Error details keys and values MUST NOT contain token");
  assert.deepEqual(caught.nextAction, { tool: "worktree_inspect", arguments: { worktree_path: "/tmp/wt" } }, "Top-level nextAction MUST be preserved");

  const disconn = events.find((e) => e.type === "disconnected");
  assert.ok(disconn && !String(disconn.reason).includes(fakeToken), "Disconnected event MUST NOT leak token");
  assert.ok(!String(store.getState().connection.lastError || "").includes(fakeToken), "Store lastError MUST NOT leak token");

  // Direct store error sanitization boundary defense-in-depth
  store.dispatch({ type: "SET_CONNECTION", patch: { lastError: `direct leak ${fakeToken}` } });
  assert.ok(!String(store.getState().connection.lastError || "").includes(fakeToken));
  assert.equal(sanitizeErrorCode(fakeToken, [fakeToken]), "TOOL_ERROR");
  assert.ok(!sanitizeSensitiveText(`approval_token=${fakeToken}`).includes(fakeToken));
  // P2-R02: Shared object references & Job detail error paths MUST also scrub tokens
  const sharedLeaf = { secret: fakeToken };
  const scrubbedShared = redactSecretDeep({ a: sharedLeaf, b: sharedLeaf }, [fakeToken]);
  assert.ok(!JSON.stringify(scrubbedShared).includes(fakeToken), "P2-R02: Shared references MUST be fully redacted");
  store.dispatch({ type: "OPEN_DRAWER", jobId: "j-sec" });
  const secEpoch = store.getState().selectionEpoch;
  store.dispatch({ type: "APPLY_JOB_EVENTS", jobId: "j-sec", selectionEpoch: secEpoch, events: [], nextSeq: 0, nextByteOffset: 0, hasMore: false, error: `leak ${fakeToken}` });
  store.dispatch({ type: "APPLY_JOB_RESULT", jobId: "j-sec", selectionEpoch: secEpoch, payload: null, error: `leak ${fakeToken}` });
  store.dispatch({ type: "APPLY_JOB_DIFF", jobId: "j-sec", selectionEpoch: secEpoch, payload: null, error: `leak ${fakeToken}` });
  assert.ok(!String(store.getState().eventsByJob.get("j-sec")?.error || "").includes(fakeToken));
  assert.ok(!String(store.getState().resultsByJob.get("j-sec")?.error || "").includes(fakeToken));
  assert.ok(!String(store.getState().diffsByJob.get("j-sec")?.error || "").includes(fakeToken));
  transport.dispose();
});

test("G27 & G28: Board append never advances watermark & stale board detail cannot pollute newer cache (P1-N07 / P1-N08)", async () => {
  const mkItem = (n, rev = 1, latestSeq = n) => ({
    id: `m${n}`,
    revision: rev,
    firstSeq: n,
    latestSeq,
    historicalOnly: false,
    title: `Item ${n}`,
    kind: "task",
    status: "open",
    from: "antigravity",
    to: "codex",
    workspace: "",
    tags: [],
    commentCount: 0,
    preview: `p${n}`,
    linkedGroups: [],
    createdAt: `2026-12-26T10:00:${String(n % 60).padStart(2, "0")}Z`,
    updatedAt: `2026-12-26T10:00:${String(n % 60).padStart(2, "0")}Z`,
  });

  const deltaAfterSeqs = [];
  let archivedM31 = false;
  const mockTransport = {
    async connect() { return { canOpenFile: false, canAttachContext: false, canSendMessage: false }; },
    async request(op, input) {
      if (op === "boardList") {
        if (input.after_seq) {
          deltaAfterSeqs.push(input.after_seq);
          const removed = archivedM31 && input.after_seq < 32 ? ["m31"] : [];
          return { items: [], removedIds: removed, watermark: archivedM31 ? 32 : 31, nextCursor: null, hasMore: false, totalMatched: 0 };
        }
        if (input.cursor === "page2") {
          return { items: [mkItem(1)], removedIds: [], watermark: archivedM31 ? 32 : 31, nextCursor: null, hasMore: false, totalMatched: 30 };
        }
        const firstPage = [];
        for (let i = 31; i >= 2; i--) firstPage.push(mkItem(i));
        return { items: firstPage, removedIds: [], watermark: 31, nextCursor: "page2", hasMore: true, totalMatched: 31 };
      }
      throw new Error(`Unexpected op ${op}`);
    },
    subscribe() { return () => {}; },
    dispose() {},
  };

  const store = new MonitorStore(createInitialState({ theme: "auto", fontScale: "normal", reduceMotion: false }));
  const scheduler = new QueryScheduler(mockTransport, store, { idleOverviewMs: 60_000, activeOverviewMs: 60_000 });

  await scheduler.pollBoard({ mode: "replace" });
  assert.equal(store.getState().board.watermark, 31);
  assert.ok(store.getState().board.items.some((x) => x.id === "m31"));

  // Archive m31 (seq 32), then user clicks "Load older" (append -> returns global watermark 32)
  archivedM31 = true;
  await scheduler.pollBoard({ mode: "append", cursor: "page2" });
  assert.equal(store.getState().board.watermark, 31, "G27: Append MUST NOT advance incremental Follow watermark!");

  // Next Delta MUST ask for after_seq=31 and prune m31!
  await scheduler.pollBoard({ mode: "delta" });
  assert.equal(deltaAfterSeqs[0], 31);
  assert.equal(store.getState().board.watermark, 32);
  assert.equal(store.getState().board.items.some((x) => x.id === "m31"), false, "G27: Archived m31 MUST be removed by delta!");

  // G28: List advances to revision 2 -> late detail response with revision 1 MUST be rejected
  store.dispatch({
    type: "APPLY_BOARD_LIST",
    items: [mkItem(2, 2, 33)],
    watermark: 33,
    nextCursor: null,
    hasMore: false,
    totalMatched: 30,
    mode: "delta",
    scopeEpoch: store.getState().scopeEpoch,
    filterEpoch: store.getState().boardFilterEpoch,
  });
  store.dispatch({
    type: "APPLY_BOARD_DETAIL",
    detail: { item: { ...mkItem(2, 1, 2), content: "stale-v1", comments: [] }, events: [], linkedJobs: [] },
    scopeEpoch: store.getState().scopeEpoch,
    filterEpoch: store.getState().boardFilterEpoch,
  });
  assert.equal(store.getState().board.detailsById.has("m2"), false, "G28: Stale rev-1 detail MUST NOT overwrite rev-2 list item");

  // Newer rev-2 detail accepted
  store.dispatch({
    type: "APPLY_BOARD_DETAIL",
    detail: { item: { ...mkItem(2, 2, 33), content: "fresh-v2", comments: [] }, events: [], linkedJobs: [] },
    scopeEpoch: store.getState().scopeEpoch,
    filterEpoch: store.getState().boardFilterEpoch,
    mutationEpoch: store.getState().board.listMutationEpoch,
  });
  assert.equal(store.getState().board.detailsById.get("m2")?.item.revision, 2);

  // P1-R04: Late append initiated BEFORE a delta removal MUST NOT resurrect archived items, and late detail for removed item MUST NOT recache!
  const staleAppendBaseWm = store.getState().board.watermark;
  const staleAppendMutEpoch = store.getState().board.listMutationEpoch;
  store.dispatch({
    type: "APPLY_BOARD_LIST",
    items: [],
    removedIds: ["m1"],
    watermark: staleAppendBaseWm + 1,
    nextCursor: null,
    hasMore: false,
    totalMatched: 29,
    mode: "delta",
    scopeEpoch: store.getState().scopeEpoch,
    filterEpoch: store.getState().boardFilterEpoch,
  });
  assert.equal(store.getState().board.items.some((x) => x.id === "m1"), false);
  store.dispatch({
    type: "APPLY_BOARD_LIST",
    items: [mkItem(1, 1, 1)],
    watermark: staleAppendBaseWm,
    nextCursor: null,
    hasMore: false,
    totalMatched: 30,
    mode: "append",
    scopeEpoch: store.getState().scopeEpoch,
    filterEpoch: store.getState().boardFilterEpoch,
    baseWatermark: staleAppendBaseWm,
    mutationEpoch: staleAppendMutEpoch,
  });
  assert.equal(store.getState().board.items.some((x) => x.id === "m1"), false, "P1-R04: Late append MUST NOT resurrect removed m1");
  store.dispatch({
    type: "APPLY_BOARD_DETAIL",
    detail: { item: { ...mkItem(1, 1, 1), content: "ghost", comments: [] }, events: [], linkedJobs: [] },
    scopeEpoch: store.getState().scopeEpoch,
    filterEpoch: store.getState().boardFilterEpoch,
    mutationEpoch: staleAppendMutEpoch,
  });
  assert.equal(store.getState().board.detailsById.has("m1"), false, "P1-R04: Late detail MUST NOT recache removed m1");
  scheduler.stop();
});

test("G29: Real QueryScheduler A->B->A does NOT reuse stale in-flight Promise across selectionEpoch (P1-N09)", async () => {
  let reqCount = 0;
  const pending = [];
  const mockTransport = {
    async connect() { return { canOpenFile: false, canAttachContext: false, canSendMessage: false }; },
    request(op, input) {
      reqCount++;
      const idx = reqCount;
      return new Promise((resolve) => {
        pending.push({ idx, op, input, resolve });
      });
    },
    subscribe() { return () => {}; },
    dispose() {},
  };

  const store = new MonitorStore(createInitialState({ theme: "auto", fontScale: "normal", reduceMotion: false }));
  const scheduler = new QueryScheduler(mockTransport, store, { maxParallelReads: 2 });

  // Select A (epoch 1) and fetch diff
  store.dispatch({ type: "OPEN_DRAWER", jobId: "job-A", drawerTab: "diff" });
  const pA1 = scheduler.fetchJobDetail("job-A", "diff", { force: true });
  // Switch to B (epoch 2), then back to A (epoch 3) and fetch diff again
  store.dispatch({ type: "OPEN_DRAWER", jobId: "job-B", drawerTab: "diff" });
  store.dispatch({ type: "OPEN_DRAWER", jobId: "job-A", drawerTab: "diff" });
  const pA2 = scheduler.fetchJobDetail("job-A", "diff", { force: true });

  await Promise.resolve();
  // First A request resolves with stale "old-a"
  pending[0].resolve({ part: "diff", jobId: "job-A", worktreeDiff: { path: "/wt", diff: "old-a", files: [] } });
  await pA1;
  assert.equal(store.getState().diffsByJob.has("job-A"), false, "G29: Stale A1 diff MUST be dropped despite A->B->A");

  // Second A request runs separately because selectionEpoch is part of dedup key!
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(reqCount, 2, "G29: Second A request MUST NOT reuse A1 promise");
  pending[1].resolve({ part: "diff", jobId: "job-A", worktreeDiff: { path: "/wt", diff: "fresh-a", files: [] } });
  await pA2;
  assert.equal(store.getState().diffsByJob.get("job-A")?.payload?.diff, "fresh-a");
  scheduler.stop();
});

test("G30 & G35: Scheduler rejects overflow with explicit QUEUE_FULL, drains on stop, and Delivery pagination preserves pages (P2-N06 / P2-N07 / P2-N08)", async () => {
  const resolvers = [];
  let callIdx = 0;
  let cleanedFirst = false;
  const mkMockWt = (idx) => {
    const sec = String(60 - idx).padStart(2, "0");
    return {
      path: `/wt/${String(idx).padStart(2, "0")}`,
      branch: `b${idx}`,
      repoRoot: "/r",
      baseCommit: "abc",
      ownerJobId: null,
      ownerCaller: null,
      groupId: null,
      jobTarget: null,
      jobStatus: null,
      jobAttempt: null,
      status: "preserved",
      kind: "task",
      changedFileCount: 1,
      sourceCount: 0,
      appliedTargetHead: null,
      appliedStrategy: null,
      appliedAt: null,
      createdAt: `2026-12-26T10:00:${sec}Z`,
      updatedAt: `2026-12-26T10:00:${sec}Z`,
      linkedBoard: null,
      verification: { status: "unknown", source: "none" },
      discardGuidance: { canForceDiscardInUi: false, hint: "" },
    };
  };
  const mockTransport = {
    async connect() { return { canOpenFile: false, canAttachContext: false, canSendMessage: false }; },
    request(op, input) {
      callIdx++;
      if (op === "worktreeList") {
        if (input.cursor === "c2") {
          return Promise.resolve({
            items: Array.from({ length: 5 }, (_, i) => mkMockWt(51 + i)),
            counts: { reviewPending: 55, active: 0, applied: 0, cleanupRequired: 0, cleaned: 0, total: 55 },
            policy: { applyApproval: "auto_after_verify", maxSandbox: "workspace-write", corruptConfig: false, invalidApplyApproval: false },
            nextCursor: null,
            hasMore: false,
          });
        }
        const startIdx = cleanedFirst ? 2 : 1;
        return Promise.resolve({
          items: Array.from({ length: 50 }, (_, i) => mkMockWt(startIdx + i)),
          counts: { reviewPending: cleanedFirst ? 54 : 55, active: 0, applied: 0, cleanupRequired: 0, cleaned: 0, total: cleanedFirst ? 54 : 55 },
          policy: { applyApproval: "auto_after_verify", maxSandbox: "workspace-write", corruptConfig: false, invalidApplyApproval: false },
          nextCursor: "c2",
          hasMore: true,
        });
      }
      return new Promise((resolve) => {
        resolvers.push(() => resolve({ scope: { groupId: null, rootJobId: null, until: null }, nodes: { agents: [], jobs: [], boards: [] }, edges: [], events: [], page: { offset: 0, limit: 400, totalEvents: 0, hasMore: false, nextOffset: null }, coverage: { complete: true, eventsExpiredJobIds: [], overflowedJobIds: [], historicalBoardPartial: false, truncated: false, totalEvents: 0 } }));
      });
    },
    subscribe() { return () => {}; },
    dispose() {},
  };

  const store = new MonitorStore(createInitialState({ theme: "auto", fontScale: "normal", reduceMotion: false }));
  const scheduler = new QueryScheduler(mockTransport, store, { maxParallelReads: 1 });

  // G35: Delivery pagination accesses items 51-55 and head refresh preserves tail while dropping cleaned page-1 items!
  await scheduler.pollDelivery();
  assert.equal(store.getState().delivery.items.length, 50);
  assert.equal(store.getState().delivery.hasMore, true);
  await scheduler.pollDelivery({ append: true, cursor: store.getState().delivery.nextCursor });
  assert.equal(store.getState().delivery.items.length, 55);
  await scheduler.pollDelivery({ append: false });
  assert.equal(store.getState().delivery.items.length, 55, "G35: Background refresh MUST NOT clobber expanded Delivery page 2");
  cleanedFirst = true;
  await scheduler.pollDelivery({ append: false });
  assert.equal(store.getState().delivery.items.length, 54, "P1-R06B: Cleaned page-1 item /wt/01 MUST disappear while page 2 tail stays intact");
  assert.equal(store.getState().delivery.items.some((x) => x.path === "/wt/01"), false);
  assert.equal(store.getState().delivery.items.some((x) => x.path === "/wt/55"), true);

  // P1-R06B: Single-page Delivery refresh with removed card MUST drop the removed card immediately (no resurrection!)
  store.dispatch({ type: "SET_DELIVERY_FILTER", statusFilter: "review_pending" });
  const dEpoch = store.getState().scopeEpoch;
  const dfEpoch = store.getState().deliveryFilterEpoch;
  const mkWt = (p) => ({ path: p, branch: p, repoRoot: "/r", baseCommit: "a", ownerJobId: null, ownerCaller: null, groupId: null, jobTarget: null, jobStatus: null, jobAttempt: null, status: "preserved", kind: "task", changedFileCount: 1, sourceCount: 0, appliedTargetHead: null, appliedStrategy: null, appliedAt: null, createdAt: "", updatedAt: "", linkedBoard: null, verification: { status: "unknown", source: "none" }, discardGuidance: { canForceDiscardInUi: false, hint: "" } });
  const basePol = { applyApproval: "auto_after_verify", maxSandbox: "workspace-write", corruptConfig: false, invalidApplyApproval: false };
  store.dispatch({ type: "APPLY_DELIVERY_LIST", items: [mkWt("/w1"), mkWt("/w2")], counts: { reviewPending: 2, active: 0, applied: 0, cleanupRequired: 0, cleaned: 0, total: 2 }, policy: basePol, nextCursor: null, hasMore: false, scopeEpoch: dEpoch, filterEpoch: dfEpoch });
  store.dispatch({ type: "APPLY_DELIVERY_LIST", items: [mkWt("/w2")], counts: { reviewPending: 1, active: 0, applied: 0, cleanupRequired: 0, cleaned: 0, total: 1 }, policy: basePol, nextCursor: null, hasMore: false, scopeEpoch: dEpoch, filterEpoch: dfEpoch });
  assert.deepEqual(store.getState().delivery.items.map((x) => x.path), ["/w2"], "P1-R06B: Removed card /w1 MUST disappear when hasMore=false");

  // G30 & P2-R06: 1 active read + 16 queued waiters + 18th interactive request (graph & summary) -> explicit QUEUE_FULL error!
  const jobs = [];
  for (let i = 1; i <= 18; i++) {
    jobs.push(scheduler.fetchGraphTimeline({ jobId: `j-${i}` }));
  }
  jobs.push(scheduler.fetchJobDetail("j-summary-overflow", "summary"));
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(store.getState().graph.error && store.getState().graph.error.includes("队列已满"), "G30: 18th interactive request MUST surface explicit QUEUE_FULL error");
  assert.ok(store.getState().connection.lastError && store.getState().connection.lastError.includes("队列已满"), "P2-R06: Interactive Summary QUEUE_FULL MUST NOT be silently swallowed");

  // Calling stop() aborts queued waiters instead of letting them execute later
  scheduler.stop();
  resolvers.shift()?.();
  await Promise.allSettled(jobs);
  assert.ok(callIdx <= 5, "G30/P2-N07: Queued waiters aborted on stop MUST NOT run later");
});

test("ReplayIndex rejects misleading non-status parenthetical labels and tracks historical broadcasts/active counts (P1-13 / P2-N12)", () => {
  const idx = new ReplayIndex([
    { id: "e1", ts: "2026-12-26T10:00:01Z", source: "job", kind: "submitted", jobId: "j1", from: "antigravity", to: "codex", status: "queued", label: "submit", fidelity: "recorded" },
    { id: "e2", ts: "2026-12-26T10:00:02Z", source: "job", kind: "finished", jobId: "j1", from: "codex", to: "antigravity", label: "Codex finished (v2-draft)", fidelity: "recorded" },
    { id: "e3", ts: "2026-12-26T10:00:03Z", source: "board", kind: "posted", boardItemId: "b1", boardSeq: 1, from: "antigravity", to: "all", label: "broadcast", fidelity: "recorded" },
  ]);
  const f1 = idx.at(1);
  assert.equal(f1.activeCountByAgent.get("codex"), 1);
  assert.equal(f1.broadcastCounts.get("antigravity") || 0, 0, "P2-N12: Historical frame MUST NOT leak future broadcast counts");

  const f2 = idx.at(2);
  assert.equal(f2.seenJobStatus.get("j1"), "unknown", "P1-13: Misleading parenthetical suffix without structured status MUST default to unknown");
  assert.equal(f2.activeCountByAgent.get("codex") || 0, 0);

  const f3 = idx.at(3);
  assert.equal(f3.broadcastCounts.get("antigravity"), 1);
});

test("G36: Committed ui/dist/monitor.html matches fresh in-memory esbuild output byte-for-byte", async () => {
  const built = await esbuild.build({
    entryPoints: [path.join(uiDir, "src", "main.tsx")],
    bundle: true,
    minify: true,
    format: "iife",
    target: ["es2022"],
    jsx: "automatic",
    jsxImportSource: "preact",
    write: false,
  });
  const jsBundle = built.outputFiles[0].text.replace(/<\/script>/gi, "<\\/script>");
  const css = fs.readFileSync(path.join(uiDir, "monitor.css"), "utf8");
  const expectedHtml = `<!doctype html>\n<html lang="zh-CN">\n<head>\n<meta charset="utf-8" />\n<meta name="viewport" content="width=device-width, initial-scale=1" />\n<title>Agent Bridge Monitor</title>\n<style>${css}</style>\n</head>\n<body>\n<div id="root"></div>\n<script>${jsBundle}</script>\n</body>\n</html>\n`;
  const committedHtml = fs.readFileSync(path.join(uiDir, "dist", "monitor.html"), "utf8");
  assert.equal(
    Buffer.compare(Buffer.from(expectedHtml, "utf8"), Buffer.from(committedHtml, "utf8")),
    0,
    "G36: Committed ui/dist/monitor.html MUST be byte-for-byte identical to fresh esbuild output!"
  );
});
