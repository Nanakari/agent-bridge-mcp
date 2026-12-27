/**
 * Graph Topology & Deterministic Replay Synthesizer (Phase 2 / v1.11).
 *
 * Invariants:
 * - Every node, edge, and timeline event comes from verified persisted evidence (SQLite jobs, board_events, worktrees, optional JSONL).
 * - Never infers dependencies from timestamps, shared repo, or shared target.
 * - Broadcast posts (`to === "all"`) increment poster broadcastCount instead of fabricating fake point-to-point edges.
 * - Explicitly reports ReplayCoverage (expired/overflowed JSONL, historical board snapshots, truncation).
 */

import crypto from "node:crypto";
import { getDb } from "../db.mjs";
import { normalizeWorkspaceKey } from "../paths.mjs";
import { getJobEventsFilePath, streamValidJobEvents } from "../jobs.mjs";
import { buildBoardProjectWhere, buildJobProjectWhere, jobMatchesProjectKey } from "./recovery.mjs";
import { validateGraphTimelineArgs } from "./contracts.mjs";

function computeEventsFingerprint(evList) {
  const h = crypto.createHash("sha256");
  for (const e of evList) {
    h.update(String(e.id || ""));
    h.update("\0");
    h.update(String(e.ts || ""));
    h.update("\0");
    h.update(String(e.kind || ""));
    h.update("\0");
    h.update(String(e.status || ""));
    h.update("\0");
    h.update(String(e.label || ""));
    h.update("\0");
    h.update(String(e.from || ""));
    h.update("\0");
    h.update(String(e.to || ""));
    h.update("\n");
  }
  return h.digest("hex").slice(0, 24);
}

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

function boardEventLabel(ev, itemTitle, scopedLinkedJobId = null) {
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
      return scopedLinkedJobId ? `${title} 绑定任务 ${scopedLinkedJobId}` : `${title} 绑定任务`;
    case "archived":
      return `${actor} 归档了 ${title}`;
    case "snapshot":
      return `历史基线快照：${title}（${ev.item_status || "open"}）`;
    default:
      return `${actor} 更新了 ${title}`;
  }
}

export function buildGraphTimeline(args = {}, { registry } = {}) {
  const {
    groupId,
    ungrouped,
    projectKey,
    rootJobId,
    jobId,
    until,
    window,
    afterEventId,
    windowFingerprint,
    knownTotal,
    offset,
    limit,
  } = validateGraphTimelineArgs(args);
  const db = getDb();
  const effectiveProjectKey = projectKey ? normalizeWorkspaceKey(projectKey) : "";
  const jobProj = effectiveProjectKey ? buildJobProjectWhere(effectiveProjectKey) : { sql: "", binds: [] };

  // 1. Collect scoped jobs using LIMIT+1 to truthfully detect truncation (P2-N10 + P2-07 + P0-A03 + P1-A10)
  // In window="latest" (Live mode), ALWAYS select newest jobs + all active jobs so >200-job groups NEVER freeze on oldest jobs!
  let jobRows = [];
  let jobsTruncated = false;
  const activeStatusSql = "'queued', 'running', 'cancelling', 'cancel_failed'";
  const mergeWithActive = (baseRows, scopeWhereParts, scopeBinds) => {
    const activeWhere = [`status IN (${activeStatusSql})`, ...scopeWhereParts];
    const activeRows = db
      .prepare(`SELECT * FROM jobs WHERE ${activeWhere.join(" AND ")} ORDER BY created_at ASC, job_id ASC`)
      .all(...scopeBinds);
    const seen = new Set(baseRows.map((r) => r.job_id));
    const merged = [...baseRows];
    for (const a of activeRows) {
      if (!seen.has(a.job_id)) {
        seen.add(a.job_id);
        merged.push(a);
      }
    }
    merged.sort((a, b) => String(a.created_at || "").localeCompare(String(b.created_at || "")) || a.job_id.localeCompare(b.job_id));
    return merged;
  };

  const projWhere = jobProj.sql ? [jobProj.sql] : [];
  const projBinds = jobProj.binds;

  if (groupId) {
    const w = ["group_id = ?", ...projWhere];
    const b = [groupId, ...projBinds];
    if (window === "latest") {
      const raw = db
        .prepare(`SELECT * FROM jobs WHERE ${w.join(" AND ")} ORDER BY created_at DESC, job_id DESC LIMIT 201`)
        .all(...b);
      jobsTruncated = raw.length > 200;
      jobRows = mergeWithActive((jobsTruncated ? raw.slice(0, 200) : raw).reverse(), w, b);
    } else {
      const raw = db
        .prepare(`SELECT * FROM jobs WHERE ${w.join(" AND ")} ORDER BY created_at ASC, job_id ASC LIMIT 201`)
        .all(...b);
      jobsTruncated = raw.length > 200;
      jobRows = jobsTruncated ? raw.slice(0, 200) : raw;
    }
  } else if (rootJobId) {
    const w = ["(root_job_id = ? OR job_id = ?)", ...projWhere];
    const b = [rootJobId, rootJobId, ...projBinds];
    if (window === "latest") {
      const raw = db
        .prepare(`SELECT * FROM jobs WHERE ${w.join(" AND ")} ORDER BY created_at DESC, job_id DESC LIMIT 201`)
        .all(...b);
      jobsTruncated = raw.length > 200;
      jobRows = mergeWithActive((jobsTruncated ? raw.slice(0, 200) : raw).reverse(), w, b);
    } else {
      const raw = db
        .prepare(`SELECT * FROM jobs WHERE ${w.join(" AND ")} ORDER BY created_at ASC, job_id ASC LIMIT 201`)
        .all(...b);
      jobsTruncated = raw.length > 200;
      jobRows = jobsTruncated ? raw.slice(0, 200) : raw;
    }
  } else if (ungrouped) {
    const w = ["group_id IS NULL", ...projWhere];
    const b = [...projBinds];
    const raw = db
      .prepare(`SELECT * FROM jobs WHERE ${w.join(" AND ")} ORDER BY created_at DESC, job_id DESC LIMIT 61`)
      .all(...b);
    jobsTruncated = raw.length > 60;
    const base = (jobsTruncated ? raw.slice(0, 60) : raw).reverse();
    jobRows = window === "latest" ? mergeWithActive(base, w, b) : base;
  } else {
    const w = [...projWhere];
    const b = [...projBinds];
    const raw = db
      .prepare(`SELECT * FROM jobs ${w.length ? "WHERE " + w.join(" AND ") : ""} ORDER BY created_at DESC, job_id DESC LIMIT 61`)
      .all(...b);
    jobsTruncated = raw.length > 60;
    const base = (jobsTruncated ? raw.slice(0, 60) : raw).reverse();
    jobRows = window === "latest" ? mergeWithActive(base, w, b) : base;
  }

  // P2-07 / P0-N01: If a specific `jobId` was requested for replay (even if older than the latest 60 window),
  // ensure that job and its lineage root are included ONLY when they satisfy active project/group/root scope!
  const rowMatchesActiveScope = (r) => {
    if (!r) return false;
    if (effectiveProjectKey && !jobMatchesProjectKey(r, effectiveProjectKey)) return false;
    if (groupId && r.group_id !== groupId) return false;
    if (ungrouped && r.group_id) return false;
    if (rootJobId && (r.root_job_id || r.job_id) !== rootJobId) return false;
    return true;
  };
  let scopedJobIdAllowed = true;
  if (jobId && !jobRows.some((r) => r.job_id === jobId)) {
    const targetRow = db.prepare(`SELECT * FROM jobs WHERE job_id = ?`).get(jobId);
    if (targetRow && rowMatchesActiveScope(targetRow)) {
      const lineageRoot = targetRow.root_job_id || targetRow.job_id;
      const lineageRows = db
        .prepare(`SELECT * FROM jobs WHERE root_job_id = ? OR job_id = ? ORDER BY created_at ASC, job_id ASC LIMIT 50`)
        .all(lineageRoot, lineageRoot)
        .filter(rowMatchesActiveScope);
      const existingIds = new Set(jobRows.map((r) => r.job_id));
      for (const lr of lineageRows) {
        if (!existingIds.has(lr.job_id)) {
          existingIds.add(lr.job_id);
          jobRows.push(lr);
        }
      }
      if (!existingIds.has(targetRow.job_id)) {
        jobRows.push(targetRow);
      }
      jobRows.sort((a, b) => String(a.created_at || "").localeCompare(String(b.created_at || "")) || a.job_id.localeCompare(b.job_id));
    } else if (targetRow) {
      scopedJobIdAllowed = false;
    }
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
  const boardProj = effectiveProjectKey ? buildBoardProjectWhere(effectiveProjectKey, "board_items", db) : { sql: "", binds: [] };
  if (groupId || rootJobId) {
    if (boardItemIds.size > 0) {
      const arr = [...boardItemIds];
      const bWhere = [`id IN (${arr.map(() => "?").join(",")})`, ...(boardProj.sql ? [boardProj.sql] : [])];
      boardRows = db
        .prepare(`SELECT * FROM board_items WHERE ${bWhere.join(" AND ")} ORDER BY created_at ASC, id ASC`)
        .all(...arr, ...boardProj.binds);
    }
  } else if (ungrouped) {
    const bWhere = [
      "archived_at IS NULL",
      `NOT EXISTS (
        SELECT 1 FROM jobs j
        WHERE j.group_id IS NOT NULL
          AND (j.board_linked_item_id = board_items.id OR j.board_item_id = board_items.id OR j.job_id = board_items.linked_job_id)
      )`,
      ...(boardProj.sql ? [boardProj.sql] : []),
    ];
    const rawBoards = db
      .prepare(`SELECT * FROM board_items WHERE ${bWhere.join(" AND ")} ORDER BY updated_at DESC, id DESC LIMIT 41`)
      .all(...boardProj.binds);
    boardsTruncated = rawBoards.length > 40;
    boardRows = (boardsTruncated ? rawBoards.slice(0, 40) : rawBoards).reverse();
    for (const b of boardRows) boardItemIds.add(b.id);
  } else {
    const bWhere = ["archived_at IS NULL", ...(boardProj.sql ? [boardProj.sql] : [])];
    const rawBoards = db
      .prepare(`SELECT * FROM board_items WHERE ${bWhere.join(" AND ")} ORDER BY updated_at DESC, id DESC LIMIT 41`)
      .all(...boardProj.binds);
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
    if (effectiveProjectKey) {
      wtRows = db
        .prepare(`SELECT * FROM worktrees WHERE path IN (${arr.map(() => "?").join(",")}) AND repo_root_key = ?`)
        .all(...arr, effectiveProjectKey);
    } else {
      wtRows = db
        .prepare(`SELECT * FROM worktrees WHERE path IN (${arr.map(() => "?").join(",")})`)
        .all(...arr);
    }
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

  // P2-4-02: Batch-verify whether off-window ancestors (parent_job_id / root_job_id / resume_of) belong to the
  // active project scope so same-project historical lineage stays intact while cross-project IDs are stripped!
  const inScopeAncestorIds = new Set(jobIds);
  if (effectiveProjectKey) {
    const missingAncestors = new Set();
    for (const r of jobRows) {
      if (r.parent_job_id && !jobIds.has(r.parent_job_id)) missingAncestors.add(r.parent_job_id);
      if (r.root_job_id && !jobIds.has(r.root_job_id)) missingAncestors.add(r.root_job_id);
      if (r.resume_of && !jobIds.has(r.resume_of)) missingAncestors.add(r.resume_of);
    }
    if (missingAncestors.size > 0) {
      const mArr = [...missingAncestors];
      const ancRows = db
        .prepare(`SELECT job_id, repo_root_key, workspace_key FROM jobs WHERE job_id IN (${mArr.map(() => "?").join(",")})`)
        .all(...mArr);
      for (const a of ancRows) {
        if (jobMatchesProjectKey(a, effectiveProjectKey)) {
          inScopeAncestorIds.add(a.job_id);
        }
      }
    }
  }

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

    // P1-R05 / P2-4-02: Keep same-project ancestor IDs even when outside the 60-job window,
    // while strictly stripping cross-project ancestor IDs and only emitting resume edges for in-window nodes!
    const inScopeParentId =
      r.parent_job_id && (!effectiveProjectKey || inScopeAncestorIds.has(r.parent_job_id)) ? r.parent_job_id : null;
    const inScopeRootId =
      r.root_job_id && (!effectiveProjectKey || inScopeAncestorIds.has(r.root_job_id)) ? r.root_job_id : r.job_id;
    const inScopeResumeOf =
      (r.parent_job_id || r.resume_of) &&
      (!effectiveProjectKey || inScopeAncestorIds.has(r.parent_job_id || r.resume_of))
        ? r.parent_job_id || r.resume_of
        : null;
    const inWindowParentId = inScopeParentId && jobIds.has(inScopeParentId) ? inScopeParentId : null;

    jobNodes.push({
      jobId: r.job_id,
      groupId: r.group_id || null,
      rootJobId: inScopeRootId,
      parentJobId: inScopeParentId,
      attempt: Number(r.attempt || 1),
      caller: callerId,
      target: r.target,
      agentId: agent.agentId,
      displayTitle,
      status: r.status,
      createdAt: r.created_at,
      startedAt: r.started_at,
      finishedAt: r.finished_at,
      // P2-04: Terminal jobs MUST NEVER keep advancing elapsedMs via Date.now()!
      elapsedMs: (() => {
        if (r.duration_ms != null) return Math.max(0, Number(r.duration_ms));
        const isTerminal =
          !["queued", "running", "cancelling", "cancel_failed"].includes(r.status) || Boolean(r.finished_at);
        if (isTerminal) {
          if (!r.started_at) return 0;
          const sMs = Date.parse(r.started_at);
          const eMs = Date.parse(r.finished_at || r.updated_at || r.started_at);
          return Number.isFinite(sMs) && Number.isFinite(eMs) ? Math.max(0, eMs - sMs) : 0;
        }
        return Math.max(0, Date.now() - (Date.parse(r.started_at || r.created_at) || Date.now()));
      })(),
      worktreePath: wtPath,
      worktreeStatus: wtRec?.status || null,
      worktreeKind: wtRec?.kind || null,
      hasWorktree: Boolean(wtPath),
    });

    // R2-P1-05: Distinguish true session resumes from logical derived children (monitor_retry / redirect_relaunch / handoff),
    // while remaining backward-compatible with legacy rows that recorded parent_job_id without resume_of!
    const isDerivedOrigin =
      r.origin === "monitor_retry" ||
      r.origin === "monitor_redirect_relaunch" ||
      r.origin === "monitor_handoff";
    const isTrueResume = Boolean(r.resume_of) || (Boolean(r.parent_job_id) && !isDerivedOrigin);
    const isDerivedChild = !isTrueResume && Boolean(r.parent_job_id);
    const derivedEdgeKind =
      r.origin === "monitor_retry"
        ? "retry"
        : r.origin === "monitor_redirect_relaunch"
          ? "redirect"
          : r.origin === "monitor_handoff"
            ? "handoff"
            : "derived";

    // Factual edges (only link to in-window jobs/boards!)
    addEdge(callerId, agent.agentId, "delegate");
    if (inWindowParentId) {
      addEdge(inWindowParentId, r.job_id, isTrueResume ? "resume" : derivedEdgeKind);
    }
    if (r.board_linked_item_id && boardById.has(r.board_linked_item_id)) addEdge(r.job_id, r.board_linked_item_id, "board_link");
    if (r.board_item_id && r.board_item_id !== r.board_linked_item_id && boardById.has(r.board_item_id)) {
      addEdge(r.job_id, r.board_item_id, "board_link");
    }

    // Coverage flags
    if (r.artifacts_expired_at || r.result_state === "expired" || r.result_state === "expiring") {
      eventsExpiredJobIds.push(r.job_id);
    }
    if (prog.overflowed || Number(prog.droppedEventCount || 0) > 0) {
      overflowedJobIds.push(r.job_id);
    }

    // Lifecycle replay events
    if (isTrueResume) {
      events.push({
        id: `job:resumed:${r.job_id}`,
        ts: r.created_at,
        source: "job",
        kind: "resumed",
        jobId: r.job_id,
        groupId: r.group_id || null,
        parentJobId: inScopeResumeOf,
        from: callerId,
        to: agent.agentId,
        status: "queued",
        label: `${callerId} 续聊 ${displayTitle}（第 ${r.attempt || 1} 次尝试）`,
        fidelity: "recorded",
      });
    } else if (isDerivedChild) {
      const actionText =
        r.origin === "monitor_retry"
          ? "重试派发"
          : r.origin === "monitor_redirect_relaunch"
            ? "改向重派"
            : r.origin === "monitor_handoff"
              ? "交接派生"
              : "派生子任务";
      events.push({
        id: `job:derived:${r.job_id}`,
        ts: r.created_at,
        source: "job",
        kind: "derived",
        jobId: r.job_id,
        groupId: r.group_id || null,
        parentJobId: inScopeParentId,
        from: callerId,
        to: agent.agentId,
        status: "queued",
        label: `${callerId} ${actionText} ${displayTitle}`,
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

  // R2-P1-02: Pre-verify board.linked_job_id and board_events.linked_job_id against effectiveProjectKey!
  const inScopeBoardJobIds = new Set(jobIds);
  if (effectiveProjectKey) {
    const extraBoardJobIds = new Set();
    for (const b of boardRows) {
      if (b.linked_job_id && !inScopeBoardJobIds.has(b.linked_job_id)) extraBoardJobIds.add(b.linked_job_id);
    }
    for (const ev of boardEvents) {
      if (ev.linked_job_id && !inScopeBoardJobIds.has(ev.linked_job_id)) extraBoardJobIds.add(ev.linked_job_id);
    }
    if (extraBoardJobIds.size > 0) {
      const arr = [...extraBoardJobIds];
      const jp = buildJobProjectWhere(effectiveProjectKey);
      const okRows = db
        .prepare(`SELECT job_id FROM jobs WHERE job_id IN (${arr.map(() => "?").join(",")})${jp.sql ? ` AND (${jp.sql})` : ""}`)
        .all(...arr, ...jp.binds);
      for (const jr of okRows) inScopeBoardJobIds.add(jr.job_id);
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
    const scopedEvJobId =
      ev.linked_job_id && (!effectiveProjectKey || inScopeBoardJobIds.has(ev.linked_job_id))
        ? ev.linked_job_id
        : null;
    events.push({
      id: `board:${ev.seq}`,
      ts: ev.created_at,
      source: "board",
      kind: ev.event_kind,
      boardItemId: ev.item_id,
      boardSeq: Number(ev.seq),
      jobId: scopedEvJobId,
      from: actor,
      to: rec,
      label: boardEventLabel(ev, item?.title, scopedEvJobId),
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
  const latestEvent = totalEvents > 0 ? filteredEvents[totalEvents - 1] : null;
  const latestEventId = latestEvent ? latestEvent.id : null;
  const latestEventTs = latestEvent ? latestEvent.ts : null;

  let effectiveOffset = offset;
  let fullWindowSlice;
  let sliced;
  let hasMore;
  let hasEarlier;
  let nextOffset;
  let incremental = false;
  let unchanged = false;
  let eventsPageTruncated = false;

  if (window === "latest") {
    effectiveOffset = Math.max(0, totalEvents - limit);
    fullWindowSlice = filteredEvents.slice(effectiveOffset, totalEvents);
    hasMore = false;
    hasEarlier = effectiveOffset > 0;
    nextOffset = null;
    eventsPageTruncated = hasEarlier;

    const currentWindowFp = computeEventsFingerprint(filteredEvents);

    // P1-A09 / P1-N02: Prove exact timeline identity via SHA-256 fingerprint over all filteredEvents
    // before returning incremental/unchanged! Never return `unchanged=true` without a matching windowFingerprint!
    if (windowFingerprint && windowFingerprint === currentWindowFp && (knownTotal === null || knownTotal === totalEvents)) {
      incremental = true;
      unchanged = true;
      sliced = [];
    } else if (afterEventId && windowFingerprint) {
      const lastIdx = filteredEvents.findIndex((e) => e.id === afterEventId);
      const addedCount = lastIdx >= 0 ? totalEvents - 1 - lastIdx : -1;
      if (
        lastIdx >= 0 &&
        addedCount > 0 &&
        addedCount <= limit &&
        (knownTotal === null || totalEvents - knownTotal === addedCount)
      ) {
        const priorPrefix = filteredEvents.slice(0, lastIdx + 1);
        const priorFpMatches = computeEventsFingerprint(priorPrefix) === windowFingerprint;
        if (priorFpMatches) {
          incremental = true;
          unchanged = false;
          sliced = filteredEvents.slice(lastIdx + 1);
        } else {
          sliced = fullWindowSlice;
        }
      } else {
        sliced = fullWindowSlice;
      }
    } else {
      sliced = fullWindowSlice;
    }

    return {
      scope: {
        groupId: groupId || null,
        projectKey: effectiveProjectKey || null,
        rootJobId: rootJobId || null,
        until: until || null,
        ...(!scopedJobIdAllowed ? { scopeConflict: true } : {}),
      },
      nodes: {
        agents: [...agentNodes.values()],
        jobs: jobNodes,
        boards: boardRows.map((b) => ({
          id: b.id,
          firstSeq: firstSeqByItem.get(b.id) || 0,
          title: b.title,
          kind: b.kind,
          status: b.status,
          from: b.sender,
          to: b.recipient,
          claimedBy: b.claimed_by || null,
          linkedJobId:
            b.linked_job_id && (!effectiveProjectKey || inScopeBoardJobIds.has(b.linked_job_id))
              ? b.linked_job_id
              : null,
        })),
      },
      edges: [...edgeMap.values()],
      events: sliced,
      page: {
        window,
        offset: effectiveOffset,
        limit,
        totalEvents,
        hasMore,
        hasEarlier,
        nextOffset,
        latestEventId,
        latestEventTs,
        windowFingerprint: currentWindowFp,
        incremental,
        unchanged,
      },
      coverage: {
        complete:
          eventsExpiredJobIds.length === 0 &&
          overflowedJobIds.length === 0 &&
          !historicalBoardPartial &&
          !Boolean(eventsPageTruncated || jobsTruncated || boardsTruncated || artifactsTruncated),
        eventsExpiredJobIds,
        overflowedJobIds,
        historicalBoardPartial,
        truncated: Boolean(eventsPageTruncated || jobsTruncated || boardsTruncated || artifactsTruncated),
        truncatedSources: {
          jobs: jobsTruncated,
          boards: boardsTruncated,
          artifacts: artifactsTruncated,
          eventsPage: eventsPageTruncated,
        },
        totalEvents,
      },
    };
  } else {
    sliced = filteredEvents.slice(offset, offset + limit);
    fullWindowSlice = sliced;
    hasMore = offset + sliced.length < totalEvents;
    hasEarlier = offset > 0;
    nextOffset = hasMore ? offset + sliced.length : null;
    eventsPageTruncated = hasMore || hasEarlier;
  }

  const currentWindowFp = computeEventsFingerprint(filteredEvents);
  const truncated = Boolean(eventsPageTruncated || jobsTruncated || boardsTruncated || artifactsTruncated);

  const boardNodes = boardRows.map((b) => ({
    id: b.id,
    firstSeq: firstSeqByItem.get(b.id) || 0,
    title: b.title,
    kind: b.kind,
    status: b.status,
    from: b.sender,
    to: b.recipient,
    claimedBy: b.claimed_by || null,
    linkedJobId:
      b.linked_job_id && (!effectiveProjectKey || inScopeBoardJobIds.has(b.linked_job_id))
        ? b.linked_job_id
        : null,
  }));

  return {
    scope: {
      groupId: groupId || null,
      projectKey: effectiveProjectKey || null,
      rootJobId: rootJobId || null,
      until: until || null,
      ...(!scopedJobIdAllowed ? { scopeConflict: true } : {}),
    },
    nodes: {
      agents: [...agentNodes.values()],
      jobs: jobNodes,
      boards: boardNodes,
    },
    edges: [...edgeMap.values()],
    events: sliced,
    page: {
      window,
      offset: effectiveOffset,
      limit,
      totalEvents,
      hasMore,
      hasEarlier,
      nextOffset,
      latestEventId,
      latestEventTs,
      windowFingerprint: currentWindowFp,
      incremental,
      unchanged,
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
        eventsPage: eventsPageTruncated,
      },
      totalEvents,
    },
  };
}
