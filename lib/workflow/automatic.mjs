import fs from "node:fs";
import path from "node:path";
import { getDefaultRegistry } from "../../adapters/index.mjs";
import { getAdapterConfig, loadBridgeConfig } from "../../core/config.mjs";
import { resolveDispatchPlanAsync } from "../../core/dispatch.mjs";
import { assertConfigHealthyForExecution, getCallerInfo, resolveWorkingDir } from "../../core/execution.mjs";
import { getDataDir, normalizeWorkspaceKey, redactSecrets, redactUrlCredentials } from "../paths.mjs";
import { eligibleTarget, nativeTargets } from "./targets.mjs";
import { compilePlan } from "./plan.mjs";

const roles = {
  research: ["dsh_run", "codex_run", "claude_run", "agy_run"],
  code: ["codex_run", "agy_run", "claude_run", "dsh_run"],
  ui: ["agy_run", "codex_run", "claude_run", "dsh_run"],
  review: ["dsh_run", "codex_run", "claude_run", "agy_run"],
  synthesis: ["dsh_run", "codex_run", "claude_run", "agy_run"],
};

export function requestText(s, max) {
  if (typeof s !== "string" || !s.trim() || s.length > max || redactUrlCredentials(redactSecrets(s)) !== s)
    throw Error("Expected a short non-sensitive workflow goal or brief");
  return s.trim();
}

// Language only selects read-only analysis lenses. It can never grant write access.
export function decompose(goal, mode, briefs) {
  if (briefs !== undefined) {
    if (mode === "quick" || !Array.isArray(briefs) || !briefs.length || briefs.length > 5)
      throw Error("Provide 1–5 read-only briefs in auto or deep mode");
    return briefs.map((b) => {
      if (
        !b ||
        !["research", "code", "review", "ui"].includes(b.role) ||
        Object.keys(b).some((k) => !["role", "task"].includes(k))
      )
        throw Error("Invalid read-only role brief");
      return { role: b.role, task: requestText(b.task, 1400) };
    });
  }
  const ui = /前端|界面|交互|布局|浏览器|\b(ui|ux|frontend|layout|accessibility)\b/i.test(goal);
  const code =
    /代码|项目|架构|修复|性能|实现|函数|仓库|测试|报错|\b(code|repo|project|bug|test|fix|api|architecture|performance)\b/i.test(
      goal,
    );
  const review = /评审|审查|风险|排查|缺陷|可靠性|\b(review|audit|risk|diagnose)\b/i.test(goal);
  const research = /文献|调研|论文|科研|实验|比较|对比|\b(paper|research|compare|experiment)\b/i.test(goal);
  const multi =
    /并行|协作|多智能体|团队|全面|独立|深入|多个角度|\b(team|parallel|deep|independent|comprehensive)\b/i.test(
      goal,
    );
  const role = ui ? "ui" : research ? "research" : code ? "code" : review ? "review" : "research";
  const lenses = {
    code: "检查相关实现和调用路径，列出直接证据与边界条件。",
    review: "独立检查反例、风险和验证缺口，按影响给出优先级。",
    research: "提取相关资料与可核实依据，区分事实、推测和缺失信息。",
    ui: "从用户操作路径检查界面实现与可用性，不把静态阅读描述为实机验证。",
  };
  if (mode === "quick" || (mode === "auto" && !multi && [ui, code, review, research].filter(Boolean).length < 2))
    return [{ role, task: "直接回答目标，附可复核的证据和局限。" }];
  const second = role === "review" ? "research" : code && role !== "code" && !review ? "code" : "review";
  const selected = [role, second];
  if (mode === "deep") selected.push(["review", "research", "code"].find((x) => !selected.includes(x)));
  return selected.map((r) => ({ role: r, task: lenses[r] }));
}

function projectProfile(cwd) {
  const file = path.join(getDataDir(), "workflow-checks.json");
  if (!fs.existsSync(file))
    throw Error("No registered project checks. Configure workflow-checks.json before requesting writes.");
  const matches = Object.entries(JSON.parse(fs.readFileSync(file, "utf8"))).filter(([, v]) => {
    try {
      return (
        path.isAbsolute(v.repo) &&
        normalizeWorkspaceKey(fs.realpathSync.native(v.repo)) === normalizeWorkspaceKey(cwd)
      );
    } catch {
      return false;
    }
  });
  if (matches.length !== 1) throw Error("Select one registered verification profile for this project");
  return matches[0][0];
}

async function available(cwd, feature) {
  assertConfigHealthyForExecution();
  const registry = await getDefaultRegistry();
  const cfg = loadBridgeConfig();
  const { caller, depth, maxDepth } = getCallerInfo();
  if (depth >= maxDepth) throw Error("Workflow exceeds the caller depth limit");
  const routes = new Map();
  const extras = feature ? [] : cfg.orchestration.workflowTargets.filter(t => !nativeTargets.includes(t));
  for (const target of [...nativeTargets, ...extras]) {
    const adapter = registry.getToolEntry(target)?.adapter;
    if (
      !adapter ||
      registry.getTargetAgentName(target) === caller ||
      !eligibleTarget(target, registry, cfg, feature)
    )
      continue;
    try {
      if (!adapter.probe(getAdapterConfig(adapter.id))?.ok) continue;
      const result = await resolveDispatchPlanAsync({ target, cwd, prompt: "workflow readiness", registry });
      if (result.ok) routes.set(target, { adapter, result });
    } catch {
      /* unavailable local CLI or missing model selection */
    }
  }
  const usage = new Map();
  return async (role, write = false, exclude = null, backup = null) => {
    const name = "workflow-" + role;
    const preferred = cfg.presets?.[name]?.target;
    const candidates = (backup || [...roles[role], ...extras]).filter((t) => {
      const cap = routes.get(t)?.adapter.capabilities;
      return t !== exclude && cap && (!write || (cap.fileEditing && cap.worktree));
    });
    if (!candidates.length)
      throw Error("No eligible " + role + " runner. Check adapter availability, caller and worktree capability.");
    const preset = !backup && candidates.includes(preferred);
    const target = backup
      ? candidates[0]
      : preset
        ? preferred
        : candidates.sort((a, b) => (usage.get(a) || 0) - (usage.get(b) || 0))[0];
    const route = preset
      ? await resolveDispatchPlanAsync({ target, model: "@" + name, prompt: "workflow readiness", cwd, registry })
      : routes.get(target).result;
    if (!route.ok) throw Error(route.reason);
    if (!backup) usage.set(target, (usage.get(target) || 0) + 1);
    const params = {};
    for (const field of ["model", "provider", "reasoning_effort", "effort"]) {
      const v = route.resolvedRoute?.[field] ?? route.params[field];
      if (v) params[field] = v;
    }
    return {
      role,
      target,
      params,
      preset: route.preview.preset,
      model: route.preview.model,
      reason: preset ? "role preset" : exclude ? "independent adapter" : "available role preference and workload",
    };
  };
}

export async function automaticPlan({
  goal,
  cwd,
  mode = "auto",
  briefs,
  write = false,
  profile,
  autoRework = false,
  timeout_sec,
  retries,
  fallback,
  minimumAnalysts = 1,
}) {
  goal = requestText(goal, 5000);
  if (
    !["auto", "quick", "deep"].includes(mode) ||
    typeof write !== "boolean" ||
    typeof autoRework !== "boolean" ||
    typeof cwd !== "string" ||
    !path.isAbsolute(cwd)
  )
    throw Error("Expected quick, auto or deep and an absolute cwd");
  if (!write && (profile !== undefined || autoRework))
    throw Error("Verification and rework require explicit write=true");
  cwd = resolveWorkingDir(cwd);
  const route = await available(cwd, write);
  const extraTargets = fallback === undefined ? [] : loadBridgeConfig().orchestration.workflowTargets;
  if (write && (fallback !== undefined || retries !== undefined)) throw Error("Automatic retries are read-only");
  if (retries !== undefined && (!Number.isInteger(retries) || retries < 0 || retries > 2))
    throw Error("Expected retries from 0 to 2");
  if (
    fallback !== undefined &&
    (!Array.isArray(fallback) ||
      !fallback.length ||
      fallback.length > 4 ||
      fallback.some((t) => !nativeTargets.includes(t) && !extraTargets.includes(t)))
  )
    throw Error("Expected a list of approved fallback runners");
  const assignments = new Map();
  let input;
  if (write) {
    if (briefs !== undefined) throw Error("Development uses the fixed isolated feature template");
    const coder = await route(/前端|界面|\b(ui|frontend)\b/i.test(goal) ? "ui" : "code", true);
    const reviewer = await route("review", false, coder.target);
    for (const id of ["implement", "repair"]) assignments.set(id, coder);
    for (const id of ["review", "recheck"]) assignments.set(id, reviewer);
    input = {
      kind: "feature",
      cwd,
      task: goal,
      coder: coder.target,
      reviewer: reviewer.target,
      profile: profile ?? projectProfile(cwd),
      autoRework,
      timeout_sec,
    };
  } else {
    let parts = decompose(goal, mode, briefs);
    if (minimumAnalysts > 1 && parts.length === 1) parts = decompose(goal, "deep").slice(0, 2);
    const nodes = [];
    const prompt =
      "Work read-only. Do not edit, execute changes or delegate. Respond in the user's language.\nGoal: " + goal;
    for (const [i, part] of parts.entries()) {
      const id = part.role + "-" + (i + 1);
      const assignment = await route(part.role);
      assignments.set(id, assignment);
      nodes.push({ id, target: assignment.target, task: prompt + "\nFocus: " + part.task });
    }
    if (nodes.length > 1) {
      const synthesis = await route("synthesis");
      assignments.set("summary", synthesis);
      nodes.push({
        id: "summary",
        target: synthesis.target,
        depends_on: nodes.map((n) => n.id),
        task:
          prompt +
          "\nSynthesize the attached analyses. Answer the goal first, merge duplicate findings, cite evidence, note disagreements and unverified items. Do not claim unseen or truncated results.",
      });
    }
    input = { kind: "research", cwd, nodes, timeout_sec };
  }
  const plan = await compilePlan(input);
  for (const node of plan.nodes) node.assignment = assignments.get(node.id);
  if (!write) {
    plan.retries = retries ?? 1;
    for (const n of plan.nodes) {
      if (!fallback?.some((t) => t !== n.target)) continue;
      n.backup = await route(n.assignment.role, false, n.target, fallback);
    }
  }
  return { ...plan, mode, goal };
}

export function describePlan(plan) {
  const targets = new Set(plan.nodes.filter((n) => n.target).map((n) => n.target));
  const warnings =
    plan.kind === "research" && plan.nodes.length > 1 && targets.size === 1
      ? ["All roles will use the same runner. This is not an independent cross-runner review."]
      : [];
  return {
    warnings,
    retries: plan.retries ?? 0,
    maxModelCalls: plan.nodes.reduce(
      (sum, n) => sum + (n.target ? 1 + (plan.retries ?? 0) + (n.backup ? 1 : 0) : 0),
      0,
    ),
    kind: plan.kind,
    mode: plan.mode || "manual",
    cwd: plan.cwd,
    timeout_sec: plan.timeout,
    profile: plan.profile,
    base: plan.base,
    autoRework: plan.nodes.some((n) => n.type === "repair"),
    nodes: plan.nodes.map((n) => ({
      id: n.id,
      depends_on: n.deps,
      role: n.assignment?.role || n.type,
      target: n.target || "registered_check",
      model: n.assignment?.model,
      fallback: n.backup?.target,
      preset: n.assignment?.preset,
      reason: n.assignment?.reason,
      access: ["repair", "write"].includes(n.type)
        ? "isolated-write"
        : n.type === "verify"
          ? "project-check"
          : "read-only",
      task: n.task || (n.type === "write" ? plan.task : undefined),
    })),
  };
}
