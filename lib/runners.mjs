/**
 * Backward-compatible runner facade (v1.6).
 * Core execution primitives live in `core/execution.mjs`; agent adapters live in `adapters/*.mjs`.
 */
export {
  getCallerInfo,
  getSandboxPolicyInfo,
  getWorktreesSummary,
  safeCleanupEmptyWorktree,
  truncateIfNeeded,
  withCrossProcessSessionLock,
} from "../core/execution.mjs";

export { resolveCodexEntry, runCodexExec, runCodexReview } from "../adapters/codex.mjs";
export { resolveDshEntry, inspectDshModelDefaults, runDshHeadless } from "../adapters/dsh.mjs";
export {
  AGY_CAPABILITY_POLICIES,
  resolveAgyEntry,
  runAgyHeadless,
} from "../adapters/antigravity.mjs";
export { resolveClaudeCodeEntry, runClaudeCodeHeadless } from "../adapters/claude-code.mjs";
export { probeOpenAiCompatible, runOpenAiCompatibleLlm } from "../adapters/openai-compatible.mjs";
