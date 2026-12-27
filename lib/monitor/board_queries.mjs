/**
 * Shared Board Read-Only Monitor Projections (Phase 2 / v1.12.1).
 *
 * - Group filtering unions jobs.board_linked_item_id, jobs.board_item_id, and board_items.linked_job_id (deduplicated).
 * - Exposes stable persistent `#seq` from `board_events` (never array indices or revision).
 * - Supports consistent SQLite read snapshot with `after_seq` + `through_seq` ceiling (P1-N07).
 * - Pushes keyset pagination, query filtering, and lightweight projection (`SUBSTR(content)` / `json_array_length`) to SQL (P2-N04).
 */

import crypto from "node:crypto";
import { getDb } from "../db.mjs";
import { readBoardItem } from "../board.mjs";
import { normalizeWorkspaceKey } from "../paths.mjs";
import { buildBoardProjectWhere, buildJobProjectWhere, getNestedChildRepos } from "./recovery.mjs";
import { BridgeError } from "../errors.mjs";
import { encodeMonitorCursor, validateBoardListArgs } from "./contracts.mjs";

function computeBoardScopeSignature(projectKey, db) {
  if (!projectKey) return "";
  const norm = normalizeWorkspaceKey(projectKey);
  const sep = process.platform === "win32" ? "\\" : "/";
  const prefix = norm.endsWith(sep) ? norm : norm + sep;
  const nested = getNestedChildRepos(norm, db).slice().sort();
  // P1-7-01: Also fold in sorted IDs of board items directly under `norm` (outside known nested repos)
  // that are excluded via cross-project job linkage (`lj.repo_root_key != norm`).
  // Linking an existing parent Board item to a child/other-repo job immediately rotates `scopeSignature`,
  // triggering an automatic scoped replace on the parent client without churning on child-repo activity!
  const nestedExcludeSql =
    nested.length > 0
      ? `AND NOT EXISTS (
          SELECT 1 FROM json_each(?) AS nr
          WHERE b.workspace_key = nr.value
             OR substr(b.workspace_key, 1, length(nr.value) + 1) = nr.value || ?
        )`
      : "";
  const nestedBinds = nested.length > 0 ? [JSON.stringify(nested), sep] : [];
  const crossLinkedIds = db
    .prepare(`
      SELECT b.id FROM board_items b
      WHERE (b.workspace_key = ? OR substr(b.workspace_key, 1, length(?)) = ?)
        ${nestedExcludeSql}
        AND EXISTS (
          SELECT 1 FROM jobs lj
          WHERE (lj.job_id = b.linked_job_id OR lj.board_linked_item_id = b.id OR lj.board_item_id = b.id)
            AND lj.repo_root_key != ''
            AND lj.repo_root_key != ?
        )
      ORDER BY b.id ASC
    `)
    .all(norm, prefix, prefix, ...nestedBinds, norm)
    .map((r) => r.id);
  return crypto
    .createHash("sha256")
    .update(JSON.stringify({ projectKey: norm, nested, crossLinkedIds }))
    .digest("hex")
    .slice(0, 16);
}

function parseJson(raw, fallback) {
  try {
    return JSON.parse(raw || "") ?? fallback;
  } catch {
    return fallback;
  }
}

function escapeSqlLike(str) {
  return String(str).replace(/[\\%_]/g, "\\$&");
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

function batchLoadLinkedGroups(db, itemIds, projectKey = null) {
  const map = new Map(itemIds.map((id) => [id, new Set()]));
  if (itemIds.length === 0) return map;
  const placeholders = itemIds.map(() => "?").join(",");
  const jp = projectKey ? buildJobProjectWhere(projectKey, "j") : { sql: "", binds: [] };
  const jpCond = jp.sql ? ` AND (${jp.sql})` : "";
  const rows = db
    .prepare(`
      SELECT j.board_linked_item_id AS item_id, j.group_id FROM jobs j
      WHERE j.group_id IS NOT NULL AND j.board_linked_item_id IN (${placeholders})${jpCond}
      UNION
      SELECT j.board_item_id AS item_id, j.group_id FROM jobs j
      WHERE j.group_id IS NOT NULL AND j.board_item_id IN (${placeholders})${jpCond}
      UNION
      SELECT b.id AS item_id, j.group_id AS group_id FROM board_items b
      JOIN jobs j ON j.job_id = b.linked_job_id
      WHERE j.group_id IS NOT NULL AND b.id IN (${placeholders})${jpCond}
    `)
    .all(...itemIds, ...jp.binds, ...itemIds, ...jp.binds, ...itemIds, ...jp.binds);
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
    ungrouped,
    projectKey,
    from,
    to,
    status,
    kind,
    workspace,
    query,
    includeArchived,
    afterSeq,
    throughSeq,
    scopeSignature: clientScopeSignature,
    cursor,
    limit,
  } = validateBoardListArgs(args);

  const db = getDb();
  // Read within a single deferred transaction so watermark, totalMatched, removedIds, and page rows share ONE snapshot!
  let startedTx = false;
  try {
    db.exec("BEGIN DEFERRED");
    startedTx = true;
  } catch {
    // Already inside a caller transaction
  }

  try {
    const wmRow = db.prepare(`SELECT COALESCE(MAX(seq), 0) AS wm FROM board_events`).get();
    const currentWatermark = Number(wmRow?.wm || 0);
    const effectiveCeiling =
      throughSeq !== null && throughSeq > 0 ? Math.min(currentWatermark, throughSeq) : currentWatermark;
    const watermark = afterSeq > 0 ? effectiveCeiling : currentWatermark;

    const currentScopeSignature = computeBoardScopeSignature(projectKey, db);
    const scopeChanged = Boolean(
      projectKey && afterSeq > 0 && clientScopeSignature !== null && clientScopeSignature !== currentScopeSignature
    );
    const normProjectKey = projectKey ? normalizeWorkspaceKey(projectKey) : "";

    // P1-6-01: Helper that returns ONLY pre-existing (seq <= afterSeq) items within active project scope
    // that emitted events in (afterSeq, effectiveCeiling] — NEVER leaking brand-new or cross-project IDs!
    const queryScopedRemovedCandidates = () => {
      const conds = [
        "e.seq > ? AND e.seq <= ?",
        "EXISTS (SELECT 1 FROM board_events prev WHERE prev.item_id = e.item_id AND prev.seq <= ?)",
      ];
      const binds = [afterSeq, effectiveCeiling, afterSeq];
      if (normProjectKey) {
        const bp = buildBoardProjectWhere(normProjectKey, "b", db);
        if (bp.sql) {
          conds.push(`EXISTS (SELECT 1 FROM board_items b WHERE b.id = e.item_id AND ${bp.sql})`);
          binds.push(...bp.binds);
        }
      }
      return db
        .prepare(`SELECT DISTINCT e.item_id FROM board_events e WHERE ${conds.join(" AND ")}`)
        .all(...binds)
        .map((r) => r.item_id)
        .filter(Boolean);
    };

    let allowedGroupIds = null;
    if (groupId) {
      allowedGroupIds = getGroupLinkedBoardIds(db, groupId);
      if (allowedGroupIds.size === 0) {
        const removedIds = afterSeq > 0 && !cursor ? queryScopedRemovedCandidates() : [];
        return {
          items: [],
          removedIds,
          nextCursor: null,
          hasMore: false,
          watermark,
          totalMatched: 0,
          scopeSignature: currentScopeSignature,
          scopeChanged,
        };
      }
    }

    const baseWhere = [];
    const baseBinds = [];
    if (!includeArchived) baseWhere.push("archived_at IS NULL");
    if (from) {
      baseWhere.push("sender = ?");
      baseBinds.push(from);
    }
    if (to) {
      baseWhere.push("(recipient = ? OR recipient = 'all')");
      baseBinds.push(to);
    }
    if (status) {
      baseWhere.push("status = ?");
      baseBinds.push(status);
    }
    if (kind) {
      baseWhere.push("kind = ?");
      baseBinds.push(kind);
    }
    if (workspace) {
      baseWhere.push("workspace_key = ?");
      baseBinds.push(normalizeWorkspaceKey(workspace));
    }
    if (projectKey) {
      const bf = buildBoardProjectWhere(normalizeWorkspaceKey(projectKey), "board_items", db);
      if (bf.sql) {
        baseWhere.push(bf.sql);
        baseBinds.push(...bf.binds);
      }
    }
    if (allowedGroupIds) {
      const arr = [...allowedGroupIds];
      baseWhere.push(`id IN (${arr.map(() => "?").join(",")})`);
      baseBinds.push(...arr);
    } else if (ungrouped) {
      // P2-07: In ungrouped scope, exclude board items linked to any grouped job!
      baseWhere.push(
        `NOT EXISTS (
          SELECT 1 FROM jobs j
          WHERE j.group_id IS NOT NULL
            AND (j.board_linked_item_id = board_items.id OR j.board_item_id = board_items.id OR j.job_id = board_items.linked_job_id)
        )`
      );
    }
    if (query) {
      const likePat = `%${escapeSqlLike(query.toLowerCase())}%`;
      baseWhere.push(
        `(LOWER(id) LIKE ? ESCAPE '\\' OR LOWER(title) LIKE ? ESCAPE '\\' OR LOWER(content) LIKE ? ESCAPE '\\' OR LOWER(tags_json) LIKE ? ESCAPE '\\')`
      );
      baseBinds.push(likePat, likePat, likePat, likePat);
    }
    if (afterSeq > 0) {
      baseWhere.push(
        `EXISTS (SELECT 1 FROM board_events e WHERE e.item_id = board_items.id AND e.seq > ? AND e.seq <= ?)`
      );
      baseBinds.push(afterSeq, effectiveCeiling);
    }

    const baseWhereSql = baseWhere.length ? "WHERE " + baseWhere.join(" AND ") : "";
    const countRow = db.prepare(`SELECT COUNT(*) AS cnt FROM board_items ${baseWhereSql}`).get(...baseBinds);
    const totalMatched = Number(countRow?.cnt || 0);

    // P1-10 / P1-N07 / P1-5-01 / P1-6-01: Identify ONLY pre-existing (seq <= afterSeq) in-project items that emitted
    // events in (afterSeq, effectiveCeiling] and are NOT in the matched set. Brand-new items or out-of-scope items
    // are NEVER leaked into `removedIds`; dynamic repo attribution changes trigger `scopeChanged: true` -> clean replace!
    let removedIds = [];
    if (afterSeq > 0 && !cursor) {
      const matchedIdRows = db.prepare(`SELECT id FROM board_items ${baseWhereSql}`).all(...baseBinds);
      const matchedIdSet = new Set(matchedIdRows.map((r) => r.id));
      removedIds = queryScopedRemovedCandidates().filter((id) => !matchedIdSet.has(id));
    }

    const pageWhere = [...baseWhere];
    const pageBinds = [...baseBinds];
    if (cursor) {
      pageWhere.push("(updated_at < ? OR (updated_at = ? AND id < ?))");
      pageBinds.push(cursor.sortKey, cursor.sortKey, cursor.id);
    }

    // P2-N04: Lightweight SQL projection — avoid fetching full 64 KiB content or full comments_json array for list cards!
    const pageSql = `
      SELECT
        id, revision, title, kind, status, sender, recipient, workspace,
        worktree_path, linked_job_id, claimed_by, claimed_at, tags_json,
        LENGTH(content) AS content_len,
        SUBSTR(content, 1, 200) AS content_preview,
        CASE WHEN json_valid(comments_json) THEN json_array_length(comments_json) ELSE 0 END AS comment_count,
        created_at, updated_at, archived_at
      FROM board_items
      ${pageWhere.length ? "WHERE " + pageWhere.join(" AND ") : ""}
      ORDER BY updated_at DESC, id DESC
      LIMIT ?
    `;
    const rows = db.prepare(pageSql).all(...pageBinds, limit + 1);

    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;
    const nextCursor =
      hasMore && pageRows.length > 0
        ? encodeMonitorCursor(pageRows[pageRows.length - 1].updated_at || "", pageRows[pageRows.length - 1].id)
        : null;

    const pageIds = pageRows.map((r) => r.id);
    const evStats = batchLoadBoardEventStats(db, pageIds);
    const groupLinks = batchLoadLinkedGroups(db, pageIds, normProjectKey || null);

    // R2-P1-02: Under project pinning, verify linked_job_id and worktree_path belong to the pinned project!
    let allowedLinkedJobIds = null;
    let allowedWorktreePaths = null;
    if (normProjectKey && pageRows.length > 0) {
      const candidateJobIds = [...new Set(pageRows.map((r) => r.linked_job_id).filter(Boolean))];
      allowedLinkedJobIds = new Set();
      if (candidateJobIds.length > 0) {
        const jp = buildJobProjectWhere(normProjectKey);
        const jRows = db
          .prepare(
            `SELECT job_id FROM jobs WHERE job_id IN (${candidateJobIds.map(() => "?").join(",")})${jp.sql ? ` AND (${jp.sql})` : ""}`
          )
          .all(...candidateJobIds, ...jp.binds);
        for (const jr of jRows) allowedLinkedJobIds.add(jr.job_id);
      }

      const candidateWtPaths = [...new Set(pageRows.map((r) => r.worktree_path).filter(Boolean))];
      allowedWorktreePaths = new Set();
      if (candidateWtPaths.length > 0) {
        const wRows = db
          .prepare(
            `SELECT path FROM worktrees WHERE path IN (${candidateWtPaths.map(() => "?").join(",")}) AND repo_root_key = ?`
          )
          .all(...candidateWtPaths, normProjectKey);
        for (const wr of wRows) allowedWorktreePaths.add(wr.path);
      }
    }

    const items = pageRows.map((row) => {
      const tags = parseJson(row.tags_json, []);
      const st = evStats.get(row.id) || { firstSeq: 0, latestSeq: 0, eventCount: 0, historicalOnly: true };
      const groups = [...(groupLinks.get(row.id) || [])];
      const previewStr = String(row.content_preview || "");
      const contentLen = Number(row.content_len || previewStr.length);
      const safeWorktreePath =
        row.worktree_path && (!allowedWorktreePaths || allowedWorktreePaths.has(row.worktree_path))
          ? row.worktree_path
          : null;
      const safeLinkedJobId =
        row.linked_job_id && (!allowedLinkedJobIds || allowedLinkedJobIds.has(row.linked_job_id))
          ? row.linked_job_id
          : null;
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
        ...(safeWorktreePath ? { worktreePath: safeWorktreePath } : {}),
        ...(safeLinkedJobId ? { linkedJobId: safeLinkedJobId } : {}),
        ...(row.claimed_by ? { claimedBy: row.claimed_by, claimedAt: row.claimed_at || null } : {}),
        tags: Array.isArray(tags) ? tags : [],
        commentCount: Number(row.comment_count || 0),
        preview: contentLen > 200 ? previewStr + "..." : previewStr,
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
      scopeSignature: currentScopeSignature,
      scopeChanged,
    };
  } finally {
    if (startedTx) {
      try {
        db.exec("COMMIT");
      } catch {
        try {
          db.exec("ROLLBACK");
        } catch {}
      }
    }
  }
}

export function readMonitorBoardItem(id, { projectKey = null } = {}) {
  const db = getDb();
  const cleanId = typeof id === "string" ? id.trim() : "";
  if (!cleanId) {
    throw new BridgeError("INVALID_ARGUMENTS", "Board item id is required.");
  }
  const cleanProjectKey = projectKey ? normalizeWorkspaceKey(projectKey) : null;

  // R2-P1-02: Single DEFERRED snapshot reads + authorizes the board item and all its scoped relations atomically!
  let startedTx = false;
  try {
    db.exec("BEGIN DEFERRED");
    startedTx = true;
  } catch {}

  try {
    let row = null;
    if (cleanProjectKey) {
      const proj = buildBoardProjectWhere(cleanProjectKey, "b", db);
      row = db
        .prepare(`SELECT b.* FROM board_items b WHERE b.id = ?${proj.sql ? ` AND (${proj.sql})` : ""}`)
        .get(cleanId, ...proj.binds);
      if (!row) {
        const exists = db.prepare("SELECT id FROM board_items WHERE id = ?").get(cleanId);
        if (exists) {
          throw new BridgeError("PROJECT_SCOPE_DENIED", `Board item "${cleanId}" is outside the pinned project scope.`);
        }
        throw new BridgeError("BOARD_NOT_FOUND", `Board item "${cleanId}" not found.`);
      }
    } else {
      row = db.prepare(`SELECT * FROM board_items WHERE id = ?`).get(cleanId);
      if (!row) {
        throw new BridgeError("BOARD_NOT_FOUND", `Board item "${cleanId}" not found.`);
      }
    }

    const tags = parseJson(row.tags_json, []);
    const comments = parseJson(row.comments_json, []);
    const jobProj = cleanProjectKey ? buildJobProjectWhere(cleanProjectKey) : { sql: "", binds: [] };
    const jobRows = db
      .prepare(`
        SELECT DISTINCT job_id AS jobId, group_id AS groupId, target, status, attempt, created_at AS createdAt
        FROM jobs
        WHERE (board_linked_item_id = ? OR board_item_id = ? OR job_id = ?)
          ${jobProj.sql ? `AND (${jobProj.sql})` : ""}
        ORDER BY created_at DESC
      `)
      .all(row.id, row.id, row.linked_job_id || "", ...jobProj.binds);

    const allowedJobIds = cleanProjectKey ? new Set(jobRows.map((j) => j.jobId)) : null;

    let safeWorktreePath = row.worktree_path || undefined;
    if (cleanProjectKey && row.worktree_path) {
      const wtOk = db
        .prepare(`SELECT 1 FROM worktrees WHERE path = ? AND repo_root_key = ? LIMIT 1`)
        .get(row.worktree_path, cleanProjectKey);
      if (!wtOk) safeWorktreePath = undefined;
    }

    const safeLinkedJobId =
      row.linked_job_id && (!allowedJobIds || allowedJobIds.has(row.linked_job_id))
        ? row.linked_job_id
        : undefined;

    const events = db
      .prepare(`
        SELECT seq, item_id AS itemId, item_revision AS itemRevision, event_kind AS eventKind,
               actor, recipient, item_status AS itemStatus, linked_job_id AS linkedJobId,
               comment_index AS commentIndex, created_at AS createdAt, historical
        FROM board_events
        WHERE item_id = ?
        ORDER BY seq ASC
      `)
      .all(row.id)
      .map((e) => ({
        ...e,
        linkedJobId: allowedJobIds && e.linkedJobId && !allowedJobIds.has(e.linkedJobId) ? null : e.linkedJobId,
        seq: Number(e.seq),
        itemRevision: Number(e.itemRevision),
        historical: Boolean(e.historical),
      }));

    const firstSeq = events.length > 0 ? events[0].seq : 0;
    const latestSeq = events.length > 0 ? events[events.length - 1].seq : 0;
    const historicalOnly = events.length > 0 && events.every((e) => e.historical);

    return {
      item: {
        id: row.id,
        revision: Number(row.revision || 1),
        title: row.title,
        kind: row.kind,
        status: row.status,
        from: row.sender,
        to: row.recipient,
        workspace: row.workspace,
        ...(safeWorktreePath ? { worktreePath: safeWorktreePath } : {}),
        ...(safeLinkedJobId ? { linkedJobId: safeLinkedJobId } : {}),
        ...(row.claimed_by ? { claimedBy: row.claimed_by, claimedAt: row.claimed_at || null } : {}),
        tags: Array.isArray(tags) ? tags : [],
        content: row.content,
        comments: Array.isArray(comments) ? comments : [],
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        ...(row.archived_at ? { archivedAt: row.archived_at } : {}),
        firstSeq,
        latestSeq,
        historicalOnly,
      },
      events,
      linkedJobs: jobRows,
    };
  } finally {
    if (startedTx) {
      try {
        db.exec("COMMIT");
      } catch {
        try {
          db.exec("ROLLBACK");
        } catch {}
      }
    }
  }
}
