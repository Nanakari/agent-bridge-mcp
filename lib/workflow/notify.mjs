import { deliveryPhase } from "./progress.mjs";
import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import { getDb, runInTransaction } from "../db.mjs";

export function preference(requested) {
  const policy = process.env.AGENT_BRIDGE_NOTIFY || "all";
  if (requested !== undefined && !["off", "attention", "all"].includes(requested))
    throw Error("Invalid notification preference");
  if (policy === "off" || requested === "off") return "off";
  return requested === "attention" || policy === "attention" ? "attention" : "all";
}

export function enqueueNotification(db, plan, report) {
  const p = preference(plan.notify);
  if (p === "off" || report.status === "cancelled" || (p === "attention" && report.status === "succeeded")) return;
  db.prepare("INSERT OR IGNORE INTO workflow_push(run_id,state,due_ms) VALUES(?,?,?)").run(
    report.runId,
    process.platform === "win32" ? "queued" : "unsupported",
    Date.now(),
  );
}

// Only fixed text, a shortened run ID and counters may appear on a lock screen.
// The message is passed as data. Neither a project path nor goal enters the script.
export async function windowsToast(message, { probe = false } = {}) {
  const script = [
    "$ErrorActionPreference = 'Stop'",
    "Add-Type -AssemblyName System.Windows.Forms",
    "if (-not [Environment]::UserInteractive) { throw 'NOTIFICATIONS_DISABLED' }",
    "$body = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('" +
      Buffer.from(message).toString("base64") +
      "'))",
    "$icon = New-Object System.Windows.Forms.NotifyIcon",
    "try {",
    "$icon.Icon = [Drawing.SystemIcons]::Information",
    "$icon.Text = 'Agent Bridge'",
    probe
      ? "Write-Output 'ready'"
      : "$icon.Visible = $true; $icon.ShowBalloonTip(5000, 'Agent Bridge', $body, [Windows.Forms.ToolTipIcon]::Info); Start-Sleep -Milliseconds 5500",
    "} finally { $icon.Dispose() }",
  ].join("\n");
  const exe = path.join(
    process.env.SystemRoot || "C:\\Windows",
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  );
  await promisify(execFile)(
    exe,
    [
      "-NoLogo",
      "-NonInteractive",
      "-NoProfile",
      "-EncodedCommand",
      Buffer.from(script, "utf16le").toString("base64"),
    ],
    { windowsHide: true, timeout: 15000, maxBuffer: 65536 },
  );
}

export async function deliver(id, sink = windowsToast) {
  const data = runInTransaction((db) => {
    const row = db
      .prepare(
        "SELECT p.*,r.report_json,r.read_ms,a.state AS delivery_state FROM workflow_push p JOIN workflow_receipts r ON r.run_id=p.run_id LEFT JOIN workflow_acceptance a ON a.run_id=p.run_id WHERE p.run_id=? AND p.state IN ('queued','sending') AND p.due_ms<=?",
      )
      .get(id, Date.now());
    if (!row) return;
    // A dead sender may already have shown the toast. Keep the durable inbox
    // and avoid submitting an unconfirmed notification twice.
    if (row.state === "sending") {
      db.prepare("UPDATE workflow_push SET state='failed',reason='unconfirmed_delivery' WHERE run_id=?").run(id);
      return;
    }
    if (row.read_ms || preference() === "off" || row.attempts >= 2) {
      db.prepare("UPDATE workflow_push SET state=? WHERE run_id=?").run(
        row.attempts >= 2 ? "failed" : "suppressed",
        id,
      );
      return;
    }
    db.prepare("UPDATE workflow_push SET state='sending',attempts=attempts+1,due_ms=? WHERE run_id=?").run(
      Date.now() + 30000,
      id,
    );
    return row;
  });
  if (!data) return;
  const report = JSON.parse(data.report_json);
  let state = "submitted",
    reason = null;
  try {
    await sink(
      (deliveryPhase(data.delivery_state)?.headline ?? report.headline) +
        " · " +
        report.jobs +
        " 个任务 · " +
        id.slice(0, 11),
    );
  } catch (err) {
    reason = /NOTIFICATIONS_DISABLED/.test(err.message) ? "disabled" : "delivery_failed";
    state = data.attempts === 0 && reason !== "disabled" ? "queued" : "failed";
  }
  getDb()
    .prepare(
      "UPDATE workflow_push SET state=?,reason=?,due_ms=? WHERE run_id=? AND state='sending' AND attempts=?",
    )
    .run(state, reason, Date.now() + 2500, id, data.attempts + 1);
  return state;
}

export async function flushNotifications() {
  const queue = getDb()
    .prepare("SELECT run_id FROM workflow_push WHERE state IN ('queued','sending') AND due_ms<=? LIMIT 10")
    .all(Date.now());
  for (const row of queue) await deliver(row.run_id);
}
