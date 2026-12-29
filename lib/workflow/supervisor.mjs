import { spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { active, readRun } from "./store.mjs";
import { contextHash } from "./plan.mjs";
import { deliver } from "./notify.mjs";

async function childScheduler(id) {
  const child = spawn(process.execPath, [fileURLToPath(new URL("./scheduler.mjs", import.meta.url)), id], {
    stdio: "ignore",
    windowsHide: true,
  });
  const [code] = await once(child, "exit");
  return code;
}

// One detached supervisor per launch. The DB lease arbitrates races between
// concurrent recoveries. Never relaunch workers directly from the supervisor.
export async function supervise(id, run = childScheduler, wait = sleep) {
  for (let attempt = 0; attempt <= 2; attempt++) {
    const before = readRun(id);
    if (!active.includes(before.status)) break;
    if (before.status !== "cancelling" && before.context_hash !== contextHash()) return;
    if (before.expires_ms > Date.now()) return;
    let code;
    try {
      code = await run(id);
    } catch {
      code = -1;
    }
    const row = readRun(id);
    if (!active.includes(row.status)) break;
    if (code === 0 && row.expires_ms > Date.now()) return;
    if (attempt < 2) await wait(Math.max(1000 * (attempt + 1), row.expires_ms - Date.now() + 50));
  }
  if ((await deliver(id)) === "queued") {
    await wait(2600);
    await deliver(id);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  await supervise(process.argv[2]);
