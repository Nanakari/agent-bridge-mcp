import { getDb } from "../db.mjs";

export function milestone(db, id, kind, { node = null, job = null, target = null, detail = null } = {}) {
  db.prepare(
    "INSERT INTO workflow_events(run_id,at_ms,kind,node_id,job_id,target,detail) VALUES(?,?,?,?,?,?,?)",
  ).run(id, Date.now(), kind, node, job, target, detail);
}

// Keep the immutable execution receipt separate from the current delivery state.
const deliveryPhases = {
  applying: { headline: "交付结果待核对，请在操作结束后用 workflow recover 检查", nextAction: "recover_delivery" },
  rolling_back: {
    headline: "回滚结果待核对，请在操作结束后用 workflow recover 检查",
    nextAction: "recover_delivery",
  },
  held: { headline: "成果已暂存，解除暂存后可继续验收", nextAction: "release_or_rework" },
  revised: { headline: "已有返工版本，请查看新版", nextAction: "inspect_revision" },
  applied: { headline: "已交付到工作区，未自动提交", nextAction: "none" },
  rolled_back: { headline: "本次交付已回滚", nextAction: "none" },
};

export function deliveryPhase(state) {
  return Object.hasOwn(deliveryPhases, state) ? { currentStatus: state, ...deliveryPhases[state] } : null;
}

const labels = {
  applying: "交付待核对",
  rolling_back: "回滚待核对",
  held: "成果已暂存",
  revised: "已有返工版本",
  applied: "已交付",
  rolled_back: "已回滚",
  running: "执行中",
  paused: "已暂停",
  cancelling: "正在取消",
  stopping: "正在停止",
  cancelled: "已取消",
  blocked: "需要处理",
  awaiting_delivery: "待人工交付",
  succeeded: "已完成",
  failed: "执行失败",
  pending: "等待派单",
  checking: "正在验证",
  skipped: "已跳过",
  retry: "等待重试",
  fallback: "切换执行器",
  recovered: "已接管",
  updated: "补充要求已保存",
  timed_out: "已超时",
  interrupted: "执行中断",
  started: "已创建",
};

export function progressSnapshot(id, db = getDb(), after = 0) {
  const events = db
    .prepare(
      "SELECT seq,at_ms AS atMs,kind,node_id AS node,job_id AS jobId,target,detail FROM workflow_events WHERE run_id=? AND seq>? ORDER BY seq LIMIT 128",
    )
    .all(id, after);
  const step = db.prepare("SELECT node_id AS id,status FROM workflow_nodes WHERE run_id=? ORDER BY rowid").all(id);
  const live = step.filter((n) => ["pending", "running", "checking"].includes(n.status));
  const latest = events.at(-1);
  const done = step.length - live.length;
  const total = step.length;
  const active = live.filter((n) => n.status !== "pending").map((n) => n.id);
  const info = latest
    ? [latest.node, latest.target, labels[latest.kind] || latest.kind, latest.detail].filter(Boolean).join(" · ")
    : "";
  return {
    done,
    total,
    active,
    events,
    cursor: latest?.seq || after,
    message: [id.slice(0, 11), done + "/" + total, info, active.length ? "进行中 " + active.join(", ") : ""]
      .filter(Boolean)
      .join(" · "),
  };
}
