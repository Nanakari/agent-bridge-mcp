import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { getDb, runInTransaction } from "./db.mjs";
import { getWorktreesDir, getTmpDir, normalizeWorkspaceKey, redactSecrets } from "./paths.mjs";
import {
  assertConfigHealthyForExecution,
  enforceSandboxPolicy,
  assertPathWithinAllowedRoots,
  isPathWithinRoot,
  runGitAsync,
  inspectGitSummary,
} from "../core/execution.mjs";
import { BridgeError } from "./errors.mjs";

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

function parsePorcelainZ(rawStdout, rootDir) {
  const entries = [];
  const tokens = String(rawStdout || "").split("\0");
  for (let i = 0; i < tokens.length; i++) {
    const entry = tokens[i];
    if (!entry || entry.length < 4) continue;
    const code = entry.slice(0, 2);
    const relPath = entry.slice(3);
    let origPath = null;
    if (code[0] === "R" || code[0] === "C" || code[1] === "R" || code[1] === "C") {
      origPath = tokens[i + 1] || null;
      i++;
    }
    entries.push({
      code,
      relPath,
      ...(origPath ? { origPath } : {}),
      absPath: path.join(rootDir, relPath),
    });
  }
  return entries;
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
 * P0-03: Shared mutual-exclusion check for `submitJob` / `resumeJobSession` inside a BEGIN IMMEDIATE tx.
 * Refuses launching a job into a worktree currently undergoing `apply` or `cleanup`,
 * AND invalidates stale `applied` delivery proofs when a new job starts editing the worktree!
 */
export function reserveWorktreeForJobTx(db, wtPath, jobId) {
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
  if (row.operation) {
    const startedMs = Date.parse(row.operation_started_at || "") || 0;
    if (Date.now() - startedMs < OPERATION_STALE_MS) {
      throw new BridgeError(
        "WORKTREE_OPERATION_BUSY",
        `Worktree "${row.branch}" is currently locked by operation "${row.operation}". Retry after it finishes.`,
        { retryable: true, retryAfterMs: 3000, details: { worktreePath: row.path, operation: row.operation } }
      );
    }
  }
  // P0-04: Starting a resumed/new job on an `applied` worktree invalidates prior delivery snapshot!
  const now = new Date().toISOString();
  db.prepare(`
    UPDATE worktrees
    SET status = 'active',
        applied_source_head = NULL,
        applied_patch_digest = NULL,
        applied_untracked_digest = NULL,
        applied_target_head = NULL,
        applied_strategy = NULL,
        applied_at = NULL,
        revision = revision + 1,
        updated_at = ?
    WHERE path = ?
  `).run(now, row.path);
  if (jobId) {
    db.prepare(`UPDATE jobs SET worktree_id = ? WHERE job_id = ?`).run(row.path, jobId);
  }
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
    if (row.operation) {
      const startedMs = Date.parse(row.operation_started_at || "") || 0;
      if (Date.now() - startedMs < OPERATION_STALE_MS) {
        throw new BridgeError(
          "WORKTREE_OPERATION_BUSY",
          `Worktree "${row.branch}" is currently busy with "${row.operation}".`,
          { retryable: true, retryAfterMs: 3000, details: { worktreePath: row.path, operation: row.operation } }
        );
      }
    }
    const upd = db
      .prepare(`
        UPDATE worktrees
        SET operation = ?, operation_token = ?, operation_started_at = ?,
            revision = revision + 1, updated_at = ?
        WHERE path = ? AND revision = ?
      `)
      .run(operation, token, now, now, row.path, row.revision);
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
  try {
    runInTransaction((db) => {
      db.prepare(`
        UPDATE worktrees
        SET operation = NULL, operation_token = NULL, operation_started_at = NULL, updated_at = ?
        WHERE path = ? AND operation_token = ?
      `).run(new Date().toISOString(), wtPath, token);
    });
  } catch {}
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
export function authorizeManagedWorktree({ job_id, worktree_path, requireWrite = false } = {}) {
  assertConfigHealthyForExecution();
  if (requireWrite) {
    enforceSandboxPolicy("workspace-write");
  }

  const db = getDb();
  let row = null;
  if (worktree_path && typeof worktree_path === "string" && worktree_path.trim()) {
    const targetNorm = normalizePathCompare(safeRealpath(worktree_path.trim()));
    const rows = db.prepare(`SELECT * FROM worktrees ORDER BY created_at DESC`).all();
    row = rows.find((r) => normalizePathCompare(safeRealpath(r.path)) === targetNorm) || null;
  } else if (job_id && typeof job_id === "string" && job_id.trim()) {
    const jid = job_id.trim();
    const jobRow = db
      .prepare(`SELECT worktree_id, params_summary_json, meta_json FROM jobs WHERE job_id = ?`)
      .get(jid);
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
        return authorizeManagedWorktree({ worktree_path: candidatePath, requireWrite });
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

  const realBase = fs.realpathSync.native(getWorktreesDir());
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

  return { row, resolvedPath, realRepoRoot };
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
      runGitAsync(["status", "--porcelain=v1", "-z", "--untracked-files=all"], resolvedPath),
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
    const untrackedEntries = entries.filter((e) => e.code === "??");
    const hasUncommittedTracked = entries.some((e) => e.code !== "??");
    const hasStagedChanges = stagedSizeBytes > 0 || entries.some((e) => e.code[0] !== " " && e.code[0] !== "?");

    const untrackedManifest = [];
    const unsafeUntracked = [];
    for (const uf of [...untrackedEntries].sort((a, b) => a.relPath.localeCompare(b.relPath))) {
      try {
        const verified = assertSafeRegularSourceFile(uf.relPath, resolvedPath);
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
      entries,
      untrackedEntries,
      untrackedManifest,
      unsafeUntracked,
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
} = {}) {
  const { row, resolvedPath, realRepoRoot } = authorizeManagedWorktree({
    job_id,
    worktree_path,
    requireWrite: false,
  });
  const db = getDb();
  const activeJobs = getActiveJobsUsingWorktree(db, row);

  if (!fs.existsSync(resolvedPath)) {
    return {
      ok: false,
      existsOnDisk: false,
      path: resolvedPath,
      branch: row.branch,
      repoRoot: row.repo_root,
      baseCommit: row.base_commit,
      ownerJobId: row.owner_job_id || null,
      status: row.status,
      activeJobs,
      reason: "Worktree directory no longer exists on disk.",
    };
  }

  // P1-04: Advance preserved -> reviewing via atomic CAS when inspected with no active jobs
  let effectiveStatus = row.status;
  if (row.status === "preserved" && activeJobs.length === 0) {
    const upd = runInTransaction((txDb) =>
      txDb
        .prepare(
          `UPDATE worktrees SET status = 'reviewing', revision = revision + 1, updated_at = ? WHERE path = ? AND status = 'preserved'`
        )
        .run(new Date().toISOString(), row.path)
    );
    if (upd.changes > 0) effectiveStatus = "reviewing";
  }

  const baseCommit = row.base_commit || "HEAD";
  const snap = await computeWorktreeDeliverySnapshot(resolvedPath, baseCommit, {
    keepPatchFile: true,
  });

  try {
    const [commitsRes, commitCountRes, diffStatRes, nameStatusZRes, textDiffRes] =
      await Promise.all([
        runGitAsync(["log", `${baseCommit}..HEAD`, "--oneline", "--max-count=50"], resolvedPath),
        runGitAsync(["rev-list", "--count", `${baseCommit}..HEAD`], resolvedPath),
        runGitAsync(["diff", baseCommit, "--stat"], resolvedPath),
        runGitAsync(["diff", baseCommit, "--name-status", "-z"], resolvedPath),
        include_patch
          ? runGitAsync(["diff", baseCommit], resolvedPath)
          : Promise.resolve({ exitCode: 0, stdout: "", stdoutOverflow: false }),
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
        fileMap.set(relPath, {
          code: statusTok,
          relPath,
          ...(isRenameOrCopy && pathA ? { origPath: pathA } : {}),
          absPath: path.join(resolvedPath, relPath),
          untracked: false,
        });
      }
    }

    for (const entry of snap.entries) {
      const isUntracked = entry.code === "??";
      if (!fileMap.has(entry.relPath)) {
        fileMap.set(entry.relPath, {
          ...entry,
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
        untrackedPreviews.push({
          relPath: uf.relPath,
          absPath: uf.absPath,
          ...buildSafeUntrackedPreview(uf.relPath, resolvedPath, max_untracked_preview_bytes),
        });
      }
    }

    const diffCap = Math.max(1000, Math.min(120000, Math.floor(Number(max_diff_chars) || 48000)));
    const rawDiff = textDiffRes.exitCode === 0 ? redactSecrets(textDiffRes.stdout || "") : "";
    const diffTruncated = rawDiff.length > diffCap || Boolean(textDiffRes.stdoutOverflow);
    const diff =
      rawDiff.length > diffCap
        ? rawDiff.slice(0, diffCap) + "\n...[diff truncated]..."
        : rawDiff;

    // P1-03: Real read-only preflight check decoupled from `include_patch`!
    // Never falsely reports `canApplyCleanly: true` when verification was skipped or failed!
    let mergePreflight = { checked: false, canApplyCleanly: null };
    if (fs.existsSync(realRepoRoot)) {
      const [targetStatusRes, targetHeadRes, targetBranchRes] = await Promise.all([
        runGitAsync(["status", "--porcelain"], realRepoRoot),
        runGitAsync(["rev-parse", "HEAD"], realRepoRoot),
        runGitAsync(["rev-parse", "--abbrev-ref", "HEAD"], realRepoRoot),
      ]);
      const targetDirty =
        targetStatusRes.exitCode === 0 ? Boolean((targetStatusRes.stdout || "").trim()) : null;
      const targetHead = targetHeadRes.exitCode === 0 ? (targetHeadRes.stdout || "").trim() : null;
      const targetBranch =
        targetBranchRes.exitCode === 0 ? (targetBranchRes.stdout || "").trim() : null;
      const targetMoved = Boolean(targetHead && row.base_commit && targetHead !== row.base_commit);

      let canApplyCleanly = null;
      let conflictDetail = null;

      if (snap.unsafeUntracked.length > 0) {
        canApplyCleanly = false;
        conflictDetail = `Unsafe untracked path(s) detected: ${snap.unsafeUntracked.map((u) => u.relPath).join(", ")}`;
      } else if (targetDirty === true) {
        canApplyCleanly = false;
        conflictDetail = "Target repository has uncommitted local changes.";
      } else if (targetDirty === null) {
        canApplyCleanly = null;
        conflictDetail = "Could not inspect target repository cleanliness.";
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

      mergePreflight = {
        checked: true,
        targetRepoRoot: realRepoRoot,
        targetBranch,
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
    }

    return {
      ok: true,
      existsOnDisk: true,
      path: resolvedPath,
      branch: snap.branch,
      repoRoot: realRepoRoot,
      baseCommit: row.base_commit,
      headCommit: snap.headCommit,
      ownerJobId: row.owner_job_id || null,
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
      untrackedPreviews,
      diffStat: diffStatRes.exitCode === 0 ? (diffStatRes.stdout || "").trim() : "",
      diffTruncated,
      diff,
      mergePreflight,
    };
  } finally {
    if (snap.patchFilePath && fs.existsSync(snap.patchFilePath)) {
      try {
        fs.unlinkSync(snap.patchFilePath);
      } catch {}
    }
  }
}

export async function applyManagedWorktree({
  job_id,
  worktree_path,
  strategy = "auto",
  dry_run = true,
} = {}) {
  const { row, resolvedPath, realRepoRoot } = authorizeManagedWorktree({
    job_id,
    worktree_path,
    requireWrite: true,
  });

  if (!fs.existsSync(resolvedPath)) {
    throw new BridgeError("WORKTREE_MISSING", `Worktree directory "${resolvedPath}" does not exist on disk.`);
  }
  if (!fs.existsSync(realRepoRoot)) {
    throw new BridgeError("WORKTREE_MISSING", `Target repository "${realRepoRoot}" does not exist on disk.`);
  }

  // P0-03: Acquire exclusive worktree operation lock (checks active jobs + concurrent apply/cleanup/resume!)
  const { token } = acquireWorktreeOperationLock(row.path, dry_run ? "preflight" : "applying");
  let snap = null;
  try {
    const targetStatus = await runGitAsync(["status", "--porcelain"], realRepoRoot);
    if (targetStatus.exitCode !== 0) {
      throw new BridgeError("GIT_ERROR", `Failed to inspect target repository "${realRepoRoot}".`);
    }
    if ((targetStatus.stdout || "").trim()) {
      throw new BridgeError(
        "WORKTREE_DIRTY_TARGET",
        `Target repository "${realRepoRoot}" has uncommitted changes. Commit or stash them before applying worktree "${row.branch}".`,
        { details: { worktreePath: resolvedPath, repoRoot: realRepoRoot } }
      );
    }

    snap = await computeWorktreeDeliverySnapshot(resolvedPath, row.base_commit || "HEAD", {
      keepPatchFile: true,
    });

    if (snap.unsafeUntracked.length > 0) {
      throw new BridgeError(
        "WORKTREE_UNSAFE_PATH",
        `Refusing apply due to unsafe untracked file(s) (symlink/junction/non-regular): ${snap.unsafeUntracked.map((u) => u.relPath).join(", ")}`,
        { details: { worktreePath: resolvedPath, unsafeUntracked: snap.unsafeUntracked } }
      );
    }

    const hasUncommittedAny = snap.hasUncommittedTracked || snap.untrackedEntries.length > 0;
    const resolvedStrategy =
      strategy === "auto"
        ? snap.hasNewCommits && !hasUncommittedAny
          ? "merge"
          : "patch"
        : strategy;

    if (!["merge", "patch"].includes(resolvedStrategy)) {
      throw new BridgeError(
        "INVALID_ARGUMENTS",
        `Unsupported strategy "${resolvedStrategy}". Expected "auto", "merge", or "patch".`
      );
    }

    if (resolvedStrategy === "merge") {
      // P0-04 Scenario A: Explicit merge MUST refuse if uncommitted tracked or untracked files exist!
      if (hasUncommittedAny) {
        throw new BridgeError(
          "WORKTREE_HAS_UNCOMMITTED_CHANGES",
          `Worktree "${row.branch}" has uncommitted or untracked changes that would NOT be delivered by strategy="merge". Commit them first or use strategy="patch".`,
          {
            details: {
              worktreePath: resolvedPath,
              hasUncommittedTracked: snap.hasUncommittedTracked,
              untrackedCount: snap.untrackedEntries.length,
            },
          }
        );
      }
      // P0-04 Scenario C: Verify worktree branch matches registered branch and merge immutable OID `snap.headCommit`!
      if (row.branch && snap.branch !== row.branch) {
        throw new BridgeError(
          "WORKTREE_APPLY_CONFLICT",
          `Worktree HEAD is on branch "${snap.branch}" instead of registered "${row.branch}". Refusing ambiguous merge.`,
          { details: { worktreePath: resolvedPath, expectedBranch: row.branch, actualBranch: snap.branch } }
        );
      }
      if (!snap.hasNewCommits) {
        return {
          ok: true,
          dryRun: Boolean(dry_run),
          strategy: "merge",
          noOp: true,
          message: "Worktree has no new commits to merge.",
          path: resolvedPath,
          branch: row.branch,
          repoRoot: realRepoRoot,
        };
      }

      const targetHeadRes = await runGitAsync(["rev-parse", "HEAD"], realRepoRoot);
      const targetHead = (targetHeadRes.stdout || "").trim();
      const mtRes = await runGitAsync(["merge-tree", "--write-tree", targetHead, snap.headCommit], realRepoRoot);
      if (mtRes.exitCode !== 0) {
        throw new BridgeError(
          "WORKTREE_APPLY_CONFLICT",
          `Merge conflict detected between target HEAD and commit ${snap.headCommit}: ${(mtRes.stderrTail || mtRes.stdout || "").trim().slice(0, 600)}`,
          { details: { worktreePath: resolvedPath, branch: row.branch, headCommit: snap.headCommit } }
        );
      }

      if (dry_run) {
        return {
          ok: true,
          dryRun: true,
          strategy: "merge",
          canApplyCleanly: true,
          path: resolvedPath,
          branch: row.branch,
          repoRoot: realRepoRoot,
          headCommit: snap.headCommit,
          baseCommit: row.base_commit,
          hint: "Preflight merge check passed with zero conflicts. Re-run with dry_run=false to apply.",
        };
      }

      // Merge immutable verified commit OID (never mutable branch ref!)
      const mergeRes = await runGitAsync(["merge", "--no-edit", snap.headCommit], realRepoRoot);
      if (mergeRes.exitCode !== 0) {
        await runGitAsync(["merge", "--abort"], realRepoRoot);
        throw new BridgeError(
          "WORKTREE_APPLY_CONFLICT",
          `git merge failed and was aborted: ${(mergeRes.stderrTail || mergeRes.stdout || "").trim().slice(0, 600)}`,
          { details: { worktreePath: resolvedPath, headCommit: snap.headCommit } }
        );
      }

      const newTargetHeadRes = await runGitAsync(["rev-parse", "HEAD"], realRepoRoot);
      const newTargetHead = (newTargetHeadRes.stdout || "").trim() || targetHead;
      const now = new Date().toISOString();
      runInTransaction((txDb) => {
        txDb
          .prepare(`
            UPDATE worktrees
            SET status = 'applied',
                applied_source_head = ?,
                applied_patch_digest = ?,
                applied_untracked_digest = ?,
                applied_target_head = ?,
                applied_strategy = 'merge',
                applied_at = ?,
                revision = revision + 1,
                updated_at = ?
            WHERE path = ? AND operation_token = ?
          `)
          .run(
            snap.headCommit,
            snap.patchDigest,
            snap.untrackedDigest,
            newTargetHead,
            now,
            now,
            row.path,
            token
          );
      });

      return {
        ok: true,
        dryRun: false,
        applied: true,
        strategy: "merge",
        path: resolvedPath,
        branch: row.branch,
        repoRoot: realRepoRoot,
        headCommit: snap.headCommit,
        status: "applied",
        output: (mergeRes.stdout || "").trim(),
      };
    }

    // Strategy: "patch" — binary-safe tracked patch file + symlink-safe exclusive untracked copy + rollback on failure
    if (snap.patchSizeBytes === 0 && snap.untrackedManifest.length === 0) {
      return {
        ok: true,
        dryRun: Boolean(dry_run),
        strategy: "patch",
        noOp: true,
        message: "Worktree has no tracked diffs or untracked files to apply.",
        path: resolvedPath,
        branch: row.branch,
        repoRoot: realRepoRoot,
      };
    }

    // Validate ALL untracked destinations up-front (no symlink/junction/collision!)
    const plannedCopies = [];
    for (const uf of snap.untrackedManifest) {
      const destAbs = assertSafeNewDestFile(uf.relPath, realRepoRoot);
      plannedCopies.push({ ...uf, destAbs });
    }

    if (snap.patchSizeBytes > 0 && snap.patchFilePath) {
      const checkRes = await runGitAsync(["apply", "--check", snap.patchFilePath], realRepoRoot);
      if (checkRes.exitCode !== 0) {
        throw new BridgeError(
          "WORKTREE_APPLY_CONFLICT",
          `Patch preflight check failed: ${(checkRes.stderrTail || checkRes.stdout || "").trim().slice(0, 600)}`,
          { details: { worktreePath: resolvedPath, branch: row.branch } }
        );
      }
    }

    if (dry_run) {
      return {
        ok: true,
        dryRun: true,
        strategy: "patch",
        canApplyCleanly: true,
        path: resolvedPath,
        branch: row.branch,
        repoRoot: realRepoRoot,
        patchBytes: snap.patchSizeBytes,
        untrackedFilesToCopy: plannedCopies.map((u) => u.relPath),
        hint: "Preflight patch check passed cleanly. Re-run with dry_run=false to apply changes to target repository.",
      };
    }

    // P1-02: Apply patch + copy untracked files with deterministic rollback on mid-flight failure!
    let patchApplied = false;
    const createdFiles = [];
    const createdDirs = [];
    try {
      if (snap.patchSizeBytes > 0 && snap.patchFilePath) {
        const applyRes = await runGitAsync(["apply", snap.patchFilePath], realRepoRoot);
        if (applyRes.exitCode !== 0) {
          throw new BridgeError(
            "WORKTREE_APPLY_CONFLICT",
            `git apply failed: ${(applyRes.stderrTail || applyRes.stdout || "").trim().slice(0, 600)}`,
            { details: { worktreePath: resolvedPath, branch: row.branch } }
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
        fs.copyFileSync(item.absPath, item.destAbs, fs.constants.COPYFILE_EXCL);
        createdFiles.push(item.destAbs);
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
          await runGitAsync(["apply", "-R", snap.patchFilePath], realRepoRoot);
        } catch {}
      }
      throw applyErr;
    }

    const targetHeadRes = await runGitAsync(["rev-parse", "HEAD"], realRepoRoot);
    const targetHead = (targetHeadRes.stdout || "").trim() || null;
    const now = new Date().toISOString();
    runInTransaction((txDb) => {
      txDb
        .prepare(`
          UPDATE worktrees
          SET status = 'applied',
              applied_source_head = ?,
              applied_patch_digest = ?,
              applied_untracked_digest = ?,
              applied_target_head = ?,
              applied_strategy = 'patch',
              applied_at = ?,
              revision = revision + 1,
              updated_at = ?
          WHERE path = ? AND operation_token = ?
        `)
        .run(
          snap.headCommit,
          snap.patchDigest,
          snap.untrackedDigest,
          targetHead,
          now,
          now,
          row.path,
          token
        );
    });

    return {
      ok: true,
      dryRun: false,
      applied: true,
      strategy: "patch",
      path: resolvedPath,
      branch: row.branch,
      repoRoot: realRepoRoot,
      status: "applied",
      patchBytes: snap.patchSizeBytes,
      copiedUntrackedFiles: plannedCopies.map((u) => u.relPath),
    };
  } finally {
    if (snap?.patchFilePath && fs.existsSync(snap.patchFilePath)) {
      try {
        fs.unlinkSync(snap.patchFilePath);
      } catch {}
    }
    releaseWorktreeOperationLock(row.path, token);
  }
}

export async function cleanupManagedWorktree({
  job_id,
  worktree_path,
  force = false,
} = {}) {
  // P0-01: cleanup ALWAYS requires `workspace-write` + `allowedRoots` authorization (`force` CANNOT bypass!)
  const { row, resolvedPath, realRepoRoot } = authorizeManagedWorktree({
    job_id,
    worktree_path,
    requireWrite: true,
  });

  // P0-03: Exclusive operation lock prevents racing with active jobs, apply, or job_resume!
  const { token, row: lockedRow } = acquireWorktreeOperationLock(row.path, "cleaning");
  try {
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
    const repoExists = fs.existsSync(realRepoRoot);

    // P1-04: Never falsely report `cleaned: true` if source repo is missing while worktree still exists!
    if (!repoExists && existsOnDisk) {
      runInTransaction((txDb) => {
        txDb
          .prepare(`UPDATE worktrees SET status = 'cleanup_required', revision = revision + 1, updated_at = ? WHERE path = ?`)
          .run(new Date().toISOString(), lockedRow.path);
      });
      throw new BridgeError(
        "WORKTREE_CLEANUP_FAILED",
        `Source repository "${realRepoRoot}" no longer exists on disk; cannot safely unregister worktree "${resolvedPath}".`,
        { details: { worktreePath: resolvedPath, repoRoot: realRepoRoot } }
      );
    }

    // P0-04: Snapshot verification! Even `status === "applied"` MUST prove no post-apply edits occurred!
    let verifiedDeliveredSnapshot = false;
    if (existsOnDisk && !force) {
      let currentSnap;
      try {
        currentSnap = await computeWorktreeDeliverySnapshot(
          resolvedPath,
          lockedRow.base_commit || "HEAD",
          { keepPatchFile: false }
        );
      } catch {
        throw new BridgeError(
          "WORKTREE_HAS_UNAPPLIED_CHANGES",
          `Cannot prove worktree "${resolvedPath}" is clean or unchanged since apply (Git state unreadable). Inspect first or pass force=true.`,
          { details: { worktreePath: resolvedPath, branch: lockedRow.branch } }
        );
      }

      const isCompletelyClean =
        !currentSnap.hasNewCommits &&
        !currentSnap.hasUncommittedTracked &&
        currentSnap.untrackedEntries.length === 0;

      const matchesAppliedSnapshot =
        lockedRow.status === "applied" &&
        Boolean(lockedRow.applied_source_head) &&
        Boolean(lockedRow.applied_patch_digest) &&
        Boolean(lockedRow.applied_untracked_digest) &&
        currentSnap.unsafeUntracked.length === 0 &&
        currentSnap.headCommit === lockedRow.applied_source_head &&
        currentSnap.patchDigest === lockedRow.applied_patch_digest &&
        currentSnap.untrackedDigest === lockedRow.applied_untracked_digest;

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
              hasNewCommits: currentSnap.hasNewCommits,
              untrackedCount: currentSnap.untrackedEntries.length,
              status: lockedRow.status,
            },
          }
        );
      }
      verifiedDeliveredSnapshot = matchesAppliedSnapshot;
    }

    const useForceGit = Boolean(force || verifiedDeliveredSnapshot);
    if (existsOnDisk && repoExists) {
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
      if (existsBranchRes.exitCode === 0) {
        const delFlag = useForceGit ? "-D" : "-d";
        const brRes = await runGitAsync(["branch", delFlag, lockedRow.branch], realRepoRoot);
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
    releaseWorktreeOperationLock(row.path, token);
  }
}
