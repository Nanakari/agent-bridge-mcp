// Advisory only. No credential reads, routing decisions or model calls.
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { createHash, randomUUID } from "node:crypto";
import { getDataDir, isReadOnlyFsMode } from "../lib/paths.mjs";
import { buildChildEnv, runSubprocess } from "./execution.mjs";

const unknown = reason => ({ status: "unknown", windows: [], reason });
const inFlight = new Map();
const MAX_AGE_MS = 300_000;

export function codexLimits(result, now = Date.now()) {
  const bucket = result?.rateLimitsByLimitId?.codex ?? result?.rateLimits;
  if (!bucket || (bucket.limitId && bucket.limitId !== "codex")) return unknown("unreported");
  const windows = [];
  for (const name of ["primary", "secondary"]) {
    const row = bucket[name];
    if (!row) continue;
    const { usedPercent, windowDurationMins, resetsAt } = row;
    if (!Number.isFinite(usedPercent) || usedPercent < 0 || usedPercent > 100 ||
        !Number.isSafeInteger(windowDurationMins) || windowDurationMins <= 0 ||
        (resetsAt != null && (!Number.isSafeInteger(resetsAt) || resetsAt > 253402300799 || resetsAt * 1000 <= now)))
      return unknown("invalid_window");
    windows.push({ name, minutes: windowDurationMins, remainingPercent: 100 - usedPercent, resetsAt: resetsAt ?? null });
  }
  if (!windows.length) return unknown("unreported");
  return { status: windows.some(w => w.remainingPercent === 0) ? "exhausted" : "ok", windows };
}

async function queryCodex(entry, signal) {
  let input, reply, initialized = false;
  const send = message => input.write(JSON.stringify(message) + "\n");
  const result = await runSubprocess({
    command: entry.executable,
    args: [...(entry.script ? [entry.script] : []), "app-server"],
    cwd: os.homedir(),
    env: buildChildEnv("codex"),
    timeoutSec: 6,
    signal,
    onStdinReady(stream) {
      input = stream;
      send({ id: 1, method: "initialize", params: { clientInfo: { name: "agent_bridge", version: "1" } } });
    },
    onStdoutLine(line) {
      if (reply) return;
      let msg;
      try { msg = JSON.parse(line); } catch { return; }
      if (msg?.id === 1 && !initialized && msg.result) {
        initialized = true;
        send({ method: "initialized" });
        send({ id: 2, method: "account/rateLimits/read" });
      } else if ((msg?.id === 2 && initialized) || (msg?.id === 1 && msg.error)) {
        reply = msg.error ? unknown("unavailable") : codexLimits(msg.result);
        input.end();
      }
    },
  });
  if (result.cancelled || result.timedOut || result.stdoutOverflow || result.exitCode !== 0)
    return unknown(result.timedOut ? "timeout" : "unavailable");
  return reply ?? unknown("unreported");
}

function readSnapshot(file) {
  try {
    if (fs.statSync(file).size > 2048) return null;
    const { at, windows, reason } = JSON.parse(fs.readFileSync(file, "utf8"));
    const age = Date.now() - at;
    if (!Number.isSafeInteger(at) || age < 0 || !Array.isArray(windows) || windows.length > 2) return null;
    if (!windows.length && ["unavailable", "timeout", "unreported", "invalid_window"].includes(reason))
      return age < 60_000 ? { ...unknown(reason), cached: true, checkedAt: at } : null;
    const bucket = {};
    for (const w of windows) {
      if (!["primary", "secondary"].includes(w.name) || !Number.isFinite(w.remainingPercent)) return null;
      bucket[w.name] = { windowDurationMins: w.minutes, usedPercent: 100 - w.remainingPercent, resetsAt: w.resetsAt };
    }
    const parsed = codexLimits({ rateLimits: bucket });
    if (age >= MAX_AGE_MS || parsed.status === "unknown")
      return { ...unknown("stale"), stale: true, cached: true, checkedAt: at };
    return { ...parsed, cached: true, checkedAt: at };
  } catch { return null; }
}

async function quotaFor(a, cfg, refresh, signal) {
  if (!a.enabled || cfg._meta.corruptConfig) return unknown("disabled");
  if (a.id !== "codex") return unknown("unsupported");
  if (!a.probe?.ok) return unknown("unavailable");
  const key = createHash("sha256").update(JSON.stringify([cfg._meta.configPath, process.env.CODEX_HOME ||
    os.homedir(), a.probe.executable, a.probe.script])).digest("hex").slice(0, 24);
  const file = path.join(getDataDir(), "quota-" + key + ".json");
  if (!refresh || isReadOnlyFsMode()) return readSnapshot(file) ?? unknown("not_refreshed");
  if (inFlight.has(file)) return inFlight.get(file);
  const pending = (async () => {
    const value = await queryCodex(a.probe, signal);
    const at = Date.now();
    if (!signal?.aborted) {
      const temp = file + "." + randomUUID();
      try {
        fs.writeFileSync(temp, JSON.stringify({ at, ...value }), { flag: "wx", mode: 0o600 });
        fs.renameSync(temp, file);
      } catch { try { fs.unlinkSync(temp); } catch {} }
    }
    return { ...value, checkedAt: at, cached: false };
  })().finally(() => inFlight.delete(file));
  inFlight.set(file, pending);
  return pending;
}

export async function quotaSnapshot(adapters, cfg, refresh = false, signal = null) {
  return Object.fromEntries(await Promise.all(adapters.map(async a => {
    try { return [a.id, await quotaFor(a, cfg, refresh === true, signal)]; }
    catch { return [a.id, unknown("unavailable")]; }
  })));
}
