/**
 * Lightweight & On-Demand Resource Telemetry (v1.14 P0-11).
 *
 * Design invariants:
 * - `buildLightweightResourceSummary` runs on the 1.5s overview hot path: ZERO external process
 *   spawns, ZERO recursive filesystem scans. Uses only `process.memoryUsage().rss` (clearly
 *   labeled as current MCP server process) + Worker heartbeat metrics already in SQLite.
 * - `buildDetailedResourceSnapshot` runs ONLY on explicit user click (`mode="resources"`):
 *   performs a single batched child RSS probe + TTL-cached disk usage breakdown.
 */

import fs from "node:fs";
import path from "node:path";
import { getDb } from "../db.mjs";
import { getDataDir, getDbPath, getJobsDir, getLogsDir, getWorktreesDir, normalizeWorkspaceKey } from "../paths.mjs";
import { buildJobProjectWhere } from "./recovery.mjs";
import { hasReliableStartIdentity, queryProcessIdentitiesBatch, sampleProcessMemoryBatchMB } from "../proc.mjs";

const DISK_CACHE_TTL_MS = 5 * 60 * 1000;
const MAX_SCAN_ENTRIES = 10_000;
let cachedDisk = null;

function roundMB(bytes) {
  return Math.round((Math.max(0, Number(bytes || 0)) / (1024 * 1024)) * 10) / 10;
}

function parseJsonSafe(raw) {
  try {
    return JSON.parse(raw || "{}") || {};
  } catch {
    return {};
  }
}

function scanDirBytesBounded(dirPath, budget, signal = null) {
  let bytes = 0;
  let truncated = false;
  if (!dirPath || !fs.existsSync(dirPath)) return { bytes: 0, truncated: false };
  const stack = [dirPath];
  while (stack.length > 0) {
    if (signal?.aborted) {
      const err = new Error("Resource disk scan aborted.");
      err.errorCode = "CANCELLED";
      throw err;
    }
    const cur = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (signal?.aborted) {
        const err = new Error("Resource disk scan aborted.");
        err.errorCode = "CANCELLED";
        throw err;
      }
      budget.remaining--;
      if (budget.remaining < 0) {
        truncated = true;
        return { bytes, truncated };
      }
      const full = path.join(cur, ent.name);
      if (ent.isSymbolicLink()) continue;
      if (ent.isDirectory()) {
        if (ent.name === ".git" || ent.name === "node_modules") {
          // Bound deep vendor directories so worktree disk scan stays fast
          continue;
        }
        stack.push(full);
      } else if (ent.isFile()) {
        try {
          bytes += fs.statSync(full).size;
        } catch {}
      }
    }
  }
  return { bytes, truncated };
}

function sampleDiskBreakdown({ forceRefresh = false, signal = null } = {}) {
  if (signal?.aborted) {
    const err = new Error("Resource disk scan aborted.");
    err.errorCode = "CANCELLED";
    throw err;
  }
  const now = Date.now();
  const dataDir = getDataDir();
  if (!forceRefresh && cachedDisk && cachedDisk.dataDir === dataDir && now - cachedDisk.sampledAtMs < DISK_CACHE_TTL_MS) {
    return { ...cachedDisk.value, cached: true };
  }

  const budget = { remaining: MAX_SCAN_ENTRIES };
  let sqliteBytes = 0;
  const dbPath = getDbPath();
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      const p = dbPath + suffix;
      if (fs.existsSync(p)) sqliteBytes += fs.statSync(p).size;
    } catch {}
  }

  const jobsScan = scanDirBytesBounded(getJobsDir(), budget, signal);
  const logsScan = scanDirBytesBounded(getLogsDir(), budget, signal);
  const wtScan = scanDirBytesBounded(getWorktreesDir(), budget, signal);
  const totalBytes = sqliteBytes + jobsScan.bytes + logsScan.bytes + wtScan.bytes;

  const value = {
    dataDir,
    sqliteMB: roundMB(sqliteBytes),
    jobsMB: roundMB(jobsScan.bytes),
    logsMB: roundMB(logsScan.bytes),
    worktreesMB: roundMB(wtScan.bytes),
    totalMB: roundMB(totalBytes),
    truncated: Boolean(jobsScan.truncated || logsScan.truncated || wtScan.truncated),
    sampledAt: new Date(now).toISOString(),
  };
  cachedDisk = { dataDir, sampledAtMs: now, value };
  return { ...value, cached: false };
}

/**
 * Zero-overhead resource summary for the 1.5s Overview hot path.
 */
export function buildLightweightResourceSummary(activeRows = [], globalSummary = {}) {
  const serverRssMB = roundMB(process.memoryUsage().rss);
  let workersRssMB = 0;
  let reportedWorkers = 0;
  let totalCpuMs = 0;

  for (const r of activeRows) {
    const prog = typeof r.progress === "object" && r.progress !== null
      ? r.progress
      : parseJsonSafe(r.progress_json);
    if (typeof prog.workerRssMB === "number" && Number.isFinite(prog.workerRssMB)) {
      workersRssMB += prog.workerRssMB;
      reportedWorkers++;
    }
    if (typeof prog.workerCpuTimeMs === "number" && Number.isFinite(prog.workerCpuTimeMs)) {
      totalCpuMs += prog.workerCpuTimeMs;
    }
  }

  return {
    serverPid: process.pid,
    serverRssMB,
    concurrency: {
      active: Number(globalSummary.activeCount || 0),
      max: Number(globalSummary.maxConcurrent || 8),
    },
    workers: {
      activeCount: activeRows.length,
      reportedCount: reportedWorkers,
      totalRssMB: Math.round(workersRssMB * 10) / 10,
      totalCpuTimeMs: totalCpuMs,
    },
    disk:
      cachedDisk && cachedDisk.dataDir === getDataDir()
        ? {
            totalMB: cachedDisk.value.totalMB,
            sampledAt: cachedDisk.value.sampledAt,
            cached: true,
            stale: Date.now() - cachedDisk.sampledAtMs >= DISK_CACHE_TTL_MS,
          }
        : null,
    sampledAt: new Date().toISOString(),
  };
}

/**
 * On-demand detailed resource snapshot (child harness memory batch + cached disk breakdown).
 */
export async function buildDetailedResourceSnapshot({
  forceDiskRefresh = false,
  globalSummary = null,
  projectKey = null,
  signal = null,
} = {}) {
  if (signal?.aborted) {
    const err = new Error("Resource snapshot aborted.");
    err.errorCode = "CANCELLED";
    throw err;
  }
  const db = getDb();
  const cleanProjectKey = projectKey ? normalizeWorkspaceKey(projectKey) : null;
  const projWhere = cleanProjectKey ? buildJobProjectWhere(cleanProjectKey) : { sql: "", binds: [] };
  const activeRows = db
    .prepare(`
      SELECT job_id, target, status, worker_pid, child_pid, child_identity, progress_json, params_summary_json
      FROM jobs
      WHERE status IN ('queued', 'running', 'cancelling', 'cancel_failed')
        ${projWhere.sql ? `AND (${projWhere.sql})` : ""}
      ORDER BY created_at DESC
    `)
    .all(...projWhere.binds);

  const summary =
    cleanProjectKey
      ? { activeCount: activeRows.length, maxConcurrent: globalSummary?.maxConcurrent ?? 8 }
      : globalSummary ||
        (() => {
          const cnt = db
            .prepare(`SELECT COUNT(*) AS cnt FROM jobs WHERE status IN ('queued', 'running', 'cancelling', 'cancel_failed')`)
            .get();
          return { activeCount: Number(cnt?.cnt || 0), maxConcurrent: 8 };
        })();

  const lightweight = buildLightweightResourceSummary(activeRows, summary);
  if (cleanProjectKey) {
    lightweight.disk = null;
  }

  const childPids = activeRows
    .map((r) => r.child_pid)
    .filter((pid) => Number.isInteger(pid) && pid > 0);
  // P2-A03: Verify live child identity before attributing RSS so reused PIDs are never misattributed!
  const [childMemMap, childIdMap] = await Promise.all([
    sampleProcessMemoryBatchMB(childPids),
    childPids.length > 0 ? queryProcessIdentitiesBatch(childPids, { useCache: false }) : Promise.resolve(new Map()),
  ]);
  if (signal?.aborted) {
    const err = new Error("Resource snapshot aborted.");
    err.errorCode = "CANCELLED";
    throw err;
  }

  let totalChildRssMB = 0;
  let sampledChildCount = 0;
  const activeProcesses = activeRows.map((r) => {
    const prog = parseJsonSafe(r.progress_json);
    const params = parseJsonSafe(r.params_summary_json);
    let childRssMB = null;
    let childIdentityVerified = false;
    if (Number.isInteger(r.child_pid) && r.child_pid > 0) {
      const expectedId = r.child_identity || null;
      const liveId = childIdMap.get(r.child_pid) ?? null;
      // P2-A03 / P2-N02: ONLY attribute child RSS when expected & live identities are BOTH reliable and match!
      // Missing/unknown expectedId NEVER attributes unverified RSS to totalChildRssMB!
      const identityOk =
        Boolean(expectedId) &&
        hasReliableStartIdentity(expectedId) &&
        hasReliableStartIdentity(liveId) &&
        liveId === expectedId;
      childIdentityVerified = identityOk;
      if (identityOk) {
        childRssMB = childMemMap.get(r.child_pid) ?? null;
      }
    }
    if (typeof childRssMB === "number") {
      totalChildRssMB += childRssMB;
      sampledChildCount++;
    }
    return {
      jobId: r.job_id,
      target: r.target,
      title: params.title || `${r.target} · #${r.job_id.slice(-6)}`,
      status: r.status,
      workerPid: r.worker_pid || null,
      workerRssMB: typeof prog.workerRssMB === "number" ? prog.workerRssMB : null,
      workerCpuTimeMs: typeof prog.workerCpuTimeMs === "number" ? prog.workerCpuTimeMs : null,
      childPid: r.child_pid || null,
      childRssMB,
      childIdentityVerified,
    };
  });

  // R2-P1-03: In project-pinned isolation mode, DO NOT expose global dataDir / cross-project disk breakdown!
  const disk = cleanProjectKey
    ? null
    : sampleDiskBreakdown({ forceRefresh: Boolean(forceDiskRefresh), signal });

  return {
    ...lightweight,
    children: {
      sampledCount: sampledChildCount,
      totalRssMB: Math.round(totalChildRssMB * 10) / 10,
    },
    activeProcesses,
    disk,
    ...(cleanProjectKey ? { diskScopeRestricted: true } : {}),
  };
}
