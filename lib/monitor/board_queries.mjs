/**
 * Shared Board Read-Only Monitor Projections (Phase 2 / v1.11).
 *
 * - Group filtering unions jobs.board_linked_item_id, jobs.board_item_id, and board_items.linked_job_id (deduplicated).
 * - Exposes stable persistent `#seq` from `board_events` (never array indices or revision).
 * - Supports incremental Follow via `after_seq` watermark without missing or duplicating items.
 */

import { getDb } from "../db.mjs";
import { readBoardItem } from "../board.mjs";
import { normalizeWorkspaceKey } from "../paths.mjs";
import { encodeMonitorCursor, validateBoardListArgs } from "./contracts.mjs";

function parseJson(raw, fallback) {
  try {
    return JSON.parse(raw || "") ?? fallback;
  } catch {
    return fallback;
  }
}

function getGroupLinkedBoardIds(db, groupId) {
  const rows = db
    .prepare(`
      SELECT board_linked_item_id AS id FROM jobs WHERE group_id = ? AND board_linked_item_id IS NOT NULL
      UNION
      SELECT board_item_id AS id FROM jobs WHERE group_id = ? AND board_item_id IS NOT NULL
      UNION
      SELECT b.id AS id FROM board_items b JOIN jobs j ON j.job_id = b.linked_job_id WHERE j.group_id = ?
    `)
    .all(groupId, groupId, groupId);
  return new Set(rows.map((r) => r.id).filter(Boolean));
}

function batchLoadBoardEventStats(db, itemIds) {
  const map = new Map();
  if (itemIds.length === 0) return map;
  const placeholders = itemIds.map(() => "?").join(",");
  const rows = db
    .prepare(`
      SELECT
        item_id,
        MIN(seq) AS firstSeq,
        MAX(seq) AS latestSeq,
        COUNT(*) AS eventCount,
        MIN(historical) AS minHistorical
      FROM board_events
      WHERE item_id IN (${placeholders})
      GROUP BY item_id
    `)
    .all(...itemIds);
  for (const r of rows) {
    map.set(r.item_id, {
      firstSeq: Number(r.firstSeq || 0),
      latestSeq: Number(r.latestSeq || 0),
      eventCount: Number(r.eventCount || 0),
      historicalOnly: Number(r.minHistorical) === 1,
    });
  }
  return map;
}

function batchLoadLinkedGroups(db, itemIds) {
  const map = new Map(itemIds.map((id) => [id, new Set()]));
  if (itemIds.length === 0) return map;
  const placeholders = itemIds.map(() => "?").join(",");
  const rows = db
    .prepare(`
      SELECT board_linked_item_id AS item_id, group_id FROM jobs
      WHERE group_id IS NOT NULL AND board_linked_item_id IN (${placeholders})
      UNION
      SELECT board_item_id AS item_id, group_id FROM jobs
      WHERE group_id IS NOT NULL AND board_item_id IN (${placeholders})
      UNION
      SELECT b.id AS item_id, j.group_id AS group_id FROM board_items b
      JOIN jobs j ON j.job_id = b.linked_job_id
      WHERE j.group_id IS NOT NULL AND b.id IN (${placeholders})
    `)
    .all(...itemIds, ...itemIds, ...itemIds);
  for (const r of rows) {
    if (r.item_id && r.group_id && map.has(r.item_id)) {
      map.get(r.item_id).add(r.group_id);
    }
  }
  return map;
}

export function listMonitorBoardItems(args = {}) {
  const {
    groupId,
    from,
    to,
    status,
    kind,
    workspace,
    query,
    includeArchived,
    afterSeq,
    cursor,
    limit,
  } = validateBoardListArgs(args);

  const db = getDb();
  const wmRow = db.prepare(`SELECT COALESCE(MAX(seq), 0) AS wm FROM board_events`).get();
  const watermark = Number(wmRow?.wm || 0);

  let allowedGroupIds = null;
  if (groupId) {
    allowedGroupIds = getGroupLinkedBoardIds(db, groupId);
    if (allowedGroupIds.size === 0) {
      let removedIds = [];
      if (afterSeq > 0 && !cursor) {
        removedIds = db
          .prepare(`SELECT DISTINCT item_id FROM board_events WHERE seq > ?`)
          .all(afterSeq)
          .map((r) => r.item_id)
          .filter(Boolean);
      }
      return { items: [], removedIds, nextCursor: null, hasMore: false, watermark, totalMatched: 0 };
    }
  }

  const where = [];
  const binds = [];
  if (!includeArchived) where.push("archived_at IS NULL");
  if (from) {
    where.push("sender = ?");
    binds.push(from);
  }
  if (to) {
    where.push("(recipient = ? OR recipient = 'all')");
    binds.push(to);
  }
  if (status) {
    where.push("status = ?");
    binds.push(status);
  }
  if (kind) {
    where.push("kind = ?");
    binds.push(kind);
  }
  if (workspace) {
    where.push("workspace_key = ?");
    binds.push(normalizeWorkspaceKey(workspace));
  }
  if (allowedGroupIds) {
    const arr = [...allowedGroupIds];
    where.push(`id IN (${arr.map(() => "?").join(",")})`);
    binds.push(...arr);
  }
  if (afterSeq > 0) {
    where.push(`EXISTS (SELECT 1 FROM board_events e WHERE e.item_id = board_items.id AND e.seq > ?)`);
    binds.push(afterSeq);
  }

  const sql = `
    SELECT * FROM board_items
    ${where.length ? "WHERE " + where.join(" AND ") : ""}
    ORDER BY updated_at DESC, id DESC
  `;
  let rows = db.prepare(sql).all(...binds);

  if (query) {
    const q = query.toLowerCase();
    rows = rows.filter((r) => {
      return (
        String(r.id || "").toLowerCase().includes(q) ||
        String(r.title || "").toLowerCase().includes(q) ||
        String(r.content || "").toLowerCase().includes(q) ||
        String(r.tags_json || "").toLowerCase().includes(q)
      );
    });
  }

  const totalMatched = rows.length;
  // P1-10: Identify items that emitted events after `afterSeq` but are no longer in the filtered/non-archived set
  let removedIds = [];
  if (afterSeq > 0 && !cursor) {
    const matchedIdSet = new Set(rows.map((r) => r.id));
    const touchedRows = db
      .prepare(`SELECT DISTINCT item_id FROM board_events WHERE seq > ?`)
      .all(afterSeq);
    removedIds = touchedRows
      .map((r) => r.item_id)
      .filter((id) => id && !matchedIdSet.has(id));
  }
  if (cursor) {
    rows = rows.filter((r) => {
      const k = String(r.updated_at || "");
      return k < cursor.sortKey || (k === cursor.sortKey && String(r.id) < cursor.id);
    });
  }

  const hasMore = rows.length > limit;
  const pageRows = hasMore ? rows.slice(0, limit) : rows;
  const nextCursor =
    hasMore && pageRows.length > 0
      ? encodeMonitorCursor(pageRows[pageRows.length - 1].updated_at || "", pageRows[pageRows.length - 1].id)
      : null;

  const pageIds = pageRows.map((r) => r.id);
  const evStats = batchLoadBoardEventStats(db, pageIds);
  const groupLinks = batchLoadLinkedGroups(db, pageIds);

  const items = pageRows.map((row) => {
    const tags = parseJson(row.tags_json, []);
    const comments = parseJson(row.comments_json, []);
    const st = evStats.get(row.id) || { firstSeq: 0, latestSeq: 0, eventCount: 0, historicalOnly: true };
    const groups = [...(groupLinks.get(row.id) || [])];
    return {
      id: row.id,
      revision: Number(row.revision || 1),
      firstSeq: st.firstSeq,
      latestSeq: st.latestSeq,
      historicalOnly: st.historicalOnly,
      title: row.title,
      kind: row.kind,
      status: row.status,
      from: row.sender,
      to: row.recipient,
      workspace: row.workspace,
      ...(row.worktree_path ? { worktreePath: row.worktree_path } : {}),
      ...(row.linked_job_id ? { linkedJobId: row.linked_job_id } : {}),
      ...(row.claimed_by ? { claimedBy: row.claimed_by, claimedAt: row.claimed_at || null } : {}),
      tags: Array.isArray(tags) ? tags : [],
      commentCount: Array.isArray(comments) ? comments.length : 0,
      preview: row.content.length > 200 ? row.content.slice(0, 200) + "..." : row.content,
      linkedGroups: groups,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      ...(row.archived_at ? { archivedAt: row.archived_at } : {}),
    };
  });

  return {
    items,
    removedIds,
    nextCursor,
    hasMore,
    watermark,
    totalMatched,
  };
}

export function readMonitorBoardItem(id) {
  const item = readBoardItem(id);
  const db = getDb();
  const events = db
    .prepare(`
      SELECT seq, item_id AS itemId, item_revision AS itemRevision, event_kind AS eventKind,
             actor, recipient, item_status AS itemStatus, linked_job_id AS linkedJobId,
             comment_index AS commentIndex, created_at AS createdAt, historical
      FROM board_events
      WHERE item_id = ?
      ORDER BY seq ASC
    `)
    .all(item.id)
    .map((e) => ({
      ...e,
      seq: Number(e.seq),
      itemRevision: Number(e.itemRevision),
      historical: Boolean(e.historical),
    }));

  const jobRows = db
    .prepare(`
      SELECT DISTINCT job_id AS jobId, group_id AS groupId, target, status, attempt, created_at AS createdAt
      FROM jobs
      WHERE board_linked_item_id = ? OR board_item_id = ? OR job_id = ?
      ORDER BY created_at DESC
    `)
    .all(item.id, item.id, item.linkedJobId || "");

  const firstSeq = events.length > 0 ? events[0].seq : 0;
  const latestSeq = events.length > 0 ? events[events.length - 1].seq : 0;
  const historicalOnly = events.length > 0 && events.every((e) => e.historical);

  return {
    item: {
      ...item,
      firstSeq,
      latestSeq,
      historicalOnly,
    },
    events,
    linkedJobs: jobRows,
  };
}
