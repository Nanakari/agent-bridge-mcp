/**
 * Structured Failure Diagnostics & Actionable Recovery Advisor (v1.14 P0-14).
 *
 * Pure deterministic classifier built strictly from persisted job facts (status, error,
 * meta/warnings, session/resumable state, worktree DB status, totalChars, heartbeat).
 * Never guesses unverified outcomes or invokes an LLM.
 */

import { redactSecrets } from "../paths.mjs";

const FAILURE_STATUSES = new Set(["failed", "timed_out", "interrupted", "cancel_failed"]);

function classifyCause(status, errText, job) {
  const msg = String(errText || "");
  const warnings = Array.isArray(job?.summary?.warnings) ? job.summary.warnings : [];
  const meta = job?.meta && typeof job.meta === "object" ? job.meta : {};

  if (status === "cancel_failed" || /TERMINATION_UNCONFIRMED|Cancel incomplete/i.test(msg)) {
    return {
      category: "cancel_failed",
      headline: "取消未确认退出",
      summary: "子进程树尚未确认完全退出，当前仍占用并发槽位、会话或 Worktree 锁。",
      cliStatus: "running_or_unconfirmed",
      serviceStatus: "unknown",
    };
  }
  if (/CONFIG_CORRUPT|invalidApplyApproval/i.test(msg)) {
    return {
      category: "config_corrupt",
      headline: "配置文件异常（Fail-Closed 保护）",
      summary: "bridge.config.json 存在语法或策略错误，正式执行已被阻断。",
      cliStatus: "not_started",
      serviceStatus: "not_reached",
    };
  }
  // P1-A14: Check structured budget evidence BEFORE generic timeout!
  if (
    meta.budgetExpired === true ||
    warnings.includes("BUDGET_TIMEOUT") ||
    /BUDGET_EXCEEDED|BUDGET_TIMEOUT|RESUME_LIMIT_EXCEEDED|GROUP_JOB_LIMIT_EXCEEDED|budget deadline exceeded/i.test(msg)
  ) {
    return {
      category: "budget_exceeded",
      headline: "任务组预算或续聊上限已达",
      summary: "执行已触发硬护栏停止，已产生的输出与会话快照均已保留。",
      cliStatus: "started",
      serviceStatus: "stopped_by_budget",
    };
  }
  // P1-A14: Check local CLI spawn/missing executable BEFORE network regex (avoids false match on paths containing "network")!
  if (/ENOENT|ADAPTER_UNAVAILABLE|ENTRY_NOT_FOUND|Worker spawn failed|not recognized as an internal|command not found/i.test(msg)) {
    return {
      category: "cli_not_found",
      headline: "本地 CLI 启动失败",
      summary: "未找到可执行文件或本地进程拉起失败，任务尚未进入模型推理阶段。",
      cliStatus: "not_started",
      serviceStatus: "not_reached",
    };
  }
  if (/ECONNREFUSED|ETIMEDOUT|ENOTFOUND|ECONNRESET|socket hang up|fetch failed|connect timeout|network error|502|503|504|upstream.*timeout/i.test(msg)) {
    return {
      category: "model_network_timeout",
      headline: "模型服务连接超时或不可达",
      summary: "本地 CLI 已尝试运行，但连接上游模型服务失败或超时。",
      cliStatus: "started",
      serviceStatus: "connection_failed",
    };
  }
  if (/429|RATE_LIMITED|too many requests|quota exceeded|insufficient_quota/i.test(msg)) {
    return {
      category: "rate_limited",
      headline: "模型服务触发限流或配额不足",
      summary: "上游模型接口返回限流/配额错误，建议稍后重试或切换其他可用模型。",
      cliStatus: "started",
      serviceStatus: "rate_limited",
    };
  }
  if (/401|403|unauthorized|invalid.?api.?key|authentication|not logged in|login required/i.test(msg)) {
    return {
      category: "auth_error",
      headline: "模型服务鉴权失败",
      summary: "CLI 凭据或 API Key 无效/过期，请检查对应工具登录态或环境变量。",
      cliStatus: "started",
      serviceStatus: "auth_failed",
    };
  }
  if (/EACCES|EPERM|sandbox|read-only|permission denied/i.test(msg)) {
    return {
      category: "sandbox_denied",
      headline: "沙箱或文件权限受限",
      summary: "目标操作被当前沙箱策略或操作系统权限拦截。",
      cliStatus: "started",
      serviceStatus: "ok",
    };
  }
  if (status === "timed_out" || /\bTIMEOUT\b|deadline exceeded/i.test(msg)) {
    return {
      category: "timeout",
      headline: "任务执行超时",
      summary: "任务超过单次时间上限被安全终止，可检查已有进度后决定是否续聊继续。",
      cliStatus: "started",
      serviceStatus: "timed_out",
    };
  }
  if (status === "interrupted" || /Worker process exited unexpectedly/i.test(msg)) {
    return {
      category: "worker_interrupted",
      headline: "后台 Worker 异常中断",
      summary: "Worker 进程在写完终态前意外退出，已由 Bridge 核验并回收占位。",
      cliStatus: "interrupted",
      serviceStatus: "unknown",
    };
  }
  return {
    category: "execution_error",
    headline: "任务执行失败",
    summary: "执行器返回非零退出或运行时错误，请展开详细错误与输出进一步排查。",
    cliStatus: "started",
    serviceStatus: "unknown",
  };
}

/**
 * Builds an actionable diagnostic card for failed, timed-out, interrupted, or cancel_failed jobs.
 * Returns null for healthy running/queued/succeeded jobs.
 */
export function buildJobDiagnostic(job) {
  if (!job || typeof job !== "object") return null;
  const status = String(job.status || "");
  const isStalledHeartbeat =
    status === "running" && typeof job.heartbeatAgeMs === "number" && job.heartbeatAgeMs >= 45_000;
  if (!FAILURE_STATUSES.has(status) && !isStalledHeartbeat) {
    return null;
  }

  const errText = job.error ? redactSecrets(String(job.error)) : "";
  const rawDeliveryStatus = job.summary?.delivery?.status;
  const worktreeCleaned = rawDeliveryStatus === "cleaned" || job.meta?.worktree?.cleaned === true;
  const worktreeUsable = Boolean(job.hasWorktree && !worktreeCleaned && rawDeliveryStatus !== "none");
  const totalChars = Number(job.totalChars || 0);
  const resultCommitted = job.resultState === "committed";
  const outputProduced = totalChars > 0;
  const outputAvailable = outputProduced && job.resultState !== "expired" && job.resultState !== "expiring";
  const sessionPreserved = Boolean(job.sessionId && job.resumable && !worktreeCleaned);

  if (isStalledHeartbeat) {
    const secs = Math.round(job.heartbeatAgeMs / 1000);
    return {
      category: "heartbeat_stale",
      headline: `Worker 心跳已延迟 ${secs} 秒`,
      summary: "长时间未收到 Worker 心跳，进程可能卡死或已退出。点击刷新将执行实时进程身份核验。",
      facts: {
        cliStatus: "unknown",
        serviceStatus: "unknown",
        outputProduced,
        outputAvailable,
        resultCommitted,
        sessionPreserved,
        codeChanges: worktreeUsable ? "worktree_present" : "not_tracked",
      },
      actions: [
        { id: "refresh_status", label: "实时核验进程状态", primary: true },
        { id: "cancel", label: "取消任务", danger: true },
        { id: "view_timeline", label: "查看时间线" },
      ],
      rawError: errText || null,
    };
  }

  const cause = classifyCause(status, errText, job);
  const startedEvidence = Boolean(job.startedAt || Number(job.eventCount || 0) > 0 || job.sessionId);
  const cliStatus =
    cause.cliStatus === "not_started"
      ? "not_started"
      : startedEvidence
        ? cause.cliStatus
        : "unknown";
  const changedFiles = job.summary?.changedFiles;
  const codeChanges = worktreeCleaned
    ? "cleaned"
    : worktreeUsable
      ? typeof changedFiles === "number"
        ? changedFiles > 0
          ? "detected"
          : "none"
        : "worktree_present"
      : "not_tracked";

  const actions = [];
  if (cause.category === "cancel_failed") {
    actions.push({ id: "retry_cancel", label: "重试取消", primary: true, danger: true });
  }
  if (sessionPreserved && cause.category !== "cancel_failed" && cause.category !== "config_corrupt") {
    actions.push({ id: "resume", label: "继续会话", primary: actions.length === 0 });
  }
  if (worktreeUsable && codeChanges !== "none") {
    actions.push({ id: "open_diff", label: "检查代码变更" });
  }
  if (["model_network_timeout", "rate_limited", "auth_error"].includes(cause.category)) {
    actions.push({
      id: "switch_model",
      label: "尝试其他模型（/bmodels）",
      hint: "调用 model_list 查看当前可用执行器与模型",
    });
  }
  if (cause.category === "config_corrupt") {
    actions.push({
      id: "check_config",
      label: "检查 bridge.config.json",
      hint: "修复配置文件语法或策略值后刷新",
    });
  }
  if (outputAvailable) {
    actions.push({ id: "open_output", label: "查看已生成输出" });
  }
  actions.push({ id: "view_timeline", label: "查看过程时间线" });

  return {
    category: cause.category,
    headline: cause.headline,
    summary: cause.summary,
    facts: {
      cliStatus,
      serviceStatus: cause.serviceStatus,
      outputProduced,
      outputAvailable,
      resultCommitted,
      sessionPreserved,
      codeChanges,
      ...(typeof changedFiles === "number" ? { changedFileCount: changedFiles } : {}),
    },
    actions,
    rawError: errText || null,
  };
}
