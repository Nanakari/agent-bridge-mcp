/**
 * Mode B Shared Local Web Monitor Daemon Coordinator (Single-Instance, Preferred Port + Fallback).
 *
 * Responsibilities:
 * - Discover & health-check an existing shared Web Monitor daemon for the current `dataDir`.
 * - Atomically coordinate concurrent `ensureSharedWebMonitor()` calls across multiple MCP clients
 *   (Antigravity, Codex CLI, DSH, Claude Code) via an exclusive lockfile so only one daemon spawns.
 * - Build clean, token-free task deep links (`http://127.0.0.1:<port>/#job=<jobId>`).
 * - Issue short-lived one-time re-auth URLs (`agent-bridge ui --auth`) without restarting the daemon.
 * - Cleanly inspect status or stop the running shared daemon.
 */

import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { PROJECT_ROOT, getDataDir, getDbPath, getConfigPath } from "../paths.mjs";
import { isPidAlive } from "../proc.mjs";
import { resolveUiConfig, DEFAULT_WEB_MONITOR_PORT } from "../../core/config.mjs";
import { issueAuthTokenToFile } from "./web_sidecar.mjs";

const STATE_FILE_NAME = "web-monitor.state.json";
const LOCK_FILE_NAME = "web-monitor.lock";
const AUTH_FILE_NAME = "web-monitor.auth.json";
const LOCK_STALE_MS = 15_000;

export function getWebMonitorPaths(dataDir = getDataDir()) {
  return {
    dataDir,
    statePath: path.join(dataDir, STATE_FILE_NAME),
    lockPath: path.join(dataDir, LOCK_FILE_NAME),
    authTokensPath: path.join(dataDir, AUTH_FILE_NAME),
  };
}

export function computeDataDirHash(dataDir = getDataDir()) {
  const normalized = process.platform === "win32" ? path.resolve(dataDir).toLowerCase() : path.resolve(dataDir);
  return crypto.createHash("sha256").update(normalized, "utf8").digest("hex").slice(0, 24);
}

export function buildTaskMonitorLinks(baseUrl, { jobId = null, groupId = null } = {}) {
  if (!baseUrl || typeof baseUrl !== "string") return {};
  const cleanBase = baseUrl.replace(/\/+$/, "");
  const out = {};
  const safeGroup = typeof groupId === "string" && groupId.trim() ? groupId.trim() : null;
  const safeJob = typeof jobId === "string" && jobId.trim() ? jobId.trim() : null;
  if (safeJob) {
    const parts = [];
    if (safeGroup) parts.push(`group=${encodeURIComponent(safeGroup)}`);
    parts.push(`job=${encodeURIComponent(safeJob)}`);
    out.monitorUrl = `${cleanBase}/#${parts.join("&")}`;
  } else if (safeGroup) {
    out.monitorUrl = `${cleanBase}/#group=${encodeURIComponent(safeGroup)}`;
  }
  if (safeGroup) {
    out.monitorGroupUrl = `${cleanBase}/#group=${encodeURIComponent(safeGroup)}`;
  }
  return out;
}

export function readSharedWebMonitorState(dataDir = getDataDir()) {
  const { statePath } = getWebMonitorPaths(dataDir);
  if (!fs.existsSync(statePath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(statePath, "utf8"));
    if (!parsed || typeof parsed !== "object") return null;
    if (!Number.isInteger(parsed.pid) || parsed.pid <= 0) return null;
    if (!Number.isInteger(parsed.port) || parsed.port <= 0 || parsed.port > 65535) return null;
    if (typeof parsed.instanceId !== "string" || !parsed.instanceId) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function writeSharedWebMonitorState(state, dataDir = getDataDir()) {
  const { statePath } = getWebMonitorPaths(dataDir);
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  const tmpPath = `${statePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(state, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
  try {
    fs.renameSync(tmpPath, statePath);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {}
    throw err;
  }
}

export function removeSharedWebMonitorState(expectedInstanceId = null, dataDir = getDataDir()) {
  const { statePath } = getWebMonitorPaths(dataDir);
  try {
    if (!fs.existsSync(statePath)) return;
    if (expectedInstanceId) {
      const cur = readSharedWebMonitorState(dataDir);
      if (cur && cur.instanceId !== expectedInstanceId) return;
    }
    fs.unlinkSync(statePath);
  } catch {}
}

export function probeWebMonitorHealth(port, { timeoutMs = 800 } = {}) {
  return new Promise((resolve) => {
    if (!Number.isInteger(port) || port <= 0 || port > 65535) {
      resolve(null);
      return;
    }
    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        method: "GET",
        path: "/healthz",
        headers: { Host: `127.0.0.1:${port}` },
        timeout: timeoutMs,
      },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          if (body.length < 4096) body += chunk;
        });
        res.on("end", () => {
          if (res.statusCode !== 200) {
            finish(null);
            return;
          }
          try {
            const parsed = JSON.parse(body);
            finish(parsed?.ok === true ? parsed : null);
          } catch {
            finish(null);
          }
        });
      }
    );
    req.on("timeout", () => {
      try {
        req.destroy();
      } catch {}
      finish(null);
    });
    req.on("error", () => finish(null));
    req.end();
  });
}

export async function getSharedWebMonitorStatus({ dataDir = getDataDir(), timeoutMs = 800 } = {}) {
  const state = readSharedWebMonitorState(dataDir);
  if (!state) {
    return { running: false, state: null };
  }
  const expectedHash = computeDataDirHash(dataDir);
  if (!isPidAlive(state.pid)) {
    removeSharedWebMonitorState(state.instanceId, dataDir);
    return { running: false, state: null, staleRemoved: true };
  }
  const health = await probeWebMonitorHealth(state.port, { timeoutMs });
  if (
    !health ||
    health.instanceId !== state.instanceId ||
    health.mode !== "shared" ||
    (health.dataDirHash && health.dataDirHash !== expectedHash)
  ) {
    return { running: false, state, unhealthy: true };
  }
  return {
    running: true,
    pid: state.pid,
    port: state.port,
    instanceId: state.instanceId,
    baseUrl: `http://127.0.0.1:${state.port}`,
    startedAt: state.startedAt || null,
    mode: "shared",
    observeOnly: true,
  };
}

function tryAcquireDaemonLock(lockPath) {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const content = JSON.stringify({ pid: process.pid, ts: Date.now() }) + "\n";
  try {
    const fd = fs.openSync(lockPath, "wx", 0o600);
    try {
      fs.writeSync(fd, content);
    } finally {
      fs.closeSync(fd);
    }
    return true;
  } catch (err) {
    if (err?.code !== "EEXIST") return false;
    // Check if lock is stale
    try {
      const stat = fs.statSync(lockPath);
      let stale = Date.now() - stat.mtimeMs > LOCK_STALE_MS;
      if (!stale) {
        try {
          const parsed = JSON.parse(fs.readFileSync(lockPath, "utf8"));
          if (Number.isInteger(parsed?.pid) && !isPidAlive(parsed.pid)) {
            stale = true;
          }
        } catch {}
      }
      if (stale) {
        try {
          fs.unlinkSync(lockPath);
        } catch {}
        const fd = fs.openSync(lockPath, "wx", 0o600);
        try {
          fs.writeSync(fd, content);
        } finally {
          fs.closeSync(fd);
        }
        return true;
      }
    } catch {}
    return false;
  }
}

function releaseDaemonLock(lockPath) {
  try {
    fs.unlinkSync(lockPath);
  } catch {}
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * Ensure the Mode B shared single-instance observe-only Web Monitor daemon is running.
 * Safe to call concurrently from multiple MCP servers/clients.
 */
export async function ensureSharedWebMonitor({
  port = null,
  configPath = null,
  dataDir = getDataDir(),
  startupTimeoutMs = 3500,
} = {}) {
  const existing = await getSharedWebMonitorStatus({ dataDir, timeoutMs: 600 });
  if (existing.running) {
    return { ...existing, spawned: false };
  }

  const uiCfg = resolveUiConfig();
  const preferredPort =
    Number.isInteger(port) && port >= 0 && port <= 65535
      ? port
      : uiCfg.webMonitor.port ?? DEFAULT_WEB_MONITOR_PORT;

  const { lockPath } = getWebMonitorPaths(dataDir);
  const deadline = Date.now() + Math.max(1200, startupTimeoutMs);
  let acquired = false;

  while (Date.now() < deadline) {
    acquired = tryAcquireDaemonLock(lockPath);
    if (acquired) break;
    await sleep(80);
    const raced = await getSharedWebMonitorStatus({ dataDir, timeoutMs: 500 });
    if (raced.running) {
      return { ...raced, spawned: false };
    }
  }

  if (!acquired) {
    const raced = await getSharedWebMonitorStatus({ dataDir, timeoutMs: 600 });
    if (raced.running) return { ...raced, spawned: false };
    return { running: false, error: "WEB_MONITOR_LOCK_TIMEOUT" };
  }

  try {
    // Re-check after acquiring lock
    const recheck = await getSharedWebMonitorStatus({ dataDir, timeoutMs: 500 });
    if (recheck.running) {
      return { ...recheck, spawned: false };
    }

    const cliEntry = path.join(PROJECT_ROOT, "bin", "agent-bridge.mjs");
    const args = [cliEntry, "ui", "--daemon", "--port", String(preferredPort)];
    if (configPath) {
      args.push("--config", configPath);
    }

    const childEnv = {
      ...process.env,
      AGENT_BRIDGE_DATA_DIR: dataDir,
      AGENT_BRIDGE_DB_PATH: getDbPath(),
      AGENT_BRIDGE_CONFIG_PATH: configPath || getConfigPath(),
    };

    const child = spawn(process.execPath, args, {
      cwd: PROJECT_ROOT,
      env: childEnv,
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    });
    child.unref();

    while (Date.now() < deadline) {
      await sleep(90);
      const status = await getSharedWebMonitorStatus({ dataDir, timeoutMs: 500 });
      if (status.running) {
        return { ...status, spawned: true };
      }
      if (child.exitCode !== null) {
        break;
      }
    }

    return { running: false, error: "WEB_MONITOR_STARTUP_TIMEOUT" };
  } finally {
    releaseDaemonLock(lockPath);
  }
}

export async function issueSharedWebMonitorAuthUrl({
  jobId = null,
  groupId = null,
  port = null,
  configPath = null,
  dataDir = getDataDir(),
  ttlMs = 5 * 60_000,
  startupTimeoutMs = 4000,
} = {}) {
  const status = await ensureSharedWebMonitor({ port, configPath, dataDir, startupTimeoutMs });
  if (!status.running) {
    throw new Error(`Failed to start shared Web Monitor daemon (${status.error || "unknown error"}).`);
  }
  const { authTokensPath } = getWebMonitorPaths(dataDir);
  const { token, expiresAt } = issueAuthTokenToFile({
    authTokensFilePath: authTokensPath,
    instanceId: status.instanceId,
    ttlMs,
  });
  const hashParts = [];
  if (groupId) hashParts.push(`group=${encodeURIComponent(groupId)}`);
  if (jobId) hashParts.push(`job=${encodeURIComponent(jobId)}`);
  const hash = hashParts.length > 0 ? `#${hashParts.join("&")}` : "";
  return {
    ...status,
    token,
    authUrl: `${status.baseUrl}/?token=${token}${hash}`,
    targetUrl: `${status.baseUrl}/${hash}`,
    expiresAt,
  };
}

export async function stopSharedWebMonitor({ dataDir = getDataDir(), waitMs = 2500 } = {}) {
  const state = readSharedWebMonitorState(dataDir);
  if (!state) {
    return { stopped: false, wasRunning: false };
  }
  const alive = isPidAlive(state.pid);
  if (alive) {
    try {
      process.kill(state.pid, "SIGTERM");
    } catch {}
    const deadline = Date.now() + waitMs;
    while (Date.now() < deadline && isPidAlive(state.pid)) {
      await sleep(60);
    }
    if (isPidAlive(state.pid)) {
      try {
        process.kill(state.pid, "SIGKILL");
      } catch {}
      await sleep(80);
    }
  }
  removeSharedWebMonitorState(state.instanceId, dataDir);
  return {
    stopped: !isPidAlive(state.pid),
    wasRunning: alive,
    pid: state.pid,
    port: state.port,
  };
}
