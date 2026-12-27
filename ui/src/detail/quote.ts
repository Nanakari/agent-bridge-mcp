import { statusLabel, type JobResultPayload, type MonitorJob } from "../contracts/monitor.ts";

export type QuoteMode = "summary" | "excerpt" | "custom";

export interface BuildQuoteOptions {
  job: MonitorJob;
  mode: QuoteMode;
  includeMetaIds: boolean;
  resultContent: string | null | undefined;
  resultPayload?: JobResultPayload | null;
  resultError?: string | null;
  isLoading?: boolean;
  isActive?: boolean;
}

export function getResultPayloadIssue(
  job: Pick<MonitorJob, "resultState">,
  resultPayload?: JobResultPayload | null
): string | null {
  if (resultPayload?.digestMismatch) {
    return "结果文件 SHA-256 完整性校验失败（文件可能已被篡改）";
  }
  if (job.resultState === "expired" || job.resultState === "expiring" || resultPayload?.resultExpired) {
    return "该任务产出文件已过期清理";
  }
  if (resultPayload?.resultMissing) {
    return "已提交的结果文件在磁盘上缺失";
  }
  if (resultPayload?.ok === false) {
    return `结果读取异常：${resultPayload.error || "未知错误"}`;
  }
  return null;
}

/**
 * Build deterministic, contract-accurate quote text for JobDrawer (P0-02 / P2-04 / P2-06).
 * Reads `job.summary.changedFiles` as `number | null`, `job.error` as `string | null`,
 * and explicitly surfaces integrity/missing/expired payload failures instead of hiding them.
 */
export function buildJobQuoteText({
  job,
  mode,
  includeMetaIds,
  resultContent,
  resultPayload = null,
  resultError = null,
  isLoading = false,
  isActive = false,
}: BuildQuoteOptions): string {
  const payloadIssue = getResultPayloadIssue(job, resultPayload);
  const rawContent = !payloadIssue && typeof resultContent === "string" ? resultContent : "";
  const excerpt = rawContent.slice(0, 1200);
  const lines: string[] = [
    `[Agent Bridge 任务汇报] ${job.displayTitle || job.target} -> ${statusLabel(job.status)}`,
    job.groupId ? `任务组：${job.groupId}` : "",
  ];

  if (includeMetaIds) {
    lines.push(`Job ID: ${job.jobId}`);
    if (job.sessionId) lines.push(`Session ID: ${job.sessionId}`);
    if (job.meta?.worktree?.branch) {
      const wtPath = job.meta.worktree.path ? ` (${job.meta.worktree.path})` : "";
      lines.push(`Worktree: ${job.meta.worktree.branch}${wtPath}`);
    }
  } else if (job.meta?.worktree?.branch) {
    lines.push(`Worktree 分支：${job.meta.worktree.branch}`);
  }

  if (mode === "summary") {
    if (typeof job.summary?.changedFiles === "number") {
      lines.push(`改动文件数：${job.summary.changedFiles}`);
    }
    if (payloadIssue) {
      lines.push(`产出状态：${payloadIssue}`);
    }
    if (typeof job.error === "string" && job.error.trim()) {
      lines.push(`错误：${job.error.trim()}`);
    }
  } else {
    if (payloadIssue) {
      lines.push(`\n（${payloadIssue}）`);
    } else if (excerpt) {
      lines.push(`\n产出节选：\n${excerpt}`);
    } else if (resultError) {
      lines.push(`\n（产出正文加载失败：${resultError}）`);
    } else if (isLoading) {
      lines.push("\n（正在按需加载产出正文…）");
    } else if (!isActive) {
      lines.push("\n（该任务暂无产出正文）");
    }
    if (typeof job.error === "string" && job.error.trim()) {
      lines.push(`错误：${job.error.trim()}`);
    }
  }

  return lines.filter(Boolean).join("\n");
}

export function resumeDraftSignature(prompt: string, timeoutSec: number): string {
  return `${timeoutSec}::${prompt}`;
}
