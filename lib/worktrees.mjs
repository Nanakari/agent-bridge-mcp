import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { getDb, runInTransaction } from "./db.mjs";
import { getWorktreesDir, getTmpDir, normalizeWorkspaceKey, redactSecrets } from "./paths.mjs";
import {
  assertConfigHealthyForExecution,
  enforceSandboxPolicy,
  getSandboxPolicyInfo,
  assertPathWithinAllowedRoots,
  isPathWithinRoot,
  runGitAsync,
  parsePorcelainZ,
  createManagedWorktree,
} from "../core/execution.mjs";
import { setTimeout as delay } from "node:timers/promises";
import { isPidAlive, queryProcessIdentity, verifyProcessLiveness, PROCESS_LIVENESS } from "./proc.mjs";
import { validateGroupId } from "./job_budget.mjs";
import { BridgeError } from "./errors.mjs";
import { computeSnapshotFingerprint } from "./monitor/review.mjs";

const MAX_UNTRACKED_FILES_BUDGET = 500;
const MAX_UNTRACKED_TOTAL_BYTES_BUDGET = 64 * 1024 * 1024;

export const WORKTREE_STATUSES = new Set([
  "active",
  "preserved",
  "reviewing",
  "applied",
  "cleanup_required",
  "cleaned",
]);

const ACTIVE_JOB_STATUS_LIST = new Set(["queued", "running", "cancelling", "cancel_failed"]);
const OPERATION_STALE_MS = 5 * 60 * 1000;
const SAFE_READONLY_GIT_FLAGS = [
  "--no-optional-locks",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.untrackedCache=false",
];

function normalizePathCompare(p) {
  const resolved = path.resolve(String(p));
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function safeRealpath(p) {
  try {
    return fs.realpathSync.native(path.resolve(p));
  } catch {
    return path.resolve(p);
  }
}

function sha256File(filePath) {
  const hash = crypto.createHash("sha256");
  const fd = fs.openSync(filePath, "r");
  try {
    const buf = Buffer.alloc(65536);
    let read = 0;
    while ((read = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
      hash.update(buf.subarray(0, read));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest("hex");
}

/**
 * P0-02: Verify EVERY path segment under `baseRealPath` has NO symlinks / junctions / reparse points,
 * and does not escape `baseRealPath`.
 */
function assertNoSymlinkPathSegments(relPath, baseRealPath, { label = "path" } = {}) {
  if (typeof relPath !== "string" || !relPath.trim()) {
    throw new BridgeError("WORKTREE_UNSAFE_PATH", `Invalid empty ${label}.`);
  }
  if (path.isAbsolute(relPath) || /^[A-Za-z]:/.test(relPath) || relPath.includes("\0")) {
    throw new BridgeError("WORKTREE_UNSAFE_PATH", `Refusing absolute or NUL-containing ${label}: "${relPath}".`);
  }
  const segments = relPath.split(/[\\/]+/).filter(Boolean);
  if (segments.length === 0 || segments.some((s) => s === "." || s === "..")) {
    throw new BridgeError("WORKTREE_UNSAFE_PATH", `Refusing path traversal in ${label}: "${relPath}".`);
  }

  let cur = baseRealPath;
  for (let i = 0; i < segments.length; i++) {
    cur = path.join(cur, segments[i]);
    if (!isPathWithinRoot(path.resolve(cur), baseRealPath)) {
      throw new BridgeError("WORKTREE_UNSAFE_PATH", `Resolved ${label} "${relPath}" escapes root.`);
    }
    let st = null;
    try {
      st = fs.lstatSync(cur);
    } catch (err) {
      if (err?.code === "ENOENT") {
        // Non-existent intermediate/leaf segment: parent verified safe so far
        break;
      }
      throw new BridgeError(
        "WORKTREE_UNSAFE_PATH",
        `Cannot lstat ${label} segment "${segments[i]}": ${err?.message || String(err)}`
      );
    }
    if (st.isSymbolicLink()) {
      throw new BridgeError(
        "WORKTREE_UNSAFE_PATH",
        `Refusing symbolic link / junction in ${label}: "${relPath}" (segment "${segments[i]}").`
      );
    }
    // Check resolved native realpath catches Windows NTFS junctions / reparse points even if lstat reports dir
    const resolvedSeg = fs.realpathSync.native(cur);
    if (!isPathWithinRoot(resolvedSeg, baseRealPath)) {
      throw new BridgeError(
        "WORKTREE_UNSAFE_PATH",
        `Reparse point / junction in ${label} "${relPath}" escapes root.`
      );
    }
    if (i < segments.length - 1 && !st.isDirectory()) {
      throw new BridgeError(
        "WORKTREE_UNSAFE_PATH",
        `Parent segment "${segments[i]}" of ${label} "${relPath}" is not a directory.`
      );
    }
  }
  return path.join(baseRealPath, ...segments);
}

/**
 * P0-02: Verify an untracked source entry inside worktree is a safe regular file (no symlink/junction/escape).
 */
function assertSafeRegularSourceFile(relPath, wtRealPath) {
  const full = assertNoSymlinkPathSegments(relPath, wtRealPath, { label: "untracked source file" });
  let lst;
  try {
    lst = fs.lstatSync(full);
  } catch (err) {
    throw new BridgeError(
      "WORKTREE_UNSAFE_PATH",
      `Untracked source "${relPath}" could not be inspected: ${err?.message || String(err)}`
    );
  }
  if (lst.isSymbolicLink() || !lst.isFile()) {
    throw new BridgeError(
      "WORKTREE_UNSAFE_PATH",
      `Untracked source "${relPath}" is not a regular file (symlink/directory/special file refused).`
    );
  }
  const realFull = fs.realpathSync.native(full);
  if (!isPathWithinRoot(realFull, wtRealPath)) {
    throw new BridgeError(
      "WORKTREE_UNSAFE_PATH",
      `Untracked source "${relPath}" resolves outside managed worktree.`
    );
  }
  return { absPath: realFull, lstat: lst };
}

/**
 * P1-05: Per-file realpath + regular-file authorization for UI file preview (`openable` & `absPath`).
 * Any symlink, junction, directory, missing file, or path escaping `wtRealPath` returns `{ openable: false, absPath: null }`.
 */
export function authorizeOpenableWorktreeFile(relPath, wtRealPath) {
  try {
    const verified = assertSafeRegularSourceFile(relPath, wtRealPath);
    return { openable: true, absPath: verified.absPath };
  } catch {
    return { openable: false, absPath: null };
  }
}

/**
 * P0-02: Verify destination path in target repo has NO symlink/junction parent and does NOT already exist
 * (even as a dangling symlink!).
 */
function assertSafeNewDestFile(relPath, repoRealPath) {
  const full = assertNoSymlinkPathSegments(relPath, repoRealPath, { label: "target destination" });
  try {
    fs.lstatSync(full);
    throw new BridgeError(
      "WORKTREE_APPLY_CONFLICT",
      `Target path "${relPath}" already exists in target repository (including possible dangling symlink).`,
      { details: { relPath } }
    );
  } catch (err) {
    if (err instanceof BridgeError) throw err;
    if (err?.code !== "ENOENT") {
      throw new BridgeError(
        "WORKTREE_UNSAFE_PATH",
        `Cannot verify target path "${relPath}": ${err?.message || String(err)}`
      );
    }
  }
  return full;
}

function buildSafeUntrackedPreview(relPath, wtRealPath, maxBytes = 8192) {
  let verified;
  try {
    verified = assertSafeRegularSourceFile(relPath, wtRealPath);
  } catch (err) {
    return {
      isFile: false,
      unsafe: true,
      error: err?.message || String(err),
      preview: null,
    };
  }

  const fd = fs.openSync(verified.absPath, "r");
  try {
    const fstat = fs.fstatSync(fd);
    if (!fstat.isFile() || (verified.lstat.ino && fstat.ino && fstat.ino !== verified.lstat.ino)) {
      return {
        isFile: false,
        unsafe: true,
        error: "File identity changed during safe preview read (TOCTOU guard).",
        preview: null,
      };
    }
    const readLen = Math.min(fstat.size, maxBytes);
    const buf = Buffer.alloc(readLen);
    const bytesRead = readLen > 0 ? fs.readSync(fd, buf, 0, readLen, 0) : 0;
    const slice = buf.subarray(0, bytesRead);
    const isBinary = slice.includes(0);
    if (isBinary) {
      return { isFile: true, binary: true, sizeBytes: fstat.size, preview: null };
    }
    return {
      isFile: true,
      binary: false,
      sizeBytes: fstat.size,
      truncated: fstat.size > bytesRead,
      preview: redactSecrets(slice.toString("utf8")),
    };
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * P0-03: Comprehensive active job occupancy check including:
 * 1. `worktrees.owner_job_id` (closes window before initial job writes meta_json!)
 * 2. `jobs.worktree_id`
 * 3. Active jobs whose cwd / worktree_path / meta.worktree.path matches or is inside wtPath
 */
export function getActiveJobsUsingWorktree(db, wtRowOrPath) {
  const wtPath = typeof wtRowOrPath === "string" ? wtRowOrPath : wtRowOrPath?.path;
  const ownerJobId = typeof wtRowOrPath === "object" ? wtRowOrPath?.owner_job_id : null;
  if (!wtPath) return [];

  const realWt = safeRealpath(wtPath);
  const normWt = normalizePathCompare(realWt);
  const rows = db
    .prepare(`
      SELECT job_id, status, worktree_id, params_summary_json, meta_json
      FROM jobs
      WHERE status IN ('queued', 'running', 'cancelling', 'cancel_failed')
    `)
    .all();

  const seen = new Set();
  const matches = [];
  const addMatch = (jobId, status) => {
    if (seen.has(jobId)) return;
    seen.add(jobId);
    matches.push({ jobId, status });
  };

  for (const r of rows) {
    if (ownerJobId && r.job_id === ownerJobId) {
      addMatch(r.job_id, r.status);
      continue;
    }
    if (r.worktree_id && normalizePathCompare(safeRealpath(r.worktree_id)) === normWt) {
      addMatch(r.job_id, r.status);
      continue;
    }
    let params = {};
    let meta = {};
    try {
      params = JSON.parse(r.params_summary_json || "{}");
    } catch {}
    try {
      meta = JSON.parse(r.meta_json || "{}");
    } catch {}
    const candidates = [params.worktree_path, params.cwd, meta?.worktree?.path, meta?.cwd].filter(
      Boolean
    );
    for (const c of candidates) {
      const realC = safeRealpath(c);
      if (normalizePathCompare(realC) === normWt || isPathWithinRoot(realC, realWt)) {
        addMatch(r.job_id, r.status);
        break;
      }
    }
  }

  return matches;
}

/**
 * P0-03 + P1-08: Shared mutual-exclusion check for `submitJob` / `resumeJobSession` inside a BEGIN IMMEDIATE tx.
 * - Refuses launching ANY job into a worktree currently undergoing `apply` or `cleanup`.
 * - Enforces single-writer exclusivity (`WORKTREE_BUSY`): a write-capable job CANNOT enter a managed
 *   worktree that is already occupied by another active job!
 * - Read-only jobs do NOT invalidate `applied` delivery proofs or clobber `current_job_id`.
 */
export function reserveWorktreeForJobTx(db, wtPath, jobId, { isWrite = true, replacingJobId = null } = {}) {
  if (!wtPath) return;
  const normTarget = normalizePathCompare(safeRealpath(wtPath));
  const row = db
    .prepare(`SELECT * FROM worktrees`)
    .all()
    .find((r) => normalizePathCompare(safeRealpath(r.path)) === normTarget);
  if (!row) {
    throw new BridgeError(
      "WORKTREE_MISSING",
      `Managed worktree "${wtPath}" is not registered in SQLite.`
    );
  }
  if (row.status === "cleaned") {
    throw new BridgeError(
      "WORKTREE_MISSING",
      `Managed worktree "${wtPath}" has already been cleaned.`
    );
  }
  if (row.operation && operationIsLive(row)) {
    throw new BridgeError(
      "WORKTREE_OPERATION_BUSY",
      `Worktree "${row.branch}" is currently locked by operation "${row.operation}". Retry after it finishes.`,
      { retryable: true, retryAfterMs: 3000, details: { worktreePath: row.path, operation: row.operation } }
    );
  }
  if (isWrite) assertNoInterruptedDelivery(db, row);
  // P1-08: Enforce strict single-writer isolation on managed worktrees!
  const otherActiveJobs = getActiveJobsUsingWorktree(db, row)
    .filter((j) => j.jobId !== jobId && j.jobId !== replacingJobId);
  if (isWrite && otherActiveJobs.length > 0) {
    throw new BridgeError(
      "WORKTREE_BUSY",
      `Worktree "${row.branch}" is currently occupied by active job(s): ${otherActiveJobs.map((j) => j.jobId).join(", ")}. Wait for them to finish before starting another write job in the same worktree.`,
      {
        retryable: true,
        retryAfterMs: 3000,
        details: { worktreePath: row.path, branch: row.branch, activeJobs: otherActiveJobs },
      }
    );
  }
  if (replacingJobId) return;
  if (!isWrite) {
    // Read-only inspection in a managed worktree preserves existing delivery proof & current_job_id
    if (jobId) {
      db.prepare(`UPDATE jobs SET worktree_id = ? WHERE job_id = ?`).run(row.path, jobId);
    }
    return;
  }
  // P0-04 / P1-N10 / P1-N11: Starting a resumed/new write job on an `applied` worktree invalidates prior delivery snapshot,
  // clears any expired stale operation lock fields atomically, and updates `current_job_id`!
  const now = new Date().toISOString();
  db.prepare(`
    UPDATE worktrees
    SET status = 'active',
        current_job_id = COALESCE(?, current_job_id),
        operation = NULL,
        operation_token = NULL,
        operation_started_at = NULL,
        applied_source_head = NULL,
        applied_patch_digest = NULL,
        applied_untracked_digest = NULL,
        applied_target_head = NULL,
        applied_strategy = NULL,
        applied_at = NULL,
        revision = revision + 1,
        updated_at = ?
    WHERE path = ?
  `).run(jobId || null, now, row.path);
  if (jobId) {
    db.prepare(`UPDATE jobs SET worktree_id = ? WHERE job_id = ?`).run(row.path, jobId);
  }
}

/**
 * P1-N10: Unified terminal-state worktree convergence inside the same BEGIN IMMEDIATE transaction
 * as `transitionJobStatus` (covers worker completion, cancelJob, crash reconciliation, and spawn failures).
 */
export function reconcileWorktreeAfterTerminalTx(db, wtPath, now = new Date().toISOString()) {
  if (!wtPath) return false;
  const row = db.prepare(`SELECT * FROM worktrees WHERE path = ?`).get(wtPath);
  if (!row || row.status !== "active") return false;
  if (row.operation && operationIsLive(row)) return false;
  const remaining = getActiveJobsUsingWorktree(db, row);
  if (remaining.length > 0) return false;
  const res = db.prepare(`
    UPDATE worktrees
    SET status = 'preserved',
        operation = NULL,
        operation_token = NULL,
        operation_started_at = NULL,
        revision = revision + 1,
        updated_at = ?
    WHERE path = ? AND status = 'active'
  `).run(now, row.path);
  return res.changes > 0;
}

function assertNoInterruptedDelivery(db, row) {
  const interrupted = db.prepare(
    "SELECT run_id FROM workflow_acceptance WHERE writer=? AND state IN ('applying','rolling_back')"
  ).get(row.current_job_id);
  if (interrupted) throw new BridgeError("WORKTREE_OPERATION_BUSY",
    "Delivery outcome unconfirmed. Run workflow recover " + interrupted.run_id + " before changing this worktree.");
}

function operationIsLive(row) {
  const pid = Number(row.operation_token?.split("-")[1]);
  return isPidAlive(pid) || Date.now() - (Date.parse(row.operation_started_at) || 0) < OPERATION_STALE_MS;
}

// Release independently so a failed release cannot strand the remaining locks or mask a Git error.
async function releaseLock(label, write) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const result = runInTransaction(write);
      if (!result.changes) throw new Error("Lock token no longer matches.");
      return;
    } catch (err) {
      if (attempt < 3) await delay(25 * attempt);
      else console.error("WORKTREE_LOCK_RELEASE_FAILED", label, redactSecrets(err.message));
    }
  }
}

let ownIdentity;
async function lockRepository(root, token) {
  const key = normalizeWorkspaceKey(root);
  const busy = () => new BridgeError("WORKTREE_OPERATION_BUSY", "Another delivery is using this repository.", {
    retryable: true, retryAfterMs: 3000, details: { repoRoot: root },
  });
  // Only this process's own start identity is immutable. Never cache a competing PID's liveness.
  ownIdentity ??= queryProcessIdentity(process.pid);
  const identity = await ownIdentity;
  if (!identity) ownIdentity = null;
  const lookup = "SELECT * FROM repo_delivery_locks WHERE repo_root_key = ?";
  const owner = getDb().prepare(lookup).get(key);
  if (owner && isPidAlive(owner.owner_pid)) {
    const expired = Date.now() - (Date.parse(owner.started_at) || 0) >= OPERATION_STALE_MS;
    if (!expired) throw busy();
    const { state } = await verifyProcessLiveness(owner.owner_pid, owner.owner_identity);
    // A long Git operation or an inconclusive OS query must not enable two writers.
    if (![PROCESS_LIVENESS.EXITED_VERIFIED, PROCESS_LIVENESS.IDENTITY_MISMATCH].includes(state)) throw busy();
  }
  runInTransaction(db => {
    const current = db.prepare(lookup).get(key);
    if (current && current.operation_token !== owner?.operation_token) throw busy();
    db.prepare(`INSERT OR REPLACE INTO repo_delivery_locks
      (repo_root_key, operation_token, owner_pid, owner_identity, started_at) VALUES (?, ?, ?, ?, ?)`)
      .run(key, token, process.pid, identity, new Date().toISOString());
  });
  return () => releaseLock(root, db => db.prepare(
    "DELETE FROM repo_delivery_locks WHERE repo_root_key = ? AND operation_token = ?"
  ).run(key, token));
}

function acquireWorktreeOperationLock(wtPath, operation) {
  const token = `${operation}-${process.pid}-${crypto.randomBytes(6).toString("hex")}`;
  const now = new Date().toISOString();
  return runInTransaction((db) => {
    const row = db.prepare(`SELECT * FROM worktrees WHERE path = ?`).get(wtPath);
    if (!row) {
      throw new BridgeError("WORKTREE_MISSING", `Managed worktree not found: "${wtPath}".`);
    }
    const activeJobs = getActiveJobsUsingWorktree(db, row);
    if (activeJobs.length > 0) {
      throw new BridgeError(
        "WORKTREE_ACTIVE_JOBS",
        `Refusing ${operation} on worktree "${row.path}": ${activeJobs.length} active job(s) still using it (${activeJobs.map((j) => j.jobId).join(", ")}).`,
        {
          retryable: true,
          retryAfterMs: 5000,
          details: { activeJobId: activeJobs[0].jobId, activeJobs, worktreePath: row.path },
        }
      );
    }
    if (row.operation && operationIsLive(row)) {
      throw new BridgeError(
        "WORKTREE_OPERATION_BUSY",
        `Worktree "${row.branch}" is currently busy with "${row.operation}".`,
        { retryable: true, retryAfterMs: 3000, details: { worktreePath: row.path, operation: row.operation } }
      );
    }
    const upd = db
      .prepare(`
        UPDATE worktrees
        SET operation = ?, operation_token = ?, operation_started_at = ?,
            revision = revision + ?, updated_at = COALESCE(?, updated_at)
        WHERE path = ? AND revision = ?
      `)
      .run(operation, token, now, operation === "preflight" ? 0 : 1,
        operation === "preflight" ? null : now, row.path, row.revision);
    if (upd.changes === 0) {
      throw new BridgeError(
        "WORKTREE_OPERATION_BUSY",
        `Worktree "${row.branch}" was modified concurrently; retry ${operation}.`,
        { retryable: true, retryAfterMs: 1000, details: { worktreePath: row.path } }
      );
    }
    return { token, row: db.prepare(`SELECT * FROM worktrees WHERE path = ?`).get(row.path) };
  });
}

function releaseWorktreeOperationLock(wtPath, token) {
  return releaseLock(wtPath, db => db.prepare(`
    UPDATE worktrees SET operation = NULL, operation_token = NULL, operation_started_at = NULL
    WHERE path = ? AND operation_token = ?
  `).run(wtPath, token));
}

/**
 * BLOCK-02: Identify whether a path (or subdirectory of it) belongs to a registered managed worktree.
 */
export function findManagedWorktreeForPath(db, candidatePath) {
  if (!candidatePath || typeof candidatePath !== "string" || !candidatePath.trim()) return null;
  const realBase = safeRealpath(getWorktreesDir());
  const realCandidate = safeRealpath(candidatePath.trim());
  if (!isPathWithinRoot(realCandidate, realBase) || normalizePathCompare(realCandidate) === normalizePathCompare(realBase)) {
    return null;
  }
  const rows = db.prepare(`SELECT * FROM worktrees`).all();
  return (
    rows.find((r) => {
      const realWt = safeRealpath(r.path);
      return normalizePathCompare(realCandidate) === normalizePathCompare(realWt) || isPathWithinRoot(realCandidate, realWt);
    }) || null
  );
}

/**
 * P0-01: Unified authorization & managed-containment gate for inspect / apply / cleanup / Monitor diff.
 */
export function authorizeManagedWorktree({
  job_id,
  worktree_path,
  requireWrite = false,
  requiredProjectKey = null,
} = {}) {
  assertConfigHealthyForExecution();
  if (requireWrite) {
    enforceSandboxPolicy("workspace-write");
  }

  const db = getDb();
  let row = null;
  let allWorktreeRows = null;
  const loadAllWorktrees = () => {
    if (!allWorktreeRows) {
      allWorktreeRows = db.prepare(`SELECT * FROM worktrees ORDER BY created_at DESC`).all();
    }
    return allWorktreeRows;
  };
  const reqKeyNorm = requiredProjectKey ? normalizeWorkspaceKey(requiredProjectKey) : "";
  if (requiredProjectKey && !reqKeyNorm) {
    throw new BridgeError("PROJECT_SCOPE_DENIED", "Invalid required project scope key.");
  }

  if (worktree_path && typeof worktree_path === "string" && worktree_path.trim()) {
    const targetNorm = normalizePathCompare(safeRealpath(worktree_path.trim()));
    const rows = loadAllWorktrees();
    row = rows.find((r) => normalizePathCompare(safeRealpath(r.path)) === targetNorm) || null;
  } else if (job_id && typeof job_id === "string" && job_id.trim()) {
    const jid = job_id.trim();
    const jobRow = db
      .prepare(`SELECT worktree_id, workspace_key, repo_root_key, params_summary_json, meta_json FROM jobs WHERE job_id = ?`)
      .get(jid);
    // R2-P0-03: Enforce project scope on the job itself BEFORE revealing worktree_missing or resolving paths!
    if (reqKeyNorm && jobRow) {
      const jobRepoKey = jobRow.repo_root_key ? normalizeWorkspaceKey(jobRow.repo_root_key) : "";
      const jobWsKey = jobRow.workspace_key ? normalizeWorkspaceKey(jobRow.workspace_key) : "";
      const sep = process.platform === "win32" ? "\\" : "/";
      const reqPrefix = reqKeyNorm.endsWith(sep) ? reqKeyNorm : reqKeyNorm + sep;
      const jobMatches =
        (jobRepoKey && jobRepoKey === reqKeyNorm) ||
        (!jobRepoKey && jobWsKey && (jobWsKey === reqKeyNorm || jobWsKey.startsWith(reqPrefix)));
      if ((jobRepoKey || jobWsKey) && !jobMatches) {
        throw new BridgeError(
          "PROJECT_SCOPE_DENIED",
          `Job "${jid}" is outside pinned project scope.`
        );
      }
    }
    if (jobRow?.worktree_id) {
      row = db.prepare(`SELECT * FROM worktrees WHERE path = ?`).get(jobRow.worktree_id) || null;
    }
    if (!row) {
      row =
        db
          .prepare(`SELECT * FROM worktrees WHERE owner_job_id = ? ORDER BY created_at DESC LIMIT 1`)
          .get(jid) || null;
    }
    if (!row && jobRow) {
      let params = {};
      let meta = {};
      try {
        params = JSON.parse(jobRow.params_summary_json || "{}");
      } catch {}
      try {
        meta = JSON.parse(jobRow.meta_json || "{}");
      } catch {}
      const candidatePath = meta?.worktree?.path || params.worktree_path || null;
      if (candidatePath) {
        return authorizeManagedWorktree({ worktree_path: candidatePath, requireWrite, requiredProjectKey });
      }
    }
  } else {
    throw new BridgeError(
      "INVALID_ARGUMENTS",
      "Either `job_id` or `worktree_path` is required to locate a managed worktree."
    );
  }

  if (!row) {
    throw new BridgeError(
      "WORKTREE_MISSING",
      `Managed worktree not found for ${worktree_path ? `path="${worktree_path}"` : `job_id="${job_id}"`}.`,
      { details: { jobId: job_id || null, worktreePath: worktree_path || null } }
    );
  }

  const wtBaseDir = getWorktreesDir();
  if (!fs.existsSync(wtBaseDir)) {
    throw new BridgeError(
      "WORKTREE_MISSING",
      `Managed worktrees directory does not exist on disk.`,
      { details: { jobId: job_id || null, worktreePath: row.path } }
    );
  }
  const realBase = fs.realpathSync.native(wtBaseDir);
  const resolvedPath = safeRealpath(row.path);
  if (!isPathWithinRoot(resolvedPath, realBase) || resolvedPath === realBase) {
    throw new BridgeError(
      "WORKTREE_MISSING",
      `Worktree "${resolvedPath}" is outside managed worktrees directory.`,
      { details: { worktreePath: resolvedPath } }
    );
  }

  // P0-01: ALWAYS re-validate source repo_root against current strict allowedRoots intersection!
  if (!row.repo_root || typeof row.repo_root !== "string") {
    throw new BridgeError(
      "WORKTREE_MISSING",
      `Worktree "${resolvedPath}" has no recorded source repository.`
    );
  }
  const realRepoRoot = fs.existsSync(row.repo_root)
    ? fs.realpathSync.native(path.resolve(row.repo_root))
    : path.resolve(row.repo_root);
  assertPathWithinAllowedRoots(realRepoRoot, "Managed worktree source repository");

  // R2-P0-03: Detect symlink/junction aliasing onto a DIFFERENT managed worktree record belonging to another repo/project!
  const resolvedNorm = normalizePathCompare(resolvedPath);
  const collidingRows = loadAllWorktrees().filter(
    (other) => other.path !== row.path && normalizePathCompare(safeRealpath(other.path)) === resolvedNorm
  );
  for (const other of collidingRows) {
    const otherRealRepo = other.repo_root
      ? (fs.existsSync(other.repo_root) ? fs.realpathSync.native(path.resolve(other.repo_root)) : path.resolve(other.repo_root))
      : "";
    if (normalizeWorkspaceKey(otherRealRepo) !== normalizeWorkspaceKey(realRepoRoot)) {
      throw new BridgeError(
        "PROJECT_SCOPE_DENIED",
        `Worktree path "${resolvedPath}" aliases a managed worktree belonging to a different repository.`
      );
    }
  }

  // P0-01 / R2-P0-03: Single-resolution project pinning check on the exact authorized worktree record!
  if (reqKeyNorm) {
    const actualRepoKey = normalizeWorkspaceKey(realRepoRoot);
    const storedRepoKey = row.repo_root_key ? normalizeWorkspaceKey(row.repo_root_key) : actualRepoKey;
    if (actualRepoKey !== reqKeyNorm || storedRepoKey !== reqKeyNorm) {
      throw new BridgeError(
        "PROJECT_SCOPE_DENIED",
        `Managed worktree "${resolvedPath}" belongs to repository "${realRepoRoot}", outside pinned project scope.`
      );
    }
  }

  return { row, resolvedPath, realRepoRoot };
}

async function listIgnoredWorktreeFiles(resolvedPath) {
  const res = await runGitAsync(
    ["--no-optional-locks", "ls-files", "--others", "--ignored", "--exclude-standard", "-z"],
    resolvedPath
  );
  if (res.exitCode !== 0 || res.stdoutOverflow || res.timedOut || res.cancelled) {
    throw new BridgeError(
      "GIT_ERROR",
      "Failed to enumerate ignored files in worktree; refusing default cleanup to prevent data loss.",
      { details: { worktreePath: resolvedPath, stdoutOverflow: Boolean(res.stdoutOverflow) } }
    );
  }
  return String(res.stdout || "")
    .split("\0")
    .map((p) => p.replace(/\\/g, "/").trim())
    .filter(Boolean);
}

/**
 * P0-04 / P1-01 / P1-02: Compute an exact, binary-safe, overflow-proof delivery snapshot of a worktree:
 * - Uses `--untracked-files=all` so nested new directories are enumerated file-by-file
 * - Writes tracked binary patch directly to a temp file (`--output`) to bypass 8 MiB stdout cap & UTF-8 mangling
 * - Computes SHA-256 digests of tracked patch + sorted regular untracked files manifest
 */
async function computeWorktreeDeliverySnapshot(resolvedPath, baseCommit, { keepPatchFile = false } = {}) {
  const randHex = crypto.randomBytes(6).toString("hex");
  const tmpPatchPath = path.join(getTmpDir(), `wt-snap-${process.pid}-${randHex}.patch`);
  const tmpStagedPatchPath = path.join(getTmpDir(), `wt-staged-${process.pid}-${randHex}.patch`);
  let patchCreated = false;
  let stagedCreated = false;
  try {
    const [statusRes, headRes, branchRes, diffRes, stagedDiffRes] = await Promise.all([
      runGitAsync(["--no-optional-locks", "status", "--porcelain=v1", "-z", "--untracked-files=all"], resolvedPath),
      runGitAsync(["rev-parse", "HEAD"], resolvedPath),
      runGitAsync(["rev-parse", "--abbrev-ref", "HEAD"], resolvedPath),
      runGitAsync(["diff", "--binary", `--output=${tmpPatchPath}`, baseCommit || "HEAD"], resolvedPath),
      // BLOCK-03: Independently snapshot Git index/staging area so staged-only changes cannot be lost!
      runGitAsync(["diff", "--cached", "--binary", `--output=${tmpStagedPatchPath}`], resolvedPath),
    ]);

    if (statusRes.exitCode !== 0 || statusRes.stdoutOverflow) {
      throw new BridgeError("GIT_ERROR", "Failed to read complete worktree git status.");
    }
    if (headRes.exitCode !== 0 || branchRes.exitCode !== 0) {
      throw new BridgeError("GIT_ERROR", "Failed to resolve worktree HEAD or branch.");
    }
    if (diffRes.exitCode !== 0 || diffRes.timedOut || diffRes.cancelled) {
      throw new BridgeError(
        "GIT_ERROR",
        `Failed to export binary patch from worktree: ${(diffRes.stderrTail || "").trim()}`
      );
    }
    if (stagedDiffRes.exitCode !== 0 || stagedDiffRes.timedOut || stagedDiffRes.cancelled) {
      throw new BridgeError(
        "GIT_ERROR",
        `Failed to export staged binary patch from worktree: ${(stagedDiffRes.stderrTail || "").trim()}`
      );
    }

    patchCreated = fs.existsSync(tmpPatchPath);
    stagedCreated = fs.existsSync(tmpStagedPatchPath);
    const patchSizeBytes = patchCreated ? fs.statSync(tmpPatchPath).size : 0;
    const stagedSizeBytes = stagedCreated ? fs.statSync(tmpStagedPatchPath).size : 0;
    const emptySha = crypto.createHash("sha256").update("").digest("hex");
    const workingPatchDigest = patchSizeBytes > 0 ? sha256File(tmpPatchPath) : emptySha;
    const stagedPatchDigest = stagedSizeBytes > 0 ? sha256File(tmpStagedPatchPath) : emptySha;
    // Combine working-tree patch digest + staged index patch digest so ANY staged-only edit invalidates snapshot!
    const patchDigest = crypto
      .createHash("sha256")
      .update(`${workingPatchDigest}:${stagedPatchDigest}`)
      .digest("hex");

    if (stagedCreated) {
      try {
        fs.unlinkSync(tmpStagedPatchPath);
      } catch {}
      stagedCreated = false;
    }

    const headCommit = (headRes.stdout || "").trim();
    const branch = (branchRes.stdout || "").trim();
    const entries = parsePorcelainZ(statusRes.stdout, resolvedPath);
    // A staged deletion followed by recreation may be reported as two rows (D + ??).
    const stagedPaths = new Set(entries.filter(e => e.code !== "??" && e.code[0] !== " ").map(e => e.relPath));
    const diverged = new Set(entries.filter(e => e.code[1] !== " " && stagedPaths.has(e.relPath)).map(e => e.relPath));
    // Porcelain omits ignored files recreated under a deleted/renamed path.
    // Probe only these paths, without following a junction in a parent directory.
    const retainedPaths = [];
    for (const entry of entries) {
      const removed = entry.code[0] === "R" ? entry.origPath : entry.code[0] === "D" ? entry.relPath : null;
      if (!removed) continue;
      try {
        const parent = path.dirname(removed);
        if (parent !== ".") assertNoSymlinkPathSegments(parent, resolvedPath);
        fs.lstatSync(path.join(resolvedPath, removed));
      } catch (err) {
        if (err.code === "ENOENT") continue;
        // Fail closed when a removed path cannot safely be inspected.
      }
      retainedPaths.push(removed);
      diverged.add(removed);
    }
    const divergedFiles = [...diverged];
    const untrackedEntries = entries.filter((e) => e.code === "??");
    const hasUncommittedTracked = entries.some((e) => e.code !== "??");
    const hasStagedChanges = stagedSizeBytes > 0 || entries.some((e) => e.code[0] !== " " && e.code[0] !== "?");

    const untrackedManifest = [];
    const unsafeUntracked = [];
    let snapshotComplete = true;
    let scannedUntrackedBytes = 0;
    const sortedUntracked = [...untrackedEntries].sort((a, b) => a.relPath.localeCompare(b.relPath));
    for (const uf of sortedUntracked) {
      if (untrackedManifest.length >= MAX_UNTRACKED_FILES_BUDGET) {
        snapshotComplete = false;
        unsafeUntracked.push({
          relPath: uf.relPath,
          reason: `Untracked file count exceeded safety budget (${MAX_UNTRACKED_FILES_BUDGET}).`,
        });
        break;
      }
      try {
        const verified = assertSafeRegularSourceFile(uf.relPath, resolvedPath);
        if (scannedUntrackedBytes + verified.lstat.size > MAX_UNTRACKED_TOTAL_BYTES_BUDGET) {
          snapshotComplete = false;
          unsafeUntracked.push({
            relPath: uf.relPath,
            reason: `Untracked files total size exceeded safety budget (${MAX_UNTRACKED_TOTAL_BYTES_BUDGET} bytes).`,
          });
          break;
        }
        scannedUntrackedBytes += verified.lstat.size;
        const fileHash = sha256File(verified.absPath);
        untrackedManifest.push({
          relPath: uf.relPath,
          absPath: verified.absPath,
          sha256: fileHash,
          sizeBytes: verified.lstat.size,
        });
      } catch (err) {
        unsafeUntracked.push({
          relPath: uf.relPath,
          reason: err?.message || String(err),
        });
      }
    }

    const untrackedDigest = crypto
      .createHash("sha256")
      .update(
        JSON.stringify(
          untrackedManifest.map((m) => [m.relPath, m.sha256])
        )
      )
      .digest("hex");

    const result = {
      headCommit,
      branch,
      hasNewCommits: Boolean(baseCommit && headCommit && headCommit !== baseCommit),
      hasUncommittedTracked,
      hasStagedChanges,
      divergedFiles,
      retainedPaths,
      entries,
      untrackedEntries,
      untrackedManifest,
      unsafeUntracked,
      snapshotComplete,
      patchSizeBytes,
      stagedSizeBytes,
      patchDigest,
      stagedPatchDigest,
      untrackedDigest,
      patchFilePath: keepPatchFile && patchCreated ? tmpPatchPath : null,
    };

    if (!keepPatchFile && patchCreated) {
      try {
        fs.unlinkSync(tmpPatchPath);
      } catch {}
    }
    return result;
  } catch (err) {
    if (patchCreated || fs.existsSync(tmpPatchPath)) {
      try {
        fs.unlinkSync(tmpPatchPath);
      } catch {}
    }
    if (stagedCreated || fs.existsSync(tmpStagedPatchPath)) {
      try {
        fs.unlinkSync(tmpStagedPatchPath);
      } catch {}
    }
    throw err;
  }
}

function worktreeMetadata(row) {
  return {
    kind: row.kind,
    baseline: JSON.parse(row.baseline_json || "null"),
    ...(row.kind === "integration" ? { sources: JSON.parse(row.sources_json || "[]") } : {}),
  };
}

export function listManagedWorktrees({ status, repo_root, limit = 50 } = {}) {
  const db = getDb();
  const where = [];
  const binds = [];
  if (status) {
    where.push("status = ?");
    binds.push(String(status));
  }
  if (repo_root && typeof repo_root === "string" && repo_root.trim()) {
    // P2-01: Filter by indexed repo_root_key in SQL BEFORE LIMIT!
    where.push("repo_root_key = ?");
    binds.push(normalizeWorkspaceKey(safeRealpath(repo_root.trim())));
  }
  const cap = Math.max(1, Math.min(200, Math.floor(Number(limit) || 50)));
  const rows = db
    .prepare(`
      SELECT * FROM worktrees
      ${where.length ? "WHERE " + where.join(" AND ") : ""}
      ORDER BY updated_at DESC
      LIMIT ?
    `)
    .all(...binds, cap);

  const items = [];
  for (const r of rows) {
    const activeJobs = getActiveJobsUsingWorktree(db, r);
    const ownerJob = r.owner_job_id
      ? db.prepare(`SELECT status, target, finished_at FROM jobs WHERE job_id = ?`).get(r.owner_job_id)
      : null;
    items.push({
      path: r.path,
      branch: r.branch,
      repoRoot: r.repo_root,
      baseCommit: r.base_commit,
      ...worktreeMetadata(r),
      ownerJobId: r.owner_job_id || null,
      ownerJobStatus: ownerJob?.status || null,
      ownerJobTarget: ownerJob?.target || null,
      ownerCaller: r.owner_caller,
      status: r.status,
      operation: r.operation || null,
      appliedAt: r.applied_at || null,
      existsOnDisk: fs.existsSync(r.path),
      activeJobCount: activeJobs.length,
      activeJobs,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    });
  }

  return {
    total: items.length,
    worktrees: items,
  };
}

export async function inspectManagedWorktree({
  job_id,
  worktree_path,
  include_patch = true,
  include_untracked = true,
  max_files = 100,
  max_diff_chars = 48000,
  max_untracked_preview_bytes = 8192,
  observe_only = false,
  required_project_key = null,
  onInspectVerified = null,
} = {}) {
  const { row, resolvedPath, realRepoRoot } = authorizeManagedWorktree({
    job_id,
    worktree_path,
    requireWrite: false,
    requiredProjectKey: required_project_key,
  });
  const db = getDb();
  const initialActiveJobs = getActiveJobsUsingWorktree(db, row);

  if (!fs.existsSync(resolvedPath)) {
    return {
      ok: false,
      existsOnDisk: false,
      path: resolvedPath,
      branch: row.branch,
      repoRoot: row.repo_root,
      baseCommit: row.base_commit,
      ...worktreeMetadata(row),
      ownerJobId: row.owner_job_id || null,
      status: row.status,
      activeJobs: initialActiveJobs,
      observeOnly: true,
      reason: "Worktree directory no longer exists on disk.",
    };
  }

  // R2-P0-01: Pure zero-write observe-only branch!
  // NEVER writes temp patch files (`--output`), NEVER runs `merge-tree --write-tree`, NEVER runs `apply --check`,
  // NEVER acquires locks or advances SQLite status, and passes SAFE_READONLY_GIT_FLAGS to EVERY git invocation.
  const observeMode = Boolean(observe_only || initialActiveJobs.length > 0);
  if (observeMode) {
    const baseCommit = row.base_commit || "HEAD";
    const diffCap = Math.max(1000, Math.min(120000, Math.floor(Number(max_diff_chars) || 48000)));
    const fileCap = Math.max(1, Math.min(500, Math.floor(Number(max_files) || 100)));

    const [
      statusRes,
      headRes,
      branchRes,
      commitsRes,
      commitCountRes,
      diffStatRes,
      nameStatusZRes,
      diffTextRes,
    ] = await Promise.all([
      runGitAsync([...SAFE_READONLY_GIT_FLAGS, "status", "--porcelain=v1", "-z", "--untracked-files=all"], resolvedPath),
      runGitAsync([...SAFE_READONLY_GIT_FLAGS, "rev-parse", "HEAD"], resolvedPath),
      runGitAsync([...SAFE_READONLY_GIT_FLAGS, "rev-parse", "--abbrev-ref", "HEAD"], resolvedPath),
      runGitAsync([...SAFE_READONLY_GIT_FLAGS, "log", `${baseCommit}..HEAD`, "--oneline", "--max-count=50"], resolvedPath),
      runGitAsync([...SAFE_READONLY_GIT_FLAGS, "rev-list", "--count", `${baseCommit}..HEAD`], resolvedPath),
      runGitAsync([...SAFE_READONLY_GIT_FLAGS, "diff", baseCommit, "--stat"], resolvedPath),
      runGitAsync([...SAFE_READONLY_GIT_FLAGS, "diff", baseCommit, "--name-status", "-z"], resolvedPath),
      include_patch
        ? runGitAsync([...SAFE_READONLY_GIT_FLAGS, "diff", baseCommit], resolvedPath)
        : Promise.resolve({ exitCode: 0, stdout: "", stdoutOverflow: false }),
    ]);

    const entries = statusRes.exitCode === 0 ? parsePorcelainZ(statusRes.stdout || "", resolvedPath) : [];
    const untrackedEntries = entries.filter((e) => e.code === "??");
    const headCommit = headRes.exitCode === 0 ? (headRes.stdout || "").trim() : null;
    const branch = branchRes.exitCode === 0 ? (branchRes.stdout || "").trim() : row.branch;
    const hasNewCommits = Boolean(headCommit && baseCommit && headCommit !== baseCommit);
    const hasUncommittedTracked = entries.some((e) => e.code !== "??");

    const commits =
      commitsRes.exitCode === 0
        ? (commitsRes.stdout || "")
            .split(/\r?\n/)
            .map((l) => l.trim())
            .filter(Boolean)
        : [];
    const totalCommitCount =
      commitCountRes.exitCode === 0 ? Number((commitCountRes.stdout || "").trim()) || commits.length : commits.length;

    const fileMap = new Map();
    if (nameStatusZRes.exitCode === 0) {
      const tokens = String(nameStatusZRes.stdout || "").split("\0");
      for (let i = 0; i < tokens.length; i++) {
        const statusTok = tokens[i];
        if (!statusTok) continue;
        const isRenameOrCopy = statusTok.startsWith("R") || statusTok.startsWith("C");
        const pathA = tokens[i + 1];
        const pathB = isRenameOrCopy ? tokens[i + 2] : null;
        i += isRenameOrCopy ? 2 : 1;
        const relPath = isRenameOrCopy ? pathB : pathA;
        if (!relPath) continue;
        const fileCheck = authorizeOpenableWorktreeFile(relPath, resolvedPath);
        fileMap.set(relPath, {
          code: statusTok,
          relPath,
          ...(isRenameOrCopy && pathA ? { origPath: pathA } : {}),
          openable: fileCheck.openable,
          absPath: fileCheck.absPath,
          untracked: false,
        });
      }
    }
    for (const entry of entries) {
      const isUntracked = entry.code === "??";
      if (!fileMap.has(entry.relPath)) {
        const fileCheck = authorizeOpenableWorktreeFile(entry.relPath, resolvedPath);
        fileMap.set(entry.relPath, {
          ...entry,
          openable: fileCheck.openable,
          absPath: fileCheck.absPath,
          untracked: isUntracked,
        });
      }
    }
    const allFiles = [...fileMap.values()];
    const filesTruncated = allFiles.length > fileCap;

    const untrackedPreviews = [];
    if (include_untracked && untrackedEntries.length > 0) {
      for (const uf of untrackedEntries.slice(0, 20)) {
        const fileCheck = authorizeOpenableWorktreeFile(uf.relPath, resolvedPath);
        untrackedPreviews.push({
          relPath: uf.relPath,
          openable: fileCheck.openable,
          absPath: fileCheck.absPath,
          ...buildSafeUntrackedPreview(uf.relPath, resolvedPath, max_untracked_preview_bytes),
        });
      }
    }

    const rawDiff =
      include_patch && diffTextRes.exitCode === 0
        ? redactSecrets(String(diffTextRes.stdout || ""))
        : "";
    const diffTruncated = Boolean(diffTextRes.stdoutOverflow || rawDiff.length > diffCap);
    const diff =
      rawDiff.length > diffCap
        ? rawDiff.slice(0, diffCap) + "\n...[diff truncated]..."
        : rawDiff;

    let mergePreflight = {
      checked: false,
      canApplyCleanly: null,
      observeOnlySkippedWriteChecks: true,
    };
    if (fs.existsSync(realRepoRoot)) {
      const [targetStatusRes, targetHeadRes, targetBranchRes, targetSymRefRes] = await Promise.all([
        runGitAsync([...SAFE_READONLY_GIT_FLAGS, "status", "--porcelain", "--untracked-files=all"], realRepoRoot),
        runGitAsync([...SAFE_READONLY_GIT_FLAGS, "rev-parse", "HEAD"], realRepoRoot),
        runGitAsync([...SAFE_READONLY_GIT_FLAGS, "rev-parse", "--abbrev-ref", "HEAD"], realRepoRoot),
        runGitAsync([...SAFE_READONLY_GIT_FLAGS, "symbolic-ref", "--quiet", "HEAD"], realRepoRoot),
      ]);
      const targetDirty =
        targetStatusRes.exitCode === 0 ? Boolean((targetStatusRes.stdout || "").trim()) : null;
      const targetHead = targetHeadRes.exitCode === 0 ? (targetHeadRes.stdout || "").trim() : null;
      const targetBranch =
        targetBranchRes.exitCode === 0 ? (targetBranchRes.stdout || "").trim() : null;
      let targetRef = null;
      let targetDetached = null;
      if (targetSymRefRes.exitCode === 0 && !targetSymRefRes.timedOut && !targetSymRefRes.cancelled && !targetSymRefRes.stdoutOverflow) {
        const refVal = (targetSymRefRes.stdout || "").trim();
        if (refVal) {
          targetRef = refVal;
          targetDetached = false;
        }
      } else if (
        targetSymRefRes.exitCode === 1 &&
        !targetSymRefRes.timedOut &&
        !targetSymRefRes.cancelled &&
        !targetSymRefRes.stdoutOverflow &&
        !(targetSymRefRes.stderrTail || "").trim() &&
        targetHead !== null
      ) {
        targetRef = null;
        targetDetached = true;
      }
      mergePreflight = {
        checked: false,
        observeOnlySkippedWriteChecks: true,
        targetRepoRoot: realRepoRoot,
        targetBranch,
        targetRef,
        targetDetached,
        targetHead,
        targetDirty,
        targetMovedSinceBase: Boolean(targetHead && row.base_commit && targetHead !== row.base_commit),
        hasNewCommits,
        hasUncommittedInWorktree: hasUncommittedTracked || untrackedEntries.length > 0,
        untrackedCount: untrackedEntries.length,
        unsafeUntrackedCount: 0,
        canApplyCleanly: null,
      };
    }

    return {
      ok: true,
      existsOnDisk: true,
      observeOnly: true,
      reviewable: false,
      includePatch: Boolean(include_patch),
      snapshotFingerprint: null,
      path: resolvedPath,
      branch,
      repoRoot: realRepoRoot,
      baseCommit: row.base_commit,
      ...worktreeMetadata(row),
      stagedWorktreeDivergence: false,
      divergedFiles: [],
      warning: null,
      headCommit,
      ownerJobId: row.owner_job_id || null,
      currentJobId: row.current_job_id || row.owner_job_id || null,
      status: row.status,
      activeJobs: initialActiveJobs,
      commitCount: totalCommitCount,
      commitsTruncated: totalCommitCount > commits.length,
      commits,
      totalFileCount: allFiles.length,
      filesTruncated,
      files: allFiles.slice(0, fileCap),
      untrackedCount: untrackedEntries.length,
      unsafeUntracked: [],
      snapshotComplete: false,
      untrackedPreviews,
      diffStat: diffStatRes.exitCode === 0 ? (diffStatRes.stdout || "").trim() : "",
      diffTruncated,
      diff,
      mergePreflight,
    };
  }

  let lockToken = null;
  let unlockRepo = null;
  let effectiveRow = row;
  let effectiveStatus = row.status;
  const activeJobs = [];
  let snap = null;

  // P1-R01: Acquire worktree lock and IMMEDIATELY enter try/finally covering repo lock, status CAS, snapshot, and callbacks
  // so ANY SQLite/Git/callback exception releases BOTH locks independently in reverse order!
  if (!observeMode) {
    const acquired = acquireWorktreeOperationLock(row.path, "inspecting");
    lockToken = acquired.token;
    effectiveRow = acquired.row;
  }

  try {
    if (!observeMode) {
      if (fs.existsSync(realRepoRoot)) {
        unlockRepo = await lockRepository(realRepoRoot, lockToken);
      }
      // P1-04: Advance preserved -> reviewing via atomic CAS INSIDE the try/finally lock guard
      if (effectiveRow.status === "preserved") {
        const upd = runInTransaction((txDb) =>
          txDb
            .prepare(
              `UPDATE worktrees SET status = 'reviewing', revision = revision + 1, updated_at = ? WHERE path = ? AND status = 'preserved' AND operation_token = ?`
            )
            .run(new Date().toISOString(), effectiveRow.path, lockToken)
        );
        if (upd.changes > 0) effectiveStatus = "reviewing";
      }
    }

    const baseCommit = effectiveRow.base_commit || "HEAD";
    snap = await computeWorktreeDeliverySnapshot(resolvedPath, baseCommit, {
      keepPatchFile: true,
    });
    const [commitsRes, commitCountRes, diffStatRes, nameStatusZRes] =
      await Promise.all([
        runGitAsync(["log", `${baseCommit}..HEAD`, "--oneline", "--max-count=50"], resolvedPath),
        runGitAsync(["rev-list", "--count", `${baseCommit}..HEAD`], resolvedPath),
        runGitAsync(["diff", baseCommit, "--stat"], resolvedPath),
        runGitAsync(["diff", baseCommit, "--name-status", "-z"], resolvedPath),
      ]);

    const commits =
      commitsRes.exitCode === 0
        ? (commitsRes.stdout || "")
            .split(/\r?\n/)
            .map((l) => l.trim())
            .filter(Boolean)
        : [];
    const totalCommitCount =
      commitCountRes.exitCode === 0 ? Number((commitCountRes.stdout || "").trim()) || commits.length : commits.length;

    const fileMap = new Map();
    if (nameStatusZRes.exitCode === 0) {
      const tokens = String(nameStatusZRes.stdout || "").split("\0");
      for (let i = 0; i < tokens.length; i++) {
        const statusTok = tokens[i];
        if (!statusTok) continue;
        const isRenameOrCopy = statusTok.startsWith("R") || statusTok.startsWith("C");
        const pathA = tokens[i + 1];
        const pathB = isRenameOrCopy ? tokens[i + 2] : null;
        i += isRenameOrCopy ? 2 : 1;
        const relPath = isRenameOrCopy ? pathB : pathA;
        if (!relPath) continue;
        const fileCheck = authorizeOpenableWorktreeFile(relPath, resolvedPath);
        fileMap.set(relPath, {
          code: statusTok,
          relPath,
          ...(isRenameOrCopy && pathA ? { origPath: pathA } : {}),
          openable: fileCheck.openable,
          absPath: fileCheck.absPath,
          untracked: false,
        });
      }
    }

    for (const entry of snap.entries) {
      const isUntracked = entry.code === "??";
      if (!fileMap.has(entry.relPath)) {
        const fileCheck = authorizeOpenableWorktreeFile(entry.relPath, resolvedPath);
        fileMap.set(entry.relPath, {
          ...entry,
          openable: fileCheck.openable,
          absPath: fileCheck.absPath,
          untracked: isUntracked,
        });
      }
    }

    const allFiles = [...fileMap.values()];
    const fileCap = Math.max(1, Math.min(500, Math.floor(Number(max_files) || 100)));
    const filesTruncated = allFiles.length > fileCap;

    const untrackedPreviews = [];
    if (include_untracked && snap.untrackedEntries.length > 0) {
      for (const uf of snap.untrackedEntries.slice(0, 20)) {
        const fileCheck = authorizeOpenableWorktreeFile(uf.relPath, resolvedPath);
        untrackedPreviews.push({
          relPath: uf.relPath,
          openable: fileCheck.openable,
          absPath: fileCheck.absPath,
          ...buildSafeUntrackedPreview(uf.relPath, resolvedPath, max_untracked_preview_bytes),
        });
      }
    }

    // P1-R02: Read diff preview directly from the EXACT locked snapshot patch file (zero second git diff drift!)
    const diffCap = Math.max(1000, Math.min(120000, Math.floor(Number(max_diff_chars) || 48000)));
    let rawDiff = "";
    let diffTruncated = false;
    if (include_patch && snap.patchFilePath && fs.existsSync(snap.patchFilePath)) {
      const fd = fs.openSync(snap.patchFilePath, "r");
      try {
        const maxReadBytes = diffCap * 4 + 1024;
        const buf = Buffer.alloc(Math.min(maxReadBytes, Math.max(1, snap.patchSizeBytes)));
        const n = snap.patchSizeBytes > 0 ? fs.readSync(fd, buf, 0, buf.length, 0) : 0;
        rawDiff = redactSecrets(buf.subarray(0, n).toString("utf8"));
        diffTruncated = snap.patchSizeBytes > n || rawDiff.length > diffCap;
      } finally {
        fs.closeSync(fd);
      }
    }
    const diff =
      rawDiff.length > diffCap
        ? rawDiff.slice(0, diffCap) + "\n...[diff truncated]..."
        : rawDiff;

    // P1-03 / P1-N02 / P1-N04 / P2-R01: Real read-only preflight check + strict targetRef & snapshotFingerprint
    let mergePreflight = { checked: false, canApplyCleanly: null };
    let snapshotFingerprint = null;
    if (fs.existsSync(realRepoRoot)) {
      const [targetStatusRes, targetHeadRes, targetBranchRes, targetSymRefRes] = await Promise.all([
        runGitAsync([...SAFE_READONLY_GIT_FLAGS, "status", "--porcelain", "--untracked-files=all"], realRepoRoot),
        runGitAsync([...SAFE_READONLY_GIT_FLAGS, "rev-parse", "HEAD"], realRepoRoot),
        runGitAsync([...SAFE_READONLY_GIT_FLAGS, "rev-parse", "--abbrev-ref", "HEAD"], realRepoRoot),
        runGitAsync([...SAFE_READONLY_GIT_FLAGS, "symbolic-ref", "--quiet", "HEAD"], realRepoRoot),
      ]);
      const targetDirty =
        targetStatusRes.exitCode === 0 ? Boolean((targetStatusRes.stdout || "").trim()) : null;
      const targetHead = targetHeadRes.exitCode === 0 ? (targetHeadRes.stdout || "").trim() : null;
      const targetBranch =
        targetBranchRes.exitCode === 0 ? (targetBranchRes.stdout || "").trim() : null;
      // P2-R01: Only accept exit 0 (attached symbolic ref) or quiet exit 1 (verified detached HEAD); treat Git errors as unknown (null)!
      let targetRef = null;
      let targetDetached = null;
      if (targetSymRefRes.exitCode === 0 && !targetSymRefRes.timedOut && !targetSymRefRes.cancelled && !targetSymRefRes.stdoutOverflow) {
        const refVal = (targetSymRefRes.stdout || "").trim();
        if (refVal) {
          targetRef = refVal;
          targetDetached = false;
        }
      } else if (
        targetSymRefRes.exitCode === 1 &&
        !targetSymRefRes.timedOut &&
        !targetSymRefRes.cancelled &&
        !targetSymRefRes.stdoutOverflow &&
        !(targetSymRefRes.stderrTail || "").trim() &&
        targetHead !== null
      ) {
        targetRef = null;
        targetDetached = true;
      }
      const targetIdentityKnown = targetHead !== null && targetDirty !== null && targetDetached !== null;
      const targetMoved = Boolean(targetHead && effectiveRow.base_commit && targetHead !== effectiveRow.base_commit);

      let canApplyCleanly = null;
      let conflictDetail = null;

      if (effectiveRow.kind === "integration" && !isCompleteIntegration(effectiveRow, snap)) {
        canApplyCleanly = false;
        conflictDetail = "Integration is incomplete or has changed. Rebuild and verify it.";
      } else if (snap.divergedFiles.length) {
        canApplyCleanly = false;
        conflictDetail = DIVERGENCE_WARNING;
      } else if (snap.unsafeUntracked.length > 0 || !snap.snapshotComplete) {
        canApplyCleanly = false;
        conflictDetail = `Unsafe or incomplete untracked path(s) detected: ${snap.unsafeUntracked.map((u) => u.relPath).join(", ")}`;
      } else if (targetDirty === true) {
        canApplyCleanly = false;
        conflictDetail = "Target repository has uncommitted local changes.";
      } else if (targetDirty === null) {
        canApplyCleanly = null;
        conflictDetail = "Could not inspect target repository cleanliness.";
      } else if (snap.hasNewCommits && !snap.entries.length && targetHead) {
        const merge = await runGitAsync(["merge-tree", "--write-tree", targetHead, snap.headCommit], realRepoRoot);
        canApplyCleanly = merge.exitCode === 0 && !merge.stdoutOverflow;
        if (!canApplyCleanly) conflictDetail = (merge.stderrTail || merge.stdout || "Merge check failed").trim().slice(0, 600);
      } else if (emptyTrackedPatch(snap)) {
        canApplyCleanly = false;
        conflictDetail = "Empty net patch cannot prove delivery of commits or tracked edits.";
      } else if (snap.patchSizeBytes === 0 && snap.untrackedEntries.length === 0) {
        canApplyCleanly = true;
      } else {
        // Real `git apply --check` on the binary snapshot patch file + collision check on untracked files!
        let patchOk = true;
        if (snap.patchSizeBytes > 0 && snap.patchFilePath) {
          const checkRes = await runGitAsync(["apply", "--check", snap.patchFilePath], realRepoRoot);
          if (checkRes.exitCode !== 0) {
            patchOk = false;
            conflictDetail = `Patch check failed: ${(checkRes.stderrTail || checkRes.stdout || "").trim().slice(0, 600)}`;
          }
        }
        let untrackedOk = true;
        if (patchOk && snap.untrackedManifest.length > 0) {
          for (const uf of snap.untrackedManifest) {
            try {
              assertSafeNewDestFile(uf.relPath, realRepoRoot);
            } catch (destErr) {
              untrackedOk = false;
              conflictDetail = destErr?.message || String(destErr);
              break;
            }
          }
        }
        canApplyCleanly = patchOk && untrackedOk;
      }

      if (targetIdentityKnown) {
        snapshotFingerprint = computeSnapshotFingerprint({
          targetRepoRoot: realRepoRoot,
          targetHead,
          targetDirty,
          targetRef,
          targetDetached,
          sources: [buildReviewSourceFromSnap(effectiveRow, snap)],
        });
      }

      mergePreflight = {
        checked: true,
        targetRepoRoot: realRepoRoot,
        targetBranch,
        targetRef,
        targetDetached,
        targetHead,
        targetDirty,
        targetMovedSinceBase: targetMoved,
        hasNewCommits: snap.hasNewCommits,
        hasUncommittedInWorktree: snap.hasUncommittedTracked || snap.untrackedEntries.length > 0,
        untrackedCount: snap.untrackedEntries.length,
        unsafeUntrackedCount: snap.unsafeUntracked.length,
        canApplyCleanly,
        ...(conflictDetail ? { conflictDetail } : {}),
      };
      // P1-N01 / P2-R01: Issue cleanup review ONLY when holding operation + repo locks AND target identity is verified!
      if (!observeMode && typeof onInspectVerified === "function" && targetIdentityKnown) {
        await onInspectVerified({
          row: effectiveRow,
          resolvedPath,
          root: realRepoRoot,
          snap,
          snapshotFingerprint,
          target: { targetHead, targetDirty, targetRef, targetDetached },
        });
      }
    }

    const reviewable = Boolean(
      !observeMode && include_patch && snap.snapshotComplete && snapshotFingerprint
    );

    return {
      ok: true,
      existsOnDisk: true,
      observeOnly: observeMode,
      reviewable,
      includePatch: Boolean(include_patch),
      snapshotFingerprint,
      path: resolvedPath,
      branch: snap.branch,
      repoRoot: realRepoRoot,
      baseCommit: effectiveRow.base_commit,
      ...worktreeMetadata(effectiveRow),
      stagedWorktreeDivergence: snap.divergedFiles.length > 0,
      divergedFiles: snap.divergedFiles,
      warning: snap.divergedFiles.length ? DIVERGENCE_WARNING : null,
      headCommit: snap.headCommit,
      ownerJobId: effectiveRow.owner_job_id || null,
      currentJobId: effectiveRow.current_job_id || effectiveRow.owner_job_id || null,
      status: effectiveStatus,
      activeJobs,
      commitCount: totalCommitCount,
      commitsTruncated: totalCommitCount > commits.length,
      commits,
      totalFileCount: allFiles.length,
      filesTruncated,
      files: allFiles.slice(0, fileCap),
      untrackedCount: snap.untrackedEntries.length,
      unsafeUntracked: snap.unsafeUntracked,
      snapshotComplete: snap.snapshotComplete,
      untrackedPreviews,
      diffStat: diffStatRes.exitCode === 0 ? (diffStatRes.stdout || "").trim() : "",
      diffTruncated,
      diff,
      mergePreflight,
    };
  } finally {
    try {
      discardPatch(snap);
    } finally {
      try {
        if (unlockRepo) await unlockRepo();
      } finally {
        if (lockToken) await releaseWorktreeOperationLock(row.path, lockToken);
      }
    }
  }
}

const DIVERGENCE_WARNING = "Index and working tree differ on staged paths. Reconcile or commit the staged content before delivery.";
const RECOVERY = "Earlier commits remain in place. Inspect target HEAD and status, resolve the conflict in the source and repeat dry_run. Review earlier commits before any manual revert.";

async function gitChecked(root, args, code = "GIT_ERROR") {
  const res = await runGitAsync(args, root);
  if (res.exitCode !== 0 || res.timedOut || res.cancelled || res.stdoutOverflow) {
    throw new BridgeError(code, (res.stderrTail || res.stdout || "Git command failed: " + args[0]).trim().slice(0, 800));
  }
  return res.stdout.trim();
}

function buildReviewSourceFromSnap(row, snap) {
  return {
    path: row.path,
    branch: snap?.branch ?? "",
    headCommit: snap?.headCommit ?? "",
    patchDigest: snap?.patchDigest ?? "",
    untrackedDigest: snap?.untrackedDigest ?? "",
    unsafeUntracked: snap?.unsafeUntracked ?? [],
    divergedFiles: snap?.divergedFiles ?? [],
    retainedPaths: snap?.retainedPaths ?? [],
    snapshotComplete: snap?.snapshotComplete !== false,
  };
}

async function targetState(root) {
  const [head, status, symRefRes] = await Promise.all([
    gitChecked(root, ["rev-parse", "--verify", "HEAD"]),
    gitChecked(root, ["--no-optional-locks", "status", "--porcelain=v1", "-z", "--untracked-files=all"]),
    runGitAsync(["symbolic-ref", "--quiet", "HEAD"], root),
  ]);
  // P2-R01: Fail-closed on symbolic-ref errors (exit 128, timeout, overflow, stderr); ONLY quiet exit 1 is detached HEAD!
  if (symRefRes.timedOut || symRefRes.cancelled || symRefRes.stdoutOverflow) {
    throw new BridgeError("GIT_ERROR", "Failed to determine target repository branch identity (symbolic-ref timed out or overflowed).");
  }
  if (symRefRes.exitCode === 0) {
    const refVal = (symRefRes.stdout || "").trim();
    if (!refVal) {
      throw new BridgeError("GIT_ERROR", "Target repository symbolic-ref returned empty branch name.");
    }
    return { targetHead: head, targetDirty: Boolean(status), targetRef: refVal, targetDetached: false };
  }
  if (symRefRes.exitCode === 1 && !(symRefRes.stderrTail || "").trim()) {
    return { targetHead: head, targetDirty: Boolean(status), targetRef: null, targetDetached: true };
  }
  throw new BridgeError(
    "GIT_ERROR",
    `Failed to read target repository symbolic-ref (exit=${symRefRes.exitCode}): ${(symRefRes.stderrTail || "").trim().slice(0, 300)}`
  );
}

function sameTargetIdentity(a, b) {
  return (
    a.targetHead === b.targetHead &&
    Boolean(a.targetDirty) === Boolean(b.targetDirty) &&
    (a.targetRef ?? null) === (b.targetRef ?? null) &&
    Boolean(a.targetDetached) === Boolean(b.targetDetached)
  );
}

async function requireCleanTarget(root, expectedHead) {
  const state = await targetState(root);
  if (state.targetDirty) {
    throw new BridgeError("WORKTREE_DIRTY_TARGET", "Commit or stash target changes before delivery.", {
      details: { repoRoot: root, ...state },
    });
  }
  if (expectedHead && state.targetHead !== expectedHead) {
    throw new BridgeError("WORKTREE_APPLY_CONFLICT", "Target HEAD changed. Repeat dry_run.", {
      details: { expectedHead, ...state },
    });
  }
  return state.targetHead;
}

function snapshotProof(snap) {
  return {
    headCommit: snap.headCommit, patchDigest: snap.patchDigest, untrackedDigest: snap.untrackedDigest,
  };
}

function matchesProof(snap, proof) {
  return snap.snapshotComplete !== false && !snap.divergedFiles.length && !snap.unsafeUntracked.length &&
    snap.headCommit === proof.headCommit && snap.patchDigest === proof.patchDigest &&
    snap.untrackedDigest === proof.untrackedDigest;
}

function validateStrategy(strategy, dryRun) {
  if (!["auto", "patch", "merge"].includes(strategy) || typeof dryRun !== "boolean") {
    throw new BridgeError("INVALID_ARGUMENTS", "Expected strategy auto, patch or merge and a boolean dry_run.");
  }
}

function emptySource(snap) {
  return !snap.hasNewCommits && !snap.hasUncommittedTracked && !snap.untrackedEntries.length;
}

function emptyTrackedPatch(snap) {
  return !snap.patchSizeBytes && (snap.hasNewCommits || snap.hasUncommittedTracked);
}

function deliveryStrategy(row, snap, strategy) {
  const dirty = snap.hasUncommittedTracked || snap.untrackedEntries.length > 0;
  if (snap.divergedFiles.length) {
    throw new BridgeError("WORKTREE_STAGED_DIVERGENCE", DIVERGENCE_WARNING, {
      retryable: false, details: { worktreePath: row.path, divergedFiles: snap.divergedFiles },
    });
  }
  if (snap.unsafeUntracked.length) {
    throw new BridgeError("WORKTREE_UNSAFE_PATH", "Unsafe untracked files cannot be delivered.", {
      details: { worktreePath: row.path, unsafeUntracked: snap.unsafeUntracked },
    });
  }
  const method = strategy === "auto" ? (snap.hasNewCommits && !dirty ? "merge" : "patch") : strategy;
  if (method === "patch" && emptyTrackedPatch(snap)) {
    throw new BridgeError("WORKTREE_APPLY_CONFLICT",
      "Empty net patch cannot prove delivery of commits or tracked edits. Reconcile the source history first.",
      { details: { worktreePath: row.path, headCommit: snap.headCommit } });
  }
  if (method === "merge" && dirty) {
    throw new BridgeError("WORKTREE_HAS_UNCOMMITTED_CHANGES", "Commit local changes first or use patch.", {
      details: { worktreePath: row.path, hasUncommittedTracked: snap.hasUncommittedTracked, untrackedCount: snap.untrackedEntries.length },
    });
  }
  if (snap.branch !== row.branch) {
    throw new BridgeError("WORKTREE_APPLY_CONFLICT", "Source is no longer on its registered branch.", {
      details: { worktreePath: row.path, expectedBranch: row.branch, actualBranch: snap.branch },
    });
  }
  return method;
}

async function revalidateSource(source, proof, method) {
  const { row, resolvedPath } = source;
  const snap = await computeWorktreeDeliverySnapshot(resolvedPath, row.base_commit);
  deliveryStrategy(row, snap, method);
  if (!matchesProof(snap, proof)) {
    throw new BridgeError("WORKTREE_APPLY_CONFLICT", "Source snapshot changed. Repeat dry_run.");
  }
  return snap;
}

async function commitSummary(root, from, to) {
  const lines = await gitChecked(root, ["log", "--oneline", "--max-count=50", from + ".." + to]);
  return lines ? redactSecrets(lines).split(/\r?\n/) : [];
}

// Share preflight and the last checks before writing. The caller alone decides whether to issue proofs.
async function deliverSnapshot(source, snap, method, root, before, dryRun, integrationOptions = null, beforeWrite = null) {
  const integrating = integrationOptions !== null;
  const conflict = "WORKTREE_APPLY_CONFLICT";
  const result = {
    ok: true, dryRun, strategy: method, path: source.resolvedPath, branch: source.row.branch,
    repoRoot: root, headCommit: snap.headCommit, baseCommit: source.row.base_commit,
    targetHeadBefore: before, targetHeadAfter: before, mergedCommits: [],
  };
  const merge = method === "merge";
  if (merge ? !snap.hasNewCommits : !snap.patchSizeBytes && !snap.untrackedManifest.length) {
    if (!dryRun) await beforeWrite?.();
    return { ...result, noOp: true, message: "No changes to deliver." };
  }
  let plannedCopies;
  if (merge) {
    const mergeTree = await gitChecked(root, ["merge-tree", "--write-tree", before, snap.headCommit], conflict);
    result.expectedTree = mergeTree.split(/\s/)[0];
    result.plannedCommits = await commitSummary(root, before, snap.headCommit);
  } else {
    plannedCopies = snap.untrackedManifest.map(uf => ({
      ...uf, destAbs: assertSafeNewDestFile(uf.relPath, root),
    }));
    if (snap.patchSizeBytes) await gitChecked(root, ["apply", "--check", snap.patchFilePath], conflict);
    result.patchBytes = snap.patchSizeBytes;
    result.untrackedFilesToCopy = plannedCopies.map(u => u.relPath);
  }
  if (dryRun) return { ...result, canApplyCleanly: true };

  if (beforeWrite) await beforeWrite();
  else {
    await revalidateSource(source, snap, method);
    await requireCleanTarget(root, before);
  }
  if (merge) {
    try {
      result.output = await gitChecked(root, [
        ...(integrationOptions || []), "merge", "--no-edit", "--no-squash",
        integrating ? "--no-ff" : "--ff", "--no-overwrite-ignore", snap.headCommit,
      ], conflict);
    } catch (err) {
      await runGitAsync([...(integrationOptions || []), "merge", "--abort"], root).catch(() => {});
      throw err;
    }
    const after = await verifyCommitTree(root, result.expectedTree);
    await gitChecked(root, ["merge-base", "--is-ancestor", snap.headCommit, after], conflict);
    return { ...result, targetHeadAfter: after, mergedCommits: result.plannedCommits, noOp: after === before };
  }
  await applyPatchAndCopies(root, source.resolvedPath, snap, plannedCopies, integrating);
  return { ...result, copiedUntrackedFiles: result.untrackedFilesToCopy };
}

async function applyPatchAndCopies(realRepoRoot, sourceRoot, snap, plannedCopies, integrating) {
  // P1-02: Apply patch + copy untracked files with deterministic rollback on mid-flight failure!
  let patchApplied = false;
  const createdFiles = [];
  const createdDirs = [];
  try {
    if (snap.patchSizeBytes > 0 && snap.patchFilePath) {
      const applyRes = await runGitAsync(["apply", ...(integrating ? ["--index"] : []), snap.patchFilePath], realRepoRoot);
      if (applyRes.exitCode !== 0) {
        throw new BridgeError(
          "WORKTREE_APPLY_CONFLICT",
          `git apply failed: ${(applyRes.stderrTail || applyRes.stdout || "").trim().slice(0, 600)}`,
          { details: { repoRoot: realRepoRoot } }
        );
      }
      patchApplied = true;
    }

    for (const item of plannedCopies) {
      // Re-verify safe destination immediately before creating parent dirs & copying
      assertSafeNewDestFile(item.relPath, realRepoRoot);
      const parentDir = path.dirname(item.destAbs);
      if (!fs.existsSync(parentDir)) {
        // Track missing directories we create so rollback cleans them up cleanly
        const missingChain = [];
        let probe = parentDir;
        while (probe && !fs.existsSync(probe) && isPathWithinRoot(probe, realRepoRoot) && probe !== realRepoRoot) {
          missingChain.push(probe);
          probe = path.dirname(probe);
        }
        fs.mkdirSync(parentDir, { recursive: true });
        createdDirs.push(...missingChain);
      }
      // Re-verify created parent realpath stays inside repo root
      const realParent = fs.realpathSync.native(parentDir);
      if (!isPathWithinRoot(realParent, realRepoRoot)) {
        throw new BridgeError("WORKTREE_UNSAFE_PATH", `Destination parent for "${item.relPath}" escaped target repo.`);
      }
      // Exclusive copy prevents overwriting files created concurrently!
      assertSafeRegularSourceFile(item.relPath, sourceRoot);
      fs.copyFileSync(item.absPath, item.destAbs, fs.constants.COPYFILE_EXCL);
      createdFiles.push(item.destAbs);
      if (sha256File(item.destAbs) !== item.sha256) throw new BridgeError("WORKTREE_APPLY_CONFLICT", "Untracked content changed during copy.");
    }
  } catch (applyErr) {
    // Precise rollback of ONLY files/patch created in this call
    for (const f of [...createdFiles].reverse()) {
      try {
        if (fs.existsSync(f)) fs.unlinkSync(f);
      } catch {}
    }
    for (const d of createdDirs) {
      try {
        if (fs.existsSync(d) && fs.readdirSync(d).length === 0) {
          fs.rmdirSync(d);
        }
      } catch {}
    }
    if (patchApplied && snap.patchFilePath) {
      try {
        await runGitAsync(["apply", "-R", ...(integrating ? ["--index"] : []), snap.patchFilePath], realRepoRoot);
      } catch {}
    }
    throw applyErr;
  }
}

export function issueProof(row, token, proof, targetHead, strategy, onCommit=null) {
  const now = new Date().toISOString();
  runInTransaction(db => {
    const result = db.prepare(`
      UPDATE worktrees SET status = 'applied', applied_source_head = ?, applied_patch_digest = ?,
        applied_untracked_digest = ?, applied_target_head = ?, applied_strategy = ?, applied_at = ?,
        revision = revision + 1, updated_at = ?
      WHERE path = ? AND operation_token = ?
    `).run(proof.headCommit, proof.patchDigest, proof.untrackedDigest, targetHead, strategy, now, now, row.path, token);
    if (!result.changes) throw new BridgeError("WORKTREE_OPERATION_BUSY", "Lost worktree operation lock.");
    onCommit?.(db);
  });
}

// Do not trust the original plan alone. A source may have been resumed, removed or edited during testing.
async function certifySources(sources, root, targetHead) {
  const results = [];
  for (const proof of sources) {
    let lock;
    try {
      const source = authorizeManagedWorktree({ worktree_path: proof.path, requireWrite: true });
      if (normalizeWorkspaceKey(source.realRepoRoot) !== normalizeWorkspaceKey(root)) {
        throw new BridgeError("WORKTREE_MISSING", "Source repository changed.");
      }
      lock = acquireWorktreeOperationLock(source.row.path, "certifying");
      await revalidateSource(source, proof, proof.strategy);
      issueProof(lock.row, lock.token, proof, targetHead, "integration");
      results.push({ path: proof.path, applied: true });
    } catch (err) {
      results.push({ path: proof.path, applied: false, reason: err.message });
    } finally {
      if (lock) await releaseWorktreeOperationLock(lock.row.path, lock.token);
    }
  }
  return results;
}

function isCompleteIntegration(row, snap) {
  const { sources } = worktreeMetadata(row);
  return sources?.length > 0 && sources.every(s => s.integrationCommit && s.integrationTree) &&
    sources.at(-1).integrationCommit === snap.headCommit &&
    !snap.hasUncommittedTracked && !snap.untrackedEntries.length;
}

function approvalHash(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function issueApproval(row, snap, state, strategy, ttlSec) {
  const approvalToken = crypto.randomBytes(32).toString("hex");
  const expiresAt = Date.now() + ttlSec * 1000;
  getDb().prepare(`INSERT INTO worktree_approvals
    (token_hash, worktree_path, source_head, source_patch_digest, source_untracked_digest,
     target_head, target_ref, target_detached, strategy, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(approvalHash(approvalToken), row.path, snap.headCommit, snap.patchDigest,
      snap.untrackedDigest, state.targetHead, state.targetRef ?? null, state.targetDetached ? 1 : 0, strategy, expiresAt);
  return { approval_token: approvalToken, expiresAt, worktreePath: row.path, strategy,
    sourceHead: snap.headCommit, targetHead: state.targetHead,
    targetRef: state.targetRef ?? null, targetDetached: Boolean(state.targetDetached) };
}

function checkApproval(value, row, strategy, snap, state, consume) {
  if (value == null || value === "") {
    const quoted = "'" + row.path.replaceAll("'", "''") + "'";
    const command = `agent-bridge worktree approve --worktree ${quoted} --strategy ${strategy} --json`;
    throw new BridgeError("APPROVAL_REQUIRED", `Ask the human operator to review and run: ${command}`,
      { retryable: false, details: { command } });
  }
  const hash = typeof value === "string" ? approvalHash(value) : "";
  const stale = runInTransaction(db => {
    const approval = db.prepare("SELECT * FROM worktree_approvals WHERE token_hash = ?").get(hash);
    const now = Date.now();
    if (!approval || approval.consumed_at !== null || approval.expires_at <= now ||
        approval.worktree_path !== row.path || approval.strategy !== strategy) {
      throw new BridgeError("APPROVAL_INVALID", "Invalid, expired, consumed or out-of-scope approval.", { retryable: false });
    }
    // P1-N04: Require exact target branch symbolic ref + detached match (legacy approvals without target_detached are rejected as stale)
    const missingBranchBinding = approval.target_detached === null || approval.target_detached === undefined;
    const targetBranchChanged = missingBranchBinding ||
      Boolean(approval.target_detached) !== Boolean(state.targetDetached) ||
      (approval.target_ref ?? null) !== (state.targetRef ?? null);
    const changed = state.targetDirty || state.targetHead !== approval.target_head ||
      targetBranchChanged ||
      snap.branch !== row.branch || !matchesProof(snap, {
        headCommit: approval.source_head, patchDigest: approval.source_patch_digest,
        untrackedDigest: approval.source_untracked_digest,
      });
    if (consume || changed) {
      db.prepare("UPDATE worktree_approvals SET consumed_at = ? WHERE token_hash = ?").run(now, hash);
    }
    return changed;
  });
  // Commit revocation even on drift, so reverting files cannot revive a stale token.
  if (stale) throw new BridgeError("APPROVAL_STALE", "Source or target (including target branch) changed. Review again and obtain a new approval.",
    { retryable: false });
}

// Issuance is never selected by MCP arguments.
export async function approveManagedWorktree({ job_id, worktree_path, strategy, ttlSec = 600 }) {
  if (!Number.isSafeInteger(ttlSec) || ttlSec < 1 || !Number.isSafeInteger(Date.now() + ttlSec * 1000) ||
      Boolean(job_id) === Boolean(worktree_path)) {
    throw new BridgeError("INVALID_ARGUMENTS", "Specify one worktree or job and a positive integer TTL in seconds.");
  }
  return withDeliveryLocks({ job_id, worktree_path, strategy, dry_run: true }, ttlSec);
}

export async function captureWorktreeReviewFingerprint({ job_id, worktree_path, requireWrite = false } = {}) {
  const source = authorizeManagedWorktree({ job_id, worktree_path, requireWrite });
  const { resolvedPath, realRepoRoot: root, row } = source;
  if (!fs.existsSync(resolvedPath) || !fs.existsSync(root)) {
    throw new BridgeError("WORKTREE_MISSING", "Worktree or target repository is missing.");
  }
  const target = await targetState(root);
  const snap = await computeWorktreeDeliverySnapshot(resolvedPath, row.base_commit);
  const snapshotFingerprint = computeSnapshotFingerprint({
    targetRepoRoot: root,
    targetHead: target.targetHead,
    targetDirty: target.targetDirty,
    targetRef: target.targetRef,
    targetDetached: target.targetDetached,
    sources: [buildReviewSourceFromSnap(row, snap)],
  });
  return {
    path: row.path,
    branch: snap.branch,
    headCommit: snap.headCommit,
    patchDigest: snap.patchDigest,
    untrackedDigest: snap.untrackedDigest,
    unsafeUntracked: snap.unsafeUntracked,
    divergedFiles: snap.divergedFiles,
    retainedPaths: snap.retainedPaths,
    snapshotComplete: snap.snapshotComplete,
    targetRepoRoot: root,
    targetHead: target.targetHead,
    targetDirty: target.targetDirty,
    targetRef: target.targetRef,
    targetDetached: target.targetDetached,
    snapshotFingerprint,
    status: row.status,
    kind: row.kind || "task",
  };
}

// Workflow revisions and reversal use the same repository and worktree
// exclusion as existing delivery operations.
export async function withCandidateLock(jobId,callback){
  const source=authorizeManagedWorktree({job_id:jobId,requireWrite:true});
  const {row,token}=acquireWorktreeOperationLock(source.row.path,"applying");
  let unlock;
  try {
    unlock=await lockRepository(source.realRepoRoot,token);
    if(row.current_job_id!==jobId) throw Error("Worktree writer changed");
    return await callback(row,source.realRepoRoot,token);
  }finally{
    try{if(unlock) await unlock();}finally{await releaseWorktreeOperationLock(row.path,token);}
  }
}

export async function applyManagedWorktree(args = {}) {
  return withDeliveryLocks(args);
}

async function withDeliveryLocks(
  {
    job_id,
    worktree_path,
    strategy = "auto",
    dry_run = true,
    approval_token,
    onPreflightVerified = null,
    onBeforeTargetCheck = null,
    onRecheck = null,
    onErrorRevokeReview = null,
  },
  issueTtl = null
) {
  validateStrategy(strategy, dry_run);
  const source = authorizeManagedWorktree({ job_id, worktree_path, requireWrite: true });
  const { resolvedPath, realRepoRoot: root } = source;
  if (!fs.existsSync(resolvedPath) || !fs.existsSync(root)) {
    throw new BridgeError("WORKTREE_MISSING", "Worktree or target repository is missing.");
  }
  const { token, row } = acquireWorktreeOperationLock(source.row.path, dry_run ? "preflight" : "applying");
  let unlock, snap, before, initialState;
  let beforeTargetCheckRan = false;
  try {
    unlock = await lockRepository(root, token);
    const needsApproval = () => {
      const policy = getSandboxPolicyInfo();
      if (policy.invalidApplyApproval || policy.corruptConfig) {
        throw new BridgeError("CONFIG_CORRUPT", "Invalid apply approval policy. Check AGENT_BRIDGE_APPLY_APPROVAL and configuration.");
      }
      return policy.applyApproval === "require_human" || approval_token !== undefined;
    };
    const state = await targetState(root);
    initialState = state;
    before = state.targetHead;
    snap = await computeWorktreeDeliverySnapshot(resolvedPath, row.base_commit, { keepPatchFile: true });
    if (!dry_run && typeof onBeforeTargetCheck === "function") {
      await onBeforeTargetCheck({ row, snap, target: state, root, strategy });
      beforeTargetCheckRan = true;
    }
    if (!dry_run && needsApproval()) checkApproval(approval_token, row, strategy, snap, state, false);
    if (state.targetDirty) {
      throw new BridgeError("WORKTREE_DIRTY_TARGET", "Commit or stash target changes before delivery.",
        { details: { repoRoot: root, ...state } });
    }
    const acceptance = await import("./workflow/acceptance.mjs");
    const workflowId = acceptance.workflowForWriter(getDb(),row.current_job_id,row.owner_job_id);
    // Only the two-phase delivery API supplies the in-process review consumer.
    // JSON clients of the legacy worktree_apply entry cannot pass a function.
    if (workflowId && !dry_run && typeof onRecheck !== "function") {
      throw Error("Use workflow deliver or the acceptance panel with a fresh delivery preview");
    }
    if(workflowId && strategy==="merge") throw Error("Use patch delivery to retain workflow rollback evidence");
    const method = deliveryStrategy(row, snap, workflowId?"patch":strategy);
    const guardCandidate=async (candidate,target,prepare)=>{
      if(!workflowId || issueTtl!==null) return;
      const fp=computeSnapshotFingerprint({
        targetRepoRoot:root,targetHead:target.targetHead,targetDirty:target.targetDirty,
        targetRef:target.targetRef,targetDetached:target.targetDetached,sources:[buildReviewSourceFromSnap(row,candidate)]
      });
      await acceptance.guardWorkflowDelivery(workflowId,row,root,fp,prepare);
    };
    await guardCandidate(snap,state,!dry_run);
    const { sources } = worktreeMetadata(row);
    if (row.kind === "integration" && !isCompleteIntegration(row, snap)) {
      throw new BridgeError("WORKTREE_APPLY_CONFLICT", "Integration is incomplete or changed after assembly. Rebuild and verify it before delivery.");
    }
    const recheck = async () => {
      const current = await computeWorktreeDeliverySnapshot(resolvedPath, row.base_commit);
      const target = await targetState(root);
      enforceSandboxPolicy("workspace-write");
      await guardCandidate(current,target,false);
      if (!dry_run && typeof onRecheck === "function") {
        await onRecheck({ row, snap: current, target, root, strategy });
      }
      if (!dry_run && needsApproval()) checkApproval(approval_token, row, strategy, current, target, true);
      deliveryStrategy(row, current, strategy);
      if (!matchesProof(current, snap) || !sameTargetIdentity(target, initialState)) {
        throw new BridgeError("WORKTREE_APPLY_CONFLICT", "Source or target (including target branch) changed. Repeat dry_run.");
      }
      if (workflowId && !dry_run && issueTtl === null) acceptance.beginDelivery(workflowId);
    };
    const result = await deliverSnapshot(source, snap, method, root, before, dry_run, null, recheck);
    if (issueTtl !== null) {
      await recheck();
      return issueApproval(row, snap, state, strategy, issueTtl);
    }
    if (dry_run) {
      const snapshotFingerprint = computeSnapshotFingerprint({
        targetRepoRoot: root,
        targetHead: state.targetHead,
        targetDirty: state.targetDirty,
        targetRef: state.targetRef,
        targetDetached: state.targetDetached,
        sources: [buildReviewSourceFromSnap(row, snap)],
      });
      const enriched = {
        ...result,
        targetRef: state.targetRef,
        targetDetached: state.targetDetached,
        snapshotFingerprint,
      };
      if (typeof onPreflightVerified === "function") {
        await onPreflightVerified({ row, snap, target: state, root, strategy, snapshotFingerprint, result: enriched });
      }
      return enriched;
    }
    if (result.noOp) return result;

    issueProof(row, token, snap, result.targetHeadAfter, method,
      workflowId ? db=>acceptance.commitDelivery(db,workflowId) : null);
    if (sources) result.sourceProofs = await certifySources(sources, root, result.targetHeadAfter);
    return { ...result, applied: true, status: "applied" };
  } catch (err) {
    // P1-N03: Any snapshot failure before drift check OR unsafe/conflict/dirty guard failure permanently revokes the review_id
    if (!dry_run && typeof onErrorRevokeReview === "function") {
      const code = err?.errorCode || "";
      const shouldRevoke =
        !beforeTargetCheckRan ||
        [
          "WORKTREE_UNSAFE_PATH",
          "WORKTREE_STAGED_DIVERGENCE",
          "WORKTREE_DIRTY_TARGET",
          "WORKTREE_APPLY_CONFLICT",
          "WORKTREE_HAS_UNCOMMITTED_CHANGES",
          "REVIEW_STALE",
          "GIT_ERROR",
        ].includes(code);
      if (shouldRevoke) {
        try {
          await onErrorRevokeReview(err);
        } catch {}
      }
    }
    if (err.errorCode === "WORKTREE_APPLY_CONFLICT") {
      const state = await targetState(root).catch(() => ({ targetHead: null, targetDirty: "unknown" }));
      err.details = {
        ...err.details, worktreePath: resolvedPath, targetHeadBefore: before, ...state,
        targetHeadAfter: state.targetHead,
        previousCommits: state.targetHead ? await commitSummary(root, row.base_commit, state.targetHead).catch(() => null) : null,
        recovery: RECOVERY,
      };
    }
    throw err;
  } finally {
    try {
      discardPatch(snap);
    } finally {
      try {
        if (unlock) await unlock();
      } finally {
        await releaseWorktreeOperationLock(row.path, token);
      }
    }
  }
}

function discardPatch(snap) {
  if (snap?.patchFilePath) {
    try { fs.unlinkSync(snap.patchFilePath); } catch {}
  }
}

function resolveIntegrationSources({ worktree_paths, job_ids, group_id }) {
  if ([worktree_paths, job_ids, group_id].filter(v => v !== undefined).length !== 1) {
    throw new BridgeError("INVALID_ARGUMENTS", "Supply exactly one of worktree_paths, job_ids or group_id.");
  }
  if (group_id !== undefined) {
    const jobs = getDb().prepare(`
      SELECT job_id, status, worktree_id, params_summary_json FROM jobs WHERE group_id = ? ORDER BY created_at, rowid
    `).all(validateGroupId(group_id));
    const pending = jobs.find(job => !job.worktree_id && ACTIVE_JOB_STATUS_LIST.has(job.status) &&
      JSON.parse(job.params_summary_json || "{}").worktree);
    if (pending) {
      throw new BridgeError("WORKTREE_ACTIVE_JOBS", "Waiting for a group worktree to be created.", {
        details: { activeJobId: pending.job_id },
      });
    }
    job_ids = jobs.filter(job => job.worktree_id).map(job => job.job_id);
  }
  const ids = worktree_paths !== undefined ? worktree_paths : job_ids;
  if (!Array.isArray(ids) || !ids.length || ids.some(id => typeof id !== "string" || !id.trim())) {
    throw new BridgeError("INVALID_ARGUMENTS", "Expected a nonempty list of worktrees.");
  }
  const unique = new Map();
  let target;
  for (const id of ids) {
    const source = authorizeManagedWorktree({
      ...(worktree_paths ? { worktree_path: id } : { job_id: id }), requireWrite: true,
    });
    const key = normalizeWorkspaceKey(source.realRepoRoot);
    target ??= key;
    if (key !== target) throw new BridgeError("INVALID_ARGUMENTS", "All sources must have the same target repository.");
    if (source.row.status === "cleaned" || !fs.existsSync(source.resolvedPath)) {
      throw new BridgeError("WORKTREE_MISSING", "Source worktree is missing: " + source.row.path);
    }
    if (source.row.kind === "integration") {
      throw new BridgeError("INVALID_ARGUMENTS", "Deliver an integration worktree directly with worktree_apply.");
    }
    unique.set(normalizeWorkspaceKey(source.resolvedPath), source);
  }
  return [...unique.values()];
}

async function verifyCommitTree(root, expectedTree) {
  const head = await gitChecked(root, ["rev-parse", "--verify", "HEAD"]);
  const actualTree = await gitChecked(root, ["rev-parse", "--verify", "HEAD^{tree}"]);
  if (actualTree !== expectedTree) {
    throw new BridgeError("WORKTREE_APPLY_CONFLICT", "Committed tree differs from the expected delivery tree.", {
      details: { expectedTree, actualTree, head },
    });
  }
  return requireCleanTarget(root, head);
}

async function commitIntegrationStep(root, source, snap, delivery, options) {
  // Merge commits were already checked against merge-tree in deliverSnapshot.
  if (delivery.strategy === "merge") {
    return { integrationCommit: delivery.targetHeadAfter, integrationTree: delivery.expectedTree };
  }
  // Force-add only explicitly verified untracked files, even if an earlier source added an ignore rule.
  if (snap.untrackedManifest.length) {
    const paths = path.join(getTmpDir(), "paths-" + crypto.randomUUID());
    try {
      fs.writeFileSync(paths, snap.untrackedManifest.map(file => file.relPath + "\0").join(""), { flag: "wx" });
      await gitChecked(root, [...options, "--literal-pathspecs", "add", "-f", "--pathspec-file-nul", "--pathspec-from-file=" + paths]);
    } finally {
      fs.rmSync(paths, { force: true });
    }
  }
  const integrationTree = await gitChecked(root, ["write-tree"]);
  await gitChecked(root, [...options, "commit", "-m", "Integrate " + source.row.branch], "WORKTREE_APPLY_CONFLICT");
  const integrationCommit = await verifyCommitTree(root, integrationTree);
  return { integrationCommit, integrationTree };
}

async function removePreview(root, preview) {
  const removed = await runGitAsync(["worktree", "remove", "--force", preview], root).catch(() => null);
  // A failed add may leave only a registration, only a directory, or neither.
  const listed = await runGitAsync(["worktree", "list", "--porcelain", "-z"], root).catch(() => null);
  const registered = listed?.exitCode !== 0 || listed.stdoutOverflow || listed.stdout.split("\0").some(field =>
    field.startsWith("worktree ") && normalizeWorkspaceKey(field.slice(9)) === normalizeWorkspaceKey(preview));
  if (registered || fs.existsSync(preview)) {
    throw new BridgeError("WORKTREE_CLEANUP_FAILED", "Cannot confirm removal of the integration preview.", {
      details: {
        previewPath: preview, repoRoot: root, reason: removed?.stderrTail?.trim(),
        recovery: "Inspect git worktree list and the preview path. Remove that temporary worktree before retrying.",
      },
    });
  }
}

export async function integrateManagedWorktrees(args = {}) {
  const {
    strategy = "auto",
    dry_run = true,
    onPreflightVerified = null,
    onBeforeTargetCheck = null,
    onRecheck = null,
    onErrorRevokeReview = null,
  } = args;
  validateStrategy(strategy, dry_run);
  const sources = resolveIntegrationSources(args);
  const root = sources[0].realRepoRoot;
  const token = "integrating-" + process.pid + "-" + crypto.randomUUID();
  const unlock = await lockRepository(root, token);
  const locks = [], plan = [], completed = [], skipped = [], selected = [], allSourceSnapshots = [];
  let integration, preview, targetHead, current;
  let beforeTargetCheckRan = false;
  try {
    for (const source of sources) locks.push(acquireWorktreeOperationLock(source.row.path, dry_run ? "preflight" : "integrating"));
    if (!dry_run){
      const {workflowForWriter}=await import("./workflow/acceptance.mjs");
      if(locks.some(({row})=>workflowForWriter(getDb(),row.current_job_id,row.owner_job_id)))
        throw Error("Workflow candidates require individual reviewed delivery");
    }
    const state = await targetState(root);
    for (const source of sources) {
      const snap = await computeWorktreeDeliverySnapshot(source.resolvedPath, source.row.base_commit);
      allSourceSnapshots.push({ row: source.row, snap });
    }
    if (!dry_run && typeof onBeforeTargetCheck === "function") {
      await onBeforeTargetCheck({ sources: allSourceSnapshots, target: state, root, strategy });
      beforeTargetCheckRan = true;
    }
    if (state.targetDirty) {
      throw new BridgeError("WORKTREE_DIRTY_TARGET", "Commit or stash target changes before delivery.", {
        details: { repoRoot: root, ...state },
      });
    }
    targetHead = state.targetHead;
    for (let idx = 0; idx < sources.length; idx++) {
      const source = sources[idx];
      const { snap } = allSourceSnapshots[idx];
      const method = deliveryStrategy(source.row, snap, strategy);
      if (emptySource(snap)) {
        skipped.push(source.row.path);
        continue;
      }
      selected.push(source);
      plan.push({
        path: source.row.path, type: method === "merge" ? "commit" : "patch+untracked",
        strategy: method, ...snapshotProof(snap), untrackedCount: snap.untrackedManifest.length,
      });
    }

    if (!dry_run && typeof onRecheck === "function") {
      await onRecheck({ sources: allSourceSnapshots, target: state, root, strategy });
    }
    if (!plan.length) {
      const noOpResult = { ok: true, dryRun: dry_run, noOp: true, plan, completed, skipped, targetHead };
      if (dry_run && typeof onPreflightVerified === "function") {
        await onPreflightVerified({ sources: allSourceSnapshots, target: state, root, strategy, result: noOpResult });
      }
      return noOpResult;
    }
    await requireCleanTarget(root, targetHead);
    // Detached rehearsal must not invoke checkout/merge/commit hooks or prompt for a signature.
    const options = dry_run ? [
      "-c", "core.hooksPath=" + path.join(getTmpDir(), "no-hooks-" + crypto.randomUUID()),
      "-c", "commit.gpgSign=false", "-c", "user.name=Agent Bridge", "-c", "user.email=preview@localhost",
    ] : [];
    if (dry_run) {
      preview = path.join(getTmpDir(), "integration-" + crypto.randomUUID());
      await gitChecked(root, [...options, "worktree", "add", "--detach", preview, targetHead]);
    } else {
      integration = await createManagedWorktree(root, "integration", { integration: { token, targetHead } });
    }
    const dest = preview || integration.path;
    let head = targetHead;
    for (const [i, source] of selected.entries()) {
      current = plan[i];
      const snap = await computeWorktreeDeliverySnapshot(source.resolvedPath, source.row.base_commit, { keepPatchFile: true });
      try {
        if (!matchesProof(snap, current)) {
          throw new BridgeError("WORKTREE_APPLY_CONFLICT", "Source changed since planning. Repeat dry_run.");
        }
        const delivery = await deliverSnapshot(source, snap, current.strategy, dest, head, false, options);
        if (delivery.noOp) {
          throw new BridgeError("WORKTREE_APPLY_CONFLICT", "No integration commit produced for a nonempty source.");
        }
        const verified = await commitIntegrationStep(dest, source, snap, delivery, options);
        head = verified.integrationCommit;
        completed.push({ ...current, ...verified });
      } finally {
        discardPatch(snap);
      }
    }
    current = null;
    await requireCleanTarget(root, targetHead);
    if (integration) {
      const saved = runInTransaction(db => db.prepare(`
        UPDATE worktrees SET sources_json = ?, status = 'preserved', revision = revision + 1, updated_at = ?
        WHERE path = ? AND operation_token = ?
      `).run(JSON.stringify(completed), new Date().toISOString(), integration.path, token));
      if (!saved.changes) throw new BridgeError("WORKTREE_OPERATION_BUSY", "Integration lock lost.");
    }
    const finalResult = {
      ok: true, dryRun: dry_run, canApplyCleanly: true, plan, completed, skipped, targetHead,
      ...(integration ? { path: integration.path, branch: integration.branch, headCommit: head, kind: "integration" } : {}),
    };
    if (dry_run && typeof onPreflightVerified === "function") {
      await onPreflightVerified({ sources: allSourceSnapshots, target: state, root, strategy, result: finalResult });
    }
    return finalResult;
  } catch (err) {
    if (!dry_run && typeof onErrorRevokeReview === "function") {
      const code = err?.errorCode || "";
      if (
        !beforeTargetCheckRan ||
        [
          "WORKTREE_UNSAFE_PATH",
          "WORKTREE_STAGED_DIVERGENCE",
          "WORKTREE_DIRTY_TARGET",
          "WORKTREE_APPLY_CONFLICT",
          "WORKTREE_HAS_UNCOMMITTED_CHANGES",
          "REVIEW_STALE",
          "GIT_ERROR",
        ].includes(code)
      ) {
        try {
          await onErrorRevokeReview(err);
        } catch {}
      }
    }
    if (integration) {
      // Keep partial results for diagnosis. Without a complete manifest they cannot be delivered.
      runInTransaction(db => db.prepare(`
        UPDATE worktrees SET status = 'cleanup_required', revision = revision + 1, updated_at = ?
        WHERE path = ? AND operation_token = ?
      `).run(new Date().toISOString(), integration.path, token));
    }
    if (!current) {
      if (integration) err.details = { ...err.details, integrationPath: integration.path, completed, recovery: RECOVERY };
      throw err;
    }
    const details = {
      ...err.details, plan, completed, failedIndex: completed.length + 1, failedSource: current.path,
      reason: err.message, targetHead, integrationPath: integration?.path ?? null,
      recovery: "Resolve in the source, repeat dry_run and rebuild. Inspect any retained partial worktree before cleanup.",
    };
    if (dry_run && err.errorCode === "WORKTREE_APPLY_CONFLICT") {
      return { ok: false, errorCode: err.errorCode, dryRun: true, canApplyCleanly: false, ...details };
    }
    throw new BridgeError(err.errorCode || "WORKTREE_APPLY_CONFLICT", "Integration step " + details.failedIndex + " failed: " + err.message, { details });
  } finally {
    try {
      if (preview) await removePreview(root, preview);
    } finally {
      if (integration) await releaseWorktreeOperationLock(integration.path, token);
      for (const lock of locks) await releaseWorktreeOperationLock(lock.row.path, lock.token);
      await unlock();
    }
  }
}

export async function cleanupManagedWorktree({
  job_id,
  worktree_path,
  force = false,
  onBeforeCleanup = null,
  onErrorRevokeReview = null,
} = {}) {
  // P0-01: cleanup ALWAYS requires `workspace-write` + `allowedRoots` authorization (`force` CANNOT bypass!)
  const { row, resolvedPath, realRepoRoot } = authorizeManagedWorktree({
    job_id,
    worktree_path,
    requireWrite: true,
  });

  // P0-03 / P2-R07: Exclusive worktree operation lock + target repo lock (when repo exists) prevents racing with active jobs, apply, inspect, or resume!
  const { token, row: lockedRow } = acquireWorktreeOperationLock(row.path, "cleaning");
  let unlockRepo = null;
  try {
    const repoExists = fs.existsSync(realRepoRoot);
    if (repoExists) {
      unlockRepo = await lockRepository(realRepoRoot, token);
    }
    assertNoInterruptedDelivery(getDb(), lockedRow);
    if (lockedRow.status === "cleaned" && !fs.existsSync(resolvedPath)) {
      return {
        ok: true,
        cleaned: true,
        alreadyCleaned: true,
        path: resolvedPath,
        branch: lockedRow.branch,
      };
    }

    const existsOnDisk = fs.existsSync(resolvedPath);

    // P1-04: Never falsely report `cleaned: true` if source repo is missing while worktree still exists!
    if (!repoExists && existsOnDisk) {
      runInTransaction((txDb) => {
        txDb
          .prepare(`UPDATE worktrees SET status = 'cleanup_required', revision = revision + 1, updated_at = ? WHERE path = ?`)
          .run(new Date().toISOString(), lockedRow.path);
      });
      if (typeof onErrorRevokeReview === "function") {
        try { await onErrorRevokeReview(); } catch {}
      }
      throw new BridgeError(
        "WORKTREE_CLEANUP_FAILED",
        `Source repository "${realRepoRoot}" no longer exists on disk; cannot safely unregister worktree "${resolvedPath}".`,
        { details: { worktreePath: resolvedPath, repoRoot: realRepoRoot } }
      );
    }

    // P0-04: Snapshot verification! Even `status === "applied"` MUST prove no post-apply edits occurred!
    let verifiedDeliveredSnapshot = false;
    let isCompletelyClean = false;
    let hasDeliveredWorkingTreeFiles = false;
    const branchRef = "refs/heads/" + lockedRow.branch;
    let expectedOid = null;
    let currentSnap = null;
    if (existsOnDisk && (!force || typeof onBeforeCleanup === "function")) {
      try {
        currentSnap = await computeWorktreeDeliverySnapshot(
          resolvedPath,
          lockedRow.base_commit || "HEAD",
          { keepPatchFile: false }
        );
      } catch (snapErr) {
        if (typeof onErrorRevokeReview === "function") {
          try { await onErrorRevokeReview(snapErr); } catch {}
        }
        if (!force) {
          throw new BridgeError(
            "WORKTREE_HAS_UNAPPLIED_CHANGES",
            `Cannot prove worktree "${resolvedPath}" is clean or unchanged since apply (Git state unreadable). Inspect first or pass force=true.`,
            { details: { worktreePath: resolvedPath, branch: lockedRow.branch } }
          );
        }
      }
    }

    if (typeof onBeforeCleanup === "function") {
      let target;
      try {
        target = repoExists
          ? await targetState(realRepoRoot)
          : { targetHead: "", targetDirty: false, targetRef: null, targetDetached: false };
      } catch (targetErr) {
        if (typeof onErrorRevokeReview === "function") {
          try { await onErrorRevokeReview(targetErr); } catch {}
        }
        throw targetErr;
      }
      await onBeforeCleanup({
        row: lockedRow,
        snap: currentSnap,
        target,
        root: realRepoRoot,
        existsOnDisk,
      });
    }

    if (existsOnDisk && !force) {
      if (currentSnap.retainedPaths.length) {
        throw new BridgeError("WORKTREE_STAGED_DIVERGENCE", DIVERGENCE_WARNING, {
          retryable: false, details: { worktreePath: resolvedPath, divergedFiles: currentSnap.divergedFiles },
        });
      }

      // P0-01: Default cleanup (force=false) MUST NOT silently delete untracked ignored files
      // (which `git status --untracked-files=all` omits and `git worktree remove --force` would destroy).
      const ignoredFiles = await listIgnoredWorktreeFiles(resolvedPath);
      if (ignoredFiles.length > 0) {
        throw new BridgeError(
          "WORKTREE_HAS_UNAPPLIED_CHANGES",
          `Worktree "${lockedRow.branch}" contains ${ignoredFiles.length} ignored file(s) not covered by delivery proof. Move/remove them or pass force=true to discard.`,
          {
            details: {
              worktreePath: resolvedPath,
              branch: lockedRow.branch,
              status: "cleanup_required",
              ignoredCount: ignoredFiles.length,
              ignoredFiles: ignoredFiles.slice(0, 50),
            },
          }
        );
      }

      // HEAD alone is not proof: the registered ref could have advanced while HEAD was detached.
      const attached = await runGitAsync(["symbolic-ref", "--quiet", "HEAD"], resolvedPath);
      const branchTip = await runGitAsync(["rev-parse", "--verify", branchRef], realRepoRoot);
      expectedOid = lockedRow.status === "applied" ? lockedRow.applied_source_head : lockedRow.base_commit;
      if (attached.exitCode !== 0 || attached.stdout.trim() !== branchRef ||
          branchTip.exitCode !== 0 || branchTip.stdout.trim() !== expectedOid || currentSnap.headCommit !== expectedOid) {
        throw new BridgeError("WORKTREE_HAS_UNAPPLIED_CHANGES", "Registered branch or commit no longer matches the cleanup proof.", {
          details: { worktreePath: resolvedPath, branch: lockedRow.branch, expectedOid, currentHead: currentSnap.headCommit },
        });
      }

      isCompletelyClean = emptySource(currentSnap);

      // Older builds could certify an empty patch despite undisclosed source history.
      const mixedSource = currentSnap.hasUncommittedTracked || currentSnap.untrackedEntries.length > 0;
      hasDeliveredWorkingTreeFiles = mixedSource;
      const patchProof = lockedRow.applied_strategy === "patch" ||
        (lockedRow.applied_strategy === "integration" && mixedSource);
      const matchesAppliedSnapshot = lockedRow.status === "applied" &&
        !(patchProof && emptyTrackedPatch(currentSnap)) &&
        matchesProof(currentSnap, {
          headCommit: lockedRow.applied_source_head,
          patchDigest: lockedRow.applied_patch_digest,
          untrackedDigest: lockedRow.applied_untracked_digest,
        });

      if (!isCompletelyClean && !matchesAppliedSnapshot) {
        throw new BridgeError(
          "WORKTREE_HAS_UNAPPLIED_CHANGES",
          lockedRow.status === "applied"
            ? `Worktree "${lockedRow.branch}" has new modifications after it was applied. Re-inspect/re-apply or pass force=true to discard.`
            : `Worktree "${lockedRow.branch}" has unapplied changes (newCommits=${currentSnap.hasNewCommits}, uncommittedTracked=${currentSnap.hasUncommittedTracked}, untracked=${currentSnap.untrackedEntries.length}). Apply via worktree_apply or pass force=true to discard.`,
          {
            details: {
              worktreePath: resolvedPath,
              branch: lockedRow.branch,
              divergedFiles: currentSnap.divergedFiles,
              hasNewCommits: currentSnap.hasNewCommits,
              untrackedCount: currentSnap.untrackedEntries.length,
              status: lockedRow.status,
            },
          }
        );
      }
      verifiedDeliveredSnapshot = matchesAppliedSnapshot;
    }

    // P1-N05: Only pass `--force` to `git worktree remove` when explicitly forced OR when an applied worktree
    // actually holds already-delivered working-tree/untracked files — AND re-verify the exact snapshot immediately
    // before force removal so late external edits trigger `cleanup_required` instead of silent data loss!
    const needsForceGitForDeliveredDirty = !force && verifiedDeliveredSnapshot && hasDeliveredWorkingTreeFiles;
    const useForceGit = Boolean(force || needsForceGitForDeliveredDirty);
    if (existsOnDisk && repoExists) {
      if (needsForceGitForDeliveredDirty && currentSnap) {
        const [finalSnap, finalIgnored] = await Promise.all([
          computeWorktreeDeliverySnapshot(
            resolvedPath,
            lockedRow.base_commit || "HEAD",
            { keepPatchFile: false }
          ),
          listIgnoredWorktreeFiles(resolvedPath),
        ]);
        if (
          finalIgnored.length > 0 ||
          !matchesProof(finalSnap, currentSnap) ||
          finalSnap.branch !== currentSnap.branch
        ) {
          runInTransaction((txDb) => {
            txDb
              .prepare(`UPDATE worktrees SET status = 'cleanup_required', revision = revision + 1, updated_at = ? WHERE path = ?`)
              .run(new Date().toISOString(), lockedRow.path);
          });
          throw new BridgeError(
            "WORKTREE_HAS_UNAPPLIED_CHANGES",
            finalIgnored.length > 0
              ? `Worktree "${lockedRow.branch}" gained ${finalIgnored.length} ignored file(s) right before cleanup; preserved as cleanup_required to prevent data loss.`
              : `Worktree "${lockedRow.branch}" changed concurrently right before cleanup; preserved as cleanup_required to prevent data loss.`,
            {
              details: {
                worktreePath: resolvedPath,
                branch: lockedRow.branch,
                status: "cleanup_required",
                ...(finalIgnored.length > 0
                  ? { ignoredCount: finalIgnored.length, ignoredFiles: finalIgnored.slice(0, 50) }
                  : {}),
              },
            }
          );
        }
      }
      const rmArgs = useForceGit
        ? ["worktree", "remove", "--force", resolvedPath]
        : ["worktree", "remove", resolvedPath];
      const rmRes = await runGitAsync(rmArgs, realRepoRoot);
      if (rmRes.exitCode !== 0 || fs.existsSync(resolvedPath)) {
        runInTransaction((txDb) => {
          txDb
            .prepare(`UPDATE worktrees SET status = 'cleanup_required', revision = revision + 1, updated_at = ? WHERE path = ?`)
            .run(new Date().toISOString(), lockedRow.path);
        });
        throw new BridgeError(
          "WORKTREE_CLEANUP_FAILED",
          `git worktree remove failed: ${(rmRes.stderrTail || rmRes.stdout || "").trim()}`,
          { details: { worktreePath: resolvedPath } }
        );
      }
    }

    // P1-04: Branch deletion MUST succeed (or branch must already not exist) before marking `cleaned`!
    let branchDeleted = false;
    if (lockedRow.branch && repoExists) {
      const existsBranchRes = await runGitAsync(
        ["show-ref", "--verify", "--quiet", `refs/heads/${lockedRow.branch}`],
        realRepoRoot
      );
      if (![0, 1].includes(existsBranchRes.exitCode)) {
        throw new BridgeError("WORKTREE_CLEANUP_FAILED", "Could not verify the registered branch after removal.");
      }
      if (existsBranchRes.exitCode === 0) {
        if (!force && !expectedOid) {
          throw new BridgeError("WORKTREE_HAS_UNAPPLIED_CHANGES", "Missing worktree. Cannot verify the registered branch for deletion.", {
            details: { worktreePath: resolvedPath, branch: lockedRow.branch },
          });
        }
        // Atomic compare-and-delete: never remove a ref advanced since verification.
        const brRes = await runGitAsync(force
          ? ["branch", "-D", lockedRow.branch]
          : ["update-ref", "--no-deref", "-d", branchRef, expectedOid], realRepoRoot);
        if (brRes.exitCode !== 0) {
          runInTransaction((txDb) => {
            txDb
              .prepare(`UPDATE worktrees SET status = 'cleanup_required', revision = revision + 1, updated_at = ? WHERE path = ?`)
              .run(new Date().toISOString(), lockedRow.path);
          });
          throw new BridgeError(
            "WORKTREE_CLEANUP_FAILED",
            `Worktree removed but git branch deletion failed for "${lockedRow.branch}": ${(brRes.stderrTail || brRes.stdout || "").trim()}`,
            { details: { worktreePath: resolvedPath, branch: lockedRow.branch } }
          );
        }
        branchDeleted = true;
      }
    }

    runInTransaction((txDb) => {
      txDb
        .prepare(`
          UPDATE worktrees
          SET status = 'cleaned', revision = revision + 1, updated_at = ?
          WHERE path = ? AND operation_token = ?
        `)
        .run(new Date().toISOString(), lockedRow.path, token);
    });

    return {
      ok: true,
      cleaned: true,
      path: resolvedPath,
      branch: lockedRow.branch,
      branchDeleted,
      previousStatus: lockedRow.status,
    };
  } finally {
    try {
      if (unlockRepo) await unlockRepo();
    } finally {
      await releaseWorktreeOperationLock(row.path, token);
    }
  }
}
