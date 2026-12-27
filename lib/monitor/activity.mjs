/**
 * Deterministic Agent Business Activity Classifier & Live Staleness View (v1.14 P0-09 / P0-10).
 *
 * Design invariants:
 * - Zero LLM calls; 100% derived from structured normalized events and SQLite columns.
 * - NEVER parses agent prose/command output to guess test pass/fail.
 * - Distinguishes worker heartbeat liveness from business-event freshness (stale output vs suspected lost).
 */

import path from "node:path";
import { redactSecrets } from "../paths.mjs";

export const HEARTBEAT_STALE_MS = 45_000;
export const BUSINESS_OUTPUT_STALE_MS = 60_000;
const STARTING_STALE_MS = 45_000;

function basenameSafe(raw) {
  if (typeof raw !== "string" || !raw.trim()) return "";
  const cleaned = raw.trim().replace(/[\\/]+$/, "");
  if (!cleaned) return "";
  return path.basename(cleaned).slice(0, 64);
}

function extractTargetFileFromData(data) {
  if (!data || typeof data !== "object") return "";
  for (const key of ["path", "file_path", "filePath", "Path", "AbsolutePath", "TargetFile", "filename", "file"]) {
    if (typeof data[key] === "string" && data[key].trim()) {
      return basenameSafe(data[key]);
    }
  }
  if (Array.isArray(data.paths) && typeof data.paths[0] === "string") {
    return basenameSafe(data.paths[0]);
  }
  return "";
}

// P0-N03: Explicit allowlist of safe (command -> subcommands) pairs so arbitrary positional args
// (e.g. `echo CANARY`, `curl https://...`) NEVER appear in activity labels!
const SAFE_COMMAND_SUBCOMMANDS = new Map([
  ["git", new Set(["status", "diff", "log", "branch", "show", "checkout", "switch", "commit", "add", "reset", "rev-parse", "worktree", "fetch", "pull", "push", "stash", "merge", "rebase", "tag", "grep", "ls-files"])],
  ["npm", new Set(["test", "run", "install", "ci", "build", "exec", "ls", "view", "info", "audit", "typecheck", "lint", "pack"])],
  ["pnpm", new Set(["test", "run", "install", "build", "exec", "ls", "typecheck", "lint"])],
  ["yarn", new Set(["test", "run", "install", "build", "typecheck", "lint"])],
  ["cargo", new Set(["test", "build", "check", "clippy", "fmt", "run", "doc"])],
  ["go", new Set(["test", "build", "vet", "fmt", "mod", "run"])],
  ["dotnet", new Set(["test", "build", "restore", "run", "format"])],
]);

function summarizeSafeCommand(rawCmd) {
  // P0-A04 / P0-N03: Never leak CLI arguments/tokens into activity summary; redact and keep only
  // the executable basename + strictly allowlisted safe subcommand!
  const cleaned = redactSecrets(String(rawCmd || "")).replace(/^\$\s*/, "").trim();
  if (!cleaned) return "";
  const tokens = cleaned.split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return "";
  const exe = path.basename(tokens[0].replace(/^["']|["']$/g, ""));
  const exeKey = exe.toLowerCase().replace(/\.(exe|cmd|bat|ps1)$/i, "");
  const allowedSubs = SAFE_COMMAND_SUBCOMMANDS.get(exeKey);
  const rawSub = tokens[1] ? tokens[1].replace(/^["']|["']$/g, "").toLowerCase() : "";
  const sub = allowedSubs && allowedSubs.has(rawSub) ? ` ${rawSub}` : "";
  return `${exe}${sub}`;
}

function clipLabel(text, max = 72) {
  const s = redactSecrets(String(text || "")).replace(/\s+/g, " ").trim();
  if (s.length <= max) return s;
  return s.slice(0, max - 1) + "…";
}

function fmtShortDuration(ms) {
  const sec = Math.max(0, Math.floor(Number(ms || 0) / 1000));
  if (sec < 60) return `${sec} 秒`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  if (min < 60) return rem > 0 ? `${min} 分 ${rem} 秒` : `${min} 分钟`;
  const hr = Math.floor(min / 60);
  const rmin = min % 60;
  return `${hr} 小时 ${rmin} 分`;
}

/**
 * Classifies a normalized event into a factual user-facing business activity update.
 * Returns null if the event should not overwrite the current business activity.
 */
export function classifyEventActivity(evt) {
  if (!evt || typeof evt !== "object") return null;
  const kind = String(evt.kind || "");
  const source = String(evt.source || "bridge");
  const title = String(evt.title || "").trim();
  const data = evt.data && typeof evt.data === "object" ? evt.data : null;

  if (source === "bridge" && kind === "worktree_baseline") {
    return null;
  }

  if (kind === "file_change") {
    const paths = Array.isArray(data?.paths) ? data.paths.filter((p) => typeof p === "string" && p.trim()) : [];
    const first = paths.length > 0 ? basenameSafe(paths[0]) : "";
    const label =
      paths.length > 1
        ? `正在修改 ${first || "文件"} 等 ${paths.length} 个文件`
        : first
          ? `正在修改 ${first}`
          : "正在修改文件";
    return {
      isBusinessEvent: true,
      activityPhase: "editing",
      activityLabel: clipLabel(label),
      activitySource: "file_change",
    };
  }

  if (kind === "command") {
    const cmd = summarizeSafeCommand(title);
    const label = cmd ? `正在执行命令：${cmd}` : "正在执行命令";
    return {
      isBusinessEvent: true,
      activityPhase: "running_command",
      activityLabel: clipLabel(label),
      activitySource: "command",
    };
  }

  if (kind === "tool_call") {
    const targetFile = extractTargetFileFromData(data);
    if (/^(read|view|get|cat|open|inspect|list|find|grep|search|glob|ls|web_search|web search)/i.test(title)) {
      const isSearch = /(grep|search|find|glob|web)/i.test(title);
      const label = targetFile
        ? `正在读取 ${targetFile}`
        : isSearch
          ? `正在检索：${title}`
          : `正在读取文件`;
      return {
        isBusinessEvent: true,
        activityPhase: "reading",
        activityLabel: clipLabel(label),
        activitySource: "tool_call",
      };
    }
    if (/^(edit|write|patch|replace|apply|create|multi_replace|notebookedit)/i.test(title)) {
      const label = targetFile ? `正在修改 ${targetFile}` : "正在修改文件";
      return {
        isBusinessEvent: true,
        activityPhase: "editing",
        activityLabel: clipLabel(label),
        activitySource: "tool_call",
      };
    }
    if (/^(bash|shell|exec|run_command|terminal|powershell)/i.test(title)) {
      const cmd = typeof data?.command === "string" ? summarizeSafeCommand(data.command) : "";
      return {
        isBusinessEvent: true,
        activityPhase: "running_command",
        activityLabel: clipLabel(cmd ? `正在执行命令：${cmd}` : "正在执行命令"),
        activitySource: "tool_call",
      };
    }
    return {
      isBusinessEvent: true,
      activityPhase: "calling_tool",
      activityLabel: clipLabel(title ? `正在调用工具：${title}` : "正在调用工具"),
      activitySource: "tool_call",
    };
  }

  if (kind === "tool_result") {
    return {
      isBusinessEvent: true,
      activityPhase: "analyzing",
      activityLabel: clipLabel(title && title !== "Tool result" ? `已获取 ${title} 结果，继续处理` : "已获取工具结果，继续分析"),
      activitySource: "tool_result",
    };
  }

  if (kind === "reasoning") {
    return {
      isBusinessEvent: true,
      activityPhase: "analyzing",
      activityLabel: "正在分析与推理",
      activitySource: "reasoning",
    };
  }

  if (kind === "message") {
    return {
      isBusinessEvent: true,
      activityPhase: "responding",
      activityLabel: "正在生成回复",
      activitySource: "message",
    };
  }

  if (kind === "usage") {
    return {
      isBusinessEvent: true,
      activityPhase: null, // preserve prior activityPhase while refreshing lastBusinessEventAt
      activityLabel: null,
      activitySource: "usage",
    };
  }

  if (kind === "error") {
    return {
      isBusinessEvent: true,
      activityPhase: "error",
      activityLabel: clipLabel(title && title !== "Error" ? `错误：${title}` : "发生执行错误"),
      activitySource: "error",
    };
  }

  if (kind === "status" && source !== "bridge") {
    if (/session started/i.test(title)) {
      return {
        isBusinessEvent: true,
        activityPhase: "starting",
        activityLabel: "会话已建立，准备执行",
        activitySource: "status",
      };
    }
    if (/turn started/i.test(title)) {
      return {
        isBusinessEvent: true,
        activityPhase: "analyzing",
        activityLabel: "开始新一轮处理",
        activitySource: "status",
      };
    }
    if (/plan/i.test(title)) {
      return {
        isBusinessEvent: true,
        activityPhase: "analyzing",
        activityLabel: "正在规划执行步骤",
        activitySource: "status",
      };
    }
  }

  return null;
}

/**
 * Pure read-side projection of a job's user-facing activity state (P0-10).
 * Reads ONLY already-persisted SQLite fields + progress_json (ZERO JSONL I/O!).
 */
export function deriveLiveActivityView(job, now = Date.now()) {
  const progress = job?.progress && typeof job.progress === "object" ? job.progress : {};
  const status = String(job?.status || "unknown");
  const deliveryStatus = job?.summary?.delivery?.status || "none";
  const agentName = job?.agentDisplayName || job?.target || "Agent";

  const heartbeatAgeMs =
    typeof job?.heartbeatAgeMs === "number"
      ? job.heartbeatAgeMs
      : job?.lastHeartbeatAt && !["succeeded", "failed", "timed_out", "cancelled", "interrupted"].includes(status)
        ? Math.max(0, now - (Date.parse(job.lastHeartbeatAt) || now))
        : null;

  const lastBusinessEventAt =
    progress.lastBusinessEventAt || job?.lastEventAt || progress.lastEventAt || null;
  const businessEventAgeMs =
    lastBusinessEventAt && !["succeeded", "failed", "timed_out", "cancelled", "interrupted"].includes(status)
      ? Math.max(0, now - (Date.parse(lastBusinessEventAt) || now))
      : null;

  const recentAction = progress.activityLabel || progress.lastEventTitle || null;

  if (status === "succeeded") {
    const hasAppliedProof = deliveryStatus === "applied" || Boolean(job?.summary?.delivery?.appliedAt || job?.meta?.worktree?.appliedAt);
    if (hasAppliedProof) {
      return {
        phase: "delivered",
        label: "已交付目标仓库",
        recentAction,
        heartbeatState: "done",
        heartbeatAgeMs: null,
        lastBusinessEventAt,
        businessEventAgeMs: null,
        stale: false,
        tone: "success",
      };
    }
    if (deliveryStatus === "cleaned") {
      return {
        phase: "completed_cleaned",
        label: "已完成（工作区已清理，未证明交付）",
        recentAction,
        heartbeatState: "done",
        heartbeatAgeMs: null,
        lastBusinessEventAt,
        businessEventAgeMs: null,
        stale: false,
        tone: "muted",
      };
    }
    if (deliveryStatus === "preserved" || deliveryStatus === "reviewing") {
      return {
        phase: "completed_pending_delivery",
        label: "成果已生成，待审阅交付（未经 Bridge 自动验证）",
        recentAction,
        heartbeatState: "done",
        heartbeatAgeMs: null,
        lastBusinessEventAt,
        businessEventAgeMs: null,
        stale: false,
        tone: "info",
      };
    }
    return {
      phase: "completed",
      label: "已完成（未经 Bridge 自动验证）",
      recentAction,
      heartbeatState: "done",
      heartbeatAgeMs: null,
      lastBusinessEventAt,
      businessEventAgeMs: null,
      stale: false,
      tone: "success",
    };
  }

  if (status === "failed") {
    return {
      phase: "failed",
      label: "执行失败",
      recentAction,
      heartbeatState: "done",
      heartbeatAgeMs: null,
      lastBusinessEventAt,
      businessEventAgeMs: null,
      stale: false,
      tone: "danger",
    };
  }
  if (status === "timed_out") {
    return {
      phase: "timed_out",
      label: "执行超时",
      recentAction,
      heartbeatState: "done",
      heartbeatAgeMs: null,
      lastBusinessEventAt,
      businessEventAgeMs: null,
      stale: false,
      tone: "danger",
    };
  }
  if (status === "interrupted") {
    return {
      phase: "interrupted",
      label: "执行异常中断",
      recentAction,
      heartbeatState: "done",
      heartbeatAgeMs: null,
      lastBusinessEventAt,
      businessEventAgeMs: null,
      stale: false,
      tone: "danger",
    };
  }
  if (status === "cancelled") {
    return {
      phase: "cancelled",
      label: "已取消",
      recentAction,
      heartbeatState: "done",
      heartbeatAgeMs: null,
      lastBusinessEventAt,
      businessEventAgeMs: null,
      stale: false,
      tone: "muted",
    };
  }

  if (status === "queued") {
    return {
      phase: "starting",
      label: `排队中，等待启动 ${agentName}`,
      recentAction: null,
      heartbeatState: "starting",
      heartbeatAgeMs,
      lastBusinessEventAt,
      businessEventAgeMs,
      stale: false,
      tone: "muted",
    };
  }

  if (status === "cancel_failed") {
    return {
      phase: "cancel_failed",
      label: "取消未确认退出（可能仍在占用槽位/工作区）",
      recentAction,
      heartbeatState: "stale",
      heartbeatAgeMs,
      lastBusinessEventAt,
      businessEventAgeMs,
      stale: true,
      tone: "danger",
    };
  }

  if (status === "cancelling") {
    return {
      phase: "cancelling",
      label: "正在终止子进程树…",
      recentAction,
      heartbeatState:
        heartbeatAgeMs == null
          ? "unknown"
          : heartbeatAgeMs >= HEARTBEAT_STALE_MS
            ? "stale"
            : "healthy",
      heartbeatAgeMs,
      lastBusinessEventAt,
      businessEventAgeMs,
      stale: false,
      tone: "warn",
    };
  }

  // Active running job: distinguish suspected_lost vs waiting_output vs live business action!
  if (heartbeatAgeMs != null && heartbeatAgeMs >= HEARTBEAT_STALE_MS) {
    return {
      phase: "suspected_lost",
      label: `疑似失联 · 心跳已延迟 ${fmtShortDuration(heartbeatAgeMs)}`,
      recentAction,
      heartbeatState: "stale",
      heartbeatAgeMs,
      lastBusinessEventAt,
      businessEventAgeMs,
      stale: true,
      tone: "danger",
    };
  }

  const startedAgeMs = job?.startedAt ? Math.max(0, now - (Date.parse(job.startedAt) || now)) : 0;
  const outputStalled =
    (businessEventAgeMs != null && businessEventAgeMs >= BUSINESS_OUTPUT_STALE_MS) ||
    (businessEventAgeMs === null && startedAgeMs >= STARTING_STALE_MS);

  if (outputStalled) {
    const idleFor = businessEventAgeMs ?? startedAgeMs;
    const hasHb = heartbeatAgeMs != null;
    const hbNote = hasHb
      ? `Worker 心跳正常（${Math.max(0, Math.round(heartbeatAgeMs / 1000))}s 前）`
      : "Worker 心跳未知（尚未收到心跳记录）";
    return {
      phase: "waiting_output",
      label: `等待新输出 · 已持续 ${fmtShortDuration(idleFor)}`,
      detail: hbNote,
      recentAction,
      heartbeatState: hasHb ? "healthy" : "unknown",
      heartbeatAgeMs,
      lastBusinessEventAt,
      businessEventAgeMs: idleFor,
      stale: true,
      tone: "warn",
    };
  }

  if (progress.activityPhase && progress.activityLabel) {
    return {
      phase: String(progress.activityPhase),
      label: String(progress.activityLabel),
      recentAction: null,
      heartbeatState: heartbeatAgeMs != null ? "healthy" : "unknown",
      heartbeatAgeMs,
      lastBusinessEventAt,
      businessEventAgeMs,
      stale: false,
      tone: "active",
    };
  }

  return {
    phase: "starting",
    label: `正在启动 ${agentName}`,
    recentAction: null,
    heartbeatState: heartbeatAgeMs != null ? "healthy" : "starting",
    heartbeatAgeMs,
    lastBusinessEventAt,
    businessEventAgeMs,
    stale: false,
    tone: "active",
  };
}
