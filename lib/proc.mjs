import fs from "node:fs";
import { spawn } from "node:child_process";

export const PROCESS_LIVENESS = Object.freeze({
  ALIVE_VERIFIED: "ALIVE_VERIFIED",
  EXITED_VERIFIED: "EXITED_VERIFIED",
  IDENTITY_MISMATCH: "IDENTITY_MISMATCH",
  UNKNOWN: "UNKNOWN",
});

export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

function queryPosixProcessIdentity(pid) {
  return new Promise((resolve) => {
    if (process.platform === "linux") {
      try {
        const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
        const rpar = stat.lastIndexOf(")");
        if (rpar > 0) {
          const comm = stat.slice(stat.indexOf("(") + 1, rpar);
          const rest = stat.slice(rpar + 2).trim().split(/\s+/);
          // field 22 in /proc/pid/stat is starttime (index 19 after comm+state)
          const startTicks = rest[19] || "unknown";
          resolve(`${comm}|${startTicks}`);
          return;
        }
      } catch {}
    }

    let stdout = "";
    const ps = spawn("ps", ["-o", "comm=,lstart=", "-p", String(pid)], {
      stdio: ["ignore", "pipe", "ignore"],
    });
    const timer = setTimeout(() => {
      try {
        ps.kill();
      } catch {}
      resolve(null);
    }, 4000);
    ps.stdout.setEncoding("utf8");
    ps.stdout.on("data", (d) => {
      stdout += d;
    });
    ps.on("error", () => {
      clearTimeout(timer);
      resolve(null);
    });
    ps.on("close", () => {
      clearTimeout(timer);
      const line = stdout.trim();
      if (!line) {
        resolve(null);
        return;
      }
      const m = line.match(/^(\S+)\s+(.+)$/);
      resolve(m ? `${m[1]}|${m[2].trim()}` : `${line}|unknown`);
    });
  });
}

const IDENTITY_CACHE_TTL_MS = 2000;
const identityCache = new Map();

// Minimum plausible Windows FILETIME (>= Unix epoch 1970-01-01T00:00:00Z = 116444736000000000 ticks)
const MIN_WINDOWS_FILETIME = 116444736000000000n;

function isValidStartToken(startPart) {
  if (!startPart || startPart === "unknown" || startPart === "nan" || startPart === "null" || startPart === "undefined") {
    return false;
  }
  // Reject all-zero numeric strings like `0` or `000000000000000000` (P1-A01 / P1-N04)
  if (/^0+$/.test(startPart)) return false;
  return true;
}

export function hasReliableStartIdentity(identity) {
  if (typeof identity !== "string") return false;
  if (/[\r\n\t]/.test(identity)) return false;
  const idx = identity.indexOf("|");
  if (idx <= 0) return false;
  const procName = identity.slice(0, idx).trim();
  const startPart = identity.slice(idx + 1).trim().toLowerCase();
  return Boolean(procName) && isValidStartToken(startPart);
}

function isValidWindowsIdentityLine(val) {
  if (typeof val !== "string" || !/^[^\r\n\t|]+\|(?:\d{17,19}|unknown)$/.test(val)) return false;
  const startPart = val.slice(val.indexOf("|") + 1);
  if (startPart === "unknown") return true;
  try {
    return BigInt(startPart) >= MIN_WINDOWS_FILETIME;
  } catch {
    return false;
  }
}

export function clearProcessIdentityCache(pid = null) {
  if (pid !== null && pid !== undefined) {
    identityCache.delete(pid);
  } else {
    identityCache.clear();
  }
}

export function queryProcessIdentity(pid, { useCache = false } = {}) {
  return new Promise((resolve) => {
    if (!Number.isInteger(pid) || pid <= 0) {
      resolve(null);
      return;
    }
    if (!isPidAlive(pid)) {
      identityCache.delete(pid);
      resolve(null);
      return;
    }
    // P0-NEW-01 / I8: Cache is STRICTLY opt-in for display/status reads ONLY; kill/cancel ALWAYS queries live!
    if (useCache) {
      const cached = identityCache.get(pid);
      if (cached && Date.now() - cached.ts < IDENTITY_CACHE_TTL_MS) {
        resolve(cached.value);
        return;
      }
    }
    let settled = false;
    const finishWith = (val) => {
      if (settled) return;
      settled = true;
      if (val) {
        identityCache.set(pid, { value: val, ts: Date.now() });
        if (identityCache.size > 128) {
          const oldestKey = identityCache.keys().next().value;
          identityCache.delete(oldestKey);
        }
      } else {
        identityCache.delete(pid);
      }
      resolve(val || null);
    };
    if (process.platform !== "win32") {
      queryPosixProcessIdentity(pid).then(finishWith);
      return;
    }

    let stdout = "";
    const ps = spawn(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `$p = Get-Process -Id ${pid} -ErrorAction SilentlyContinue; if ($p) { try { Write-Output ($p.ProcessName + '|' + $p.StartTime.ToFileTimeUtc()) } catch { Write-Output ($p.ProcessName + '|unknown') } }`,
      ],
      {
        stdio: ["ignore", "pipe", "ignore"],
        windowsHide: true,
      }
    );

    const timer = setTimeout(() => {
      try {
        ps.kill();
      } catch {}
      finishWith(null);
    }, 4000);

    ps.stdout.setEncoding("utf8");
    ps.stdout.on("data", (d) => {
      stdout += d;
    });
    ps.on("error", () => {
      clearTimeout(timer);
      finishWith(null);
    });
    ps.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        finishWith(null);
        return;
      }
      const val = stdout.trim();
      finishWith(isValidWindowsIdentityLine(val) ? val : null);
    });
  });
}

/**
 * Batch process identity query (v1.14 P0-01):
 * Resolves multiple PIDs in a single Windows PowerShell invocation (or parallel POSIX reads)
 * while skipping dead PIDs synchronously via isPidAlive() and honoring opt-in cache.
 * NEVER used by safeKillVerifiedProcessTree (kill path always performs uncached live single-PID verification).
 */
export async function queryProcessIdentitiesBatch(pids, { useCache = false, isAliveFn = isPidAlive } = {}) {
  const results = new Map();
  const uniquePids = [...new Set((Array.isArray(pids) ? pids : []).filter((p) => Number.isInteger(p) && p > 0))];
  const toQuery = [];
  const now = Date.now();

  for (const pid of uniquePids) {
    if (!isAliveFn(pid)) {
      identityCache.delete(pid);
      results.set(pid, null);
      continue;
    }
    if (useCache) {
      const cached = identityCache.get(pid);
      if (cached && now - cached.ts < IDENTITY_CACHE_TTL_MS) {
        results.set(pid, cached.value);
        continue;
      }
    }
    toQuery.push(pid);
  }

  if (toQuery.length === 0) return results;

  if (process.platform !== "win32") {
    await Promise.all(
      toQuery.map(async (pid) => {
        const val = await queryPosixProcessIdentity(pid);
        if (val) {
          identityCache.set(pid, { value: val, ts: Date.now() });
          if (identityCache.size > 128) {
            const oldestKey = identityCache.keys().next().value;
            identityCache.delete(oldestKey);
          }
        } else {
          identityCache.delete(pid);
        }
        results.set(pid, val || null);
      })
    );
    return results;
  }

  if (toQuery.length === 1) {
    const val = await queryProcessIdentity(toQuery[0], { useCache: false });
    results.set(toQuery[0], val);
    return results;
  }

  const pidListLiteral = toQuery.join(",");
  const script = `foreach ($id in @(${pidListLiteral})) { $p = Get-Process -Id $id -ErrorAction SilentlyContinue; if ($p) { try { Write-Output ("$id\`t" + $p.ProcessName + '|' + $p.StartTime.ToFileTimeUtc()) } catch { Write-Output ("$id\`t" + $p.ProcessName + '|unknown') } } }`;

  const requestedSet = new Set(toQuery);
  const parsedMap = await new Promise((resolve) => {
    let settled = false;
    const done = (map) => {
      if (settled) return;
      settled = true;
      resolve(map);
    };
    let stdout = "";
    const ps = spawn(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", script],
      {
        stdio: ["ignore", "pipe", "ignore"],
        windowsHide: true,
      }
    );
    const timer = setTimeout(() => {
      try {
        ps.kill();
      } catch {}
      done(new Map());
    }, 5000);
    ps.stdout.setEncoding("utf8");
    ps.stdout.on("data", (d) => {
      stdout += d;
    });
    ps.on("error", () => {
      clearTimeout(timer);
      done(new Map());
    });
    ps.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        done(new Map());
        return;
      }
      const out = new Map();
      for (const rawLine of stdout.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line) continue;
        const tabIdx = line.indexOf("\t");
        if (tabIdx <= 0) continue;
        const pidNum = Number(line.slice(0, tabIdx));
        const idVal = line.slice(tabIdx + 1).trim();
        if (
          Number.isInteger(pidNum) &&
          requestedSet.has(pidNum) &&
          !out.has(pidNum) &&
          isValidWindowsIdentityLine(idVal)
        ) {
          out.set(pidNum, idVal);
        }
      }
      done(out);
    });
  });

  const tsNow = Date.now();
  for (const pid of toQuery) {
    const val = parsedMap.get(pid) || null;
    if (val) {
      identityCache.set(pid, { value: val, ts: tsNow });
      if (identityCache.size > 128) {
        const oldestKey = identityCache.keys().next().value;
        identityCache.delete(oldestKey);
      }
    } else {
      identityCache.delete(pid);
    }
    results.set(pid, val);
  }
  return results;
}

/**
 * On-demand batch RSS memory sampler (v1.14 P0-11).
 * Strictly for explicit Resource Details views (NEVER called on 1.5s overview polling hot path!).
 * Returns Map<number, number | null> where values are MiB rounded to 0.1.
 */
export async function sampleProcessMemoryBatchMB(pids, { isAliveFn = isPidAlive } = {}) {
  const results = new Map();
  const uniquePids = [...new Set((Array.isArray(pids) ? pids : []).filter((p) => Number.isInteger(p) && p > 0))];
  const alivePids = [];
  for (const pid of uniquePids) {
    if (!isAliveFn(pid)) {
      results.set(pid, null);
    } else {
      alivePids.push(pid);
    }
  }
  if (alivePids.length === 0) return results;

  if (process.platform === "linux") {
    for (const pid of alivePids) {
      try {
        const statusTxt = fs.readFileSync(`/proc/${pid}/status`, "utf8");
        const m = statusTxt.match(/^VmRSS:\s*(\d+)\s*kB/m);
        results.set(pid, m ? Math.round((Number(m[1]) / 1024) * 10) / 10 : null);
      } catch {
        results.set(pid, null);
      }
    }
    return results;
  }

  if (process.platform !== "win32") {
    const outMap = await new Promise((resolve) => {
      let stdout = "";
      const ps = spawn("ps", ["-o", "pid=,rss=", "-p", alivePids.join(",")], {
        stdio: ["ignore", "pipe", "ignore"],
      });
      const timer = setTimeout(() => {
        try { ps.kill(); } catch {}
        resolve(new Map());
      }, 4000);
      ps.stdout.setEncoding("utf8");
      ps.stdout.on("data", (d) => { stdout += d; });
      ps.on("error", () => { clearTimeout(timer); resolve(new Map()); });
      ps.on("close", () => {
        clearTimeout(timer);
        const map = new Map();
        for (const rawLine of stdout.split(/\r?\n/)) {
          const m = rawLine.trim().match(/^(\d+)\s+(\d+)$/);
          if (m) map.set(Number(m[1]), Math.round((Number(m[2]) / 1024) * 10) / 10);
        }
        resolve(map);
      });
    });
    for (const pid of alivePids) results.set(pid, outMap.get(pid) ?? null);
    return results;
  }

  const pidLiteral = alivePids.join(",");
  const script = `foreach ($id in @(${pidLiteral})) { $p = Get-Process -Id $id -ErrorAction SilentlyContinue; if ($p) { Write-Output ("$id\`t" + [math]::Round($p.WorkingSet64 / 1MB, 1)) } }`;
  const winMap = await new Promise((resolve) => {
    let stdout = "";
    const ps = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
    });
    const timer = setTimeout(() => {
      try { ps.kill(); } catch {}
      resolve(new Map());
    }, 5000);
    ps.stdout.setEncoding("utf8");
    ps.stdout.on("data", (d) => { stdout += d; });
    ps.on("error", () => { clearTimeout(timer); resolve(new Map()); });
    ps.on("close", () => {
      clearTimeout(timer);
      const map = new Map();
      for (const rawLine of stdout.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line) continue;
        const tab = line.indexOf("\t");
        if (tab <= 0) continue;
        const pidNum = Number(line.slice(0, tab));
        const mb = Number(line.slice(tab + 1));
        if (Number.isInteger(pidNum) && Number.isFinite(mb)) map.set(pidNum, mb);
      }
      resolve(map);
    });
  });
  for (const pid of alivePids) results.set(pid, winMap.get(pid) ?? null);
  return results;
}

/**
 * Four-state process liveness verification (AB-004):
 * - EXITED_VERIFIED: PID is confirmed not running
 * - IDENTITY_MISMATCH: PID exists, but identity proves it belongs to a different process (PID reused -> original exited)
 * - ALIVE_VERIFIED: PID is running and identity matches (or no expectedIdentity was recorded yet)
 * - UNKNOWN: PID is running, expectedIdentity was recorded, but identity query failed/timed out (MUST NOT treat as exited!)
 */
export async function verifyProcessLiveness(
  pid,
  expectedIdentity,
  { queryIdentityFn = null, isAliveFn = isPidAlive, useCache = false } = {}
) {
  const effectiveQueryFn =
    queryIdentityFn || ((targetPid) => queryProcessIdentity(targetPid, { useCache }));
  if (!Number.isInteger(pid) || pid <= 0) {
    return {
      state: PROCESS_LIVENESS.EXITED_VERIFIED,
      alive: false,
      actualIdentity: null,
      expectedIdentity: expectedIdentity || null,
    };
  }
  if (!isAliveFn(pid)) {
    return {
      state: PROCESS_LIVENESS.EXITED_VERIFIED,
      alive: false,
      actualIdentity: null,
      expectedIdentity: expectedIdentity || null,
    };
  }

  if (!expectedIdentity) {
    const actualIdentity = await effectiveQueryFn(pid);
    if (!actualIdentity && !isAliveFn(pid)) {
      return {
        state: PROCESS_LIVENESS.EXITED_VERIFIED,
        alive: false,
        actualIdentity: null,
        expectedIdentity: null,
      };
    }
    return {
      state: PROCESS_LIVENESS.ALIVE_VERIFIED,
      alive: true,
      aliveUnverified: true,
      actualIdentity: actualIdentity || null,
      expectedIdentity: null,
    };
  }

  // P1-03 / I8: Unreliable recorded historical identity (e.g. `node|unknown`) MUST NEVER
  // produce IDENTITY_MISMATCH against a live process (which would wrongly reap an active job)!
  if (!hasReliableStartIdentity(expectedIdentity)) {
    const actualIdentity = await effectiveQueryFn(pid);
    if (!actualIdentity && !isAliveFn(pid)) {
      return {
        state: PROCESS_LIVENESS.EXITED_VERIFIED,
        alive: false,
        actualIdentity: null,
        expectedIdentity,
      };
    }
    return {
      state: PROCESS_LIVENESS.UNKNOWN,
      alive: true,
      aliveUnverified: true,
      actualIdentity: actualIdentity || null,
      expectedIdentity,
      detail: `Process ${pid} is alive but recorded expectedIdentity lacks reliable start time (${expectedIdentity}); refusing to assume exit.`,
    };
  }

  const actualIdentity = await effectiveQueryFn(pid);
  if (!actualIdentity) {
    if (!isAliveFn(pid)) {
      return {
        state: PROCESS_LIVENESS.EXITED_VERIFIED,
        alive: false,
        actualIdentity: null,
        expectedIdentity,
      };
    }
    return {
      state: PROCESS_LIVENESS.UNKNOWN,
      alive: true,
      actualIdentity: null,
      expectedIdentity,
      detail: `Process ${pid} is alive but identity query returned null; refusing to assume exit.`,
    };
  }

  // P1-01 / I8: Unreliable live identity (e.g. `node|unknown`) MUST be treated as UNKNOWN,
  // NEVER as IDENTITY_MISMATCH (which would wrongly mark a live job cancelled/exited)!
  if (!hasReliableStartIdentity(actualIdentity)) {
    return {
      state: PROCESS_LIVENESS.UNKNOWN,
      alive: true,
      actualIdentity,
      expectedIdentity,
      detail: `Process ${pid} is alive but live identity lacks reliable start time (${actualIdentity}); refusing to assume exit.`,
    };
  }

  if (actualIdentity === expectedIdentity) {
    return {
      state: PROCESS_LIVENESS.ALIVE_VERIFIED,
      alive: true,
      actualIdentity,
      expectedIdentity,
    };
  }

  return {
    state: PROCESS_LIVENESS.IDENTITY_MISMATCH,
    alive: false,
    actualIdentity,
    expectedIdentity,
  };
}

export function killProcessTreeRaw(pid) {
  return new Promise((resolve) => {
    if (!Number.isInteger(pid) || pid <= 0) {
      resolve(false);
      return;
    }
    if (process.platform === "win32") {
      try {
        const killer = spawn("taskkill", ["/pid", String(pid), "/T", "/F"], {
          stdio: "ignore",
          windowsHide: true,
        });
        const fallback = setTimeout(() => resolve(false), 5000);
        killer.on("error", () => {
          clearTimeout(fallback);
          resolve(false);
        });
        killer.on("close", (code) => {
          clearTimeout(fallback);
          // A disappeared launcher alone is no proof that its descendants exited.
          resolve(code === 0);
        });
      } catch {
        resolve(false);
      }
    } else {
      // P1-05: On POSIX, target the child's independent process group (`-pid`) and verify
      // the entire process group exited (`ESRCH`). Never report confirmed tree kill if only
      // a direct PID outside its own process group could be signaled!
      let groupSignaled = false;
      try {
        process.kill(-pid, "SIGKILL");
        groupSignaled = true;
      } catch (err) {
        if (err?.code === "ESRCH") {
          if (!isPidAlive(pid)) {
            resolve(true);
            return;
          }
          try {
            process.kill(pid, "SIGKILL");
          } catch {}
          resolve(false);
          return;
        }
        resolve(false);
        return;
      }
      if (!groupSignaled) {
        resolve(false);
        return;
      }
      const checkGroupGone = (attemptsLeft) => {
        try {
          process.kill(-pid, 0);
          if (attemptsLeft <= 0) {
            resolve(false);
            return;
          }
          setTimeout(() => checkGroupGone(attemptsLeft - 1), 100);
        } catch (err) {
          resolve(err?.code === "ESRCH");
        }
      };
      checkGroupGone(15);
    }
  });
}

/**
 * Verifies process identity (ProcessName + StartTime FileTimeUtc on Windows)
 * before killing to prevent killing an unrelated process after OS PID reuse (P0-02 / AB-004).
 */
export async function safeKillVerifiedProcessTree(
  pid,
  expectedIdentity,
  {
    queryIdentityFn = null,
    isAliveFn = isPidAlive,
    killTreeFn = killProcessTreeRaw,
  } = {}
) {
  // P0-01 / I8: NEVER trust cached PID identity AND NEVER cross-process kill without a reliable
  // recorded start-time identity (refuse missing identity or `|unknown` — return `identity_unverified`)!
  if (Number.isInteger(pid) && pid > 0) {
    identityCache.delete(pid);
  }
  const liveQueryFn =
    queryIdentityFn || ((targetPid) => queryProcessIdentity(targetPid, { useCache: false }));

  if (!Number.isInteger(pid) || pid <= 0) {
    return { status: "no_pid", exited: true };
  }
  if (!isAliveFn(pid)) {
    return { status: "already_exited", exited: true };
  }

  if (!hasReliableStartIdentity(expectedIdentity)) {
    return {
      status: "identity_unverified",
      exited: false,
      detail: `Process ${pid} lacks a reliable recorded start-time identity (${String(expectedIdentity || "null")}); refusing process-name-only kill.`,
    };
  }

  const actualIdentity = await liveQueryFn(pid);
  if (!actualIdentity) {
    if (!isAliveFn(pid)) {
      return { status: "already_exited", exited: true };
    }
    return {
      status: "identity_unverified",
      exited: false,
      detail: `Process ${pid} is alive but its identity could not be verified; refusing blind kill.`,
    };
  }

  if (!hasReliableStartIdentity(actualIdentity)) {
    return {
      status: "identity_unverified",
      exited: false,
      expectedIdentity,
      actualIdentity,
      detail: `Process ${pid} live identity lacks a reliable start time (${actualIdentity}); refusing kill.`,
    };
  }

  if (actualIdentity !== expectedIdentity) {
    return {
      status: "pid_reused_skipped",
      exited: true,
      expectedIdentity,
      actualIdentity,
    };
  }

  let treeStopped = false;
  try {
    treeStopped = Boolean(await killTreeFn(pid));
  } catch {}
  if (!treeStopped) {
    return { status: "kill_failed", exited: false, treeUnconfirmed: true,
      detail: `Tree termination for PID ${pid} was not confirmed. Inspect descendants manually.` };
  }
  if (Number.isInteger(pid) && pid > 0) {
    identityCache.delete(pid);
  }
  // Wait briefly and verify process actually exited using live four-state check (never cached, never UNKNOWN!)
  for (let i = 0; i < 6; i++) {
    if (!isAliveFn(pid)) {
      return { status: "killed", exited: true };
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  const postCheck = await verifyProcessLiveness(pid, actualIdentity, {
    queryIdentityFn: liveQueryFn,
    isAliveFn,
    useCache: false,
  });
  if (
    postCheck.state === PROCESS_LIVENESS.EXITED_VERIFIED ||
    postCheck.state === PROCESS_LIVENESS.IDENTITY_MISMATCH
  ) {
    return { status: "killed", exited: true };
  }
  if (postCheck.state === PROCESS_LIVENESS.UNKNOWN) {
    return {
      status: "verify_unknown",
      exited: false,
      detail: `Process ${pid} still appears alive and post-kill identity could not be verified.`,
    };
  }
  return {
    status: "kill_failed",
    exited: false,
    detail: `Process ${pid} (${actualIdentity}) remained alive after taskkill.`,
  };
}
