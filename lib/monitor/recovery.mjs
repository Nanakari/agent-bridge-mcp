/**
 * Shared Project Attribution & Cross-Session Recovery Aggregator (v1.14 P0-12 / P0-13).
 *
 * Single source of truth shared by:
 * - Monitor Overview, Board, Graph & Delivery project filtering
 * - Public read-only `bridge_status({ workspace, include_recovery: true })`
 * - `/recover` Skill
 *
 * Design invariants:
 * - Zero LIKE wildcards: uses exact `substr()` prefix matching so `_` / `%` in folder names NEVER leak across projects (P0-A02).
 * - Known independent `repo_root_key` records match strictly by `repo_root_key = ?`; workspace prefix fallback ONLY applies when `repo_root_key = ''`.
 * - Authoritative SQL COUNT(*) totals computed BEFORE LIMIT; resumable chain check excludes active & newer succeeded descendants across the full chain via SQL NOT EXISTS (P1-A13).
 * - Zero Git calls, zero JSONL reads, zero full-table JSON deserialization (P2-A02).
 */

import path from "node:path";
import fs from "node:fs";
import { inboxRows } from "../workflow/results.mjs";
import { getDb } from "../db.mjs";
import { getBudgetPolicy } from "../../core/execution.mjs";
import { groupChargeSql, RESUME_ATTEMPTS_SQL } from "../job_budget.mjs";
import { normalizeWorkspaceKey, resolveProjectKeys } from "../paths.mjs";
import { projectJobRow } from "../jobs.mjs";
import { deriveLiveActivityView } from "./activity.mjs";
import { buildJobDiagnostic } from "./diagnostics.mjs";
import { parseStructuredHandoff } from "./handoff.mjs";

const ACTIVE_SQL = "'queued', 'running', 'cancelling', 'cancel_failed'";
const PATH_SEP = process.platform === "win32" ? "\\" : "/";

export function getMonitorBudgetLimits(cfg) {
  try {
    return getBudgetPolicy({}, cfg);
  } catch (err) {
    if (err.errorCode !== "CONFIG_CORRUPT") throw err;
    // Keep the monitor readable while invalid limits prevent admission.
    return null;
  }
}

function withTrailingSep(key) {
  return key.endsWith(PATH_SEP) ? key : key + PATH_SEP;
}

function projectDisplayLabel(projectPath, key) {
  const raw = projectPath || key || "";
  if (!raw) return "未知项目";
  const base = path.basename(raw.replace(/[\\/]+$/, ""));
  return base || raw;
}

/**
 * Exact, LIKE-free path prefix predicate (immune to `_`, `%`, backslash escaping, and Unicode surrogate length mismatch P2-N03).
 */
export function buildExactPathPrefixWhere(columnExpr, projectKey) {
  const cleanKey = typeof projectKey === "string" ? projectKey.trim() : "";
  if (!cleanKey) return { sql: "", binds: [] };
  const prefix = withTrailingSep(cleanKey);
  return {
    sql: `(${columnExpr} = ? OR substr(${columnExpr}, 1, length(?)) = ?)`,
    binds: [cleanKey, prefix, prefix],
  };
}

/**
 * Unified Job project filter predicate (P0-A02 / P2-N03):
 * - If a job has an authoritative `repo_root_key`, require exact equality (`repo_root_key = ?`).
 *   This guarantees an independent nested repo (`D:/a/sub`) is NEVER absorbed into parent `D:/a`.
 * - Only when `repo_root_key = ''` (attribution unknown) fall back to exact/prefix match on `workspace_key`.
 */
export function buildJobProjectWhere(projectKey, alias = "") {
  const cleanKey = typeof projectKey === "string" ? projectKey.trim() : "";
  if (!cleanKey) return { sql: "", binds: [] };
  const p = alias ? `${alias}.` : "";
  const prefix = withTrailingSep(cleanKey);
  return {
    sql: `(${p}repo_root_key = ? OR (${p}repo_root_key = '' AND (${p}workspace_key = ? OR substr(${p}workspace_key, 1, length(?)) = ?)))`,
    binds: [cleanKey, cleanKey, prefix, prefix],
  };
}

/**
 * JS mirror of `buildJobProjectWhere` for explicit `job_id` scope verification (P0-A02).
 */
export function jobMatchesProjectKey(row, projectKey) {
  const cleanKey = typeof projectKey === "string" ? projectKey.trim() : "";
  if (!cleanKey) return true;
  if (!row) return false;
  const repoKey = String(row.repo_root_key || "");
  if (repoKey) return repoKey === cleanKey;
  const wsKey = String(row.workspace_key || "");
  if (!wsKey) return false;
  const prefix = withTrailingSep(cleanKey);
  return wsKey === cleanKey || wsKey.startsWith(prefix);
}

/**
 * Unified Worktree project filter predicate (P0-A02 / P0-A03):
 * Worktrees carry authoritative `repo_root_key`, so match strictly by exact equality.
 */
export function buildWorktreeProjectWhere(projectKey, alias = "") {
  const cleanKey = typeof projectKey === "string" ? projectKey.trim() : "";
  if (!cleanKey) return { sql: "", binds: [] };
  const p = alias ? `${alias}.` : "";
  return {
    sql: `${p}repo_root_key = ?`,
    binds: [cleanKey],
  };
}

/**
 * Pre-queries strictly deeper known independent repo roots inside `projectKey` (P1-R04 / P2-R01 / P1-4-03),
 * along with each nested repo's earliest discovery timestamp (`firstAt`).
 */
export function getNestedChildReposWithFirstAt(projectKey, db = getDb()) {
  const cleanKey = typeof projectKey === "string" ? projectKey.trim() : "";
  if (!cleanKey) return [];
  const prefix = withTrailingSep(cleanKey);
  const rows = db
    .prepare(`
      SELECT rk, MIN(first_at) AS firstAt FROM (
        SELECT repo_root_key AS rk, MIN(created_at) AS first_at FROM jobs
        WHERE repo_root_key != '' AND repo_root_key != ? AND substr(repo_root_key, 1, length(?)) = ?
        GROUP BY repo_root_key
        UNION ALL
        SELECT repo_root_key AS rk, MIN(created_at) AS first_at FROM worktrees
        WHERE repo_root_key != '' AND repo_root_key != ? AND substr(repo_root_key, 1, length(?)) = ?
        GROUP BY repo_root_key
      )
      GROUP BY rk
    `)
    .all(cleanKey, prefix, prefix, cleanKey, prefix, prefix);
  return rows
    .filter((r) => r.rk)
    .map((r) => ({ key: String(r.rk), firstAt: String(r.firstAt || "") }));
}

export function getNestedChildRepos(projectKey, db = getDb()) {
  return getNestedChildReposWithFirstAt(projectKey, db).map((r) => r.key);
}

/**
 * Unified Board Item project filter predicate (P0-A02 / P0-A03 / P0-N02 / P2-N03 / P2-R01 / P1-4-04):
 * Uses a SINGLE constant-depth `json_each(?)` subquery when nested repos exist, so even 1,000+ nested repos
 * NEVER hit SQLite's expression tree depth limit (1000), while adding ZERO overhead when nestedRepos is empty!
 */
export function buildBoardProjectWhere(projectKey, alias = "", db = getDb()) {
  const cleanKey = typeof projectKey === "string" ? projectKey.trim() : "";
  if (!cleanKey) return { sql: "", binds: [] };
  const p = alias ? `${alias}.` : "";
  const prefix = withTrailingSep(cleanKey);
  const jobPred = buildJobProjectWhere(cleanKey, "pj");
  const nestedRepos = getNestedChildRepos(cleanKey, db);
  const nestedExcludeSql =
    nestedRepos.length > 0
      ? `AND NOT EXISTS (
          SELECT 1 FROM json_each(?) AS nr
          WHERE ${p}workspace_key = nr.value
             OR substr(${p}workspace_key, 1, length(nr.value) + 1) = nr.value || ?
        )`
      : "";
  const nestedBinds = nestedRepos.length > 0 ? [JSON.stringify(nestedRepos), PATH_SEP] : [];
  return {
    sql: `(
      (
        (${p}workspace_key = ? OR substr(${p}workspace_key, 1, length(?)) = ?)
        AND NOT EXISTS (
          SELECT 1 FROM jobs lj
          WHERE (lj.job_id = ${p}linked_job_id OR lj.board_linked_item_id = ${p}id OR lj.board_item_id = ${p}id)
            AND lj.repo_root_key != ''
            AND lj.repo_root_key != ?
        )
        ${nestedExcludeSql}
      )
      OR EXISTS (
        SELECT 1 FROM jobs pj
        WHERE (pj.job_id = ${p}linked_job_id OR pj.board_linked_item_id = ${p}id OR pj.board_item_id = ${p}id)
          AND ${jobPred.sql}
      )
    )`,
    binds: [cleanKey, prefix, prefix, cleanKey, ...nestedBinds, ...jobPred.binds],
  };
}

// Rolled-back workflow patches keep their physical worktree for inspection.
// Do not advertise that retained copy as another pending delivery. Older
// read-only monitors may be looking at databases without acceptance records.
export function deliveryStatusSql(db) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='workflow_acceptance'").get()) return "w.status";
  return `CASE WHEN w.status IN ('preserved','reviewing') AND EXISTS (
    SELECT 1 FROM workflow_acceptance a WHERE a.writer=w.current_job_id AND a.state='rolled_back'
  ) THEN 'rolled_back' ELSE w.status END`;
}

/**
 * Lists distinct known projects using SQL GROUP BY aggregation (P2-A02: zero per-row JSON parsing!).
 */
export function listKnownProjects(db = getDb()) {
  const byKey = new Map();
  const ensure = (key, displayPath, kind) => {
    if (!key) return null;
    let rec = byKey.get(key);
    if (!rec) {
      rec = {
        key,
        kind,
        path: displayPath || key,
        label: projectDisplayLabel(displayPath, key),
        activeJobs: 0,
        totalJobs: 0,
        pendingDeliveries: 0,
        blockedItems: 0,
        latestAt: "",
      };
      byKey.set(key, rec);
    } else {
      if (kind === "repo" && rec.kind !== "repo") rec.kind = "repo";
      if (displayPath && (!rec.path || rec.path === rec.key)) {
        rec.path = displayPath;
        rec.label = projectDisplayLabel(displayPath, key);
      }
    }
    return rec;
  };

  // 1. Worktrees (SQL GROUP BY repo_root_key)
  const wtAgg = db
    .prepare(`
      SELECT
        repo_root_key AS pkey,
        MAX(repo_root) AS displayPath,
        SUM(CASE WHEN ${deliveryStatusSql(db)} IN ('preserved', 'reviewing') THEN 1 ELSE 0 END) AS pendingDeliveries,
        MAX(updated_at) AS latestAt
      FROM worktrees w
      WHERE repo_root_key != ''
      GROUP BY repo_root_key
    `)
    .all();
  for (const w of wtAgg) {
    const rec = ensure(w.pkey, w.displayPath, "repo");
    if (!rec) continue;
    rec.pendingDeliveries += Number(w.pendingDeliveries || 0);
    if (w.latestAt && w.latestAt > rec.latestAt) rec.latestAt = w.latestAt;
  }

  // 2. Jobs (SQL GROUP BY canonical project key — deterministic pkind via MAX(), zero JSON.parse! P2-A02 / P2-N04)
  const jobAgg = db
    .prepare(`
      SELECT
        CASE WHEN repo_root_key != '' THEN repo_root_key ELSE workspace_key END AS pkey,
        CASE WHEN MAX(CASE WHEN repo_root_key != '' THEN 1 ELSE 0 END) = 1 THEN 'repo' ELSE 'workspace' END AS pkind,
        COUNT(*) AS totalJobs,
        SUM(CASE WHEN status IN (${ACTIVE_SQL}) THEN 1 ELSE 0 END) AS activeJobs,
        MAX(COALESCE(updated_at, created_at)) AS latestAt
      FROM jobs
      WHERE repo_root_key != '' OR workspace_key != ''
      GROUP BY pkey
    `)
    .all();
  for (const j of jobAgg) {
    const rec = ensure(j.pkey, j.pkey, j.pkind);
    if (!rec) continue;
    rec.totalJobs += Number(j.totalJobs || 0);
    rec.activeJobs += Number(j.activeJobs || 0);
    if (j.latestAt && j.latestAt > rec.latestAt) rec.latestAt = j.latestAt;
  }

  // 3. Board items (SQL GROUP BY workspace_key, folded to longest matching known repo root)
  const repoKeysSorted = [...byKey.values()]
    .filter((p) => p.kind === "repo")
    .map((p) => p.key)
    .sort((a, b) => b.length - a.length);

  const boardAgg = db
    .prepare(`
      SELECT
        workspace_key AS wkey,
        MAX(workspace) AS displayPath,
        SUM(CASE WHEN status = 'blocked' THEN 1 ELSE 0 END) AS blockedItems,
        MAX(updated_at) AS latestAt
      FROM board_items
      WHERE archived_at IS NULL AND workspace_key != ''
      GROUP BY workspace_key
    `)
    .all();
  for (const b of boardAgg) {
    let key = b.wkey;
    for (const rk of repoKeysSorted) {
      if (key === rk || key.startsWith(withTrailingSep(rk))) {
        key = rk;
        break;
      }
    }
    const rec = ensure(key, key === b.wkey ? b.displayPath : byKey.get(key)?.path || key, byKey.get(key)?.kind || "workspace");
    if (!rec) continue;
    rec.blockedItems += Number(b.blockedItems || 0);
    if (b.latestAt && b.latestAt > rec.latestAt) rec.latestAt = b.latestAt;
  }

  return [...byKey.values()].sort(
    (a, b) =>
      b.activeJobs - a.activeJobs ||
      b.pendingDeliveries - a.pendingDeliveries ||
      String(b.latestAt).localeCompare(String(a.latestAt))
  );
}

/**
 * Shared Cross-Session Recovery Aggregator (v1.14 P0-13 + P1-A13).
 * Uses authoritative un-truncated SQL COUNT(*) for totals and separate per-category queries.
 */
export function buildProjectRecoverySnapshot(
  { workspace = null, project_key = null, group_id = null, ungrouped = false, limit = 12 } = {},
  {
    registry = null, db: callerDb = null,
    visibleResumeIds = [], eligibleResumeIds = null, resumeBlockReasons = null,
    policyLimits = getMonitorBudgetLimits(), now = Date.now(),
  } = {}
) {
  const db = callerDb || getDb();
  const cap = Math.max(1, Math.min(50, Math.floor(Number(limit) || 12)));

  let projectKey = "";
  let workflowKey = "";
  let projectPath = "";
  let matchedBy = "all";

  if (typeof project_key === "string" && project_key.trim()) {
    projectKey = normalizeWorkspaceKey(project_key.trim());
    projectPath = project_key.trim();
    matchedBy = "project_key";
  } else if (typeof workspace === "string" && workspace.trim()) {
    // Workflow dispatch stores the real path, including expanded Windows 8.3 names.
    // Preserve existing lexical project attribution for historical job and board rows.
    try {
      const keys = resolveProjectKeys(fs.realpathSync.native(workspace.trim()), { db });
      workflowKey = keys.repoRootKey || keys.workspaceKey;
    } catch { /* historical workspace */ }
    const resolved = resolveProjectKeys(workspace.trim(), { db });
    projectKey = resolved.repoRootKey || resolved.workspaceKey;
    projectPath = resolved.projectPath || workspace.trim();
    matchedBy = resolved.repoRootKey ? "repo_root" : "workspace";
  }

  const jobConds = [];
  const jobBinds = [];
  if (projectKey) {
    const pf = buildJobProjectWhere(projectKey, "j");
    jobConds.push(pf.sql);
    jobBinds.push(...pf.binds);
  }
  if (group_id) {
    jobConds.push("j.group_id = ?");
    jobBinds.push(String(group_id));
  } else if (ungrouped) {
    jobConds.push("j.group_id IS NULL");
  }
  const jobScopeSql = jobConds.length ? jobConds.join(" AND ") : "1=1";

  // 1. Authoritative active jobs count + capped list
  const activeCountRow = db
    .prepare(`SELECT COUNT(*) AS cnt FROM jobs j WHERE j.status IN (${ACTIVE_SQL}) AND ${jobScopeSql}`)
    .get(...jobBinds);
  const totalActiveJobs = Number(activeCountRow?.cnt || 0);

  const activeRows = db
    .prepare(`
      SELECT j.* FROM jobs j
      WHERE j.status IN (${ACTIVE_SQL}) AND ${jobScopeSql}
      ORDER BY
        CASE j.status WHEN 'cancel_failed' THEN 0 WHEN 'cancelling' THEN 1 WHEN 'running' THEN 2 ELSE 3 END ASC,
        j.created_at DESC
      LIMIT ?
    `)
    .all(...jobBinds, cap);

  // 2. Resumable unfinished chains — O(N) SQL CTE + window function (P1-A13 / P1-N05):
  //    Excludes ANY chain with an active job or newer succeeded descendant, pushes resumability filter
  //    and LIMIT into SQL so 2,000+ historical failed jobs complete in single-digit ms without JS full scans!
  const resumableCteSql = `
    WITH blocked_roots(rk) AS (
      SELECT DISTINCT COALESCE(root_job_id, job_id)
      FROM jobs
      WHERE status IN (${ACTIVE_SQL})
    ),
    latest_succeeded(rk, max_ord) AS (
      SELECT
        COALESCE(root_job_id, job_id) AS rk,
        MAX(COALESCE(created_at, '') || '|' || printf('%020d', rowid)) AS max_ord
      FROM jobs
      WHERE status = 'succeeded'
      GROUP BY rk
    ),
    candidate_chains AS (
      SELECT
        j.job_id, j.root_job_id, j.group_id, j.session_key,
        ROW_NUMBER() OVER (
          PARTITION BY COALESCE(j.root_job_id, j.job_id)
          ORDER BY j.created_at DESC, j.rowid DESC
        ) AS _rn
      FROM jobs j
      LEFT JOIN blocked_roots br ON br.rk = COALESCE(j.root_job_id, j.job_id)
      LEFT JOIN latest_succeeded ls ON ls.rk = COALESCE(j.root_job_id, j.job_id)
      WHERE j.status IN ('failed', 'timed_out', 'interrupted')
        AND ${jobScopeSql}
        AND br.rk IS NULL
        AND (ls.rk IS NULL OR (COALESCE(j.created_at, '') || '|' || printf('%020d', j.rowid)) > ls.max_ord)
        AND j.target != 'codex_review'
        AND NOT (
          json_valid(j.params_summary_json)
          AND COALESCE(json_type(j.params_summary_json), '') = 'object'
          AND COALESCE(json_type(j.params_summary_json, '$.ephemeral'), '') = 'true'
        )
        AND NOT (
          json_valid(j.meta_json)
          AND COALESCE(json_type(j.meta_json), '') = 'object'
          AND COALESCE(json_type(j.meta_json, '$.worktree.cleaned'), '') = 'true'
        )
        AND NOT EXISTS (
          SELECT 1 FROM worktrees cw
          WHERE cw.status = 'cleaned'
            AND cw.path != ''
            AND cw.path IN (
              COALESCE(j.worktree_id, ''),
              CASE WHEN json_valid(j.params_summary_json) AND COALESCE(json_type(j.params_summary_json), '') = 'object' AND COALESCE(json_type(j.params_summary_json, '$.worktree_path'), '') = 'text' THEN json_extract(j.params_summary_json, '$.worktree_path') ELSE '' END,
              CASE WHEN json_valid(j.meta_json) AND COALESCE(json_type(j.meta_json), '') = 'object' AND COALESCE(json_type(j.meta_json, '$.worktree.path'), '') = 'text' THEN json_extract(j.meta_json, '$.worktree.path') ELSE '' END
            )
        )
        -- P1-R03 / P1-4-01: Require BOTH resumable != false AND a real non-whitespace string sessionId
        -- matching JS String.prototype.trim() (ASCII WS + NBSP + full-width \u3000 + BOM + line/paragraph seps)
        AND NOT (
          json_valid(j.meta_json)
          AND COALESCE(json_type(j.meta_json), '') = 'object'
          AND COALESCE(json_type(j.meta_json, '$.resumable'), '') = 'false'
        )
        AND NOT (
          json_valid(j.progress_json)
          AND COALESCE(json_type(j.progress_json), '') = 'object'
          AND COALESCE(json_type(j.progress_json, '$.resumable'), '') = 'false'
          AND NOT (json_valid(j.meta_json) AND COALESCE(json_type(j.meta_json), '') = 'object' AND COALESCE(json_type(j.meta_json, '$.resumable'), '') = 'true')
        )
        AND (
          (json_valid(j.meta_json) AND COALESCE(json_type(j.meta_json), '') = 'object' AND COALESCE(json_type(j.meta_json, '$.sessionId'), '') = 'text' AND length(trim(json_extract(j.meta_json, '$.sessionId'), char(9, 10, 11, 12, 13, 32, 160, 5760, 8192, 8193, 8194, 8195, 8196, 8197, 8198, 8199, 8200, 8201, 8202, 8232, 8233, 8239, 8287, 12288, 65279))) > 0)
          OR (json_valid(j.progress_json) AND COALESCE(json_type(j.progress_json), '') = 'object' AND COALESCE(json_type(j.progress_json, '$.sessionId'), '') = 'text' AND length(trim(json_extract(j.progress_json, '$.sessionId'), char(9, 10, 11, 12, 13, 32, 160, 5760, 8192, 8193, 8194, 8195, 8196, 8197, 8198, 8199, 8200, 8201, 8202, 8232, 8233, 8239, 8287, 12288, 65279))) > 0)
          OR (json_valid(j.params_summary_json) AND COALESCE(json_type(j.params_summary_json), '') = 'object' AND COALESCE(json_type(j.params_summary_json, '$.session_id'), '') = 'text' AND length(trim(json_extract(j.params_summary_json, '$.session_id'), char(9, 10, 11, 12, 13, 32, 160, 5760, 8192, 8193, 8194, 8195, 8196, 8197, 8198, 8199, 8200, 8201, 8202, 8232, 8233, 8239, 8287, 12288, 65279))) > 0)
        )
    )
  `;
  // Evaluate budgets before pagination. Pool legacy roots with the same session key,
  // and count all group members, including those outside the visible history.
  const limits = policyLimits || {
    maxGroupJobs: 0, maxGroupWallClockSec: 0, maxCumulativeExecutionSec: 0, maxResumeAttempts: 0,
  };
  const budgetSql = `
    ${resumableCteSql},
    candidates AS (
      SELECT job_id, group_id, session_key, COALESCE(root_job_id, job_id) AS rk
      FROM candidate_chains WHERE _rn = 1
    ),
    roots AS (
      SELECT job_id, rk FROM candidates
      UNION
      SELECT c.job_id, COALESCE(j.root_job_id, j.job_id)
      FROM candidates c JOIN jobs j ON j.session_key = c.session_key
    ),
    lineage AS (
      SELECT r.job_id, ${RESUME_ATTEMPTS_SQL} AS attempts, MIN(j.resume_limit) AS cap
      FROM roots r JOIN jobs j ON j.root_job_id = r.rk OR j.job_id = r.rk
      GROUP BY r.job_id
    ),
    group_counts AS (
      SELECT group_id, COUNT(*) AS used, ${groupChargeSql()} AS charged FROM jobs
      WHERE group_id IN (SELECT group_id FROM candidates)
      GROUP BY group_id
    ),
    eligibility AS (
      SELECT c.job_id, CASE
        WHEN ? THEN '预算配置无效，请检查配置后再续聊。'
        WHEN g.used >= MIN(?, COALESCE(json_extract(b.budget_json, '$.maxGroupJobs'), ?))
          THEN '任务组已达任务数上限，无法继续会话。'
        WHEN b.first_started_ms IS NOT NULL AND ? >= b.first_started_ms +
          1000 * MIN(?, COALESCE(json_extract(b.budget_json, '$.maxGroupWallClockSec'), ?))
          THEN '任务组期限已到，无法继续会话。'
        WHEN g.charged >= 1000 * MIN(?, COALESCE(json_extract(b.budget_json, '$.maxCumulativeExecutionSec'), ?))
          THEN '累计执行时间已耗尽，无法继续会话。'
        WHEN l.attempts >= MIN(?, COALESCE(l.cap, ?), COALESCE(json_extract(b.budget_json, '$.maxResumeAttempts'), ?))
          THEN '已达续聊次数上限，无法继续会话。'
      END AS blocked
      FROM candidates c JOIN lineage l ON l.job_id = c.job_id
      LEFT JOIN group_counts g ON g.group_id = c.group_id
      LEFT JOIN job_groups b ON b.group_id = c.group_id AND json_valid(b.budget_json)
    )
  `;
  const budgetBinds = [
    ...jobBinds, now, Number(!policyLimits),
    limits.maxGroupJobs, limits.maxGroupJobs,
    now, limits.maxGroupWallClockSec, limits.maxGroupWallClockSec,
    limits.maxCumulativeExecutionSec, limits.maxCumulativeExecutionSec,
    limits.maxResumeAttempts, limits.maxResumeAttempts, limits.maxResumeAttempts,
  ];
  const includeVisible = eligibleResumeIds && visibleResumeIds.length > 0;
  const visibleColumn = includeVisible
    ? ", json_group_array(json_array(job_id, blocked)) FILTER (WHERE job_id IN (SELECT value FROM json_each(?))) AS visible"
    : "";
  const totals = db.prepare(`
    ${budgetSql} SELECT COUNT(*) FILTER (WHERE blocked IS NULL) AS cnt ${visibleColumn} FROM eligibility
  `).get(...budgetBinds, ...(includeVisible ? [JSON.stringify(visibleResumeIds)] : []));
  const totalResumableJobs = Number(totals.cnt);
  if (includeVisible) {
    for (const [id, reason] of JSON.parse(totals.visible)) {
      if (reason) resumeBlockReasons?.set(id, reason);
      else eligibleResumeIds.add(id);
    }
  }
  const resumableCandidates = db.prepare(`
    ${budgetSql} SELECT c.* FROM eligibility e JOIN jobs c ON c.job_id = e.job_id
    WHERE e.blocked IS NULL ORDER BY c.updated_at DESC, c.job_id DESC LIMIT ?
  `).all(...budgetBinds, cap);
  const resumableRows = [];
  for (const r of resumableCandidates) {
    const view = projectJobRow(r, { compact: true, skipLiveness: true });
    if (
      view.resumable &&
      typeof view.sessionId === "string" &&
      view.sessionId.trim() &&
      view.summary?.delivery?.status !== "cleaned"
    ) {
      resumableRows.push({ row: r, view });
    }
  }

  // 3. Authoritative completed count
  const completedCountRow = db
    .prepare(`SELECT COUNT(*) AS cnt FROM jobs j WHERE j.status = 'succeeded' AND ${jobScopeSql}`)
    .get(...jobBinds);
  const completedJobsCount = Number(completedCountRow?.cnt || 0);

  // 4. Authoritative pending deliveries count + capped list (exact repo_root_key match + optional group scope)
  const wtConds = [`${deliveryStatusSql(db)} IN ('preserved', 'reviewing', 'cleanup_required')`];
  const wtBinds = [];
  if (projectKey) {
    const wf = buildWorktreeProjectWhere(projectKey, "w");
    wtConds.push(wf.sql);
    wtBinds.push(...wf.binds);
  }
  if (group_id) {
    wtConds.push(`EXISTS (SELECT 1 FROM jobs j WHERE (j.job_id = w.current_job_id OR j.worktree_id = w.path OR j.job_id = w.owner_job_id) AND j.group_id = ?)`);
    wtBinds.push(String(group_id));
  } else if (ungrouped) {
    wtConds.push(`NOT EXISTS (SELECT 1 FROM jobs j WHERE (j.job_id = w.current_job_id OR j.worktree_id = w.path OR j.job_id = w.owner_job_id) AND j.group_id IS NOT NULL)`);
  }
  const wtWhereSql = wtConds.join(" AND ");
  const totalPendingDeliveries = Number(
    db.prepare(`SELECT COUNT(*) AS cnt FROM worktrees w WHERE ${wtWhereSql}`).get(...wtBinds)?.cnt || 0
  );
  const wtRows = db
    .prepare(`
      SELECT w.path, w.branch, w.repo_root, w.repo_root_key, w.status, w.kind, w.owner_job_id, w.current_job_id, w.updated_at
      FROM worktrees w
      WHERE ${wtWhereSql}
      ORDER BY w.updated_at DESC
      LIMIT ?
    `)
    .all(...wtBinds, cap);

  // 5. Independent per-category Board queries (so newer notes NEVER bury older blocked/review/handoff items!)
  const boardConds = ["b.archived_at IS NULL", "b.status IN ('open', 'in_progress', 'blocked')"];
  const boardBinds = [];
  if (projectKey) {
    const bf = buildBoardProjectWhere(projectKey, "b", db);
    boardConds.push(bf.sql);
    boardBinds.push(...bf.binds);
  }
  if (group_id) {
    boardConds.push(`EXISTS (SELECT 1 FROM jobs gj WHERE gj.group_id = ? AND (gj.job_id = b.linked_job_id OR gj.board_linked_item_id = b.id OR gj.board_item_id = b.id))`);
    boardBinds.push(String(group_id));
  } else if (ungrouped) {
    boardConds.push(`NOT EXISTS (SELECT 1 FROM jobs gj WHERE gj.group_id IS NOT NULL AND (gj.job_id = b.linked_job_id OR gj.board_linked_item_id = b.id OR gj.board_item_id = b.id))`);
  }
  const boardBaseWhere = boardConds.join(" AND ");

  const queryBoardCategory = (extraCond) => {
    const total = Number(
      db.prepare(`SELECT COUNT(*) AS cnt FROM board_items b WHERE ${boardBaseWhere} AND ${extraCond}`).get(...boardBinds)?.cnt || 0
    );
    const rows = db
      .prepare(`
        SELECT b.id, b.revision, b.title, b.kind, b.status, b.sender, b.recipient, b.workspace, b.content, b.claimed_by, b.linked_job_id, b.updated_at
        FROM board_items b
        WHERE ${boardBaseWhere} AND ${extraCond}
        ORDER BY b.updated_at DESC, b.id DESC
        LIMIT ?
      `)
      .all(...boardBinds, cap);
    return { total, rows };
  };

  const blockedRes = queryBoardCategory("b.status = 'blocked'");
  const reviewRes = queryBoardCategory("b.kind = 'review'");
  const handoffRes = queryBoardCategory("b.kind = 'handoff'");

  // R2-P1-02: Verify board.linked_job_id belongs to pinned projectKey before exposing it in recovery!
  let allowedBoardLinkedJobs = null;
  if (projectKey) {
    const allLinkedIds = [
      ...new Set(
        [...blockedRes.rows, ...reviewRes.rows, ...handoffRes.rows]
          .map((b) => b.linked_job_id)
          .filter(Boolean)
      ),
    ];
    allowedBoardLinkedJobs = new Set();
    if (allLinkedIds.length > 0) {
      const jp = buildJobProjectWhere(projectKey);
      const okJobs = db
        .prepare(
          `SELECT job_id FROM jobs WHERE job_id IN (${allLinkedIds.map(() => "?").join(",")})${jp.sql ? ` AND (${jp.sql})` : ""}`
        )
        .all(...allLinkedIds, ...jp.binds);
      for (const jr of okJobs) allowedBoardLinkedJobs.add(jr.job_id);
    }
  }

  const mapBoardRow = (b) => {
    const structuredHandoff = parseStructuredHandoff(b.content);
    const safeLinkedJobId =
      b.linked_job_id && (!allowedBoardLinkedJobs || allowedBoardLinkedJobs.has(b.linked_job_id))
        ? b.linked_job_id
        : null;
    return {
      id: b.id,
      revision: Number(b.revision || 1),
      title: b.title,
      kind: b.kind,
      status: b.status,
      from: b.sender,
      to: b.recipient,
      claimedBy: b.claimed_by || null,
      linkedJobId: safeLinkedJobId,
      ...(structuredHandoff ? { structuredHandoff } : {}),
      updatedAt: b.updated_at,
    };
  };

  const blockedItems = blockedRes.rows.map(mapBoardRow);
  const pendingReviews = reviewRes.rows.map(mapBoardRow);
  const recentHandoffs = handoffRes.rows.map(mapBoardRow);

  const projectJobSummary = (r, preView = null) => {
    const view = preView || projectJobRow(r, { compact: true, skipLiveness: true });
    const entry = registry?.getToolEntry?.(view.target);
    const agentDisplayName = entry?.adapter?.displayName || view.target;
    const enriched = { ...view, agentDisplayName };
    const activity = deriveLiveActivityView(enriched, now);
    const diagnostic = buildJobDiagnostic(enriched);
    return {
      jobId: view.jobId,
      groupId: view.groupId,
      target: view.target,
      agentDisplayName,
      title: view.paramsSummary?.title || `${view.target} · #${view.jobId.slice(-6)}`,
      status: view.status,
      elapsedMs: view.elapsedMs,
      resumable: Boolean(view.resumable),
      sessionId: view.sessionId,
      hasWorktree: Boolean(view.hasWorktree),
      activity,
      diagnostic: diagnostic ? { category: diagnostic.category, headline: diagnostic.headline } : null,
      updatedAt: view.updatedAt,
    };
  };

  const activeJobs = activeRows.map((r) => projectJobSummary(r));
  const resumableJobs = resumableRows.map(({ row, view }) => projectJobSummary(row, view));
  const pendingDeliveries = wtRows.map((w) => ({
    path: w.path,
    branch: w.branch,
    repoRoot: w.repo_root,
    status: w.status,
    kind: w.kind || "task",
    jobId: w.current_job_id || w.owner_job_id || null,
    updatedAt: w.updated_at,
  }));

  const recommendedActions = [];
  for (const j of activeJobs) {
    if (j.status === "cancel_failed") {
      recommendedActions.push({
        priority: "urgent",
        kind: "cancel_failed",
        title: `重试取消 ${j.title}`,
        detail: "进程退出尚未确认，仍占用并发槽位或工作区。",
        action: "retry_cancel",
        jobId: j.jobId,
      });
    }
  }
  for (const d of pendingDeliveries) {
    recommendedActions.push({
      priority: d.status === "cleanup_required" ? "urgent" : "high",
      kind: d.status === "cleanup_required" ? "worktree_cleanup_required" : "pending_delivery",
      title: d.status === "cleanup_required" ? `处理清理异常：${d.branch}` : `审阅并交付改动：${d.branch}`,
      detail: d.status === "cleanup_required" ? "存在残留工作区需人工诊断。" : "Worktree 成果尚未合入目标仓库（未经 Bridge 自动验证）。",
      action: "open_delivery",
      worktreePath: d.path,
      ...(d.jobId ? { jobId: d.jobId } : {}),
    });
  }
  for (const j of resumableJobs) {
    recommendedActions.push({
      priority: "high",
      kind: "resumable_job",
      title: `续聊恢复 ${j.title}`,
      detail: j.diagnostic?.headline || `上次状态：${j.status}，已保留会话可继续执行。`,
      action: "resume_job",
      jobId: j.jobId,
    });
  }
  for (const b of blockedItems) {
    recommendedActions.push({
      priority: "medium",
      kind: "blocked_board",
      title: `处理受阻事项：${b.title}`,
      detail: `由 ${b.from} 发往 ${b.to}，当前状态 blocked。`,
      action: "open_board",
      boardItemId: b.id,
    });
  }
  for (const r of pendingReviews) {
    if (r.status === "blocked") continue;
    recommendedActions.push({
      priority: "medium",
      kind: "pending_review",
      title: `查看待处理评审：${r.title}`,
      detail: `来自 ${r.from}，尚未关闭。`,
      action: "open_board",
      boardItemId: r.id,
    });
  }

  return {
    workflowNotices: ungrouped ? [] : inboxRows(db, { projectKey: workflowKey || projectKey, groupId: group_id || "", limit: cap }),
    workspace: projectPath || null,
    projectKey: projectKey || null,
    projectLabel: projectKey ? projectDisplayLabel(projectPath, projectKey) : "全部项目",
    matchedBy,
    generatedAt: new Date(now).toISOString(),
    counts: {
      completedJobs: completedJobsCount,
      activeJobs: totalActiveJobs,
      resumableJobs: totalResumableJobs,
      pendingDeliveries: totalPendingDeliveries,
      blockedItems: blockedRes.total,
      pendingReviews: reviewRes.total,
      recentHandoffs: handoffRes.total,
    },
    truncated: {
      activeJobs: totalActiveJobs > activeJobs.length,
      resumableJobs: totalResumableJobs > resumableJobs.length,
      pendingDeliveries: totalPendingDeliveries > pendingDeliveries.length,
      blockedItems: blockedRes.total > blockedItems.length,
      pendingReviews: reviewRes.total > pendingReviews.length,
      recentHandoffs: handoffRes.total > recentHandoffs.length,
    },
    activeJobs,
    resumableJobs,
    pendingDeliveries,
    blockedItems,
    pendingReviews,
    recentHandoffs,
    recommendedActions: recommendedActions.slice(0, 10),
  };
}
