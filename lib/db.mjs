import fs from "node:fs";
import path from "node:path";
import { AsyncLocalStorage } from "node:async_hooks";
import { DatabaseSync } from "node:sqlite";
import { getDbPath, normalizeWorkspaceKey, runInReadOnlyFsContext } from "./paths.mjs";

const dbCache = new Map();
const readOnlyDbCache = new Map();
const readOnlyDbContext = new AsyncLocalStorage();
export const CURRENT_SCHEMA_VERSION = 16;

export function isReadOnlyDbMode() {
  return readOnlyDbContext.getStore() === true;
}

export function runWithReadOnlyDb(fn) {
  return runInReadOnlyFsContext(() => readOnlyDbContext.run(true, fn));
}

function inferAdapterIdFromTarget(target) {
  const t = String(target || "");
  if (t === "codex_run" || t === "codex_review") return "codex";
  if (t === "dsh_run") return "dsh";
  if (t === "agy_run") return "antigravity";
  if (t === "claude_run") return "claude-code";
  if (t === "llm_run") return "openai-compatible";
  return t || "unknown";
}

function backfillActiveSessionKeys(db) {
  const activeRows = db
    .prepare(`
      SELECT job_id, target, session_key, progress_json, params_summary_json
      FROM jobs
      WHERE status IN ('queued', 'running', 'cancelling', 'cancel_failed')
    `)
    .all();

  const seen = new Map();
  const toUpdate = [];
  for (const r of activeRows) {
    let key = r.session_key ? String(r.session_key).trim() : "";
    if (!key) {
      let prog = {};
      let params = {};
      try {
        prog = JSON.parse(r.progress_json || "{}");
      } catch {}
      try {
        params = JSON.parse(r.params_summary_json || "{}");
      } catch {}
      const rawSid = prog.sessionId || params.session_id || "";
      const cleanSid = typeof rawSid === "string" ? rawSid.trim() : "";
      if (cleanSid) {
        const adapterId =
          typeof params.adapterId === "string" && params.adapterId.trim()
            ? params.adapterId.trim()
            : inferAdapterIdFromTarget(r.target);
        key = `${adapterId}:${cleanSid}`;
        toUpdate.push({ jobId: r.job_id, key });
      }
    }
    if (key) {
      if (seen.has(key)) {
        throw new Error(
          `MIGRATION_CONFLICT: Cannot enforce unique active session index (schema v6) due to conflicting active jobs on session "${key}": ${seen.get(key)}, ${r.job_id}. Cancel or finish duplicates before upgrading.`
        );
      }
      seen.set(key, r.job_id);
    }
  }

  if (toUpdate.length > 0) {
    const upd = db.prepare(`UPDATE jobs SET session_key = ? WHERE job_id = ?`);
    for (const item of toUpdate) {
      upd.run(item.key, item.jobId);
    }
  }
}

function hasColumn(db, table, column) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all();
  return cols.some((c) => c.name === column);
}

function preflightIdempotencyConflicts(db) {
  const conflicts = db
    .prepare(`
      SELECT caller, target, idempotency_key, GROUP_CONCAT(job_id) AS job_ids, COUNT(*) AS cnt
      FROM jobs
      WHERE idempotency_key IS NOT NULL
        AND status IN ('queued', 'running', 'cancelling', 'cancel_failed', 'succeeded')
      GROUP BY caller, target, idempotency_key
      HAVING COUNT(*) > 1
    `)
    .all();
  if (conflicts.length > 0) {
    const summary = conflicts
      .map((c) => `(${c.caller}/${c.target}/${c.idempotency_key}: ${c.job_ids})`)
      .join(", ");
    throw new Error(
      `MIGRATION_CONFLICT: Cannot create unique idempotency index (schema v3) due to conflicting active/succeeded jobs: ${summary}. Resolve or archive duplicates before upgrading.`
    );
  }
}

function migrateV11(db) {
  for (const [name, type] of Object.entries({
    kind: "TEXT NOT NULL DEFAULT 'task'", sources_json: "TEXT", baseline_json: "TEXT",
  })) {
    if (!hasColumn(db, "worktrees", name)) db.exec(`ALTER TABLE worktrees ADD COLUMN ${name} ${type}`);
  }
  db.exec(`CREATE TABLE IF NOT EXISTS repo_delivery_locks (
    repo_root_key TEXT PRIMARY KEY, operation_token TEXT NOT NULL, owner_pid INTEGER NOT NULL, owner_identity TEXT, started_at TEXT NOT NULL
  )`);
  // Also support databases opened by an earlier v11 worktree build.
  if (!hasColumn(db, "repo_delivery_locks", "owner_identity")) {
    db.exec("ALTER TABLE repo_delivery_locks ADD COLUMN owner_identity TEXT");
  }
}

function migrateV12(db) {
  migrateV11(db);
  db.exec(`
    CREATE TABLE IF NOT EXISTS worktree_approvals (
      token_hash TEXT PRIMARY KEY,
      worktree_path TEXT NOT NULL,
      source_head TEXT NOT NULL,
      source_patch_digest TEXT NOT NULL,
      source_untracked_digest TEXT NOT NULL,
      target_head TEXT NOT NULL,
      strategy TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      consumed_at INTEGER
    );
  `);
}

function migrateV13(db) {
  migrateV12(db);
  db.exec(`
    CREATE TABLE IF NOT EXISTS board_events (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      item_id TEXT NOT NULL,
      item_revision INTEGER NOT NULL,
      event_kind TEXT NOT NULL,
      actor TEXT,
      recipient TEXT,
      item_status TEXT,
      linked_job_id TEXT,
      comment_index INTEGER,
      created_at TEXT NOT NULL,
      historical INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_board_events_item
      ON board_events(item_id, seq);
    CREATE INDEX IF NOT EXISTS idx_board_events_created
      ON board_events(created_at, seq);

    CREATE TABLE IF NOT EXISTS app_idempotency (
      caller TEXT NOT NULL DEFAULT 'unknown',
      scope TEXT NOT NULL,
      request_key TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      response_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      expires_at INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (caller, scope, request_key)
    );
  `);

  // Backfill pre-v13 board_items as honest historical baseline snapshots (historical=1)
  const missingItems = db
    .prepare(`
      SELECT b.id, b.revision, b.sender, b.recipient, b.status, b.linked_job_id, b.created_at, b.updated_at
      FROM board_items b
      WHERE NOT EXISTS (SELECT 1 FROM board_events e WHERE e.item_id = b.id)
      ORDER BY COALESCE(b.updated_at, b.created_at) ASC, b.id ASC
    `)
    .all();
  if (missingItems.length > 0) {
    const ins = db.prepare(`
      INSERT INTO board_events
        (item_id, item_revision, event_kind, actor, recipient, item_status, linked_job_id, comment_index, created_at, historical)
      VALUES (?, ?, 'snapshot', ?, ?, ?, ?, NULL, ?, 1)
    `);
    for (const item of missingItems) {
      ins.run(
        item.id,
        Number(item.revision || 1),
        item.sender || null,
        item.recipient || null,
        item.status || null,
        item.linked_job_id || null,
        item.updated_at || item.created_at || new Date().toISOString()
      );
    }
  }
}

function migrateV14(db) {
  migrateV13(db);

  // P1-N04: Bind target branch symbolic ref + detached state into CLI worktree approvals
  if (!hasColumn(db, "worktree_approvals", "target_ref")) {
    db.exec(`ALTER TABLE worktree_approvals ADD COLUMN target_ref TEXT`);
  }
  if (!hasColumn(db, "worktree_approvals", "target_detached")) {
    db.exec(`ALTER TABLE worktree_approvals ADD COLUMN target_detached INTEGER`);
  }

  // P1-N11: Track exact latest bound job on each worktree (avoids forked-lineage attempt mismatch)
  if (!hasColumn(db, "worktrees", "current_job_id")) {
    db.exec(`ALTER TABLE worktrees ADD COLUMN current_job_id TEXT`);
  }
  const missingCurrent = db
    .prepare(`SELECT path, owner_job_id FROM worktrees WHERE current_job_id IS NULL`)
    .all();
  if (missingCurrent.length > 0) {
    const findLatest = db.prepare(`
      SELECT job_id FROM jobs
      WHERE worktree_id = ? OR job_id = ?
      ORDER BY created_at DESC, rowid DESC
      LIMIT 1
    `);
    const updCurrent = db.prepare(`UPDATE worktrees SET current_job_id = ? WHERE path = ?`);
    for (const wt of missingCurrent) {
      const latest = findLatest.get(wt.path, wt.owner_job_id || "");
      const resolved = latest?.job_id || wt.owner_job_id || null;
      if (resolved) updCurrent.run(resolved, wt.path);
    }
  }

  // P2-N02 / P1-R07: Scope app_idempotency by caller and add TTL expiration + index,
  // faithfully recovering original caller from saved response_json / board_items.sender!
  const hasCaller = hasColumn(db, "app_idempotency", "caller");
  const hasExpiresAt = hasColumn(db, "app_idempotency", "expires_at");
  if (!hasCaller || !hasExpiresAt) {
    const TTL_MS = 24 * 60 * 60 * 1000;
    const nowMs = Date.now();
    db.exec(`
      CREATE TABLE app_idempotency_v14 (
        caller TEXT NOT NULL DEFAULT 'unknown',
        scope TEXT NOT NULL,
        request_key TEXT NOT NULL,
        fingerprint TEXT NOT NULL,
        response_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        expires_at INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (caller, scope, request_key)
      );
    `);
    const oldRows = db.prepare(`SELECT * FROM app_idempotency`).all();
    const lookupSender = db.prepare(`SELECT sender FROM board_items WHERE id = ?`);
    const ins = db.prepare(`
      INSERT OR IGNORE INTO app_idempotency_v14
        (caller, scope, request_key, fingerprint, response_json, created_at, expires_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    for (const r of oldRows) {
      let resolvedCaller = typeof r.caller === "string" && r.caller.trim() ? r.caller.trim() : "";
      if (!resolvedCaller) {
        try {
          const parsed = JSON.parse(r.response_json || "{}");
          const itemId = parsed?.item?.id;
          const fromField = typeof parsed?.item?.from === "string" ? parsed.item.from.trim() : "";
          const dbSender = itemId ? lookupSender.get(String(itemId))?.sender : null;
          resolvedCaller = (typeof dbSender === "string" && dbSender.trim()) || fromField || "unknown";
        } catch {
          resolvedCaller = "unknown";
        }
      }
      const createdMs = Date.parse(r.created_at || "");
      const exp = r.expires_at
        ? Number(r.expires_at)
        : (Number.isFinite(createdMs) ? createdMs : nowMs) + TTL_MS;
      ins.run(
        resolvedCaller,
        String(r.scope),
        String(r.request_key),
        String(r.fingerprint),
        String(r.response_json),
        String(r.created_at || new Date(nowMs).toISOString()),
        exp
      );
    }
    db.exec(`
      DROP TABLE app_idempotency;
      ALTER TABLE app_idempotency_v14 RENAME TO app_idempotency;
    `);
  }
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_app_idempotency_expires
      ON app_idempotency(expires_at);
  `);
}

function migrateV15(db) {
  migrateV14(db);

  // v1.14 P0-12: Unified project attribution on jobs (`workspace_key`, `repo_root_key`)
  if (!hasColumn(db, "jobs", "workspace_key")) {
    db.exec(`ALTER TABLE jobs ADD COLUMN workspace_key TEXT NOT NULL DEFAULT ''`);
  }
  if (!hasColumn(db, "jobs", "repo_root_key")) {
    db.exec(`ALTER TABLE jobs ADD COLUMN repo_root_key TEXT NOT NULL DEFAULT ''`);
  }
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_jobs_workspace
      ON jobs (workspace_key, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_jobs_repo_root
      ON jobs (repo_root_key, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_jobs_board_linked
      ON jobs (board_linked_item_id);
    CREATE INDEX IF NOT EXISTS idx_jobs_board_item
      ON jobs (board_item_id);
  `);

  // Best-effort zero-Git backfill for historical rows (P1-A12: safe against JSON null/primitives,
  // only accepts absolute paths and exact worktree/repo matches; never guesses nested repos!)
  const knownWorktrees = db
    .prepare(`SELECT path, repo_root, repo_root_key FROM worktrees`)
    .all();
  const wtRepoByPath = new Map();
  const exactRepoRoots = new Set();
  for (const w of knownWorktrees) {
    const rKey = w.repo_root_key || normalizeWorkspaceKey(w.repo_root);
    if (w.path && rKey) {
      wtRepoByPath.set(normalizeWorkspaceKey(w.path), rKey);
    }
    if (rKey) exactRepoRoots.add(rKey);
  }

  const toBackfill = db
    .prepare(`
      SELECT job_id, worktree_id, params_summary_json, meta_json, workspace_key, repo_root_key
      FROM jobs
      WHERE workspace_key = '' OR repo_root_key = ''
    `)
    .all();
  if (toBackfill.length > 0) {
    const upd = db.prepare(`UPDATE jobs SET workspace_key = ?, repo_root_key = ? WHERE job_id = ?`);
    for (const r of toBackfill) {
      let wsKey = r.workspace_key || "";
      let repoKey = r.repo_root_key || "";
      let params = {};
      let meta = {};
      try {
        const parsed = JSON.parse(r.params_summary_json || "{}");
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) params = parsed;
      } catch {}
      try {
        const parsed = JSON.parse(r.meta_json || "{}");
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) meta = parsed;
      } catch {}
      if (!wsKey && typeof params.cwd === "string" && params.cwd.trim() && path.isAbsolute(params.cwd.trim())) {
        wsKey = normalizeWorkspaceKey(params.cwd);
      }
      if (!repoKey) {
        const wtPath = r.worktree_id || params.worktree_path || meta?.worktree?.path || "";
        // P1-N01: Never normalize relative worktree paths against the current server cwd!
        if (typeof wtPath === "string" && wtPath.trim() && path.isAbsolute(wtPath.trim())) {
          const wtKey = normalizeWorkspaceKey(wtPath);
          if (wtRepoByPath.has(wtKey)) repoKey = wtRepoByPath.get(wtKey);
        }
      }
      if (!repoKey && wsKey) {
        if (wtRepoByPath.has(wsKey)) repoKey = wtRepoByPath.get(wsKey);
        else if (exactRepoRoots.has(wsKey)) repoKey = wsKey;
      }
      if (wsKey !== (r.workspace_key || "") || repoKey !== (r.repo_root_key || "")) {
        upd.run(wsKey, repoKey, r.job_id);
      }
    }
  }

  migrateV16(db);
}

function migrateV16(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS workflow_runs (
      run_id TEXT PRIMARY KEY, project_key TEXT NOT NULL, kind TEXT NOT NULL,
      plan_json TEXT NOT NULL, context_hash TEXT NOT NULL,
      status TEXT NOT NULL, reason TEXT, lease TEXT, expires_ms INTEGER NOT NULL DEFAULT 0,
      created_ms INTEGER NOT NULL, updated_ms INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_workflows_status ON workflow_runs(status, updated_ms);
    CREATE TABLE IF NOT EXISTS workflow_nodes (
      run_id TEXT NOT NULL REFERENCES workflow_runs(run_id),
      node_id TEXT NOT NULL, status TEXT NOT NULL, job_id TEXT UNIQUE,
      evidence_json TEXT, PRIMARY KEY(run_id, node_id)
    );
  `);
  db.exec(`PRAGMA user_version = ${CURRENT_SCHEMA_VERSION};`);
}

function initSchema(db) {
  db.exec(`
    PRAGMA busy_timeout = 5000;
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS board_items (
      id TEXT PRIMARY KEY,
      revision INTEGER NOT NULL DEFAULT 1,
      title TEXT NOT NULL,
      kind TEXT NOT NULL,
      status TEXT NOT NULL,
      sender TEXT NOT NULL,
      recipient TEXT NOT NULL,
      workspace TEXT NOT NULL DEFAULT '',
      workspace_key TEXT NOT NULL DEFAULT '',
      tags_json TEXT NOT NULL DEFAULT '[]',
      content TEXT NOT NULL,
      comments_json TEXT NOT NULL DEFAULT '[]',
      linked_job_id TEXT,
      worktree_path TEXT,
      claimed_by TEXT,
      claimed_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      archived_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_board_active_updated
      ON board_items (archived_at, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_board_recipient
      ON board_items (archived_at, recipient, status);

    CREATE TABLE IF NOT EXISTS jobs (
      job_id TEXT PRIMARY KEY,
      revision INTEGER NOT NULL DEFAULT 1,
      cancel_epoch INTEGER NOT NULL DEFAULT 0,
      target TEXT NOT NULL,
      status TEXT NOT NULL,
      caller TEXT NOT NULL,
      depth INTEGER NOT NULL,
      idempotency_key TEXT,
      request_fingerprint TEXT,
      params_summary_json TEXT NOT NULL DEFAULT '{}',
      config_revision TEXT,
      notify_board INTEGER NOT NULL DEFAULT 0,
      notify_to TEXT NOT NULL DEFAULT 'antigravity',
      notify_status TEXT NOT NULL DEFAULT 'none',
      board_item_id TEXT,
      worker_pid INTEGER,
      worker_identity TEXT,
      child_pid INTEGER,
      child_identity TEXT,
      result_file TEXT,
      result_state TEXT NOT NULL DEFAULT 'none',
      result_digest TEXT,
      result_size_bytes INTEGER NOT NULL DEFAULT 0,
      total_chars INTEGER NOT NULL DEFAULT 0,
      meta_json TEXT NOT NULL DEFAULT '{}',
      progress_json TEXT NOT NULL DEFAULT '{}',
      event_count INTEGER NOT NULL DEFAULT 0,
      last_event_at TEXT,
      events_file TEXT,
      origin TEXT NOT NULL DEFAULT 'async',
      session_key TEXT,
      artifacts_expired_at TEXT,
      terminal_event_json TEXT,
      terminal_event_persisted INTEGER NOT NULL DEFAULT 0,
      terminal_event_claim_token TEXT,
      worktree_id TEXT,
      root_job_id TEXT,
      parent_job_id TEXT,
      resume_of TEXT,
      attempt INTEGER NOT NULL DEFAULT 1,
      board_linked_item_id TEXT,
      board_on_success TEXT,
      board_on_failure TEXT,
      last_heartbeat_at TEXT,
      error TEXT,
      created_at TEXT NOT NULL,
      started_at TEXT,
      finished_at TEXT,
      updated_at TEXT NOT NULL,
      duration_ms INTEGER,
      workspace_key TEXT NOT NULL DEFAULT '',
      repo_root_key TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS idx_jobs_created
      ON jobs (created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_jobs_status
      ON jobs (status, created_at DESC);

    CREATE TABLE IF NOT EXISTS session_locks (
      session_id TEXT PRIMARY KEY,
      owner_token TEXT NOT NULL,
      owner_pid INTEGER NOT NULL,
      generation INTEGER NOT NULL DEFAULT 1,
      acquired_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS session_generations (
      session_id TEXT PRIMARY KEY,
      generation INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS worktrees (
      path TEXT PRIMARY KEY,
      branch TEXT NOT NULL,
      repo_root TEXT NOT NULL,
      repo_root_key TEXT NOT NULL DEFAULT '',
      base_commit TEXT NOT NULL,
      owner_job_id TEXT,
      current_job_id TEXT,
      owner_caller TEXT NOT NULL,
      status TEXT NOT NULL,
      revision INTEGER NOT NULL DEFAULT 1,
      operation TEXT,
      operation_token TEXT,
      operation_started_at TEXT,
      applied_source_head TEXT,
      applied_patch_digest TEXT,
      applied_untracked_digest TEXT,
      applied_target_head TEXT,
      applied_strategy TEXT,
      applied_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_worktrees_status
      ON worktrees (status, created_at DESC);
  `);

  const versionRow = db.prepare(`PRAGMA user_version`).get();
  const currentVersion = Number(versionRow?.user_version || 0);
  if (currentVersion > CURRENT_SCHEMA_VERSION) {
    throw new Error(
      `SCHEMA_VERSION_UNSUPPORTED: Database schema version (${currentVersion}) is newer than supported version (${CURRENT_SCHEMA_VERSION}). Upgrade Agent Bridge before opening this database.`
    );
  }

  if (currentVersion < CURRENT_SCHEMA_VERSION || !hasColumn(db, "repo_delivery_locks", "owner_identity")) {
    db.exec("BEGIN IMMEDIATE");
    try {
      if (currentVersion >= 10) {
        migrateV15(db);
        db.exec("COMMIT");
        return;
      }
      // Migration v2: board_items.workspace_key + session_locks.generation
      if (!hasColumn(db, "board_items", "workspace_key")) {
        db.exec(`ALTER TABLE board_items ADD COLUMN workspace_key TEXT NOT NULL DEFAULT ''`);
      }
      const rows = db
        .prepare(`SELECT id, workspace FROM board_items WHERE workspace != '' AND workspace_key = ''`)
        .all();
      if (rows.length > 0) {
        const upd = db.prepare(`UPDATE board_items SET workspace_key = ? WHERE id = ?`);
        for (const r of rows) {
          upd.run(normalizeWorkspaceKey(r.workspace), r.id);
        }
      }
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_board_workspace
          ON board_items (archived_at, workspace_key, updated_at DESC);
      `);
      if (!hasColumn(db, "session_locks", "generation")) {
        db.exec(`ALTER TABLE session_locks ADD COLUMN generation INTEGER NOT NULL DEFAULT 1`);
      }

      // Migration v3 (REL-02 / REL-04 / REL-05 / REL-07):
      // - cancel_epoch, config_revision, result_state, result_digest, result_size_bytes
      // - session_generations persistent monotonic counter (backfill from session_locks)
      // - preflight conflict check before rebuilding idx_jobs_idem_active with cancel_failed
      if (!hasColumn(db, "jobs", "cancel_epoch")) {
        db.exec(`ALTER TABLE jobs ADD COLUMN cancel_epoch INTEGER NOT NULL DEFAULT 0`);
      }
      if (!hasColumn(db, "jobs", "config_revision")) {
        db.exec(`ALTER TABLE jobs ADD COLUMN config_revision TEXT`);
      }
      if (!hasColumn(db, "jobs", "result_state")) {
        db.exec(`ALTER TABLE jobs ADD COLUMN result_state TEXT NOT NULL DEFAULT 'none'`);
        // Backfill already-finished legacy jobs so existing job_result reads stay valid
        db.exec(`
          UPDATE jobs SET result_state = 'committed'
          WHERE status IN ('succeeded', 'failed', 'timed_out', 'cancelled') AND total_chars > 0
        `);
      }
      if (!hasColumn(db, "jobs", "result_digest")) {
        db.exec(`ALTER TABLE jobs ADD COLUMN result_digest TEXT`);
      }
      if (!hasColumn(db, "jobs", "result_size_bytes")) {
        db.exec(`ALTER TABLE jobs ADD COLUMN result_size_bytes INTEGER NOT NULL DEFAULT 0`);
      }

      db.exec(`
        INSERT OR IGNORE INTO session_generations (session_id, generation)
        SELECT session_id, generation FROM session_locks;
      `);

      preflightIdempotencyConflicts(db);
      db.exec(`DROP INDEX IF EXISTS idx_jobs_idem_active;`);
      db.exec(`
        CREATE UNIQUE INDEX IF NOT EXISTS idx_jobs_idem_active
          ON jobs (caller, target, idempotency_key)
          WHERE idempotency_key IS NOT NULL
            AND status IN ('queued', 'running', 'cancelling', 'cancel_failed', 'succeeded');
      `);

      // Migration v4 (v1.7 observability & unified Wait-then-Promote execution):
      // - progress_json, event_count, last_event_at, events_file, origin
      if (!hasColumn(db, "jobs", "progress_json")) {
        db.exec(`ALTER TABLE jobs ADD COLUMN progress_json TEXT NOT NULL DEFAULT '{}'`);
      }
      if (!hasColumn(db, "jobs", "event_count")) {
        db.exec(`ALTER TABLE jobs ADD COLUMN event_count INTEGER NOT NULL DEFAULT 0`);
      }
      if (!hasColumn(db, "jobs", "last_event_at")) {
        db.exec(`ALTER TABLE jobs ADD COLUMN last_event_at TEXT`);
      }
      if (!hasColumn(db, "jobs", "events_file")) {
        db.exec(`ALTER TABLE jobs ADD COLUMN events_file TEXT`);
      }
      if (!hasColumn(db, "jobs", "origin")) {
        db.exec(`ALTER TABLE jobs ADD COLUMN origin TEXT NOT NULL DEFAULT 'async'`);
      }

      // Migration v5 & v6 (v1.7.2 Invariants I9 & I11):
      // - session_key + backfill active jobs + preflight conflict check + idx_jobs_active_session
      // - artifacts_expired_at for SQLite-driven retryable GC
      if (!hasColumn(db, "jobs", "session_key")) {
        db.exec(`ALTER TABLE jobs ADD COLUMN session_key TEXT`);
      }
      if (!hasColumn(db, "jobs", "artifacts_expired_at")) {
        db.exec(`ALTER TABLE jobs ADD COLUMN artifacts_expired_at TEXT`);
      }
      backfillActiveSessionKeys(db);
      db.exec(`
        CREATE UNIQUE INDEX IF NOT EXISTS idx_jobs_active_session
          ON jobs (session_key)
          WHERE session_key IS NOT NULL
            AND status IN ('queued', 'running', 'cancelling', 'cancel_failed');
      `);

      // Migration v7 (v1.7.3 P0-07 / I12): Transactional terminal event outbox
      if (!hasColumn(db, "jobs", "terminal_event_json")) {
        db.exec(`ALTER TABLE jobs ADD COLUMN terminal_event_json TEXT`);
      }
      if (!hasColumn(db, "jobs", "terminal_event_persisted")) {
        db.exec(`ALTER TABLE jobs ADD COLUMN terminal_event_persisted INTEGER NOT NULL DEFAULT 0`);
      }

      // Migration v8 (v1.8 Core Closed-Loop: job lineage, heartbeat, Board-Job linkage & claiming)
      if (!hasColumn(db, "jobs", "root_job_id")) {
        db.exec(`ALTER TABLE jobs ADD COLUMN root_job_id TEXT`);
      }
      if (!hasColumn(db, "jobs", "parent_job_id")) {
        db.exec(`ALTER TABLE jobs ADD COLUMN parent_job_id TEXT`);
      }
      if (!hasColumn(db, "jobs", "resume_of")) {
        db.exec(`ALTER TABLE jobs ADD COLUMN resume_of TEXT`);
      }
      if (!hasColumn(db, "jobs", "attempt")) {
        db.exec(`ALTER TABLE jobs ADD COLUMN attempt INTEGER NOT NULL DEFAULT 1`);
      }
      if (!hasColumn(db, "jobs", "board_linked_item_id")) {
        db.exec(`ALTER TABLE jobs ADD COLUMN board_linked_item_id TEXT`);
      }
      if (!hasColumn(db, "jobs", "board_on_success")) {
        db.exec(`ALTER TABLE jobs ADD COLUMN board_on_success TEXT`);
      }
      if (!hasColumn(db, "jobs", "board_on_failure")) {
        db.exec(`ALTER TABLE jobs ADD COLUMN board_on_failure TEXT`);
      }
      if (!hasColumn(db, "jobs", "last_heartbeat_at")) {
        db.exec(`ALTER TABLE jobs ADD COLUMN last_heartbeat_at TEXT`);
      }
      if (!hasColumn(db, "board_items", "linked_job_id")) {
        db.exec(`ALTER TABLE board_items ADD COLUMN linked_job_id TEXT`);
      }
      if (!hasColumn(db, "board_items", "worktree_path")) {
        db.exec(`ALTER TABLE board_items ADD COLUMN worktree_path TEXT`);
      }
      if (!hasColumn(db, "board_items", "claimed_by")) {
        db.exec(`ALTER TABLE board_items ADD COLUMN claimed_by TEXT`);
      }
      if (!hasColumn(db, "board_items", "claimed_at")) {
        db.exec(`ALTER TABLE board_items ADD COLUMN claimed_at TEXT`);
      }
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_jobs_root
          ON jobs (root_job_id, created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_jobs_parent
          ON jobs (parent_job_id);
      `);

      // Migration v9 (v1.8.0 Release Gate hardening: Worktree locking/snapshots, repo_root_key, Outbox claim token, jobs.worktree_id)
      if (!hasColumn(db, "jobs", "terminal_event_claim_token")) {
        db.exec(`ALTER TABLE jobs ADD COLUMN terminal_event_claim_token TEXT`);
      }
      if (!hasColumn(db, "jobs", "worktree_id")) {
        db.exec(`ALTER TABLE jobs ADD COLUMN worktree_id TEXT`);
      }
      if (!hasColumn(db, "worktrees", "repo_root_key")) {
        db.exec(`ALTER TABLE worktrees ADD COLUMN repo_root_key TEXT NOT NULL DEFAULT ''`);
      }
      const wtRowsForKey = db
        .prepare(`SELECT path, repo_root FROM worktrees WHERE repo_root != '' AND repo_root_key = ''`)
        .all();
      if (wtRowsForKey.length > 0) {
        const updWtKey = db.prepare(`UPDATE worktrees SET repo_root_key = ? WHERE path = ?`);
        for (const wr of wtRowsForKey) {
          updWtKey.run(normalizeWorkspaceKey(wr.repo_root), wr.path);
        }
      }
      if (!hasColumn(db, "worktrees", "revision")) {
        db.exec(`ALTER TABLE worktrees ADD COLUMN revision INTEGER NOT NULL DEFAULT 1`);
      }
      if (!hasColumn(db, "worktrees", "operation")) {
        db.exec(`ALTER TABLE worktrees ADD COLUMN operation TEXT`);
      }
      if (!hasColumn(db, "worktrees", "operation_token")) {
        db.exec(`ALTER TABLE worktrees ADD COLUMN operation_token TEXT`);
      }
      if (!hasColumn(db, "worktrees", "operation_started_at")) {
        db.exec(`ALTER TABLE worktrees ADD COLUMN operation_started_at TEXT`);
      }
      if (!hasColumn(db, "worktrees", "applied_source_head")) {
        db.exec(`ALTER TABLE worktrees ADD COLUMN applied_source_head TEXT`);
      }
      if (!hasColumn(db, "worktrees", "applied_patch_digest")) {
        db.exec(`ALTER TABLE worktrees ADD COLUMN applied_patch_digest TEXT`);
      }
      if (!hasColumn(db, "worktrees", "applied_untracked_digest")) {
        db.exec(`ALTER TABLE worktrees ADD COLUMN applied_untracked_digest TEXT`);
      }
      if (!hasColumn(db, "worktrees", "applied_target_head")) {
        db.exec(`ALTER TABLE worktrees ADD COLUMN applied_target_head TEXT`);
      }
      if (!hasColumn(db, "worktrees", "applied_strategy")) {
        db.exec(`ALTER TABLE worktrees ADD COLUMN applied_strategy TEXT`);
      }
      if (!hasColumn(db, "worktrees", "applied_at")) {
        db.exec(`ALTER TABLE worktrees ADD COLUMN applied_at TEXT`);
      }
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_worktrees_repo
          ON worktrees (repo_root_key, updated_at DESC);
        CREATE INDEX IF NOT EXISTS idx_jobs_worktree_id
          ON jobs (worktree_id, status);
      `);

      // v10: existing jobs remain ungrouped. No changes to v9 fingerprints or artifacts.
      // Older releases backfilled active sessions only. Restore terminal keys
      // too, so a direct session_id cannot start a new lineage after upgrade.
      const historical = db.prepare(`
        SELECT job_id, target, meta_json, progress_json, params_summary_json
        FROM jobs WHERE session_key IS NULL
          AND status IN ('succeeded','failed','cancelled','timed_out','interrupted')
      `);
      const bindSession = db.prepare("UPDATE jobs SET session_key = ? WHERE job_id = ?");
      for (const job of historical.iterate()) {
        const parse = (json) => {
          try { return JSON.parse(json || "{}"); } catch { return {}; }
        };
        const params = parse(job.params_summary_json);
        const sid = parse(job.meta_json)?.sessionId || parse(job.progress_json)?.sessionId || params?.session_id;
        if (typeof sid !== "string" || !sid.trim()) continue;
        const adapter = params?.adapterId || inferAdapterIdFromTarget(job.target);
        bindSession.run(`${adapter}:${sid.trim()}`, job.job_id);
      }
      for (const [name, type] of Object.entries({
        group_id: "TEXT",
        resume_limit: "INTEGER",
        reserved_ms: "INTEGER",
        deadline_ms: "INTEGER",
      })) {
        if (!hasColumn(db, "jobs", name)) db.exec(`ALTER TABLE jobs ADD COLUMN ${name} ${type}`);
      }
      db.exec(`
        CREATE TABLE IF NOT EXISTS job_groups (
          group_id TEXT PRIMARY KEY,
          created_at TEXT NOT NULL,
          creator TEXT NOT NULL,
          first_started_ms INTEGER,
          budget_json TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_jobs_group ON jobs(group_id, created_at);
        CREATE INDEX IF NOT EXISTS idx_jobs_session_history ON jobs(session_key, created_at DESC);
      `);
      migrateV15(db);
      db.exec("COMMIT");
    } catch (err) {
      try {
        db.exec("ROLLBACK");
      } catch {}
      throw err;
    }
  } else {
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_board_workspace
        ON board_items (archived_at, workspace_key, updated_at DESC);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_jobs_idem_active
        ON jobs (caller, target, idempotency_key)
        WHERE idempotency_key IS NOT NULL
          AND status IN ('queued', 'running', 'cancelling', 'cancel_failed', 'succeeded');
      CREATE UNIQUE INDEX IF NOT EXISTS idx_jobs_active_session
        ON jobs (session_key)
        WHERE session_key IS NOT NULL
          AND status IN ('queued', 'running', 'cancelling', 'cancel_failed');
      CREATE INDEX IF NOT EXISTS idx_jobs_root
        ON jobs (root_job_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_jobs_parent
        ON jobs (parent_job_id);
      CREATE INDEX IF NOT EXISTS idx_worktrees_repo
        ON worktrees (repo_root_key, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_jobs_worktree_id
        ON jobs (worktree_id, status);
      CREATE INDEX IF NOT EXISTS idx_jobs_workspace
        ON jobs (workspace_key, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_jobs_repo_root
        ON jobs (repo_root_key, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_jobs_board_linked
        ON jobs (board_linked_item_id);
      CREATE INDEX IF NOT EXISTS idx_jobs_board_item
        ON jobs (board_item_id);
    `);
  }
}

export function getReadOnlyDb() {
  return runInReadOnlyFsContext(() => {
    const dbPath = getDbPath();
    if (!fs.existsSync(dbPath)) {
      const err = new Error(
        `Bridge database not found at "${dbPath}" (observe-only mode will not create or migrate databases).`
      );
      err.errorCode = "DB_UNAVAILABLE";
      err.statusCode = 503;
      throw err;
    }
    let db = readOnlyDbCache.get(dbPath);
    if (!db) {
      db = new DatabaseSync(dbPath, { readOnly: true });
      try {
        const ver = Number(db.prepare(`PRAGMA user_version`).get()?.user_version || 0);
        if (ver < CURRENT_SCHEMA_VERSION) {
          db.close();
          const err = new Error(
            `Bridge database schema version (${ver}) is older than expected (${CURRENT_SCHEMA_VERSION}); observe-only mode will not migrate databases.`
          );
          err.errorCode = "DB_SCHEMA_OUTDATED";
          err.statusCode = 503;
          throw err;
        }
      } catch (err) {
        if (!err?.errorCode) {
          try {
            db.close();
          } catch {}
        }
        throw err;
      }
      readOnlyDbCache.set(dbPath, db);
    }
    return db;
  });
}

export function getDb() {
  if (isReadOnlyDbMode()) {
    return getReadOnlyDb();
  }
  const dbPath = getDbPath();
  let db = dbCache.get(dbPath);
  if (!db) {
    db = new DatabaseSync(dbPath);
    initSchema(db);
    // Optional extension of v16. Existing clients may continue reading their
    // original tables. Observe-only connections never create this index.
    db.exec(`
      CREATE TABLE IF NOT EXISTS workflow_acceptance (
        run_id TEXT PRIMARY KEY REFERENCES workflow_runs(run_id) ON DELETE CASCADE,
        parent_id TEXT UNIQUE, state TEXT NOT NULL DEFAULT 'pending', updated_ms INTEGER NOT NULL,
        writer TEXT, fingerprint TEXT, ref TEXT, manifest TEXT, patch BLOB, patch_hash TEXT,
        applied_ms INTEGER, rolled_back_ms INTEGER, rollback_key TEXT, expires_ms INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_acceptance_writer ON workflow_acceptance(writer);
      CREATE TABLE IF NOT EXISTS workflow_events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL REFERENCES workflow_runs(run_id) ON DELETE CASCADE,
        at_ms INTEGER NOT NULL, kind TEXT NOT NULL, node_id TEXT, job_id TEXT, target TEXT, detail TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_workflow_events_run ON workflow_events(run_id,seq);
      CREATE TABLE IF NOT EXISTS workflow_push (
        run_id TEXT PRIMARY KEY REFERENCES workflow_runs(run_id) ON DELETE CASCADE,
        state TEXT NOT NULL, attempts INTEGER DEFAULT 0, due_ms INTEGER NOT NULL, reason TEXT
      );
      CREATE TABLE IF NOT EXISTS workflow_receipts (
        run_id TEXT PRIMARY KEY REFERENCES workflow_runs(run_id) ON DELETE CASCADE,
        request_hash TEXT UNIQUE, fingerprint TEXT,
        completed_ms INTEGER, read_ms INTEGER, report_json TEXT
      );
      CREATE TABLE IF NOT EXISTS workflow_previews (
        run_id TEXT PRIMARY KEY REFERENCES workflow_acceptance(run_id) ON DELETE CASCADE,
        token_hash TEXT NOT NULL, expires_ms INTEGER NOT NULL, snapshot_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS workflow_continuations (
        request_hash TEXT PRIMARY KEY, fingerprint TEXT NOT NULL,
        run_id TEXT NOT NULL REFERENCES workflow_runs(run_id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_workflow_unread ON workflow_receipts(completed_ms DESC)
        WHERE read_ms IS NULL AND completed_ms IS NOT NULL;
    `);
    dbCache.set(dbPath, db);
  }
  return db;
}

/**
 * Non-mutating read-only DB inspection for `agent-bridge doctor` (AB16-018).
 */
export function inspectDbReadOnly() {
  return runInReadOnlyFsContext(() => {
    const dbPath = getDbPath();
    if (!fs.existsSync(dbPath)) {
      return {
        exists: false,
        dbPath,
        journalMode: null,
        schemaVersion: 0,
        expectedSchemaVersion: CURRENT_SCHEMA_VERSION,
      };
    }
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const mode = db.prepare(`PRAGMA journal_mode`).get();
      const ver = db.prepare(`PRAGMA user_version`).get();
      return {
        exists: true,
        dbPath,
        journalMode: String(mode?.journal_mode || "").toLowerCase(),
        schemaVersion: Number(ver?.user_version || 0),
        expectedSchemaVersion: CURRENT_SCHEMA_VERSION,
      };
    } finally {
      try {
        db.close();
      } catch {}
    }
  });
}

export function runInTransaction(fn) {
  if (isReadOnlyDbMode()) {
    const err = new Error("Database write transaction refused in observe-only read-only mode.");
    err.errorCode = "OBSERVE_ONLY_MODE";
    err.statusCode = 403;
    throw err;
  }
  const db = getDb();
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn(db);
    db.exec("COMMIT");
    return result;
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {}
    throw err;
  }
}

export function closeAllDbs() {
  for (const [k, db] of dbCache.entries()) {
    try {
      db.close();
    } catch {}
    dbCache.delete(k);
  }
  for (const [k, db] of readOnlyDbCache.entries()) {
    try {
      db.close();
    } catch {}
    readOnlyDbCache.delete(k);
  }
}
