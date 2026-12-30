import { isAdapterEnabledInConfig } from "../../core/config.mjs";

// New plugins are opt-in for research only. The delivery pipeline still requires
// native runners with reviewed worktree, independent review and resume semantics.
export const nativeTargets = Object.freeze(["codex_run", "dsh_run", "agy_run", "claude_run"]);

export function eligibleTarget(target, registry, cfg, feature = false) {
  const entry = registry.getToolEntry(target);
  if (!entry || entry.tool.supportsAsyncJob === false) return false;
  const { adapter, tool } = entry;
  const rec = registry.getAdapterRecord(adapter.id);
  if (!rec?.enabled || !isAdapterEnabledInConfig(adapter.id, cfg, rec)) return false;
  if (nativeTargets.includes(target)) return !rec.pluginEntry;
  if (feature || !rec.pluginEntry || !cfg.orchestration.workflowTargets.includes(target)) return false;
  const p = tool.inputSchema.properties;
  return adapter.capabilities.budgetEnforced === true &&
    adapter.capabilities.workflowReadOnly === true &&
    p?.prompt?.type === "string" && p.cwd?.type === "string" &&
    p.timeout_sec?.type === "integer" && p.sandbox?.type === "string" &&
    Array.isArray(p.sandbox.enum) && p.sandbox.enum.includes("read-only") &&
    Array.isArray(tool.inputSchema.required ?? []) &&
    (tool.inputSchema.required ?? []).every(key => ["cwd", "prompt", "timeout_sec", "sandbox"].includes(key));
}
