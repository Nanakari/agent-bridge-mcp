import { loadBridgeConfig } from "../../core/config.mjs";
import path from "node:path";
import { getDb } from "../db.mjs";
import { resolveProjectKeys } from "../paths.mjs";
import { resolveWorkingDir, getBudgetPolicy, getCallerInfo } from "../../core/execution.mjs";
import { contextHash } from "./plan.mjs";
import { requestText, decompose } from "./automatic.mjs";

// The caller owns local replies and permission to delegate. A language match
// alone cannot grant permission to write or resume an existing workflow.
export function decide({ goal, cwd, mode, briefs, write = false, delegate = true, user_requested = false }) {
  const cfg = loadBridgeConfig();
  const { dispatchMode, defaultDepth } = cfg.orchestration;
  const implicit = mode === undefined;
  if (implicit) mode = briefs ? "auto" : defaultDepth;
  const text = requestText(goal, 5000);
  if (
    typeof cwd !== "string" ||
    !path.isAbsolute(cwd) ||
    !["auto", "quick", "deep"].includes(mode) ||
    typeof write !== "boolean" ||
    typeof user_requested !== "boolean" ||
    typeof delegate !== "boolean"
  )
    throw Error("Expected absolute cwd and valid workflow options");
  cwd = resolveWorkingDir(cwd);
  const { depth, maxDepth } = getCallerInfo();
  const budget = getBudgetPolicy().maxGroupJobs;
  const result = (route, reason, analysts = 0, extra = {}) => ({
    route,
    dispatchMode,
    mode,
    reason,
    analysts,
    modelCalls: analysts + (analysts > 1 ? 1 : 0),
    ...extra,
  });
  if (
    !delegate ||
    /不要(?:委派|分派|协作|并行|多智能体)|不(?:要|用|需)(?:.*?)(?:智能体|委派|并行)|无需(?:多智能体|协作)|不要调用其他|禁止(?:委派|协作|调用其他)|仅自己|单智能体|你自己|独自完成|\b(?:work alone|solo|no delegation|do not delegate|don't delegate|single agent)\b/i.test(
      text,
    )
  )
    return result("local", "用户或宿主要求当前助手独立处理");
  if (
    /只(?:看|要|需)(?:分工|计划|预览)|不要(?:执行|启动)|先规划|仅预览|\b(?:preview only|plan only|do not run)\b/i.test(
      text,
    )
  )
    return result("preview", "只展示计划，未派单");
  if (cfg._meta.corruptConfig) return result("local", "配置异常，请先修复配置");
  if (dispatchMode === "manual" && !user_requested)
    return result("local", "手动模式仅在用户明确要求委派时启动");
  if (
    /继续(?:昨天|之前|上次|未完成|刚才|上一|这个)|恢复(?:任务|工作流)|\b(?:resume|continue) (?:the |my )?(?:last|previous|unfinished|workflow)\b/i.test(
      text,
    )
  ) {
    const db = getDb();
    const keys = resolveProjectKeys(cwd, { db });
    const matches = db
      .prepare(
        "SELECT run_id AS runId,status,kind FROM workflow_runs WHERE project_key=? AND context_hash=? AND status IN ('running','paused','stopping','cancelling') ORDER BY updated_ms DESC LIMIT 6",
      )
      .all(keys.repoRootKey || keys.workspaceKey, contextHash());
    return result(
      "existing",
      matches.length === 1 ? "找到同项目、同权限的已有流程" : "未找到唯一流程，未创建新任务",
      0,
      { matches },
    );
  }
  if (
    !briefs &&
    (implicit || mode === "auto") && !user_requested &&
    /^(?:请问|能否解释|如何|怎样|什么是|是否需要|怎么使用|what is\b|how (?:do|does|can|to)\b)/i.test(text)
  )
    return result("local", "用户在询问用法或原理，未派单");
  if (depth >= maxDepth) return result("local", "调用深度已达上限");
  if (write) {
    if (budget < 2) return result("local", "当前任务组预算无法完成独立评审，未写入");
    if (/不要修改|不(?:实际)?修改|只读|仅分析|不要写入|\b(?:read.only|no changes|do not edit)\b/i.test(text))
      return result("local", "目标限制与写入选项冲突，未执行");
    return result("feature", "明确授权的隔离开发与独立评审", 2, { modelCalls: 2 });
  }
  const parts = decompose(text, mode, briefs);
  const broad =
    text.length >= 900 ||
    /跨(?:文件|模块|项目)|全仓|复杂|疑难|多篇|[两三四五六七八九十2-9]篇|并发|根因|多方案|多个方案|\b(?:multi.file|cross.module|root cause|multiple papers|complex)\b/i.test(
      text,
    );
  const explicit = user_requested ||
    /协作|多智能体|团队|并行|委派|分工|独立评审|\b(?:team|parallel|delegate|second opinion)\b/i.test(text);
  const simple =
    /^(?:请|帮我|简单|能否)*(?:解释|翻译|润色|改写|什么是|说明一下)|^(?:please )?(?:explain|translate|what is|rephrase)\b/i.test(
      text,
    );
  const eager = dispatchMode === "eager" && !simple &&
    /检查|调查|分析|审计|评估|查找|研究|核对|排查|调研|评审|审查|测试|对比|比较|\b(?:analy[sz]e|check|investigate|audit|research|review|test|compare|inspect)\b/i.test(text);
  if ((implicit || mode === "auto") && !briefs && !explicit && !broad &&
      (simple || (!eager && decompose(text, "auto").length === 1)))
    return result("local", "单一目标可由当前助手直接完成，省去额外调用");
  const n = mode === "auto" && !briefs && (broad || explicit) ? Math.max(2, parts.length) : parts.length;
  if (n + (n > 1 ? 1 : 0) > budget) return result("local", "当前任务组预算不足以完成分析和汇总，未派单");
  return result(
    "research",
    briefs
      ? "使用调用方提供的子任务"
      : explicit
        ? "用户要求协作"
        : broad
          ? "问题涉及多个范围，需要交叉核对"
          : mode !== "auto"
            ? "使用指定分析深度"
            : eager ? "积极模式委派分析任务" : "可拆分为独立分析任务",
    n,
  );
}
