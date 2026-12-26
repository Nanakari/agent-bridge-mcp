/**
 * Graph Topology & Deterministic Replay Synthesizer (Phase 2 / v1.11).
 *
 * Invariants:
 * - Every node, edge, and timeline event comes from verified persisted evidence (SQLite jobs, board_events, worktrees, optional JSONL).
 * - Never infers dependencies from timestamps, shared repo, or shared target.
 * - Broadcast posts (`to === "all"`) increment poster broadcastCount instead of fabricating fake point-to-point edges.
 * - Explicitly reports ReplayCoverage (expired/overflowed JSONL, historical board snapshots, truncation).
 */

import { getDb } from "../db.mjs";
import { getJobEventsFilePath, streamValidJobEvents } from "../jobs.mjs";
import { validateGraphTimelineArgs } from "./contracts.mjs";

function parseJson(raw, fallback = {}) {
  try {
    return JSON.parse(raw || "") ?? fallback;
  } catch {
    return fallback;
  }
}

function resolveAgent(target, registry) {
  const entry = registry?.getToolEntry?.(target);
  if (entry?.adapter) {
    return {
      agentId: entry.adapter.agentName || entry.adapter.id,
      displayName: entry.adapter.displayName || entry.adapter.agentName || entry.adapter.id,
    };
  }
  const t = String(target || "");
  if (t === "codex_run" || t === "codex_review") return { agentId: "codex", displayName: "Codex" };
  if (t === "dsh_run") return { agentId: "dsh", displayName: "DSH" };
  if (t === "agy_run") return { agentId: "antigravity", displayName: "Antigravity" };
  if (t === "claude_run") return { agentId: "claude", displayName: "Claude" };
  if (t === "llm_run") return { agentId: "llm", displayName: "LLM" };
  return { agentId: t || "unknown", displayName: t || "Unknown" };
}

const SOURCE_PRIORITY = {
  job_submitted: 10,
  job_started: 20,
  job_resumed: 25,
  board_posted: 30,
  board_snapshot: 30,
  board_claimed: 31,
  board_job_linked: 32,
  board_commented: 33,
  board_reassigned: 34,
  board_status_changed: 35,
  board_released: 36,
  board_archived: 37,
  artifact: 40,
  worktree_applied: 50,
  job_finished: 60,
};

function priorityOf(ev) {
  if (ev.source === "artifact") return SOURCE_PRIORITY.artifact;
  return SOURCE_PRIORITY[`${ev.source}_${ev.kind}`] ?? SOURCE_PRIORITY[ev.kind] ?? 45;
}

const ARTIFACT_EVENT_KINDS = new Set(["command", "tool_call", "file_change"]);

function readOptionalJobArtifactEvents(jobRow, maxEvents = 60) {
  const file = getJobEventsFilePath(jobRow.job_id);
  const { events: parsedEvents, truncated } = streamValidJobEvents(file, {
    maxEvents,
    kindFilter: ARTIFACT_EVENT_KINDS,
  });
  return {
    truncated,
    events: parsedEvents.map((parsed) => ({
      id: `artifact:${jobRow.job_id}:${parsed.seq}`,
      ts: (typeof parsed.ts === "string" && parsed.ts) || jobRow.started_at || jobRow.created_at,
      source: "artifact",
      kind: parsed.kind,
      jobId: jobRow.job_id,
      groupId: jobRow.group_id || null,
      label: (typeof parsed.title === "string" && parsed.title ? parsed.title : parsed.kind).slice(0, 140),
      fidelity: "recorded",
    })),
  };
}

function boardEventLabel(ev, itemTitle) {
  const title = itemTitle ? `「${itemTitle.slice(0, 48)}」` : ev.item_id;
  const actor = ev.actor || "unknown";
  switch (ev.event_kind) {
    case "posted":
      return `${actor} 向 ${ev.recipient || "all"} 发布 ${title}`;
    case "commented":
      return `${actor} 在 ${title} 追加批注`;
    case "claimed":
      return `${actor} 认领了 ${title}`;
    case "released":
      return `${actor} 释放了 ${title} 的认领`;
    case "status_changed":
      return `${actor} 将 ${title} 状态更新为 ${ev.item_status || "unknown"}`;
    case "reassigned":
      return `${actor} 将 ${title} 转交给 ${ev.recipient || "all"}`;
    case "job_linked":
      return `${title} 绑定任务 ${ev.linked_job_id || ""}`.trim();
    case "archived":
      return `${actor} 归档了 ${title}`;
    case "snapshot":
      return `历史基线快照：${title}（${ev.item_status || "open"}）`;
    default:
      return `${actor} 更新了 ${title}`;
  }
}

export function buildGraphTimeline(args = {}, { registry } = {}) {
  const { groupId, rootJobId, jobId, until, offset, limit } = validateGraphTimelineArgs(args);
  const db = getDb();

  // 1. Collect scoped jobs using LIMIT+1 to truthfully detect truncation (P2-N10)
  let jobRows = [];
  let jobsTruncated = false;
  if (groupId) {
    const raw = db
      .prepare(`SELECT * FROM jobs WHERE group_id = ? ORDER BY created_at ASC, job_id ASC LIMIT 201`)
      .all(groupId);
    jobsTruncated = raw.length > 200;
    jobRows = jobsTruncated ? raw.slice(0, 200) : raw;
  } else if (rootJobId) {
    const raw = db
      .prepare(`SELECT * FROM jobs WHERE root_job_id = ? OR job_id = ? ORDER BY created_at ASC, job_id ASC LIMIT 201`)
      .all(rootJobId, rootJobId);
    jobsTruncated = raw.length > 200;
    jobRows = jobsTruncated ? raw.slice(0, 200) : raw;
  } else {
    const raw = db
      .prepare(`SELECT * FROM jobs ORDER BY created_at DESC, job_id DESC LIMIT 61`)
      .all();
    jobsTruncated = raw.length > 60;
    jobRows = (jobsTruncated ? raw.slice(0, 60) : raw).reverse();
  }

  const jobIds = new Set(jobRows.map((r) => r.job_id));

  // 2. Collect related board items (union of explicit linkages, or latest 40 items in global view with LIMIT+1 probe)
  const boardItemIds = new Set();
  for (const r of jobRows) {
    if (r.board_linked_item_id) boardItemIds.add(r.board_linked_item_id);
    if (r.board_item_id) boardItemIds.add(r.board_item_id);
  }
  if (jobIds.size > 0) {
    const arr = [...jobIds];
    const placeholders = arr.map(() => "?").join(",");
    const linked = db
      .prepare(`SELECT id FROM board_items WHERE linked_job_id IN (${placeholders})`)
      .all(...arr);
    for (const b of linked) boardItemIds.add(b.id);
  }
  let boardRows = [];
  let boardsTruncated = false;
  if (groupId || rootJobId) {
    if (boardItemIds.size > 0) {
      const arr = [...boardItemIds];
      boardRows = db
        .prepare(`SELECT * FROM board_items WHERE id IN (${arr.map(() => "?").join(",")}) ORDER BY created_at ASC, id ASC`)
        .all(...arr);
    }
  } else {
    const rawBoards = db
      .prepare(`SELECT * FROM board_items WHERE archived_at IS NULL ORDER BY updated_at DESC, id DESC LIMIT 41`)
      .all();
    boardsTruncated = rawBoards.length > 40;
    boardRows = (boardsTruncated ? rawBoards.slice(0, 40) : rawBoards).reverse();
    for (const b of boardRows) boardItemIds.add(b.id);
  }
  const boardById = new Map(boardRows.map((b) => [b.id, b]));

  // 3. Collect board_events for those board items
  let boardEvents = [];
  if (boardRows.length > 0) {
    const arr = boardRows.map((b) => b.id);
    boardEvents = db
      .prepare(`SELECT * FROM board_events WHERE item_id IN (${arr.map(() => "?").join(",")}) ORDER BY seq ASC`)
      .all(...arr);
  }

  // 4. Collect worktrees linked to scoped jobs
  const wtPaths = new Set();
  for (const r of jobRows) {
    if (r.worktree_id) wtPaths.add(r.worktree_id);
    const meta = parseJson(r.meta_json);
    if (meta?.worktree?.path) wtPaths.add(meta.worktree.path);
  }
  let wtRows = [];
  if (wtPaths.size > 0) {
    const arr = [...wtPaths];
    wtRows = db
      .prepare(`SELECT * FROM worktrees WHERE path IN (${arr.map(() => "?").join(",")})`)
      .all(...arr);
  }
  const wtByPath = new Map(wtRows.map((w) => [w.path, w]));

  // 5. Build factual nodes, edges, and timeline events
  const agentNodes = new Map();
  const ensureAgent = (agentId, displayName) => {
    const key = String(agentId || "unknown").toLowerCase();
    if (!agentNodes.has(key)) {
      agentNodes.set(key, {
        id: key,
        displayName: displayName || key,
        jobCount: 0,
        activeCount: 0,
        broadcastCount: 0,
      });
    }
    return agentNodes.get(key);
  };

  const edgeMap = new Map();
  const addEdge = (from, to, kind, meta = {}) => {
    if (!from || !to || from === to) return;
    const key = `${kind}:${from}->${to}`;
    const existing = edgeMap.get(key);
    if (existing) {
      existing.count++;
    } else {
      edgeMap.set(key, { id: key, from, to, kind, count: 1, ...meta });
    }
  };

  const events = [];
  const eventsExpiredJobIds = [];
  const overflowedJobIds = [];
  let historicalBoardPartial = false;
  let artifactsTruncated = false;

  const jobNodes = [];
  for (const r of jobRows) {
    const meta = parseJson(r.meta_json);
    const prog = parseJson(r.progress_json);
    const params = parseJson(r.params_summary_json);
    const agent = resolveAgent(r.target, registry);
    const callerId = String(r.caller || "antigravity").toLowerCase();
    ensureAgent(callerId, callerId === "antigravity" ? "Antigravity" : callerId);
    const targetNode = ensureAgent(agent.agentId, agent.displayName);
    targetNode.jobCount++;
    if (["queued", "running", "cancelling", "cancel_failed"].includes(r.status)) {
      targetNode.activeCount++;
    }

    const wtPath = r.worktree_id || params.worktree_path || meta?.worktree?.path || null;
    const wtRec = wtPath ? wtByPath.get(wtPath) || null : null;
    const linkedBoard = boardById.get(r.board_linked_item_id) || boardById.get(r.board_item_id) || null;
    const shortId = r.job_id.slice(-6);
    const displayTitle = linkedBoard?.title || `${r.target} · #${shortId}`;

    jobNodes.push({
      jobId: r.job_id,
      groupId: r.group_id || null,
      rootJobId: r.root_job_id || r.job_id,
      parentJobId: r.parent_job_id || null,
      attempt: Number(r.attempt || 1),
      caller: callerId,
      target: r.target,
      agentId: agent.agentId,
      displayTitle,
      status: r.status,
      createdAt: r.created_at,
      startedAt: r.started_at,
      finishedAt: r.finished_at,
      elapsedMs:
        r.duration_ms != null
          ? Number(r.duration_ms)
          : Math.max(0, Date.now() - (Date.parse(r.started_at || r.created_at) || Date.now())),
      worktreePath: wtPath,
      worktreeStatus: wtRec?.status || null,
      worktreeKind: wtRec?.kind || null,
      hasWorktree: Boolean(wtPath),
    });

    // Factual edges
    addEdge(callerId, agent.agentId, "delegate");
    if (r.parent_job_id) addEdge(r.parent_job_id, r.job_id, "resume");
    if (r.board_linked_item_id) addEdge(r.job_id, r.board_linked_item_id, "board_link");
    if (r.board_item_id && r.board_item_id !== r.board_linked_item_id) addEdge(r.job_id, r.board_item_id, "board_link");

    // Coverage flags
    if (r.artifacts_expired_at || r.result_state === "expired" || r.result_state === "expiring") {
      eventsExpiredJobIds.push(r.job_id);
    }
    if (prog.overflowed || Number(prog.droppedEventCount || 0) > 0) {
      overflowedJobIds.push(r.job_id);
    }

    // Lifecycle replay events
    if (r.parent_job_id || r.resume_of) {
      events.push({
        id: `job:resumed:${r.job_id}`,
        ts: r.created_at,
        source: "job",
        kind: "resumed",
        jobId: r.job_id,
        groupId: r.group_id || null,
        parentJobId: r.parent_job_id || r.resume_of,
        from: callerId,
        to: agent.agentId,
        status: "queued",
        label: `${callerId} 续聊 ${displayTitle}（第 ${r.attempt || 1} 次尝试）`,
        fidelity: "recorded",
      });
    } else {
      events.push({
        id: `job:submitted:${r.job_id}`,
        ts: r.created_at,
        source: "job",
        kind: "submitted",
        jobId: r.job_id,
        groupId: r.group_id || null,
        from: callerId,
        to: agent.agentId,
        status: "queued",
        label: `${callerId} 委派给 ${agent.displayName}：${displayTitle}`,
        fidelity: "recorded",
      });
    }

    if (r.started_at) {
      events.push({
        id: `job:started:${r.job_id}`,
        ts: r.started_at,
        source: "job",
        kind: "started",
        jobId: r.job_id,
        groupId: r.group_id || null,
        from: agent.agentId,
        to: agent.agentId,
        status: "running",
        label: `${agent.displayName} 开始执行 ${displayTitle}`,
        fidelity: "recorded",
      });
    }

    if (r.finished_at) {
      events.push({
        id: `job:finished:${r.job_id}`,
        ts: r.finished_at,
        source: "job",
        kind: "finished",
        jobId: r.job_id,
        groupId: r.group_id || null,
        from: agent.agentId,
        to: callerId,
        status: r.status,
        label: `${agent.displayName} 结束 ${displayTitle}（${r.status}）`,
        fidelity: "recorded",
      });
    }

    if (jobId && r.job_id === jobId) {
      const art = readOptionalJobArtifactEvents(r);
      if (art.truncated) artifactsTruncated = true;
      events.push(...art.events);
    }
  }

  // Board nodes, edges & replay events
  const firstSeqByItem = new Map();
  for (const ev of boardEvents) {
    if (!firstSeqByItem.has(ev.item_id)) firstSeqByItem.set(ev.item_id, Number(ev.seq));
    if (ev.historical) historicalBoardPartial = true;
    const item = boardById.get(ev.item_id);
    const actor = String(ev.actor || item?.sender || "unknown").toLowerCase();
    const rec = String(ev.recipient || item?.recipient || "all").toLowerCase();
    ensureAgent(actor, actor === "antigravity" ? "Antigravity" : actor);
    if (rec === "all") {
      if (ev.event_kind === "posted" || ev.event_kind === "snapshot") {
        ensureAgent(actor).broadcastCount++;
      }
    } else {
      ensureAgent(rec, rec === "antigravity" ? "Antigravity" : rec);
      if (ev.event_kind === "posted" || ev.event_kind === "reassigned" || ev.event_kind === "snapshot") {
        addEdge(actor, rec, "board_handoff");
      }
    }
    events.push({
      id: `board:${ev.seq}`,
      ts: ev.created_at,
      source: "board",
      kind: ev.event_kind,
      boardItemId: ev.item_id,
      boardSeq: Number(ev.seq),
      jobId: ev.linked_job_id || null,
      from: actor,
      to: rec,
      label: boardEventLabel(ev, item?.title),
      fidelity: ev.historical ? "snapshot" : "recorded",
    });
  }

  // Worktree applied events & integration source edges
  for (const w of wtRows) {
    if (w.applied_at) {
      events.push({
        id: `worktree:applied:${w.path}`,
        ts: w.applied_at,
        source: "worktree",
        kind: "applied",
        jobId: w.owner_job_id || null,
        label: `Worktree ${w.branch} 已应用到目标仓库（${w.applied_strategy || "auto"}）`,
        fidelity: "recorded",
      });
    }
    if (w.sources_json) {
      const srcs = parseJson(w.sources_json, []);
      if (Array.isArray(srcs)) {
        for (const src of srcs) {
          const srcPath = typeof src === "string" ? src : src?.path;
          if (srcPath) addEdge(srcPath, w.path, "integration_source");
        }
      }
    }
  }

  // Filter by optional `until` freeze ceiling
  let filteredEvents = until ? events.filter((e) => String(e.ts || "") <= until) : events;

  // Deterministic stable sort: (ts, same-source numeric boardSeq BEFORE kind priority, sourcePriority, id) (P2-N11 / P2-R04)
  filteredEvents.sort((a, b) => {
    const tc = String(a.ts || "").localeCompare(String(b.ts || ""));
    if (tc !== 0) return tc;
    if (a.source === "board" && b.source === "board" && Number.isFinite(a.boardSeq) && Number.isFinite(b.boardSeq)) {
      if (a.boardSeq !== b.boardSeq) return a.boardSeq - b.boardSeq;
    }
    const pc = priorityOf(a) - priorityOf(b);
    if (pc !== 0) return pc;
    return String(a.id).localeCompare(String(b.id));
  });

  const totalEvents = filteredEvents.length;
  const sliced = filteredEvents.slice(offset, offset + limit);
  const hasMore = offset + sliced.length < totalEvents;
  const truncated = Boolean(hasMore || jobsTruncated || boardsTruncated || artifactsTruncated);

  const boardNodes = boardRows.map((b) => ({
    id: b.id,
    firstSeq: firstSeqByItem.get(b.id) || 0,
    title: b.title,
    kind: b.kind,
    status: b.status,
    from: b.sender,
    to: b.recipient,
    claimedBy: b.claimed_by || null,
    linkedJobId: b.linked_job_id || null,
  }));

  return {
    scope: { groupId: groupId || null, rootJobId: rootJobId || null, until: until || null },
    nodes: {
      agents: [...agentNodes.values()],
      jobs: jobNodes,
      boards: boardNodes,
    },
    edges: [...edgeMap.values()],
    events: sliced,
    page: {
      offset,
      limit,
      totalEvents,
      hasMore,
      nextOffset: hasMore ? offset + sliced.length : null,
    },
    coverage: {
      complete:
        eventsExpiredJobIds.length === 0 &&
        overflowedJobIds.length === 0 &&
        !historicalBoardPartial &&
        !truncated,
      eventsExpiredJobIds,
      overflowedJobIds,
      historicalBoardPartial,
      truncated,
      truncatedSources: {
        jobs: jobsTruncated,
        boards: boardsTruncated,
        artifacts: artifactsTruncated,
        eventsPage: hasMore,
      },
      totalEvents,
    },
  };
}
