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
import { quotaText, fmtDuration, fmtTokens, flowLabel, toSafeFileUri } from "../src/contracts/monitor.ts";
import { buildJobQuoteText, resumeDraftSignature } from "../src/detail/quote.ts";
import {
  McpAppTransport,
  redactSecretDeep,
  sanitizeErrorCode,
  sanitizeSensitiveText,
} from "../src/transport/McpAppTransport.ts";
import {
  HttpSidecarTransport,
  parseMonitorRoute,
  formatMonitorRouteHash,
} from "../src/transport/HttpSidecarTransport.ts";
import { commandLabel, conversationEvents, replyParts } from "../src/views/conversationText.ts";
import * as esbuild from "esbuild";

test("quota display distinguishes unknown from depleted and shows actual windows", () => {
  assert.equal(quotaText({ status: "unknown", reason: "stale", windows: [] }), "未知 · 缓存过期");
  assert.equal(quotaText({ status: "exhausted", windows: [
    { minutes: 300, remainingPercent: 0, resetsAt: null },
    { minutes: 10080, remainingPercent: 72, resetsAt: null }
  ] }), "5 小时剩余 0% · 7 天剩余 72%");
});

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

test("Conversation merges adjacent Antigravity tool pairs without dropping independent calls", () => {
  const start = { source: "antigravity", title: "read_file", kind: "tool_call", status: "ACTIVE", seq: 1 };
  const end = { ...start, kind: "tool_result", status: "DONE", seq: 2 };
  assert.deepEqual(conversationEvents([start, end]), [{ ...end, kind: "tool_call" }]);
  assert.equal(conversationEvents([start, { ...end, seq: 3 }]).length, 2);
  assert.equal(conversationEvents([start, { ...end, title: "search" }]).length, 2);
  assert.equal(conversationEvents([start, end, { ...start, seq: 3 }, { ...end, seq: 4 }]).length, 2);
});

test("Conversation shortens CLI paths and renders code, emphasis and file labels as text", () => {
  assert.equal(commandLabel('$ "C:\\install\\pwsh.exe" -Command test'), "$ pwsh.exe -Command test");
  assert.equal(commandLabel("$ git status"), "$ git status");
  assert.deepEqual(replyParts("**检查** [retry.js](file:///C:/example/retry.js) " + "`key`"), [
    { kind: "strong", value: "检查" }, { kind: "text", value: " " },
    { kind: "file", value: "retry.js" }, { kind: "text", value: " " }, { kind: "code", value: "key" },
  ]);
  assert.deepEqual(replyParts("<script>alert(1)</script>"), [{ kind: "text", value: "<script>alert(1)</script>" }]);
});

test("MCP task entrypoints bind their job and group and respect host display modes", async () => {
  const calls = [];
  const events = [];
  const host = {
    async connect() {},
    getHostContext() { return { displayMode: "inline", availableDisplayModes: ["inline", "fullscreen"] }; },
    getHostCapabilities() { return {}; },
    async requestDisplayMode({ mode }) { calls.push(mode); return { mode }; },
  };
  const transport = new McpAppTransport("1.15.0", host);
  transport.subscribe(event => events.push(event));
  const caps = await transport.connect();
  assert.equal(caps.canExpand, true);
  const jobId = "job-20261226-aaaaaaaa1111";
  host.ontoolinput({ arguments: { group_id: "grp-a" } });
  assert.deepEqual(events.at(-1), { type: "focus_group", groupId: "grp-a", fromInput: true });
  host.ontoolresult({ structuredContent: { jobId, groupId: "grp-a" } });
  assert.deepEqual(events.at(-1), { type: "focus_job", jobId, groupId: "grp-a", fromInput: false });
  const count = events.length;
  host.ontoolresult({ structuredContent: { jobId: "invalid", groupId: "../private" } });
  assert.equal(events.length, count);
  assert.equal(await transport.setFullscreen(true), true);
  assert.deepEqual(events.at(-1), { type: "display_mode", canExpand: true, fullscreen: true });
  host.onhostcontextchanged({ availableDisplayModes: ["inline"], displayMode: "inline" });
  assert.equal(await transport.setFullscreen(true), false);
  assert.deepEqual(calls, ["fullscreen"]);
  transport.dispose();
});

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
  state = monitorReducer(state, { type: "SET_REPLAY_STATE", scopeEpoch: state.scopeEpoch, patch: { replayMode: "paused", position: 1, frozenTotal: 3 } });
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

test("v1.13: OpenFileSupport detection, -32601 caching, sendMessage isError, quote summary contract & resume signature", async () => {
  // 1. Real Antigravity host handshake (`hostInfo.name = "Antigravity"`) -> supported
  let reqCalls = 0;
  const agyHostApp = {
    onhostcontextchanged: null,
    ontoolinput: null,
    ontoolresult: null,
    onerror: null,
    async connect() {},
    getHostContext() { return { theme: "light" }; },
    getHostCapabilities() { return { updateModelContext: true, message: true }; },
    getHostVersion() { return { name: "Antigravity", version: "1.0.0" }; },
    async request() {
      reqCalls++;
      return { isError: false };
    },
    async sendMessage() {
      return { isError: true };
    },
  };
  const tAgy = new McpAppTransport("1.13.0", agyHostApp);
  const capsAgy = await tAgy.connect();
  assert.equal(capsAgy.canOpenFile, true);
  assert.equal(capsAgy.openFileSupport, "supported");
  const openOk = await tAgy.openFile("D:\\repo\\file.ts");
  assert.equal(openOk.ok, true);
  assert.equal(reqCalls, 1);
  // P2-04: sendMessage returning { isError: true } MUST report false!
  assert.equal(await tAgy.sendMessage("hello"), false, "sendMessage with isError=true MUST return false");
  tAgy.dispose();

  // 2. Host with generic hostVersion.name but ctx.hostName = "Google Antigravity" MUST NOT be masked by short-circuit
  const ctxHostApp = {
    onhostcontextchanged: null,
    ontoolinput: null,
    ontoolresult: null,
    onerror: null,
    async connect() {},
    getHostContext() { return { theme: "dark", hostName: "Google Antigravity" }; },
    getHostCapabilities() { return { updateModelContext: true, message: false }; },
    getHostVersion() { return { name: "generic" }; },
  };
  const tCtx = new McpAppTransport("1.13.0", ctxHostApp);
  const capsCtx = await tCtx.connect();
  assert.equal(capsCtx.openFileSupport, "supported");
  assert.equal(capsCtx.canOpenFile, true);
  tCtx.dispose();

  // 3. Lookalike host "not-antigravity" MUST NOT false-positive as supported; -32601 caches unsupported permanently
  let unsupportedRpcCalls = 0;
  const genericApp = {
    onhostcontextchanged: null,
    ontoolinput: null,
    ontoolresult: null,
    onerror: null,
    async connect() {},
    getHostContext() { return { theme: "dark" }; },
    getHostCapabilities() { return { updateModelContext: false, message: false }; },
    getHostVersion() { return { name: "not-antigravity" }; },
    async request() {
      unsupportedRpcCalls++;
      const err = new Error("Method not found");
      err.code = -32601;
      throw err;
    },
  };
  const tGeneric = new McpAppTransport("1.13.0", genericApp);
  const capsGen = await tGeneric.connect();
  assert.equal(capsGen.canOpenFile, false);
  assert.equal(capsGen.openFileSupport, "unknown");
  const firstTry = await tGeneric.openFile("D:\\repo\\file.ts");
  assert.equal(firstTry.ok, false);
  assert.equal(firstTry.unsupported, true);
  assert.equal(unsupportedRpcCalls, 1);
  // Second attempt uses cached unsupported state without sending another RPC
  const secondTry = await tGeneric.openFile("D:\\repo\\file.ts");
  assert.equal(secondTry.ok, false);
  assert.equal(secondTry.unsupported, true);
  assert.equal(unsupportedRpcCalls, 1, "Cached unsupported MUST NOT re-probe host");
  tGeneric.dispose();

  // 4. Global View returning { isError: true } reports surface/file unavailable without caching permanent unsupported
  const globalViewApp = {
    onhostcontextchanged: null,
    ontoolinput: null,
    ontoolresult: null,
    onerror: null,
    async connect() {},
    getHostContext() { return { theme: "dark" }; },
    getHostCapabilities() { return {}; },
    getHostVersion() { return { name: "agy" }; },
    async request() {
      return { isError: true };
    },
  };
  const tGlobal = new McpAppTransport("1.13.0", globalViewApp);
  const capsGlobal = await tGlobal.connect();
  assert.equal(capsGlobal.openFileSupport, "supported");
  const gvRes = await tGlobal.openFile("D:\\repo\\file.ts");
  assert.equal(gvRes.ok, false);
  assert.equal(gvRes.unsupported, false);
  assert.equal(gvRes.reason, "SURFACE_OR_FILE_UNAVAILABLE");
  tGlobal.dispose();

  // 5. P0-02 & P2-04: buildJobQuoteText real behavioral assertions (changedFiles=0, positive, error string, privacy toggle)
  const failedJob = makeJob({
    status: "failed",
    displayTitle: "鉴权并发检查",
    summary: { executionStatus: "failed", changedFiles: 0, verification: { status: "unknown", source: "none" }, delivery: { status: "none", worktreePath: null }, warnings: [], nextAction: "job_result" },
    error: "HTTP 429 rate limited",
    meta: { worktree: { branch: "bridge/wt-1", path: "C:\\secret\\local\\wt-1" } },
  });
  const sumHidden = buildJobQuoteText({ job: failedJob, mode: "summary", includeMetaIds: false, resultContent: "" });
  assert.ok(sumHidden.includes("改动文件数：0"), "changedFiles=0 MUST be shown in summary mode");
  assert.ok(sumHidden.includes("错误：HTTP 429 rate limited"), "job.error string MUST be shown in summary mode");
  assert.ok(!sumHidden.includes(failedJob.jobId), "Job ID must be hidden when includeMetaIds=false");
  assert.ok(!sumHidden.includes("C:\\secret\\local"), "Local absolute path must be hidden when includeMetaIds=false");
  assert.ok(sumHidden.includes("Worktree 分支：bridge/wt-1"));

  const sumWithMeta = buildJobQuoteText({ job: failedJob, mode: "summary", includeMetaIds: true, resultContent: "" });
  assert.ok(sumWithMeta.includes(`Job ID: ${failedJob.jobId}`));
  assert.ok(sumWithMeta.includes(`Session ID: ${failedJob.sessionId}`));
  assert.ok(sumWithMeta.includes("C:\\secret\\local\\wt-1"));

  const excerptErr = buildJobQuoteText({ job: failedJob, mode: "excerpt", includeMetaIds: false, resultContent: null, resultError: "网络断开" });
  assert.ok(excerptErr.includes("产出正文加载失败：网络断开"));

  const excerptOk = buildJobQuoteText({ job: makeJob({ status: "succeeded", error: null }), mode: "excerpt", includeMetaIds: false, resultContent: "最终结论：已定位 2 处竞态" });
  assert.ok(excerptOk.includes("最终结论：已定位 2 处竞态"));

  // 6. P2-05: resumeDraftSignature detects prompt/timeout edits vs verbatim retries
  const sig1 = resumeDraftSignature("继续排查", 600);
  const sig2 = resumeDraftSignature("继续排查", 600);
  const sig3 = resumeDraftSignature("改查另一个文件", 600);
  const sig4 = resumeDraftSignature("继续排查", 900);
  assert.equal(sig1, sig2);
  assert.notEqual(sig1, sig3);
  assert.notEqual(sig1, sig4);

  // 7. P2-06: Quote preview surfaces integrity/missing/expired errors instead of "暂无产出正文" or stale cached text!
  const digestFailText = buildJobQuoteText({
    job: makeJob({ status: "succeeded", resultState: "committed", error: null }),
    mode: "excerpt",
    includeMetaIds: false,
    resultContent: "",
    resultPayload: { ok: false, resultCommitted: true, digestMismatch: true, error: "SHA-256 mismatch" },
  });
  assert.ok(digestFailText.includes("SHA-256"), `P2-06: digestMismatch must surface explicitly, got: ${digestFailText}`);
  assert.ok(!digestFailText.includes("暂无产出正文"));

  const missingText = buildJobQuoteText({
    job: makeJob({ status: "succeeded", resultState: "committed", error: null }),
    mode: "excerpt",
    includeMetaIds: false,
    resultContent: "",
    resultPayload: { ok: false, resultCommitted: true, resultMissing: true },
  });
  assert.ok(missingText.includes("磁盘上缺失"));

  const expiredWithStaleText = buildJobQuoteText({
    job: makeJob({ status: "succeeded", resultState: "expired", error: null }),
    mode: "excerpt",
    includeMetaIds: false,
    resultContent: "OLD_STALE_CONTENT_AFTER_GC",
  });
  assert.ok(expiredWithStaleText.includes("已过期清理"));
  assert.ok(!expiredWithStaleText.includes("OLD_STALE_CONTENT_AFTER_GC"), "P2-06: Expired job MUST NOT quote stale cached body");

  // 8. P2-06 & P2-07: Scheduler does not reuse failed/expired result cache AND sends ungrouped=true on boardList & graphTimeline!
  const storeP2 = new MonitorStore();
  const capturedReqs = [];
  let outputFetchCount = 0;
  const mockTransportP2 = {
    async connect() { return { canOpenFile: false, canAttachContext: false, canSendMessage: false }; },
    subscribe() { return () => {}; },
    dispose() {},
    async request(op, input) {
      capturedReqs.push({ op, input });
      if (op === "jobDetail" && input.part === "output") {
        outputFetchCount++;
        return {
          part: "output",
          result: outputFetchCount === 1
            ? { ok: false, resultCommitted: true, digestMismatch: true, content: "", totalChars: 0, hasMore: false, nextOffset: null }
            : { ok: true, resultCommitted: true, content: "verified-body", totalChars: 13, hasMore: false, nextOffset: null },
        };
      }
      if (op === "boardList") return { items: [], removedIds: [], nextCursor: null, hasMore: false, watermark: 1, totalMatched: 0 };
      if (op === "graphTimeline") return { agents: [], jobs: [], boards: [], edges: [], events: [], coverage: { complete: true, eventsExpiredJobIds: [], overflowedJobIds: [], historicalBoardPartial: false, truncated: false, totalEvents: 0 }, page: { offset: 0, limit: 400, totalEvents: 0, hasMore: false } };
      return {};
    },
  };
  const schedP2 = new QueryScheduler(mockTransportP2, storeP2);
  storeP2.dispatch({ type: "SELECT_JOB", jobId: "j-p2-06" });
  await schedP2.fetchJobDetail("j-p2-06", "output");
  // Second fetch MUST NOT be skipped because first payload had ok:false / digestMismatch!
  await schedP2.fetchJobDetail("j-p2-06", "output");
  assert.equal(outputFetchCount, 2, "P2-06: Failed integrity result MUST NOT be treated as valid cache");
  // Now result is verified ok -> third fetch uses cache (stays 2)
  await schedP2.fetchJobDetail("j-p2-06", "output");
  assert.equal(outputFetchCount, 2);
  // Once overview updates job to resultState='expired', cache MUST be invalidated (count -> 3)!
  storeP2.dispatch({
    type: "APPLY_OVERVIEW",
    scopeEpoch: storeP2.getState().scopeEpoch,
    snapshot: {
      scope: { kind: "all" },
      jobs: [makeJob({ jobId: "j-p2-06", status: "succeeded", resultState: "expired" })],
      groups: [],
      stats: { active: 0, queued: 0, succeeded: 1, failed: 0, total: 1 },
      hasMore: false,
      nextCursor: null,
      generatedAt: new Date().toISOString(),
    },
  });
  await schedP2.fetchJobDetail("j-p2-06", "output");
  assert.equal(outputFetchCount, 3, "P2-06: GC-expired resultState MUST invalidate cached output");

  // P2-07: Ungrouped scope sends ungrouped:true to boardList AND graphTimeline!
  storeP2.dispatch({ type: "SET_SCOPE", scope: { kind: "ungrouped" } });
  await schedP2.pollBoard({ mode: "replace" });
  await schedP2.fetchGraphTimeline({ jobId: "j-old-target" });
  const boardReq = capturedReqs.find((r) => r.op === "boardList");
  const graphReq = capturedReqs.find((r) => r.op === "graphTimeline");
  assert.equal(boardReq?.input?.ungrouped, true, "P2-07: Ungrouped scope must pass ungrouped=true to boardList");
  assert.equal(graphReq?.input?.ungrouped, true, "P2-07: Ungrouped scope must pass ungrouped=true to graphTimeline");
  assert.equal(graphReq?.input?.job_id, "j-old-target", "P2-07: Replay target job_id must be passed to graphTimeline");
  schedP2.stop();
});

test("v1.14 Phase 1 (P0-02/03/05/06): activeJobs/globalSummary/scopeSummary separation & Graph Live incremental polling", async () => {
  const store = new MonitorStore(createInitialState({ theme: "auto", fontScale: "normal", reduceMotion: false }));

  // 1. P0-02/P0-03/P0-05: Active job stays pinned first, globalSummary & scopeSummary remain distinct
  const activeOld = makeJob({ jobId: "job-old-cf", groupId: "grp-a", status: "cancel_failed", createdAt: "2026-12-20T00:00:00Z" });
  const histNew = makeJob({ jobId: "job-new-ok", groupId: "grp-a", status: "succeeded", createdAt: "2026-12-26T12:00:00Z" });
  store.dispatch({
    type: "APPLY_OVERVIEW",
    scopeEpoch: store.getState().scopeEpoch,
    snapshot: makeSnapshot([activeOld, histNew], {
      activeJobs: [activeOld],
      globalSummary: {
        storage: "sqlite-wal",
        maxConcurrent: 8,
        total: 50,
        activeCount: 4,
        counts: { running: 3, cancel_failed: 1, succeeded: 46 },
      },
      scopeSummary: {
        total: 10,
        activeCount: 1,
        counts: { cancel_failed: 1, succeeded: 9 },
      },
      summary: {
        storage: "sqlite-wal",
        maxConcurrent: 8,
        total: 50,
        activeCount: 4,
        counts: { running: 3, cancel_failed: 1, succeeded: 46 },
      },
    }),
  });
  assert.deepEqual(store.getState().activeJobIds, ["job-old-cf"]);
  assert.equal(store.getState().scopeSummary.activeCount, 1);
  assert.equal(store.getState().globalSummary.activeCount, 4);
  assert.equal(store.getState().globalSummary.maxConcurrent, 8);

  // Append page 2 of history MUST NOT clobber activeJobIds, scopeSummary, or globalSummary
  const histOlder = makeJob({ jobId: "job-older-ok", groupId: "grp-a", status: "succeeded", createdAt: "2026-12-19T00:00:00Z" });
  store.dispatch({
    type: "APPLY_OVERVIEW",
    scopeEpoch: store.getState().scopeEpoch,
    append: true,
    snapshot: makeSnapshot([histOlder], {
      activeJobs: [],
    }),
  });
  assert.deepEqual(store.getState().activeJobIds, ["job-old-cf"]);
  assert.deepEqual(store.getState().jobOrder, ["job-old-cf", "job-new-ok", "job-older-ok"]);
  assert.equal(store.getState().scopeSummary.activeCount, 1);
  assert.equal(store.getState().globalSummary.activeCount, 4);

  // 2. P0-06: Graph Live uses window="latest", sends after_event_id incrementally, tracks pendingNewCount past 400 events, and stops on tab leave
  const graphCalls = [];
  let totalNow = 450;
  const mockGraphTransport = {
    async connect() { return { canOpenFile: false, canAttachContext: false, canSendMessage: false }; },
    subscribe() { return () => {}; },
    dispose() {},
    async request(op, input) {
      if (op === "overview") return makeSnapshot([]);
      if (op === "graphTimeline") {
        graphCalls.push(input);
        const allTail = [
          { id: "e449", ts: "2026-12-26T10:09:59Z", source: "job", kind: "submitted", label: "e449", fidelity: "recorded" },
          { id: "e450", ts: "2026-12-26T10:10:00Z", source: "job", kind: "started", label: "e450", fidelity: "recorded" },
          { id: "e451", ts: "2026-12-26T10:10:01Z", source: "job", kind: "submitted", label: "e451", fidelity: "recorded" },
          { id: "e452", ts: "2026-12-26T10:10:02Z", source: "job", kind: "started", label: "e452", fidelity: "recorded" },
          { id: "e453", ts: "2026-12-26T10:10:03Z", source: "job", kind: "submitted", label: "e453", fidelity: "recorded" },
          { id: "e454", ts: "2026-12-26T10:10:04Z", source: "job", kind: "started", label: "e454", fidelity: "recorded" },
          { id: "e455", ts: "2026-12-26T10:10:05Z", source: "job", kind: "finished", label: "e455", fidelity: "recorded" },
        ];
        const visibleCount = totalNow - 448;
        const currentWindow = allTail.slice(0, visibleCount);
        const latestId = currentWindow[currentWindow.length - 1].id;
        if (input.after_event_id) {
          const idx = currentWindow.findIndex((e) => e.id === input.after_event_id);
          if (idx === currentWindow.length - 1) {
            return {
              scope: { groupId: null, rootJobId: null, until: null },
              nodes: { agents: [], jobs: [], boards: [] },
              edges: [],
              events: [],
              page: { window: "latest", offset: totalNow - 400, limit: 400, totalEvents: totalNow, hasMore: false, hasEarlier: true, nextOffset: null, latestEventId: latestId, incremental: true, unchanged: true },
              coverage: { complete: false, eventsExpiredJobIds: [], overflowedJobIds: [], historicalBoardPartial: false, truncated: true, totalEvents: totalNow },
            };
          }
          if (idx >= 0) {
            return {
              scope: { groupId: null, rootJobId: null, until: null },
              nodes: { agents: [], jobs: [], boards: [] },
              edges: [],
              events: currentWindow.slice(idx + 1),
              page: { window: "latest", offset: totalNow - 400, limit: 400, totalEvents: totalNow, hasMore: false, hasEarlier: true, nextOffset: null, latestEventId: latestId, incremental: true, unchanged: false },
              coverage: { complete: false, eventsExpiredJobIds: [], overflowedJobIds: [], historicalBoardPartial: false, truncated: true, totalEvents: totalNow },
            };
          }
        }
        return {
          scope: { groupId: null, rootJobId: null, until: null },
          nodes: { agents: [], jobs: [], boards: [] },
          edges: [],
          events: currentWindow,
          page: { window: "latest", offset: totalNow - 400, limit: 400, totalEvents: totalNow, hasMore: false, hasEarlier: true, nextOffset: null, latestEventId: latestId, incremental: false, unchanged: false },
          coverage: { complete: false, eventsExpiredJobIds: [], overflowedJobIds: [], historicalBoardPartial: false, truncated: true, totalEvents: totalNow },
        };
      }
      return {};
    },
  };

  const sched = new QueryScheduler(mockGraphTransport, store, {
    activeOverviewMs: 60_000,
    idleOverviewMs: 60_000,
    activeGraphMs: 25,
  });
  try {
    store.dispatch({ type: "SET_TAB", tab: "graph" });
    sched.start();
    await sched.fetchGraphTimeline();
    assert.equal(graphCalls[0].window, "latest");
    assert.equal(store.getState().graph.payload?.events.length, 2);

    // Advance live total to 452 and wait for automatic Live poll timer to fire!
    totalNow = 452;
    await new Promise((r) => setTimeout(r, 80));
    assert.ok(graphCalls.length >= 2, "P0-06: Graph tab MUST auto-poll in Live mode");
    assert.ok(graphCalls.some((c) => c.after_event_id === "e450"), "P0-06: Live poll MUST send after_event_id cursor");
    assert.equal(store.getState().graph.payload?.events.map((e) => e.id).join(","), "e449,e450,e451,e452");
    assert.equal(store.getState().graph.position, 4);

    // Pause replay and advance total to 455 -> position stays frozen, pendingNewCount accurately becomes 3 (even past 400 totalEvents!)
    store.dispatch({ type: "SET_REPLAY_STATE", scopeEpoch: store.getState().scopeEpoch, patch: { replayMode: "paused", position: 2, frozenTotal: 4 } });
    totalNow = 455;
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(store.getState().graph.position, 2, "Paused replay position MUST remain frozen");
    assert.equal(store.getState().graph.pendingNewCount, 3, "P0-06: pendingNewCount MUST use totalEvents even when > 400");

    // Leaving graph tab MUST immediately stop graph polling
    store.dispatch({ type: "SET_TAB", tab: "overview" });
    sched.onTabChanged("overview");
    const countAfterLeave = graphCalls.length;
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(graphCalls.length, countAfterLeave, "P0-06: Switching off graph tab MUST stop graph polling");
  } finally {
    sched.stop();
  }
});

test("v1.14 Phase 2 (P0-08/11/12/13/14/15): project_key filter, on-demand resources (zero auto-poll), recovery state & unverified delivery copy", async () => {
  const store = new MonitorStore(createInitialState({ theme: "auto", fontScale: "normal", reduceMotion: false }));
  const reqs = [];
  const mockTransport = {
    async connect() { return { canOpenFile: false, canAttachContext: false, canSendMessage: false }; },
    subscribe() { return () => {}; },
    dispose() {},
    async request(op, input) {
      reqs.push({ op, input });
      if (op === "overview") {
        return makeSnapshot([
          makeJob({
            jobId: "job-p2-act",
            status: "running",
            activity: {
              phase: "editing",
              label: "正在修改 lib/jobs.mjs",
              heartbeatState: "healthy",
              heartbeatAgeMs: 4000,
              lastBusinessEventAt: "2026-12-27T10:00:00Z",
              businessEventAgeMs: 2000,
              stale: false,
              tone: "active",
            },
          }),
        ], {
          resources: {
            serverPid: 1234,
            serverRssMB: 88.5,
            concurrency: { active: 1, max: 8 },
            workers: { activeCount: 1, reportedCount: 1, totalRssMB: 24.2, totalCpuTimeMs: 510 },
            disk: null,
            sampledAt: "2026-12-27T10:00:05Z",
          },
          projects: [
            { key: "d:\\repo-a", kind: "repo", path: "D:\\repo-a", label: "repo-a", activeJobs: 1, totalJobs: 3, pendingDeliveries: 1, blockedItems: 0, latestAt: "2026-12-27T10:00:05Z" },
          ],
          recovery: {
            workspace: "D:\\repo-a",
            projectKey: "d:\\repo-a",
            projectLabel: "repo-a",
            matchedBy: "project_key",
            generatedAt: "2026-12-27T10:00:05Z",
            counts: { completedJobs: 2, activeJobs: 1, resumableJobs: 1, pendingDeliveries: 1, blockedItems: 0, pendingReviews: 0, recentHandoffs: 0 },
            activeJobs: [],
            resumableJobs: [],
            pendingDeliveries: [],
            blockedItems: [],
            pendingReviews: [],
            recentHandoffs: [],
            recommendedActions: [],
          },
        });
      }
      if (op === "resources") {
        return {
          serverPid: 1234,
          serverRssMB: 88.5,
          concurrency: { active: 1, max: 8 },
          workers: { activeCount: 1, reportedCount: 1, totalRssMB: 24.2, totalCpuTimeMs: 510 },
          children: { sampledCount: 1, totalRssMB: 145.0 },
          activeProcesses: [
            { jobId: "job-p2-act", target: "codex_run", title: "Task", status: "running", workerPid: 2001, workerRssMB: 24.2, workerCpuTimeMs: 510, childPid: 2002, childRssMB: 145.0 },
          ],
          disk: { dataDir: "D:\\data", sqliteMB: 1.2, jobsMB: 3.4, logsMB: 0.5, worktreesMB: 10.0, totalMB: 15.1, truncated: false, sampledAt: "2026-12-27T10:00:06Z", cached: false },
          sampledAt: "2026-12-27T10:00:06Z",
        };
      }
      return {};
    },
  };

  const sched = new QueryScheduler(mockTransport, store, { activeOverviewMs: 60_000, idleOverviewMs: 60_000 });
  try {
    // 1. P0-12: Setting projectKey passes project_key on overview poll & populates resources/projects/recovery
    store.dispatch({ type: "SET_SCOPE", scope: { kind: "recent", groupId: null, projectKey: "d:\\repo-a" } });
    await sched.pollOverview({ interactive: true });
    assert.equal(reqs.length, 1);
    assert.equal(reqs[0].op, "overview");
    assert.equal(reqs[0].input.project_key, "d:\\repo-a");
    assert.equal(store.getState().resources?.serverRssMB, 88.5);
    assert.equal(store.getState().projects.length, 1);
    assert.equal(store.getState().recovery?.counts.pendingDeliveries, 1);
    // P0-11: Overview polling MUST NEVER trigger mode="resources" automatically!
    assert.equal(reqs.some((r) => r.op === "resources"), false);

    // 2. P0-11: Explicit on-demand fetchDetailedResources calls mode="resources" once
    await sched.fetchDetailedResources(true);
    const resCall = reqs.find((r) => r.op === "resources");
    assert.ok(resCall && resCall.input.mode === "resources" && resCall.input.force_disk_refresh === true);
    assert.equal(store.getState().detailedResources?.children.totalRssMB, 145.0);
    assert.equal(store.getState().detailedResources?.disk.totalMB, 15.1);

    // 3. P0-15: Built HTML MUST NOT contain misleading "策略：验证后可应用" and MUST warn "未经 Bridge 自动验证"
    const html = fs.readFileSync(path.join(uiDir, "dist", "monitor.html"), "utf8");
    const hasStr = (zh) => {
      const esc = [...zh]
        .map((ch) => {
          const cp = ch.codePointAt(0);
          return cp > 127 ? `\\u${cp.toString(16).padStart(4, "0")}` : ch;
        })
        .join("");
      return html.includes(zh) || html.toLowerCase().includes(esc.toLowerCase());
    };
    assert.equal(hasStr("策略：验证后可应用"), false, "P0-15: Misleading '策略：验证后可应用' copy MUST be removed");
    assert.ok(hasStr("未经 Bridge 自动验证"), "P0-15: Unverified delivery warning MUST be present in bundle");
    assert.ok(hasStr("正在工作的 Agent"), "P0-08: Active Agents workbench section MUST be present");
    assert.ok(hasStr("继续上次工作"), "P0-13: Cross-session recovery section MUST be present");
  } finally {
    sched.stop();
  }
});

test("v1.14 Audit Hardening (P0-A03 / P1-A04 / P1-A05 / P1-A11 / P1-A14): full-tab project_key, scope clear, pagination cap, preservedTail & epoch-safe replay", async () => {
  const store = new MonitorStore(createInitialState({ theme: "auto", fontScale: "normal", reduceMotion: false }));

  // 1. P1-A14: Healthy snapshot with diagnostic: null MUST clear stale diagnostic
  store.dispatch({
    type: "APPLY_OVERVIEW",
    scopeEpoch: store.getState().scopeEpoch,
    snapshot: makeSnapshot([
      makeJob({
        jobId: "j-diag",
        status: "running",
        diagnostic: {
          category: "heartbeat_stale",
          headline: "stale",
          summary: "stale",
          facts: { cliStatus: "unknown", serviceStatus: "unknown", outputProduced: false, sessionPreserved: false, codeChanges: "not_tracked" },
          actions: [],
          rawError: null,
        },
      }),
    ]),
  });
  assert.equal(store.getState().jobsById.get("j-diag")?.diagnostic?.category, "heartbeat_stale");
  store.dispatch({
    type: "APPLY_OVERVIEW",
    scopeEpoch: store.getState().scopeEpoch,
    snapshot: makeSnapshot([makeJob({ jobId: "j-diag", status: "running", diagnostic: null })]),
  });
  assert.equal(store.getState().jobsById.get("j-diag")?.diagnostic, null, "P1-A14: diagnostic: null MUST clear stale diagnostic");

  // 2. P0-A03 / P0-N04: SET_SCOPE immediately clears members, attention, recovery, drawer, delivery.counts, board caches
  //    AND APPLY_HOST_SNAPSHOT rejects late host snapshots after scope switch!
  store.dispatch({ type: "OPEN_DRAWER", jobId: "j-diag" });
  store.dispatch({
    type: "APPLY_DELIVERY_LIST",
    scopeEpoch: store.getState().scopeEpoch,
    items: [],
    counts: { reviewPending: 7, active: 1, applied: 0, cleanupRequired: 0, cleaned: 0, total: 8 },
    policy: store.getState().policy,
    nextCursor: null,
    hasMore: false,
  });
  store.dispatch({ type: "TOGGLE_BOARD_EXPAND", id: "msg-old" });
  store.dispatch({
    type: "SET_SCOPE",
    scope: { kind: "recent", groupId: null, projectKey: "d:\\proj-a" },
  });
  assert.equal(store.getState().navigation.drawerOpen, false, "P0-A03: SET_SCOPE MUST close stale drawer");
  assert.equal(store.getState().members.length, 0);
  assert.equal(store.getState().attention.length, 0);
  assert.equal(store.getState().recovery, null);
  assert.equal(store.getState().delivery.counts.total, 0, "P0-N04: SET_SCOPE MUST zero delivery.counts");
  assert.equal(store.getState().delivery.counts.reviewPending, 0, "P0-N04: SET_SCOPE MUST zero delivery.counts.reviewPending");
  assert.equal(store.getState().board.expandedIds.size, 0, "P0-N04: SET_SCOPE MUST clear board.expandedIds");
  assert.equal(store.getState().board.detailsById.size, 0, "P0-N04: SET_SCOPE MUST clear board.detailsById");

  // P0-N04: Late host initial snapshot for old scope MUST be dropped once scopeEpoch > 0!
  store.dispatch({
    type: "APPLY_HOST_SNAPSHOT",
    snapshot: makeSnapshot([makeJob({ jobId: "j-late-host", status: "running" })]),
  });
  assert.equal(store.getState().jobOrder.includes("j-late-host"), false, "P0-N04: Late host snapshot MUST NOT pollute switched scope");

  const tabReqs = [];
  const tabTransport = {
    async connect() { return { canOpenFile: false, canAttachContext: false, canSendMessage: false }; },
    subscribe() { return () => {}; },
    dispose() {},
    async request(op, input) {
      tabReqs.push({ op, input });
      if (op === "boardList") return { items: [], removedIds: [], watermark: 1, nextCursor: null, hasMore: false, totalMatched: 0 };
      if (op === "worktreeList") return { items: [], counts: { reviewPending: 0, active: 0, applied: 0, cleanupRequired: 0, cleaned: 0, total: 0 }, policy: store.getState().policy, nextCursor: null, hasMore: false };
      if (op === "graphTimeline") {
        return {
          scope: { groupId: null, projectKey: input.project_key || null, rootJobId: null, until: null },
          nodes: { agents: [], jobs: [], boards: [] },
          edges: [],
          events: [{ id: "e1", ts: "2026-12-27T10:00:00Z", source: "job", kind: "submitted", label: "e1", fidelity: "recorded" }],
          page: { window: "latest", offset: 0, limit: 400, totalEvents: 1, hasMore: false, hasEarlier: false, nextOffset: null, latestEventId: "e1", windowFingerprint: "fp-1", incremental: false, unchanged: false },
          coverage: { complete: true, eventsExpiredJobIds: [], overflowedJobIds: [], historicalBoardPartial: false, truncated: false, totalEvents: 1 },
        };
      }
      return makeSnapshot([]);
    },
  };
  const sched = new QueryScheduler(tabTransport, store, { activeOverviewMs: 60_000, idleOverviewMs: 60_000, activeGraphMs: 60_000 });
  try {
    await sched.pollBoard({ mode: "replace" });
    await sched.fetchGraphTimeline();
    await sched.pollDelivery();
    assert.equal(tabReqs.find((r) => r.op === "boardList")?.input.project_key, "d:\\proj-a", "P0-A03: boardList MUST pass project_key");
    assert.equal(tabReqs.find((r) => r.op === "graphTimeline")?.input.project_key, "d:\\proj-a", "P0-A03: graphTimeline MUST pass project_key");
    assert.equal(tabReqs.find((r) => r.op === "worktreeList")?.input.project_key, "d:\\proj-a", "P0-A03: worktreeList MUST pass project_key");

    // 3. P1-A11: Stale SET_REPLAY_STATE from old scopeEpoch MUST NOT overwrite new scope's paused replay!
    const oldEpoch = store.getState().scopeEpoch;
    store.dispatch({ type: "SET_SCOPE", scope: { kind: "recent", groupId: null, projectKey: "d:\\proj-b" } });
    await sched.fetchGraphTimeline();
    store.dispatch({ type: "SET_REPLAY_STATE", scopeEpoch: store.getState().scopeEpoch, patch: { replayMode: "paused", position: 0, frozenTotal: 1 } });
    store.dispatch({ type: "SET_REPLAY_STATE", scopeEpoch: oldEpoch, patch: { replayMode: "live" } });
    assert.equal(store.getState().graph.replayMode, "paused", "P1-A11: Stale scopeEpoch forceLive MUST be dropped");

    // Equal-size rolling window replacement with changed windowFingerprint MUST bump pendingNewCount >= 1
    store.dispatch({
      type: "APPLY_GRAPH_TIMELINE",
      scopeEpoch: store.getState().scopeEpoch,
      payload: {
        scope: { groupId: null, projectKey: "d:\\proj-b", rootJobId: null, until: null },
        nodes: { agents: [], jobs: [], boards: [] },
        edges: [],
        events: [{ id: "e2", ts: "2026-12-27T10:00:05Z", source: "job", kind: "submitted", label: "e2", fidelity: "recorded" }],
        page: { window: "latest", offset: 0, limit: 400, totalEvents: 1, hasMore: false, hasEarlier: false, nextOffset: null, latestEventId: "e2", windowFingerprint: "fp-2", incremental: false, unchanged: false },
        coverage: { complete: true, eventsExpiredJobIds: [], overflowedJobIds: [], historicalBoardPartial: false, truncated: false, totalEvents: 1 },
      },
    });
    assert.ok(store.getState().graph.pendingNewCount >= 1, "P1-A11: Changed windowFingerprint MUST signal pending new events even at equal totalEvents");
  } finally {
    sched.stop();
  }

  // 4. P1-A04 & P1-A05: preservedTail NEVER keeps formerly-active running job, and >250 append marks historyCapReached without advancing cursor!
  const capStore = new MonitorStore(createInitialState({ theme: "auto", fontScale: "normal", reduceMotion: false }));
  const ep = capStore.getState().scopeEpoch;
  const oldRunning = makeJob({ jobId: "j-old-run", status: "running" });
  const histBatch1 = Array.from({ length: 245 }, (_, i) => makeJob({ jobId: `j-h-${i}`, status: "succeeded" }));
  capStore.dispatch({
    type: "APPLY_OVERVIEW",
    scopeEpoch: ep,
    snapshot: makeSnapshot([oldRunning, ...histBatch1], { activeJobs: [oldRunning], page: { nextCursor: "c1", hasMore: true } }),
  });
  // Next head poll: oldRunning finished and fell outside head page -> MUST NOT stay in preservedTail as running!
  capStore.dispatch({
    type: "APPLY_OVERVIEW",
    scopeEpoch: ep,
    snapshot: makeSnapshot(histBatch1.slice(0, 30), { activeJobs: [], page: { nextCursor: "c-head", hasMore: true } }),
  });
  assert.equal(capStore.getState().jobOrder.includes("j-old-run"), false, "P1-A05: Formerly-active job MUST NOT stay stuck in preservedTail");

  // Append 20 more terminal items (245 + 20 > 250 cap) -> historyCapReached=true & nextCursor=null!
  const histBatch2 = Array.from({ length: 20 }, (_, i) => makeJob({ jobId: `j-h2-${i}`, status: "succeeded" }));
  capStore.dispatch({
    type: "APPLY_OVERVIEW",
    scopeEpoch: ep,
    append: true,
    snapshot: makeSnapshot(histBatch2, { activeJobs: [], page: { nextCursor: "c2", hasMore: true } }),
  });
  assert.equal(capStore.getState().jobOrder.length, 250);
  assert.equal(capStore.getState().page.historyCapReached, true, "P1-A04: Exceeding 250 cache MUST set historyCapReached");
  assert.equal(capStore.getState().page.nextCursor, null, "P1-A04: Must NOT advance cursor past discarded items");

  // 5. P1-N03: Exactly 250 terminal items loaded with hasMore=false; 251st arrives on head poll -> MUST set historyCapReached=true!
  const exact250Store = new MonitorStore(createInitialState({ theme: "auto", fontScale: "normal", reduceMotion: false }));
  const ep250 = exact250Store.getState().scopeEpoch;
  const full250 = Array.from({ length: 250 }, (_, i) => makeJob({ jobId: `j-e-${i}`, status: "succeeded" }));
  exact250Store.dispatch({
    type: "APPLY_OVERVIEW",
    scopeEpoch: ep250,
    snapshot: makeSnapshot(full250, { activeJobs: [], page: { nextCursor: null, hasMore: false } }),
  });
  assert.equal(exact250Store.getState().jobOrder.length, 250);
  assert.equal(Boolean(exact250Store.getState().page.historyCapReached), false);
  const newest251 = makeJob({ jobId: "j-e-251", status: "succeeded" });
  exact250Store.dispatch({
    type: "APPLY_OVERVIEW",
    scopeEpoch: ep250,
    snapshot: makeSnapshot([newest251, ...full250.slice(0, 29)], { activeJobs: [], page: { nextCursor: "c-new", hasMore: true } }),
  });
  assert.equal(exact250Store.getState().jobOrder.length, 250);
  assert.equal(exact250Store.getState().page.historyCapReached, true, "P1-N03: Head poll evicting 250th item MUST set historyCapReached=true");

  // 6. P1-N02 / P1-R01: Out-of-order Graph R1/R2/R3 dedup-reuse race in SAME scopeEpoch MUST NOT regress 3 -> 2 nodes!
  const raceStore = new MonitorStore(createInitialState({ theme: "auto", fontScale: "normal", reduceMotion: false }));
  let resolveR1 = null;
  let graphCalls = 0;
  const raceTransport = {
    async connect() { return { canOpenFile: false, canAttachContext: false, canSendMessage: false }; },
    subscribe() { return () => {}; },
    dispose() {},
    async request(op, input) {
      if (op !== "graphTimeline") return makeSnapshot([]);
      graphCalls++;
      if (graphCalls === 1) {
        return {
          scope: { groupId: null, projectKey: null, rootJobId: null, until: null },
          nodes: { agents: [], jobs: [{ jobId: "jA", target: "codex_run", status: "succeeded" }], boards: [] },
          edges: [],
          events: [{ id: "eA", ts: "2026-12-27T10:00:00Z", source: "job", kind: "submitted", label: "A", fidelity: "recorded" }],
          page: { window: "latest", offset: 0, limit: 400, totalEvents: 1, hasMore: false, hasEarlier: false, nextOffset: null, latestEventId: "eA", windowFingerprint: "fp-A", incremental: false, unchanged: false },
          coverage: { complete: true, eventsExpiredJobIds: [], overflowedJobIds: [], historicalBoardPartial: false, truncated: false, totalEvents: 1 },
        };
      }
      if (graphCalls === 2) {
        // Delayed fallback full window R1 (2 jobs) shared by R3 via dedup!
        return await new Promise((resolve) => {
          resolveR1 = () =>
            resolve({
              scope: { groupId: null, projectKey: null, rootJobId: null, until: null },
              nodes: { agents: [], jobs: [{ jobId: "jA", target: "codex_run", status: "succeeded" }, { jobId: "jB", target: "codex_run", status: "succeeded" }], boards: [] },
              edges: [],
              events: [
                { id: "eA", ts: "2026-12-27T10:00:00Z", source: "job", kind: "submitted", label: "A", fidelity: "recorded" },
                { id: "eB", ts: "2026-12-27T10:00:02Z", source: "job", kind: "submitted", label: "B", fidelity: "recorded" },
              ],
              page: { window: "latest", offset: 0, limit: 400, totalEvents: 2, hasMore: false, hasEarlier: false, nextOffset: null, latestEventId: "eB", windowFingerprint: "fp-AB", incremental: false, unchanged: false },
              coverage: { complete: true, eventsExpiredJobIds: [], overflowedJobIds: [], historicalBoardPartial: false, truncated: false, totalEvents: 2 },
            });
        });
      }
      // Newer full forceLive R2 returning [A, M, B] with fp-AMB
      return {
        scope: { groupId: null, projectKey: null, rootJobId: null, until: null },
        nodes: { agents: [], jobs: [{ jobId: "jA", target: "codex_run", status: "succeeded" }, { jobId: "jM", target: "dsh_run", status: "succeeded" }, { jobId: "jB", target: "codex_run", status: "succeeded" }], boards: [] },
        edges: [],
        events: [
          { id: "eA", ts: "2026-12-27T10:00:00Z", source: "job", kind: "submitted", label: "A", fidelity: "recorded" },
          { id: "eM", ts: "2026-12-27T10:00:01Z", source: "job", kind: "submitted", label: "M", fidelity: "recorded" },
          { id: "eB", ts: "2026-12-27T10:00:02Z", source: "job", kind: "submitted", label: "B", fidelity: "recorded" },
        ],
        page: { window: "latest", offset: 0, limit: 400, totalEvents: 3, hasMore: false, hasEarlier: false, nextOffset: null, latestEventId: "eB", windowFingerprint: "fp-AMB", incremental: false, unchanged: false },
        coverage: { complete: true, eventsExpiredJobIds: [], overflowedJobIds: [], historicalBoardPartial: false, truncated: false, totalEvents: 3 },
      };
    },
  };
  const raceSched = new QueryScheduler(raceTransport, raceStore, { activeOverviewMs: 60_000, idleOverviewMs: 60_000, activeGraphMs: 60_000, maxParallelReads: 4 });
  try {
    await raceSched.fetchGraphTimeline();
    const pR1 = raceSched.fetchGraphTimeline();
    const pR2 = raceSched.fetchGraphTimeline({ forceLive: true });
    // R3 reuses R1's in-flight dedup Promise BEFORE R2 finishes -> MUST inherit R1's older requestSeq!
    const pR3 = raceSched.fetchGraphTimeline();
    await pR2;
    assert.equal(raceStore.getState().graph.payload?.page?.windowFingerprint, "fp-AMB");
    assert.equal(raceStore.getState().graph.payload?.nodes.jobs.length, 3);
    resolveR1();
    await Promise.all([pR1, pR3]);
    assert.equal(raceStore.getState().graph.payload?.page?.windowFingerprint, "fp-AMB", "P1-R01: Dedup-reused R3 MUST inherit R1 seq and NOT overwrite R2");
    assert.equal(raceStore.getState().graph.payload?.nodes.jobs.length, 3, "P1-R01: Nodes MUST NOT regress from 3 to 2");
    assert.equal(raceStore.getState().graph.payload?.events.length, 3);
  } finally {
    raceSched.stop();
  }

  // 7. P2-R02: Same-scope late APPLY_HOST_SNAPSHOT at scopeEpoch=0 MUST NOT overwrite fresher APPLY_OVERVIEW!
  const hostStore = new MonitorStore(createInitialState({ theme: "auto", fontScale: "normal", reduceMotion: false }));
  hostStore.dispatch({
    type: "APPLY_OVERVIEW",
    scopeEpoch: 0,
    snapshot: makeSnapshot([makeJob({ jobId: "j-fresh", status: "succeeded" })]),
  });
  hostStore.dispatch({
    type: "APPLY_HOST_SNAPSHOT",
    snapshot: makeSnapshot([makeJob({ jobId: "j-old-host", status: "running" })]),
  });
  assert.deepEqual(hostStore.getState().jobOrder, ["j-fresh"], "P2-R02: Late host snapshot MUST NOT overwrite fresher APPLY_OVERVIEW at epoch 0");

  // 8. P1-4-02: Two concurrent callers sharing the SAME incremental Graph Promise MUST NOT trigger a spurious forceLive!
  const dupStore = new MonitorStore(createInitialState({ theme: "auto", fontScale: "normal", reduceMotion: false }));
  let dupGraphCalls = 0;
  let resolveDupInc = null;
  const dupTransport = {
    async connect() { return { canOpenFile: false, canAttachContext: false, canSendMessage: false }; },
    subscribe() { return () => {}; },
    dispose() {},
    async request(op) {
      if (op !== "graphTimeline") return makeSnapshot([]);
      dupGraphCalls++;
      if (dupGraphCalls === 1) {
        return {
          scope: { groupId: null, projectKey: null, rootJobId: null, until: null },
          nodes: { agents: [], jobs: [{ jobId: "j1", target: "codex_run", status: "succeeded" }], boards: [] },
          edges: [],
          events: [{ id: "e1", ts: "2026-12-27T10:00:00Z", source: "job", kind: "submitted", label: "1", fidelity: "recorded" }],
          page: { window: "latest", offset: 0, limit: 400, totalEvents: 1, hasMore: false, hasEarlier: false, nextOffset: null, latestEventId: "e1", windowFingerprint: "fp-1", incremental: false, unchanged: false },
          coverage: { complete: true, eventsExpiredJobIds: [], overflowedJobIds: [], historicalBoardPartial: false, truncated: false, totalEvents: 1 },
        };
      }
      return await new Promise((resolve) => {
        resolveDupInc = () =>
          resolve({
            scope: { groupId: null, projectKey: null, rootJobId: null, until: null },
            nodes: { agents: [], jobs: [{ jobId: "j1", target: "codex_run", status: "succeeded" }, { jobId: "j2", target: "dsh_run", status: "succeeded" }], boards: [] },
            edges: [],
            events: [{ id: "e2", ts: "2026-12-27T10:00:02Z", source: "job", kind: "submitted", label: "2", fidelity: "recorded" }],
            page: { window: "latest", offset: 0, limit: 400, totalEvents: 2, hasMore: false, hasEarlier: false, nextOffset: null, latestEventId: "e2", windowFingerprint: "fp-2", incremental: true, unchanged: false },
            coverage: { complete: true, eventsExpiredJobIds: [], overflowedJobIds: [], historicalBoardPartial: false, truncated: false, totalEvents: 2 },
          });
      });
    },
  };
  const dupSched = new QueryScheduler(dupTransport, dupStore, { activeOverviewMs: 60_000, idleOverviewMs: 60_000, activeGraphMs: 60_000, maxParallelReads: 4 });
  try {
    await dupSched.fetchGraphTimeline();
    const c1 = dupSched.fetchGraphTimeline();
    const c2 = dupSched.fetchGraphTimeline();
    resolveDupInc();
    await Promise.all([c1, c2]);
    assert.equal(dupGraphCalls, 2, "P1-4-02: Shared incremental Promise MUST NOT trigger an extra spurious forceLive call");
    assert.equal(dupStore.getState().graph.payload?.events.length, 2);
  } finally {
    dupSched.stop();
  }

  // 9. P1-5-01: Board delta poll receiving scopeChanged=true automatically triggers scoped replace and clears exited items!
  const sigStore = new MonitorStore(createInitialState({ theme: "auto", fontScale: "normal", reduceMotion: false }));
  sigStore.dispatch({ type: "SET_SCOPE", scope: { kind: "recent", groupId: null, projectKey: "d:\\dyn_parent" } });
  const sigCalls = [];
  const sigTransport = {
    async connect() { return { canOpenFile: false, canAttachContext: false, canSendMessage: false }; },
    subscribe() { return () => {}; },
    dispose() {},
    async request(op, input) {
      if (op !== "boardList") return makeSnapshot([]);
      sigCalls.push(input);
      if (sigCalls.length === 1) {
        return {
          items: [{ id: "msg-sub", revision: 1, firstSeq: 1, latestSeq: 1, historicalOnly: false, title: "sub", kind: "note", status: "open", from: "antigravity", to: "all", workspace: "d:\\dyn_parent\\sub", tags: [], commentCount: 0, preview: "p", linkedGroups: [], createdAt: "2026-12-27T00:00:00Z", updatedAt: "2026-12-27T00:00:00Z" }],
          removedIds: [],
          watermark: 1,
          scopeSignature: "sig-v1",
          scopeChanged: false,
          nextCursor: null,
          hasMore: false,
          totalMatched: 1,
        };
      }
      if (sigCalls.length === 2) {
        // Delta sees scopeChanged=true!
        return {
          items: [],
          removedIds: [],
          watermark: 1,
          scopeSignature: "sig-v2",
          scopeChanged: true,
          nextCursor: null,
          hasMore: false,
          totalMatched: 0,
        };
      }
      // Automatic replace returns authoritative empty list with sig-v2
      return {
        items: [],
        removedIds: [],
        watermark: 1,
        scopeSignature: "sig-v2",
        scopeChanged: false,
        nextCursor: null,
        hasMore: false,
        totalMatched: 0,
      };
    },
  };
  const sigSched = new QueryScheduler(sigTransport, sigStore, { activeOverviewMs: 60_000, idleOverviewMs: 60_000 });
  try {
    await sigSched.pollBoard({ mode: "replace" });
    assert.equal(sigStore.getState().board.items.length, 1);
    assert.equal(sigStore.getState().board.scopeSignature, "sig-v1");
    // P2-6-01: Expand & cache detail for msg-sub BEFORE scopeChanged replace -> replace MUST prune both!
    sigStore.dispatch({ type: "TOGGLE_BOARD_EXPAND", id: "msg-sub" });
    sigStore.dispatch({
      type: "APPLY_BOARD_DETAIL",
      scopeEpoch: sigStore.getState().scopeEpoch,
      filterEpoch: sigStore.getState().boardFilterEpoch,
      mutationEpoch: sigStore.getState().board.listMutationEpoch,
      detail: {
        item: { id: "msg-sub", revision: 1, firstSeq: 1, latestSeq: 1, historicalOnly: false, title: "sub", kind: "note", status: "open", from: "antigravity", to: "all", workspace: "d:\\dyn_parent\\sub", tags: [], content: "body", comments: [], createdAt: "2026-12-27T00:00:00Z", updatedAt: "2026-12-27T00:00:00Z" },
        events: [],
        linkedJobs: [],
      },
    });
    assert.equal(sigStore.getState().board.expandedIds.size, 1);
    assert.equal(sigStore.getState().board.detailsById.size, 1);
    await sigSched.pollBoard({ mode: "delta" });
    assert.equal(sigCalls[1].scope_signature, "sig-v1", "P1-5-01: Delta MUST send stored scope_signature");
    assert.equal(sigCalls.length, 3, "P1-5-01: scopeChanged=true MUST trigger automatic scoped replace");
    assert.equal(sigStore.getState().board.items.length, 0, "P1-5-01: Exited item MUST be removed after replace");
    assert.equal(sigStore.getState().board.expandedIds.size, 0, "P2-6-01: Exited item MUST be pruned from expandedIds on replace");
    assert.equal(sigStore.getState().board.detailsById.size, 0, "P2-6-01: Exited item MUST be pruned from detailsById on replace");
    assert.equal(sigStore.getState().board.scopeSignature, "sig-v2");
  } finally {
    sigSched.stop();
  }
});

test("v1.15 Step 2 (V15-06..V15-09): executionProfile merge, unified actionQueue scope clear, transport ops & UI copy", async () => {
  const store = new MonitorStore(createInitialState({ theme: "auto", fontScale: "normal", reduceMotion: false }));
  const snap = makeSnapshot([
    makeJob({
      jobId: "j-v15-1",
      status: "running",
      executionProfile: {
        requestedModel: "@codex-deep",
        resolvedModel: "gpt-5.4",
        observedModel: "gpt-5.4",
        displayModel: "gpt-5.4",
        provider: "openai-codex",
        preset: "@codex-deep",
        reasoning: {
          supported: true,
          parameter: "reasoning_effort",
          values: ["low", "medium", "high", "xhigh"],
          value: "high",
          label: "high",
        },
        sandbox: "workspace-write",
        worktree: true,
        worktreePath: "D:/wt/j-v15-1",
        cwd: "D:/repo",
      },
    }),
  ]);
  snap.workflowNotices = [{runId:"wf-1", status:"succeeded", headline:"调研完成", jobs:2, completedMs:1}];
  snap.actionQueue = [
    {
      id: "att:job:j-v15-1",
      entityKey: "job:j-v15-1",
      severity: "high",
      source: "attention",
      kind: "resumable_job",
      title: "需要处理",
      detail: "合并去重后的统一行动项",
      action: "open_job",
      ctaLabel: "查看详情",
      jobId: "j-v15-1",
    },
  ];
  store.dispatch({ type: "APPLY_OVERVIEW", scopeEpoch: store.getState().scopeEpoch, snapshot: snap });
  assert.equal(store.getState().workflowNotices[0].runId, "wf-1");
  assert.equal(store.getState().actionQueue.length, 1);
  assert.equal(store.getState().jobsById.get("j-v15-1")?.executionProfile?.reasoning.value, "high");

  // Switching scope MUST clear actionQueue immediately so stale project actions never flash!
  store.dispatch({ type: "SET_SCOPE", scope: { kind: "recent", groupId: null, projectKey: "d:\\other" } });
  assert.deepEqual(store.getState().workflowNotices, []);
  assert.equal(store.getState().actionQueue.length, 0);

  // Verify McpAppTransport maps new v1.15 operations to exact app-only tools
  const sentTools = [];
  const fakeApp = {
    async connect() {},
    getHostContext() { return { theme: "dark" }; },
    getHostCapabilities() { return {}; },
    async callServerTool({ name, arguments: args }) {
      sentTools.push({ name, args });
      return { structuredContent: { ok: true, rawHash: "0123456789abcdef" } };
    },
  };
  const tr = new McpAppTransport("1.14.0", fakeApp);
  await tr.connect();
  await tr.request("models", { mode: "models", refresh: false });
  await tr.request("dispatchPreview", { mode: "dispatch_preview", spec: "codex:deep" });
  await tr.request("presetManage", { action: "favorite", entry: "@codex-deep", enabled: true });
  await tr.request("quickDispatch", { spec: "codex", prompt: "hi" });
  await tr.request("jobIntervene", { action: "handoff", job_id: "j-v15-1", to: "dsh" });
  assert.deepEqual(
    sentTools.map((t) => t.name),
    ["app_monitor_snapshot", "app_monitor_snapshot", "app_preset_manage", "app_quick_dispatch", "app_job_intervene"]
  );

  // Verify built monitor.html includes Step 2 UI labels (Quick Dispatch, Model Studio, Unified Action Queue & 4 Interventions)
  const html = fs.readFileSync(path.join(uiDir, "dist", "monitor.html"), "utf8");
  const hasStr = (zh) => {
    const escU = [...zh]
      .map((ch) => {
        const cp = ch.codePointAt(0);
        return cp > 127 ? `\\u${cp.toString(16).padStart(4, "0")}` : ch;
      })
      .join("");
    const escX = [...zh]
      .map((ch) => {
        const cp = ch.codePointAt(0);
        return cp > 127 && cp <= 255
          ? `\\x${cp.toString(16).padStart(2, "0")}`
          : cp > 255
            ? `\\u${cp.toString(16).padStart(4, "0")}`
            : ch;
      })
      .join("");
    return (
      html.includes(zh) ||
      html.toLowerCase().includes(escU.toLowerCase()) ||
      html.toLowerCase().includes(escX.toLowerCase())
    );
  };
  for (const label of ["待我介入", "快捷派单", "模型与预设", "停止并纠偏", "换模型重试", "跨 Agent 交接"]) {
    assert.ok(hasStr(label), `v1.15 Step 2: Built monitor.html MUST contain "${label}"`);
  }
});

test("v1.15 Step 3 (V15-12): HttpSidecarTransport sends CSRF header, advertises observeOnly & handles 401/403 cleanly", async () => {
  const calls = [];
  const fakeFetch = async (url, init) => {
    calls.push({ url, init });
    const parsed = JSON.parse(init.body);
    if (parsed.operation === "cancelJob") {
      return {
        ok: false,
        status: 403,
        async json() {
          return { ok: false, error: { code: "OBSERVE_ONLY_MODE", message: "Read-only observe mode" } };
        },
      };
    }
    if (parsed.operation === "overview") {
      return {
        ok: true,
        status: 200,
        async json() {
          return { ok: true, data: { apiVersion: 2, jobs: [] } };
        },
      };
    }
    return {
      ok: false,
      status: 401,
      async json() {
        return { ok: false, error: { code: "UNAUTHORIZED", message: "Expired" } };
      },
    };
  };

  const tr = new HttpSidecarTransport({ endpoint: "/api/rpc", fetchImpl: fakeFetch });
  const events = [];
  tr.subscribe((ev) => events.push(ev));
  const caps = await tr.connect();
  assert.equal(caps.observeOnly, true);
  assert.equal(caps.canOpenFile, false);
  assert.equal(caps.canAttachContext, false);
  assert.equal(caps.canSendMessage, false);

  const ov = await tr.request("overview", { mode: "overview" });
  assert.equal(ov.apiVersion, 2);
  assert.equal(calls[0].init.credentials, "same-origin");
  assert.equal(calls[0].init.headers["X-Agent-Bridge-Client"], "monitor-web");

  await assert.rejects(
    () => tr.request("cancelJob", { job_id: "j-1" }),
    (err) => err?.code === "OBSERVE_ONLY_MODE"
  );
  await assert.rejects(
    () => tr.request("groups", {}),
    (err) => err?.code === "UNAUTHORIZED"
  );
  assert.ok(events.some((e) => e.type === "disconnected"), "401 MUST emit disconnected event");
  tr.dispose();

  const html = fs.readFileSync(path.join(uiDir, "dist", "monitor.html"), "utf8");
  const hasStr = (zh) => {
    const escU = [...zh]
      .map((ch) => {
        const cp = ch.codePointAt(0);
        return cp > 127 ? `\\u${cp.toString(16).padStart(4, "0")}` : ch;
      })
      .join("");
    const escX = [...zh]
      .map((ch) => {
        const cp = ch.codePointAt(0);
        return cp > 127 && cp <= 255
          ? `\\x${cp.toString(16).padStart(2, "0")}`
          : cp > 255
            ? `\\u${cp.toString(16).padStart(4, "0")}`
            : ch;
      })
      .join("");
    return (
      html.includes(zh) ||
      html.toLowerCase().includes(escU.toLowerCase()) ||
      html.toLowerCase().includes(escX.toLowerCase())
    );
  };
  assert.ok(hasStr("观察版（只读）"), "v1.15 Step 3: Built monitor.html MUST include observe-only badge copy");
  assert.ok(html.includes("agent-bridge-mode"), "v1.15 Step 3: Built monitor.html MUST support dual-mode web-observe bootstrap");
});

test("v1.15 Audit Hardening (R43-R48): HttpSidecarTransport in-flight abort on dispose, pinnedProject & observeOnly UI gates", async () => {
  // R48: Disposing HttpSidecarTransport MUST abort every in-flight fetch immediately!
  let capturedSignal = null;
  const hangingFetch = (_url, init) => {
    capturedSignal = init.signal;
    return new Promise((_resolve, reject) => {
      init.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    });
  };
  const tr = new HttpSidecarTransport({ endpoint: "/api/rpc", fetchImpl: hangingFetch, pinnedProject: true });
  const caps = await tr.connect();
  assert.equal(caps.observeOnly, true);
  assert.equal(caps.pinnedProject, true);

  const reqPromise = tr.request("overview", { mode: "overview" });
  assert.ok(capturedSignal && !capturedSignal.aborted);
  tr.dispose();
  assert.equal(capturedSignal.aborted, true, "R48: dispose() MUST abort in-flight HTTP request");
  await assert.rejects(() => reqPromise, (err) => err?.code === "DISPOSED" || err?.code === "ABORTED");

  // Verify built bundle contains pinned-project lock copy, read-only worktree chip copy, and preview lock copy
  const html = fs.readFileSync(path.join(uiDir, "dist", "monitor.html"), "utf8");
  const hasStr = (zh) => {
    const escU = [...zh]
      .map((ch) => {
        const cp = ch.codePointAt(0);
        return cp > 127 ? `\\u${cp.toString(16).padStart(4, "0")}` : ch;
      })
      .join("");
    const escX = [...zh]
      .map((ch) => {
        const cp = ch.codePointAt(0);
        return cp > 127 && cp <= 255
          ? `\\x${cp.toString(16).padStart(2, "0")}`
          : cp > 255
            ? `\\u${cp.toString(16).padStart(4, "0")}`
            : ch;
      })
      .join("");
    return (
      html.includes(zh) ||
      html.toLowerCase().includes(escU.toLowerCase()) ||
      html.toLowerCase().includes(escX.toLowerCase())
    );
  };
  assert.ok(hasStr("项目已锁定"), "P2-06: Pinned project badge MUST be present in bundle");
  assert.ok(hasStr("只读 · Worktree"), "P2-02: Read-only Worktree label MUST be separated from write label");
  assert.ok(hasStr("已锁定计划"), "P1-12: Bound preview state label MUST be present in bundle");
});

test("v1.15 Round 2 Behavior Gates (R2-G29): HttpSidecarTransport aborts during body json() read + sends X-Agent-Bridge-Token & McpAppTransport forwards AbortSignal", async () => {
  // 1. R2-G29 (HTTP): Headers resolved, body json() still pending -> dispose() MUST abort signal & reject DISPOSED!
  let capturedHeaders = null;
  let capturedSignal = null;
  let releaseBody = null;
  const slowBodyFetch = (_url, init) => {
    capturedHeaders = init.headers;
    capturedSignal = init.signal;
    return Promise.resolve({
      ok: true,
      status: 200,
      json: () =>
        new Promise((resolve, reject) => {
          releaseBody = () => resolve({ ok: true, data: { stale: true } });
          init.signal.addEventListener("abort", () => reject(new Error("body aborted")), { once: true });
        }),
    });
  };
  const httpTr = new HttpSidecarTransport({
    endpoint: "/api/rpc",
    rpcToken: "tok-origin-bound-123",
    fetchImpl: slowBodyFetch,
  });
  await httpTr.connect();
  const bodyReq = httpTr.request("overview", { mode: "overview" });
  // Wait one microtask so fetch() resolves headers and execution enters await resp.json()
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(capturedHeaders["X-Agent-Bridge-Token"], "tok-origin-bound-123", "R2-P2-07: Must send origin-bound X-Agent-Bridge-Token header");
  assert.equal(capturedSignal.aborted, false);
  httpTr.dispose();
  assert.equal(capturedSignal.aborted, true, "R2-G29: dispose() MUST abort signal even after response headers arrived!");
  await assert.rejects(() => bodyReq, (err) => err?.code === "DISPOSED" || err?.code === "ABORTED");
  releaseBody?.();

  // 2. R2-G29 (MCP): McpAppTransport forwards AbortSignal to callServerTool AND rejects immediately on abort!
  let mcpReceivedSignal = null;
  const fakeMcpApp = {
    callServerTool: (_params, opts) => {
      mcpReceivedSignal = opts?.signal || null;
      return new Promise(() => {}); // hangs forever unless aborted
    },
  };
  const mcpTr = new McpAppTransport();
  mcpTr.app = fakeMcpApp;
  const ac = new AbortController();
  const mcpReq = mcpTr.request("overview", { mode: "overview" }, { signal: ac.signal });
  assert.equal(mcpReceivedSignal, ac.signal, "R2-P2-07: McpAppTransport MUST pass AbortSignal to callServerTool");
  ac.abort();
  await assert.rejects(() => mcpReq, (err) => err?.code === "ABORTED");
});

test("v1.15 Round 2 Behavior Gates (R2-G25..R2-G28): modal session isolation, observeOnly cancel guard & IME draft preservation", async () => {
  // Verify R2-G25/G26/G27/G28 behavioral contracts directly in source modules (paired with G36 byte-for-byte bundle check)
  const modalSrc = fs.readFileSync(path.join(uiDir, "src", "components", "QuickDispatchModal.tsx"), "utf8");
  assert.ok(modalSrc.includes("modalSessionRef"), "R2-G25: QuickDispatchModal MUST track modalSessionRef across open/scope transitions");
  assert.ok(modalSrc.includes("catalogSeqRef"), "R2-G26: loadCatalog MUST use sequence guard against out-of-order responses");
  assert.match(modalSrc, /group_id: groupId\.trim\(\)/);
  assert.match(modalSrc, /groupId, jobTitle, allowDefaultFallback, scopeEpoch, previewRevision/);
  assert.match(modalSrc, /mode: "dispatch_preview", \.\.\.draft/);
  assert.match(modalSrc, /const selectShortcut = [^}]*setExplicitTarget\(""\)[^}]*setExplicitModel\(""\)[^}]*setExplicitProvider\(""\)/);
  assert.match(modalSrc, /onInput=\{\(e\) => selectShortcut\(e.currentTarget.value\)\}/);
  assert.match(modalSrc, /selectShortcut\(p.alias\)/);
  assert.match(modalSrc, /selectShortcut\(r.id\)/);
  assert.match(modalSrc, /供应商：<b class="mono">\{preview.preview.provider\}/);
  assert.match(modalSrc, /request\("quickDispatch", \{\s+\.\.\.draft/);
  assert.match(modalSrc, /setPreviewRevision\(\(revision\) => revision \+ 1\)/);
  assert.ok(modalSrc.includes("modalSessionRef.current === submitSession"), "R2-G25: Late submit response MUST NOT clear/close a newer modal session");
  assert.ok(modalSrc.includes("clear_inherited_presets"), "R2-P2-04: Unstarring inherited favorite MUST pass clear_inherited_presets");

  const overviewSrc = fs.readFileSync(path.join(uiDir, "src", "views", "OverviewView.tsx"), "utf8");
  assert.ok(overviewSrc.includes("if (observeOnly)") && overviewSrc.includes("!observeOnly && j.status === \"cancel_failed\""), "R2-G28: OverviewView MUST suppress retry_cancel actions in observeOnly mode");
  const appSrc = fs.readFileSync(path.join(uiDir, "src", "App.tsx"), "utf8");
  assert.ok(appSrc.includes("if (caps.observeOnly || store.getState().busyAction) return;"), "R2-G28: App.handleCancelJob MUST guard caps.observeOnly");

  const drawerSrc = fs.readFileSync(path.join(uiDir, "src", "detail", "JobDrawer.tsx"), "utf8");
  assert.ok(drawerSrc.includes("activeJobIdRef.current === targetJobId"), "R2-G25: JobDrawer callbacks MUST guard activeJobIdRef against late job switches");
  assert.ok(drawerSrc.includes("draftSignature"), "R2-P1-07: JobDrawer intervention request keys MUST be keyed by draftSignature");
  assert.equal(drawerSrc.includes("if (!interveneComposingRef.current) {\n                  setRedirectPrompt"), false, "R2-G27: Controlled IME input MUST NOT swallow onInput updates during composition");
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

test("Mode B Web Monitor: HttpSidecarTransport parses #job/#group deep links, syncs route & emits focus events", async () => {
  const jobId = "job-20261228-a1b2c3d4e5f6";
  assert.deepEqual(parseMonitorRoute({ hash: `#job=${jobId}` }), { jobId });
  assert.deepEqual(parseMonitorRoute({ hash: `#group=grp-demo&job=${jobId}` }), {
    jobId,
    groupId: "grp-demo",
  });
  assert.deepEqual(parseMonitorRoute({ search: `?group_id=grp-q&job_id=${jobId}` }), {
    jobId,
    groupId: "grp-q",
  });
  assert.deepEqual(parseMonitorRoute({ hash: "#job=bad-id&group=bad group!" }), {});

  assert.equal(formatMonitorRouteHash({ jobId, groupId: "grp-demo" }), `#group=grp-demo&job=${jobId}`);
  assert.equal(formatMonitorRouteHash({ jobId }), `#job=${jobId}`);
  assert.equal(formatMonitorRouteHash({ groupId: "grp-demo" }), "#group=grp-demo");
  assert.equal(formatMonitorRouteHash({}), "");

  const synced = [];
  const events = [];
  const tr = new HttpSidecarTransport({
    endpoint: "/api/rpc",
    fetchImpl: async () => new Response(JSON.stringify({ ok: true, data: {} }), { status: 200 }),
    locationProvider: () => ({ hash: `#group=grp-demo&job=${jobId}`, search: "", pathname: "/" }),
    onRouteSync: (hash) => synced.push(hash),
  });
  tr.subscribe((ev) => events.push(ev));
  await tr.connect();
  assert.deepEqual(events[0], {
    type: "connected",
    capabilities: {
      canOpenFile: false,
      openFileSupport: "unsupported",
      canAttachContext: false,
      canSendMessage: false,
      observeOnly: true,
      pinnedProject: false,
    },
  });
  assert.deepEqual(events[1], {
    type: "focus_job",
    jobId,
    groupId: "grp-demo",
    fromInput: true,
  });

  tr.syncRoute({ jobId, groupId: "grp-demo" });
  tr.syncRoute({ jobId: null, groupId: "grp-demo" });
  tr.syncRoute({ jobId: null, groupId: null });
  assert.deepEqual(synced, [`#group=grp-demo&job=${jobId}`, "#group=grp-demo", ""]);
  tr.dispose();

  const groupEvents = [];
  const trGroup = new HttpSidecarTransport({
    endpoint: "/api/rpc",
    fetchImpl: async () => new Response(JSON.stringify({ ok: true, data: {} }), { status: 200 }),
    locationProvider: () => ({ hash: "#group=grp-only", search: "", pathname: "/" }),
  });
  trGroup.subscribe((ev) => groupEvents.push(ev));
  await trGroup.connect();
  assert.deepEqual(groupEvents[1], {
    type: "focus_group",
    groupId: "grp-only",
    fromInput: true,
  });
  trGroup.dispose();
});

test("Delivery states have consistent labels for workflow summaries and acceptance", () => {
  assert.equal(flowLabel("held"), "成果已暂存");
  assert.equal(flowLabel("revised"), "已有返工版本");
  assert.equal(flowLabel("applied"), "已交付");
  assert.equal(flowLabel("rolled_back"), "已回滚");
  assert.equal(flowLabel("awaiting_delivery"), "待人工交付");
  assert.equal(flowLabel("future_state"), "future_state");
});
