import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import {
  PROJECT_ROOT,
  getDataDir,
  getDbPath,
  normalizeWorkspaceKey,
  redactSecrets,
} from "./paths.mjs";
import { getDb, runInTransaction } from "./db.mjs";

const MAX_CONTENT_CHARS = 64_000;
const MAX_COMMENT_CHARS = 16_000;
const MAX_SYSTEM_PREFIXED_COMMENT_CHARS = 16_256;

function generateId() {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  const rand = crypto.randomBytes(6).toString("hex");
  return `msg-${y}${m}${d}-${rand}`;
}

function rowToItem(row, includeContent = true) {
  if (!row) return null;
  let tags = [];
  let comments = [];
  try {
    tags = JSON.parse(row.tags_json || "[]");
  } catch {}
  try {
    comments = JSON.parse(row.comments_json || "[]");
  } catch {}

  const base = {
    id: row.id,
    revision: row.revision,
    title: row.title,
    kind: row.kind,
    status: row.status,
    from: row.sender,
    to: row.recipient,
    workspace: row.workspace,
    ...(row.worktree_path ? { worktreePath: row.worktree_path } : {}),
    ...(row.linked_job_id ? { linkedJobId: row.linked_job_id } : {}),
    ...(row.claimed_by ? { claimedBy: row.claimed_by, claimedAt: row.claimed_at || null } : {}),
    tags,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.archived_at ? { archivedAt: row.archived_at } : {}),
  };

  if (includeContent) {
    return {
      ...base,
      content: row.content,
      comments,
    };
  }
  return {
    ...base,
    commentCount: Array.isArray(comments) ? comments.length : 0,
    preview: row.content.length > 180 ? row.content.slice(0, 180) + "..." : row.content,
  };
}

export function migrateLegacyJsonBoardToSqlite() {
  // Only auto-migrate when using the default data directory
  if (process.env.AGENT_BRIDGE_DATA_DIR || process.env.AGENT_BRIDGE_DB_PATH) {
    return { migrated: 0 };
  }
  const candidates = [
    { file: path.join(getDataDir(), "board.json"), archived: false },
    { file: path.join(getDataDir(), "board-archive.json"), archived: true },
    { file: path.join(PROJECT_ROOT, "data", "board.json"), archived: false },
    { file: path.join(PROJECT_ROOT, "data", "board-archive.json"), archived: true },
  ];

  let migrated = 0;
  for (const { file, archived } of candidates) {
    if (!fs.existsSync(file)) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
      if (!parsed || !Array.isArray(parsed.items) || parsed.items.length === 0) continue;
      runInTransaction((db) => {
        const stmt = db.prepare(`
          INSERT OR IGNORE INTO board_items
            (id, revision, title, kind, status, sender, recipient, workspace, workspace_key, tags_json, content, comments_json, linked_job_id, worktree_path, created_at, updated_at, archived_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);
        for (const it of parsed.items) {
          if (!it?.id || !it?.title) continue;
          const ws = String(it.workspace || "");
          const linkedJobId = it.linkedJobId ? String(it.linkedJobId) : null;
          const worktreePath = it.worktreePath ? String(it.worktreePath) : null;
          const res = stmt.run(
            String(it.id),
            Number(it.revision) || 1,
            redactSecrets(String(it.title)),
            String(it.kind || "handoff"),
            String(it.status || "open"),
            String(it.from || "unknown"),
            String(it.to || "all"),
            ws,
            normalizeWorkspaceKey(ws),
            JSON.stringify(
              Array.isArray(it.tags) ? it.tags.map((t) => redactSecrets(String(t))) : []
            ),
            redactSecrets(String(it.content || "")),
            JSON.stringify(
              Array.isArray(it.comments)
                ? it.comments.map((c) => ({
                    ...c,
                    text: redactSecrets(String(c?.text || "")),
                  }))
                : []
            ),
            linkedJobId,
            worktreePath,
            String(it.createdAt || new Date().toISOString()),
            String(it.updatedAt || it.createdAt || new Date().toISOString()),
            archived ? String(it.archivedAt || new Date().toISOString()) : null
          );
          if (res.changes > 0) {
            migrated++;
            appendBoardEventTx(db, {
              itemId: String(it.id),
              itemRevision: Number(it.revision) || 1,
              eventKind: "snapshot",
              actor: String(it.from || "unknown"),
              recipient: String(it.to || "all"),
              itemStatus: String(it.status || "open"),
              linkedJobId,
              createdAt: String(it.updatedAt || it.createdAt || new Date().toISOString()),
              historical: 1,
            });
          }
        }
      });
    } catch {
      // Leave unreadable legacy JSON untouched
    }
  }
  return { migrated };
}

export function getBoardSummary() {
  const db = getDb();
  const rows = db
    .prepare(
      `SELECT status, COUNT(*) AS cnt FROM board_items WHERE archived_at IS NULL GROUP BY status`
    )
    .all();
  const archivedRow = db
    .prepare(`SELECT COUNT(*) AS cnt FROM board_items WHERE archived_at IS NOT NULL`)
    .get();
  const counts = { open: 0, in_progress: 0, blocked: 0, done: 0 };
  let total = 0;
  for (const r of rows) {
    if (counts[r.status] !== undefined) counts[r.status] = Number(r.cnt);
    total += Number(r.cnt);
  }
  return {
    ok: true,
    storage: "sqlite-wal",
    dbPath: getDbPath(),
    total,
    archivedTotal: Number(archivedRow?.cnt || 0),
    counts,
  };
}

const VALID_RECIPIENT_RE = /^[a-z0-9][a-z0-9_-]{1,32}$/;

export function appendBoardEventTx(
  db,
  {
    itemId,
    itemRevision,
    eventKind,
    actor = null,
    recipient = null,
    itemStatus = null,
    linkedJobId = null,
    commentIndex = null,
    createdAt = new Date().toISOString(),
    historical = 0,
  }
) {
  const res = db
    .prepare(`
      INSERT INTO board_events
        (item_id, item_revision, event_kind, actor, recipient, item_status, linked_job_id, comment_index, created_at, historical)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    .run(
      String(itemId),
      Number(itemRevision || 1),
      String(eventKind),
      actor ? String(actor) : null,
      recipient ? String(recipient) : null,
      itemStatus ? String(itemStatus) : null,
      linkedJobId ? String(linkedJobId) : null,
      commentIndex !== null && commentIndex !== undefined ? Number(commentIndex) : null,
      String(createdAt),
      historical ? 1 : 0
    );
  return Number(res.lastInsertRowid || 0);
}

function assertValidRecipient(to) {
  if (typeof to !== "string" || !VALID_RECIPIENT_RE.test(to)) {
    throw new Error(
      `Invalid \`to\` "${to}". Expected "all" or a lowercase agent identifier (e.g. antigravity, codex, dsh, claude).`
    );
  }
}

export function insertBoardItemTx(
  db,
  {
    title,
    content,
    to = "all",
    kind = "handoff",
    tags = [],
    workspace = "",
    worktreePath = null,
    linkedJobId = null,
    senderOverride = null,
  }
) {
  if (!title || typeof title !== "string" || !title.trim()) {
    throw new Error("`title` is required and must be a non-empty string.");
  }
  if (!content || typeof content !== "string" || !content.trim()) {
    throw new Error("`content` is required and must be a non-empty string.");
  }
  if (content.length > MAX_CONTENT_CHARS) {
    throw new Error(`\`content\` exceeds max length (${MAX_CONTENT_CHARS} chars).`);
  }
  assertValidRecipient(to);
  const validKind = new Set(["task", "handoff", "review", "report", "note"]);
  if (!validKind.has(kind)) {
    throw new Error(`Invalid \`kind\` "${kind}".`);
  }

  const sender = senderOverride || process.env.BRIDGE_CALLER || "unknown";
  const now = new Date().toISOString();
  const id = generateId();
  const safeTitle = redactSecrets(title.trim()).slice(0, 240);
  const safeContent = redactSecrets(content);
  const cleanWorkspace = typeof workspace === "string" ? workspace.trim() : "";
  const workspaceKey = normalizeWorkspaceKey(cleanWorkspace);
  const cleanWorktreePath = typeof worktreePath === "string" && worktreePath.trim() ? worktreePath.trim() : null;
  const cleanLinkedJobId = typeof linkedJobId === "string" && linkedJobId.trim() ? linkedJobId.trim() : null;
  const cleanTags = Array.isArray(tags)
    ? tags.slice(0, 20).map((t) => redactSecrets(String(t)).slice(0, 64))
    : [];

  db.prepare(`
    INSERT INTO board_items
      (id, revision, title, kind, status, sender, recipient, workspace, workspace_key, tags_json, content, comments_json, linked_job_id, worktree_path, created_at, updated_at, archived_at)
    VALUES (?, 1, ?, ?, 'open', ?, ?, ?, ?, ?, ?, '[]', ?, ?, ?, ?, NULL)
  `).run(
    id,
    safeTitle,
    kind,
    sender,
    to,
    cleanWorkspace,
    workspaceKey,
    JSON.stringify(cleanTags),
    safeContent,
    cleanLinkedJobId,
    cleanWorktreePath,
    now,
    now
  );
  appendBoardEventTx(db, {
    itemId: id,
    itemRevision: 1,
    eventKind: "posted",
    actor: sender,
    recipient: to,
    itemStatus: "open",
    linkedJobId: cleanLinkedJobId,
    createdAt: now,
  });
  const row = db.prepare(`SELECT * FROM board_items WHERE id = ?`).get(id);
  return rowToItem(row, true);
}

export function postBoardItem(params) {
  return runInTransaction((db) => insertBoardItemTx(db, params));
}

export function listBoardItems({
  to,
  from,
  status,
  kind,
  workspace,
  include_archived = false,
  limit = 20,
} = {}) {
  const db = getDb();
  const where = [];
  const binds = [];

  if (!include_archived) {
    where.push("archived_at IS NULL");
  }
  if (to) {
    where.push("(recipient = ? OR recipient = 'all')");
    binds.push(String(to));
  }
  if (from) {
    where.push("sender = ?");
    binds.push(String(from));
  }
  if (status) {
    where.push("status = ?");
    binds.push(String(status));
  }
  if (kind) {
    where.push("kind = ?");
    binds.push(String(kind));
  }
  if (workspace) {
    // Filter by indexed workspace_key in SQL BEFORE LIMIT (fixes AB-013)
    where.push("workspace_key = ?");
    binds.push(normalizeWorkspaceKey(String(workspace)));
  }

  const cap = Math.max(1, Math.min(100, Number(limit) || 20));
  const sql = `
    SELECT * FROM board_items
    ${where.length ? "WHERE " + where.join(" AND ") : ""}
    ORDER BY updated_at DESC
    LIMIT ?
  `;
  const rows = db.prepare(sql).all(...binds, cap);
  return rows.map((r) => rowToItem(r, false));
}

export function readBoardItem(id) {
  if (!id || typeof id !== "string") throw new Error("`id` is required.");
  const db = getDb();
  const row = db.prepare(`SELECT * FROM board_items WHERE id = ?`).get(id);
  if (!row) {
    throw new Error(`Board item not found: ${id}`);
  }
  return rowToItem(row, true);
}

export function updateBoardItemTx(
  db,
  {
    id,
    status,
    comment,
    to,
    expected_revision,
    claim = false,
    release_claim = false,
    linkedJobId = undefined,
    worktreePath = undefined,
    authorOverride = null,
    bypassClaimGuard = false,
  }
) {
  if (!id || typeof id !== "string") throw new Error("`id` is required.");
  const validStatuses = new Set(["open", "in_progress", "blocked", "done"]);
  if (status !== undefined && !validStatuses.has(status)) {
    throw new Error(
      `Invalid status "${status}". Expected one of: open, in_progress, blocked, done.`
    );
  }
  if (claim === true && release_claim === true) {
    throw new Error("INVALID_ARGUMENTS: `claim` and `release_claim` cannot both be true.");
  }
  // P1-08: Disallow contradictory claim=true with non-in_progress status!
  if (claim === true && status !== undefined && status !== "in_progress") {
    throw new Error(
      `INVALID_ARGUMENTS: \`claim=true\` requires status="in_progress" (got "${status}").`
    );
  }
  if (to !== undefined) {
    assertValidRecipient(to);
  }
  if (
    comment !== undefined &&
    typeof comment === "string" &&
    comment.length > (bypassClaimGuard ? MAX_SYSTEM_PREFIXED_COMMENT_CHARS : MAX_COMMENT_CHARS)
  ) {
    throw new Error(`\`comment\` exceeds max length (${MAX_COMMENT_CHARS} chars).`);
  }

  const author = authorOverride || process.env.BRIDGE_CALLER || "unknown";
  const row = db.prepare(`SELECT * FROM board_items WHERE id = ?`).get(id);
  if (!row) {
    throw new Error(`BOARD_ITEM_NOT_FOUND: Board item not found: ${id}`);
  }
  if (row.archived_at) {
    throw new Error(`Board item ${id} is already archived and cannot be updated.`);
  }
  if (
    expected_revision !== undefined &&
    Number(expected_revision) !== Number(row.revision)
  ) {
    throw new Error(
      `REVISION_CONFLICT: Revision conflict on ${id}: expected ${expected_revision}, current is ${row.revision}. Re-read item before updating.`
    );
  }

  const now = new Date().toISOString();
  let nextClaimedBy = row.claimed_by || null;
  let nextClaimedAt = row.claimed_at || null;

  // P1-08: Prevent non-owners from bypassing active claims via plain status resets!
  const activelyClaimedByOther =
    Boolean(row.claimed_by) &&
    row.claimed_by !== author &&
    row.status === "in_progress";

  if (!bypassClaimGuard && activelyClaimedByOther) {
    if (claim === true || release_claim === true || (status !== undefined && status !== row.status)) {
      throw new Error(
        `BOARD_ALREADY_CLAIMED: Board item "${id}" is actively claimed by "${row.claimed_by}" (since ${row.claimed_at || "unknown"}). Only the holder can change its status or release the claim.`
      );
    }
  }

  if (claim === true) {
    nextClaimedBy = author;
    nextClaimedAt = now;
  } else if (release_claim === true) {
    nextClaimedBy = null;
    nextClaimedAt = null;
  }

  let comments = [];
  try {
    comments = JSON.parse(row.comments_json || "[]");
  } catch {}

  if (comment && typeof comment === "string" && comment.trim()) {
    comments.push({
      author,
      text: redactSecrets(comment),
      createdAt: now,
    });
  }

  const nextStatus = status || (claim === true ? "in_progress" : row.status);
  if (nextStatus === "done" || nextStatus === "open") {
    if (release_claim === true || nextStatus === "done") {
      nextClaimedBy = null;
      nextClaimedAt = null;
    }
  }
  const nextRecipient = to || row.recipient;
  const nextLinkedJobId =
    linkedJobId !== undefined ? (linkedJobId ? String(linkedJobId) : null) : row.linked_job_id;
  const nextWorktreePath =
    worktreePath !== undefined ? (worktreePath ? String(worktreePath) : null) : row.worktree_path;
  const hasNewComment = Boolean(comment && typeof comment === "string" && comment.trim());
  const statusChanged = nextStatus !== row.status;
  const recipientChanged = nextRecipient !== row.recipient;
  const claimChanged = nextClaimedBy !== (row.claimed_by || null);
  const linkedJobChanged = (nextLinkedJobId || null) !== (row.linked_job_id || null);
  const worktreeChanged = (nextWorktreePath || null) !== (row.worktree_path || null);

  // P1-09: No-op updates must NOT bump revision with zero board_events!
  if (
    !hasNewComment &&
    !statusChanged &&
    !recipientChanged &&
    !claimChanged &&
    !linkedJobChanged &&
    !worktreeChanged
  ) {
    return rowToItem(row, true);
  }

  const nextRev = Number(row.revision) + 1;

  db.prepare(`
    UPDATE board_items
    SET status = ?, recipient = ?, comments_json = ?, linked_job_id = ?, worktree_path = ?,
        claimed_by = ?, claimed_at = ?, revision = ?, updated_at = ?
    WHERE id = ? AND revision = ?
  `).run(
    nextStatus,
    nextRecipient,
    JSON.stringify(comments),
    nextLinkedJobId,
    nextWorktreePath,
    nextClaimedBy,
    nextClaimedAt,
    nextRev,
    now,
    id,
    row.revision
  );

  const eventCommon = {
    itemId: id,
    itemRevision: nextRev,
    actor: author,
    recipient: nextRecipient,
    itemStatus: nextStatus,
    linkedJobId: nextLinkedJobId,
    createdAt: now,
  };
  let emittedEvents = 0;
  if (claim === true && claimChanged) {
    appendBoardEventTx(db, { ...eventCommon, eventKind: "claimed" });
    emittedEvents++;
  }
  if (release_claim === true && claimChanged) {
    appendBoardEventTx(db, { ...eventCommon, eventKind: "released" });
    emittedEvents++;
  }
  if (statusChanged) {
    appendBoardEventTx(db, { ...eventCommon, eventKind: "status_changed" });
    emittedEvents++;
  }
  if (recipientChanged) {
    appendBoardEventTx(db, { ...eventCommon, eventKind: "reassigned" });
    emittedEvents++;
  }
  if (linkedJobChanged && nextLinkedJobId) {
    appendBoardEventTx(db, { ...eventCommon, eventKind: "job_linked" });
    emittedEvents++;
  }
  if (hasNewComment) {
    appendBoardEventTx(db, { ...eventCommon, eventKind: "commented", commentIndex: comments.length - 1 });
    emittedEvents++;
  }
  if (emittedEvents === 0) {
    appendBoardEventTx(db, { ...eventCommon, eventKind: "updated" });
  }

  const updated = db.prepare(`SELECT * FROM board_items WHERE id = ?`).get(id);
  return rowToItem(updated, true);
}

/**
 * P1-09 & P1-10: Safe transactional Board-Job terminal linkage updater!
 * - If a newer job has already superseded `board_items.linked_job_id`, appends a clearly marked
 *   historical report comment WITHOUT overwriting the newer job's link or status!
 * - Always bumps `board_items.revision` atomically.
 */
export function updateBoardItemForJobTx(
  db,
  {
    boardItemId,
    jobId,
    desiredStatus = undefined,
    comment = "",
    worktreePath = undefined,
    authorOverride = null,
    targetAgent = null,
  }
) {
  if (!boardItemId || !jobId) return { updated: false, superseded: false };
  const row = db.prepare(`SELECT * FROM board_items WHERE id = ?`).get(boardItemId);
  if (!row || row.archived_at) return { updated: false, superseded: false };

  const actor = authorOverride || getCallerInfo().caller || "agent-bridge";
  const isDelegatedToHolder =
    Boolean(row.claimed_by) &&
    row.sender === actor &&
    Boolean(targetAgent) &&
    targetAgent === row.claimed_by;
  const claimedByOther =
    Boolean(row.claimed_by) &&
    row.claimed_by !== actor &&
    !isDelegatedToHolder &&
    row.status === "in_progress";
  const isSuperseded = Boolean(row.linked_job_id && row.linked_job_id !== jobId);

  // P1-06: Non-claim-holders may append a report comment, but MUST NEVER overwrite active
  // claim status, release another agent's claim, or hijack `linked_job_id`/`worktree_path`!
  const effectiveComment = claimedByOther
    ? `[Report from non-holder "${actor}" job \`${jobId}\`; item remains claimed by "${row.claimed_by}"]\n${comment}`
    : isSuperseded
      ? `[Historical report from superseded job \`${jobId}\`; current linked job is \`${row.linked_job_id}\`]\n${comment}`
      : comment;

  const canMutateState = !isSuperseded && !claimedByOther;
  updateBoardItemTx(db, {
    id: boardItemId,
    status: canMutateState ? desiredStatus : undefined,
    comment: effectiveComment,
    linkedJobId: canMutateState ? jobId : undefined,
    worktreePath: canMutateState ? worktreePath : undefined,
    authorOverride: isDelegatedToHolder ? row.claimed_by : actor,
    bypassClaimGuard: false,
  });
  return { updated: true, superseded: isSuperseded, claimBlocked: claimedByOther };
}

export function updateBoardItem(params) {
  return runInTransaction((db) => updateBoardItemTx(db, params));
}

export function archiveBoardItems({
  ids,
  status = "done",
  older_than_days = 0,
} = {}) {
  return runInTransaction((db) => {
    const now = new Date().toISOString();
    const hasExplicitIds = ids !== undefined;
    const idList = Array.isArray(ids) ? ids.map(String).filter(Boolean) : [];
    const cutoffIso =
      Number(older_than_days) > 0
        ? new Date(Date.now() - Number(older_than_days) * 86_400_000).toISOString()
        : null;

    let candidates = [];
    if (hasExplicitIds) {
      // Explicit ids: [] is a safe no-op rather than falling back to bulk archive (P2-26)
      if (idList.length > 0) {
        const placeholders = idList.map(() => "?").join(",");
        candidates = db
          .prepare(
            `SELECT id, revision, recipient, status, linked_job_id FROM board_items WHERE archived_at IS NULL AND id IN (${placeholders})`
          )
          .all(...idList);
      }
    } else {
      const where = ["archived_at IS NULL"];
      const binds = [];
      if (status !== "all") {
        where.push("status = ?");
        binds.push(String(status));
      }
      if (cutoffIso) {
        where.push("updated_at <= ?");
        binds.push(cutoffIso);
      }
      candidates = db
        .prepare(`SELECT id, revision, recipient, status, linked_job_id FROM board_items WHERE ${where.join(" AND ")}`)
        .all(...binds);
    }

    const archivedIds = candidates.map((c) => c.id);
    if (archivedIds.length > 0) {
      const placeholders = archivedIds.map(() => "?").join(",");
      // P1-N08: Bump revision on archive so include_archived detail caches invalidate reliably
      db.prepare(
        `UPDATE board_items SET archived_at = ?, revision = revision + 1, updated_at = ? WHERE id IN (${placeholders})`
      ).run(now, now, ...archivedIds);
      const actor = process.env.BRIDGE_CALLER || "unknown";
      for (const c of candidates) {
        appendBoardEventTx(db, {
          itemId: c.id,
          itemRevision: Number(c.revision || 1) + 1,
          eventKind: "archived",
          actor,
          recipient: c.recipient,
          itemStatus: c.status,
          linkedJobId: c.linked_job_id,
          createdAt: now,
        });
      }
    }

    const rem = db
      .prepare(`SELECT COUNT(*) AS cnt FROM board_items WHERE archived_at IS NULL`)
      .get();

    return {
      archivedCount: archivedIds.length,
      archivedIds,
      remainingCount: Number(rem?.cnt || 0),
      storage: "sqlite-wal",
    };
  });
}
