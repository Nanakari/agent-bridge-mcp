import path from "node:path";
import { createHash } from "node:crypto";
import {
  getCallerInfo,
  getSandboxPolicyInfo,
  getBudgetPolicy,
  assertCallGuard,
  enforceSandboxPolicy,
  resolveWorkingDir,
} from "../../core/execution.mjs";
import { loadBridgeConfig } from "../../core/config.mjs";
import { getDefaultRegistry } from "../../adapters/index.mjs";
import { getDataDir, getConfigPath, redactSecrets } from "../paths.mjs";
import { verificationProfile, cleanBase } from "./verification.mjs";

const targets = ["codex_run", "dsh_run", "agy_run", "claude_run"];

export function contextHash() {
  // No credentials or mutable process.env snapshots in the database.
  const context = [
    getCallerInfo(),
    getSandboxPolicyInfo(),
    getBudgetPolicy(),
    getConfigPath(),
    getDataDir(),
    loadBridgeConfig()._meta.configRevision,
    process.env.AGENT_BRIDGE_MAX_CONCURRENT_JOBS,
    process.env.AGENT_BRIDGE_EXTRA_ADAPTERS,
  ];
  return createHash("sha256").update(JSON.stringify(context)).digest("hex");
}

function fields(value, allowed) {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).some((k) => !allowed.includes(k))
  )
    throw Error("Invalid workflow fields");
}

function task(s) {
  if (typeof s !== "string" || !s.trim() || s.length > 8000 || redactSecrets(s) !== s)
    throw Error("Provide a non-sensitive task of 1–8000 characters");
  return s;
}

export function researchGraph(nodes) {
  if (!Array.isArray(nodes) || nodes.length < 1 || nodes.length > 16) throw Error("Expected 1–16 nodes");
  const seen = new Set();
  const graph = nodes.map((n) => {
    fields(n, ["id", "target", "task", "depends_on"]);
    const deps = n.depends_on ?? [];
    if (typeof n.id !== "string" || !/^[a-zA-Z][\w-]{0,39}$/.test(n.id) || seen.has(n.id))
      throw Error("Invalid or duplicate node ID");
    if (!Array.isArray(deps) || deps.length > 8 || new Set(deps).size !== deps.length)
      throw Error("Invalid dependencies");
    seen.add(n.id);
    return { id: n.id, target: n.target, task: task(n.task), deps, type: "research" };
  });
  for (const n of graph) if (n.deps.some((id) => !seen.has(id))) throw Error("Missing dependency");
  const done = new Set();
  while (done.size < graph.length) {
    const count = done.size;
    for (const n of graph) if (n.deps.every((id) => done.has(id))) done.add(n.id);
    if (done.size === count) throw Error("Dependency cycle");
  }
  return graph;
}

export async function compilePlan(input) {
  const common = ["kind", "cwd", "timeout_sec"];
  const feature = input?.kind === "feature";
  fields(input, [...common, ...(feature ? ["coder", "reviewer", "task", "profile", "autoRework"] : ["nodes"])]);
  if (!feature && input.kind !== "research") throw Error("Select research or feature");
  if (typeof input.cwd !== "string" || !path.isAbsolute(input.cwd)) throw Error("Absolute cwd required");
  const cwd = resolveWorkingDir(input.cwd);
  const timeout = input.timeout_sec ?? 600;
  if (!Number.isInteger(timeout) || timeout < 5 || timeout > 1800) throw Error("Invalid timeout_sec");
  const plan = { kind: input.kind, cwd, timeout };
  if (!feature) plan.nodes = researchGraph(input.nodes);
  else {
    enforceSandboxPolicy("workspace-write");
    if (input.coder === input.reviewer) throw Error("Choose different coder and reviewer adapters");
    if (input.autoRework !== undefined && typeof input.autoRework !== "boolean") throw Error("Invalid autoRework");
    plan.acceptance = true;
    plan.task = task(input.task);
    plan.profile = input.profile;
    plan.checkHash = verificationProfile(plan).hash;
    plan.base = await cleanBase(cwd);
    plan.nodes = [
      { id: "implement", type: "write", target: input.coder, deps: [] },
      { id: "review", type: "review", target: input.reviewer, deps: ["implement"] },
      { id: "verify", type: "verify", deps: ["review"] },
    ];
    if (input.autoRework)
      plan.nodes.push(
        { id: "repair", type: "repair", target: input.coder, deps: ["verify"] },
        { id: "recheck", type: "review", target: input.reviewer, deps: ["repair"] },
        { id: "retest", type: "verify", deps: ["recheck"] },
      );
  }
  const registry = await getDefaultRegistry();
  for (const node of plan.nodes) {
    if (node.type === "verify") continue;
    if (!targets.includes(node.target) || !registry.getAsyncTargetNames().includes(node.target))
      throw Error("Invalid or disabled workflow target");
    assertCallGuard(registry.getTargetAgentName(node.target));
  }
  return plan;
}
