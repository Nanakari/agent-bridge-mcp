/**
 * Unified Dispatch & Reasoning Intensity Resolver (v1.15 Step 1: V15-02; Hardened for P0-03, P1-08, P1-09, P1-13).
 *
 * Guarantees:
 * - Prototype-safe (`Object.hasOwn` / `Set`) lookups across aliases, intensity maps, and presets.
 * - Parses `:intensity` suffix ONLY on command-head selectors (`@preset:deep`, `codex:high`, `agy:max`);
 *   never mangles colons inside raw model IDs such as `qwen3:8b` or `openai/gpt-5:free`.
 * - Unified selector conflict detection: `--model @preset` never silently overrides a conflicting runner spec,
 *   and `--target ollama` consistently binds `provider: "ollama"`.
 * - Strict 3-state intensity resolution: unset vs explicit `auto` vs explicit tier/native value (UI default `"auto"`
 *   never clobbers an explicit `:deep` suffix on `spec`).
 * - Pre-Git security gate (P0-03): before ANY `git status` check in `isolated-write` mode, validates
 *   `enforceSandboxPolicy("workspace-write")`, `resolveWorkingDir(cwd)` (`allowedRoots` intersection), and
 *   optional `requiredProjectKey`, runs read-only git flags (`--no-optional-locks -c core.fsmonitor=false`),
 *   and refuses to mark an unverified (`unknown`) Git baseline as ready.
 * - Strictly validates target against built-in / registered async-capable targets and refuses to emit
 *   read-only plans for targets that cannot enforce read-only execution.
 */

import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { loadBridgeConfig } from "./config.mjs";
import { getReasoningControlForTarget, resolveLlmRoute } from "./models.mjs";
import { resolveDshModelSelection } from "../adapters/dsh.mjs";
import {
  assertPathWithinAllowedRoots,
  enforceSandboxPolicy,
  resolveWorkingDir,
  runGitAsync,
} from "./execution.mjs";
import { normalizeWorkspaceKey } from "../lib/paths.mjs";

export const SEMANTIC_INTENSITIES = Object.freeze(["auto", "fast", "normal", "deep", "max"]);
export const NATIVE_EFFORT_VALUES = Object.freeze(["none", "low", "medium", "high", "xhigh", "max"]);

const KNOWN_INTENSITY_SET = new Set([...SEMANTIC_INTENSITIES, ...NATIVE_EFFORT_VALUES]);

export const INTENSITY_MAP = Object.freeze({
  fast: Object.freeze({
    codex_run: "low",
    codex_review: "low",
    agy_run: "low",
  }),
  normal: Object.freeze({
    codex_run: "medium",
    codex_review: "medium",
    agy_run: "medium",
  }),
  deep: Object.freeze({
    codex_run: "high",
    codex_review: "high",
    agy_run: "high",
  }),
  max: Object.freeze({
    codex_run: "xhigh",
    codex_review: "xhigh",
    agy_run: "max",
  }),
});

export const RUNNER_ALIASES = Object.freeze({
  codex: "codex_run",
  codex_run: "codex_run",
  "codex-review": "codex_review",
  codex_review: "codex_review",
  review: "codex_review",
  agy: "agy_run",
  antigravity: "agy_run",
  agy_run: "agy_run",
  dsh: "dsh_run",
  deepseek: "dsh_run",
  dsh_run: "dsh_run",
  claude: "claude_run",
  "claude-code": "claude_run",
  claude_run: "claude_run",
  llm: "llm_run",
  ollama: "llm_run",
  llm_run: "llm_run",
});

export const BUILTIN_DISPATCH_TARGETS = Object.freeze(
  new Set(["codex_run", "codex_review", "agy_run", "dsh_run", "claude_run", "llm_run"])
);
const WRITE_CAPABLE_TARGETS = new Set(["codex_run", "agy_run", "dsh_run", "claude_run"]);
const PROVIDER_CAPABLE_TARGETS = new Set(["dsh_run", "llm_run"]);
const CWD_CAPABLE_TARGETS = new Set(["codex_run", "codex_review", "agy_run", "dsh_run", "claude_run"]);

const SAFE_READONLY_GIT_FLAGS = [
  "--no-optional-locks",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.untrackedCache=false",
];

function isPathInsideProjectKey(resolvedCwd, requiredProjectKey) {
  const req = normalizeWorkspaceKey(requiredProjectKey);
  const actual = normalizeWorkspaceKey(resolvedCwd);
  if (!req || !actual) return false;
  const sep = process.platform === "win32" ? "\\" : "/";
  const prefix = req.endsWith(sep) ? req : req + sep;
  return actual === req || actual.startsWith(prefix);
}

/**
 * Parse a command-head shortcut selector such as:
 * - `@codex-deep` / `@codex-deep:max`
 * - `codex` / `codex:high` / `agy:deep` / `dsh` / `claude` / `llm` / `ollama`
 * - `qwen3:8b` / `openai/gpt-5:free` (preserved verbatim as raw model ID, NEVER split on `:`)
 */
export function parseAskShortcut(rawSpec) {
  const spec = typeof rawSpec === "string" ? rawSpec.trim() : "";
  if (!spec) {
    return {
      ok: true,
      kind: "empty",
      rawSpec: "",
      target: null,
      presetName: null,
      model: null,
      provider: null,
      intensity: null,
    };
  }

  // Case 1: `@preset` or `@preset:intensity`
  if (spec.startsWith("@")) {
    const colonIdx = spec.indexOf(":");
    if (colonIdx === -1) {
      const presetName = spec.slice(1).trim();
      if (!presetName) {
        return { ok: false, errorCode: "INVALID_SPEC", reason: "Preset selector `@` is missing a preset name." };
      }
      return {
        ok: true,
        kind: "preset",
        rawSpec: spec,
        target: null,
        presetName,
        model: null,
        provider: null,
        intensity: null,
      };
    }
    const presetName = spec.slice(1, colonIdx).trim();
    const suffix = spec.slice(colonIdx + 1).trim().toLowerCase();
    if (!presetName) {
      return { ok: false, errorCode: "INVALID_SPEC", reason: `Invalid preset selector "${spec}".` };
    }
    if (!KNOWN_INTENSITY_SET.has(suffix)) {
      return {
        ok: false,
        errorCode: "INVALID_INTENSITY",
        reason: `Unknown intensity suffix ":${suffix}" on preset "@${presetName}". Supported intensities: ${SEMANTIC_INTENSITIES.join(", ")} (or native: ${NATIVE_EFFORT_VALUES.join(", ")}).`,
      };
    }
    return {
      ok: true,
      kind: "preset",
      rawSpec: spec,
      target: null,
      presetName,
      model: null,
      provider: null,
      intensity: suffix,
    };
  }

  // Case 2: Exact runner alias (`codex`, `dsh`, `agy`, `claude`, `llm`, `ollama`, ...)
  const lower = spec.toLowerCase();
  if (Object.hasOwn(RUNNER_ALIASES, lower)) {
    return {
      ok: true,
      kind: "target",
      rawSpec: spec,
      target: RUNNER_ALIASES[lower],
      presetName: null,
      model: null,
      provider: lower === "ollama" ? "ollama" : null,
      intensity: null,
    };
  }

  // Case 3: `<runnerAlias>:<intensity>` (ONLY when prefix before first `:` is an own runner alias!)
  const colonIdx = spec.indexOf(":");
  if (colonIdx > 0) {
    const head = spec.slice(0, colonIdx).trim().toLowerCase();
    const tail = spec.slice(colonIdx + 1).trim().toLowerCase();
    if (Object.hasOwn(RUNNER_ALIASES, head)) {
      if (!KNOWN_INTENSITY_SET.has(tail)) {
        return {
          ok: false,
          errorCode: "INVALID_INTENSITY",
          reason: `Unknown intensity suffix ":${tail}" for runner "${head}". Supported intensities: ${SEMANTIC_INTENSITIES.join(", ")} (or native: ${NATIVE_EFFORT_VALUES.join(", ")}).`,
        };
      }
      return {
        ok: true,
        kind: "target",
        rawSpec: spec,
        target: RUNNER_ALIASES[head],
        presetName: null,
        model: null,
        provider: head === "ollama" ? "ollama" : null,
        intensity: tail,
      };
    }
  }

  // Case 4: Raw model identifier (e.g. `qwen3:8b`, `openai/gpt-5:free`, `gpt-5.4`) — preserve verbatim!
  return {
    ok: true,
    kind: "model",
    rawSpec: spec,
    target: null,
    presetName: null,
    model: spec,
    provider: null,
    intensity: null,
  };
}

/**
 * Translate a semantic or native intensity into the target tool's concrete parameter & value.
 * Never silently drops an explicit non-`auto` intensity on unsupported runners.
 */
export function translateIntensityForTarget(target, rawIntensity) {
  const rc = getReasoningControlForTarget(target);
  if (rawIntensity === undefined || rawIntensity === null || String(rawIntensity).trim() === "") {
    return {
      ok: true,
      applied: false,
      requested: "auto",
      parameter: null,
      value: null,
      reasoningControl: rc,
    };
  }

  const normalized = String(rawIntensity).trim().toLowerCase();
  if (normalized === "auto") {
    return {
      ok: true,
      applied: false,
      requested: "auto",
      parameter: null,
      value: null,
      reasoningControl: rc,
    };
  }

  if (!KNOWN_INTENSITY_SET.has(normalized)) {
    return {
      ok: false,
      errorCode: "INVALID_INTENSITY",
      requested: normalized,
      reason: `Unknown reasoning intensity "${rawIntensity}". Use one of: ${SEMANTIC_INTENSITIES.join(", ")} (or native values for ${target}: ${rc.values.join(", ") || "none"}).`,
      reasoningControl: rc,
    };
  }

  if (!rc.supported) {
    return {
      ok: false,
      errorCode: "UNSUPPORTED_REASONING_CONTROL",
      requested: normalized,
      reason: `Target "${target}" does not support single-call reasoning intensity override (reasoningControl.supported=false). Use intensity="auto" (runner default), pass allowDefaultIntensityFallback=true, or switch to a reasoning-controllable runner (codex_run / agy_run).`,
      reasoningControl: rc,
      alternatives: ["codex_run", "agy_run"],
    };
  }

  if (Object.hasOwn(INTENSITY_MAP, normalized)) {
    const tierMap = INTENSITY_MAP[normalized];
    const mapped = Object.hasOwn(tierMap, target) ? tierMap[target] : null;
    if (mapped && rc.values.includes(mapped)) {
      return {
        ok: true,
        applied: true,
        requested: normalized,
        parameter: rc.parameter,
        value: mapped,
        mappedFromSemantic: true,
        reasoningControl: rc,
      };
    }
  }

  if (rc.values.includes(normalized)) {
    return {
      ok: true,
      applied: true,
      requested: normalized,
      parameter: rc.parameter,
      value: normalized,
      mappedFromSemantic: false,
      reasoningControl: rc,
    };
  }

  return {
    ok: false,
    errorCode: "INVALID_INTENSITY",
    requested: normalized,
    reason: `Intensity "${rawIntensity}" is not supported by "${target}". Allowed values for ${rc.parameter}: ${rc.values.join(", ")} (or semantic tiers: auto, fast, normal, deep, max).`,
    reasoningControl: rc,
  };
}

function parsePorcelainStatus(stdout) {
  const lines = String(stdout || "")
    .split(/\r?\n/)
    .map((l) => l.trimEnd())
    .filter(Boolean);
  return {
    isGitRepo: true,
    dirty: lines.length > 0,
    dirtyCount: lines.length,
    status: lines.length > 0 ? "dirty" : "clean",
    sampleFiles: lines.slice(0, 8).map((l) => l.slice(3).trim() || l.trim()),
  };
}

function safeRealpath(p) {
  try {
    return fs.realpathSync.native(path.resolve(p));
  } catch {
    return path.resolve(p);
  }
}

function validateDiscoveredGitRoot(rawTopLevel, requiredProjectKey = null) {
  const realGitRoot = safeRealpath(String(rawTopLevel || "").trim());
  if (!realGitRoot) {
    return { ok: false, status: "unknown", reason: "Empty git toplevel path." };
  }
  try {
    assertPathWithinAllowedRoots(realGitRoot, "Git repository root");
  } catch (err) {
    return {
      ok: false,
      status: "git_root_denied",
      gitRoot: realGitRoot,
      reason: err?.message || `Git repository root "${realGitRoot}" is outside allowedRoots.`,
    };
  }
  if (requiredProjectKey) {
    const reqKey = normalizeWorkspaceKey(requiredProjectKey);
    const rootKey = normalizeWorkspaceKey(realGitRoot);
    if (!reqKey || rootKey !== reqKey) {
      return {
        ok: false,
        status: "git_root_project_mismatch",
        gitRoot: realGitRoot,
        reason: `Git repository root "${realGitRoot}" does not match pinned project scope.`,
      };
    }
  }
  return { ok: true, gitRoot: realGitRoot };
}

/**
 * Lightweight, strictly read-only Git working tree inspection (`--no-optional-locks`, `fsmonitor=false`).
 * Callers MUST validate `resolveWorkingDir` + `allowedRoots` + `enforceSandboxPolicy` BEFORE invoking.
 * R2-P1-12: Re-validates the discovered Git repository root against `allowedRoots` and `requiredProjectKey` BEFORE running `git status`.
 */
export function inspectWorkspaceGitDirty(realCwd, { requiredProjectKey = null } = {}) {
  const resolvedCwd = path.resolve(realCwd || process.cwd());
  try {
    const top = spawnSync("git", [...SAFE_READONLY_GIT_FLAGS, "-C", resolvedCwd, "rev-parse", "--show-toplevel"], {
      encoding: "utf8",
      timeout: 2000,
      windowsHide: true,
    });
    if (top.error || top.status !== 0) {
      const stderr = String(top.stderr || "").toLowerCase();
      if (stderr.includes("not a git repository")) {
        return { isGitRepo: false, dirty: null, dirtyCount: 0, status: "non_git", sampleFiles: [] };
      }
      return { isGitRepo: false, dirty: null, dirtyCount: 0, status: "unknown", sampleFiles: [] };
    }

    const rootCheck = validateDiscoveredGitRoot(top.stdout, requiredProjectKey);
    if (!rootCheck.ok) {
      return {
        isGitRepo: true,
        dirty: null,
        dirtyCount: 0,
        status: rootCheck.status,
        gitRoot: rootCheck.gitRoot || null,
        reason: rootCheck.reason,
        sampleFiles: [],
      };
    }

    const st = spawnSync("git", [...SAFE_READONLY_GIT_FLAGS, "-C", rootCheck.gitRoot, "status", "--porcelain"], {
      encoding: "utf8",
      timeout: 2000,
      windowsHide: true,
    });
    if (st.error || st.status !== 0) {
      return { isGitRepo: true, dirty: null, dirtyCount: 0, status: "unknown", gitRoot: rootCheck.gitRoot, sampleFiles: [] };
    }
    return { ...parsePorcelainStatus(st.stdout), gitRoot: rootCheck.gitRoot };
  } catch {
    return { isGitRepo: false, dirty: null, dirtyCount: 0, status: "unknown", sampleFiles: [] };
  }
}

/**
 * Async, cancellable, strictly read-only Git working tree inspection (P0-03 / P1-10 / R2-P1-01 / R2-P1-12).
 * Uses the real `runGitAsync(args, cwd, { timeoutSec, signal })` options contract, checks `signal?.aborted`,
 * checks `stdoutOverflow`, reads `stderrTail`/`stderrHead`, and verifies discovered Git root BEFORE `git status`.
 */
export async function inspectWorkspaceGitDirtyAsync(realCwd, { signal = null, requiredProjectKey = null } = {}) {
  const resolvedCwd = path.resolve(realCwd || process.cwd());
  if (signal?.aborted) {
    return { isGitRepo: false, dirty: null, dirtyCount: 0, status: "cancelled", reason: "Request aborted before git inspection.", sampleFiles: [] };
  }
  try {
    const top = await runGitAsync(
      [...SAFE_READONLY_GIT_FLAGS, "rev-parse", "--show-toplevel"],
      resolvedCwd,
      { timeoutSec: 5, signal }
    );
    if (top.cancelled || signal?.aborted) {
      return { isGitRepo: false, dirty: null, dirtyCount: 0, status: "cancelled", reason: "Git inspection cancelled.", sampleFiles: [] };
    }
    if (top.exitCode !== 0 || top.timedOut || top.stdoutOverflow) {
      const stderr = String(top.stderrTail || top.stderrHead || "").toLowerCase();
      if (!top.timedOut && !top.stdoutOverflow && stderr.includes("not a git repository")) {
        return { isGitRepo: false, dirty: null, dirtyCount: 0, status: "non_git", sampleFiles: [] };
      }
      return {
        isGitRepo: false,
        dirty: null,
        dirtyCount: 0,
        status: "unknown",
        reason: top.stdoutOverflow ? "git rev-parse stdout overflow" : top.timedOut ? "git rev-parse timed out" : "git rev-parse failed",
        sampleFiles: [],
      };
    }

    const rootCheck = validateDiscoveredGitRoot(top.stdout, requiredProjectKey);
    if (!rootCheck.ok) {
      return {
        isGitRepo: true,
        dirty: null,
        dirtyCount: 0,
        status: rootCheck.status,
        gitRoot: rootCheck.gitRoot || null,
        reason: rootCheck.reason,
        sampleFiles: [],
      };
    }

    if (signal?.aborted) {
      return { isGitRepo: true, dirty: null, dirtyCount: 0, status: "cancelled", gitRoot: rootCheck.gitRoot, reason: "Request aborted before git status.", sampleFiles: [] };
    }

    const st = await runGitAsync(
      [...SAFE_READONLY_GIT_FLAGS, "status", "--porcelain"],
      rootCheck.gitRoot,
      { timeoutSec: 5, signal }
    );
    if (st.cancelled || signal?.aborted) {
      return { isGitRepo: true, dirty: null, dirtyCount: 0, status: "cancelled", gitRoot: rootCheck.gitRoot, reason: "Git status cancelled.", sampleFiles: [] };
    }
    if (st.exitCode !== 0 || st.timedOut || st.stdoutOverflow) {
      return {
        isGitRepo: true,
        dirty: null,
        dirtyCount: 0,
        status: "unknown",
        gitRoot: rootCheck.gitRoot,
        reason: st.stdoutOverflow ? "git status stdout overflow" : st.timedOut ? "git status timed out" : "git status failed",
        sampleFiles: [],
      };
    }
    return { ...parsePorcelainStatus(st.stdout), gitRoot: rootCheck.gitRoot };
  } catch {
    return { isGitRepo: false, dirty: null, dirtyCount: 0, status: "unknown", sampleFiles: [] };
  }
}

function validateTargetSafety(resolvedTarget, access, registry = null) {
  if (!resolvedTarget || typeof resolvedTarget !== "string") {
    return { ok: false, errorCode: "TARGET_REQUIRED", reason: "A runner target or `@preset` is required." };
  }
  if (BUILTIN_DISPATCH_TARGETS.has(resolvedTarget)) {
    if (access === "isolated-write" && !WRITE_CAPABLE_TARGETS.has(resolvedTarget)) {
      return {
        ok: false,
        errorCode: "UNSUPPORTED_WRITE_TARGET",
        reason: `Target "${resolvedTarget}" does not support isolated-write mode. Use one of: ${Array.from(WRITE_CAPABLE_TARGETS).join(", ")}.`,
      };
    }
    return { ok: true, isBuiltin: true, acceptsCwd: CWD_CAPABLE_TARGETS.has(resolvedTarget) };
  }
  if (!registry) {
    return {
      ok: false,
      errorCode: "UNKNOWN_TARGET",
      reason: `Unknown target "${resolvedTarget}". Built-in targets: ${Array.from(BUILTIN_DISPATCH_TARGETS).join(", ")}.`,
    };
  }
  const entry = registry.getToolEntry(resolvedTarget);
  if (!entry) {
    return {
      ok: false,
      errorCode: "UNKNOWN_TARGET",
      reason: `Target "${resolvedTarget}" is not registered in Bridge adapter registry.`,
    };
  }
  if (entry.tool?.supportsAsyncJob === false) {
    return {
      ok: false,
      errorCode: "UNSUPPORTED_ASYNC_TARGET",
      reason: `Target "${resolvedTarget}" does not support asynchronous job submission.`,
    };
  }
  // P1-09 / R2-P0-02: Strict schema & capability verification for external plugin targets!
  const schemaProps = entry.tool?.inputSchema?.properties || {};
  const isDeclaredReadOnly = Boolean(entry.tool?.annotations?.readOnlyHint);
  const acceptsSandbox = Object.hasOwn(schemaProps, "sandbox");
  const acceptsCwd = Object.hasOwn(schemaProps, "cwd");
  const acceptsWorktree = Object.hasOwn(schemaProps, "worktree");
  const sandboxEnum = Array.isArray(schemaProps?.sandbox?.enum) ? schemaProps.sandbox.enum : null;

  if (access === "read-only") {
    const sandboxSupportsReadOnly = acceptsSandbox && (!sandboxEnum || sandboxEnum.includes("read-only"));
    if (!isDeclaredReadOnly && !sandboxSupportsReadOnly) {
      return {
        ok: false,
        errorCode: "UNVERIFIED_READONLY_TARGET",
        reason: `Plugin target "${resolvedTarget}" does not declare readOnlyHint or a read-only sandbox parameter; refusing read-only dispatch.`,
      };
    }
  }
  if (access === "isolated-write") {
    const sandboxSupportsWrite = acceptsSandbox && (!sandboxEnum || sandboxEnum.includes("workspace-write"));
    if (!entry.adapter?.capabilities?.worktree || !sandboxSupportsWrite || !acceptsWorktree || !acceptsCwd) {
      return {
        ok: false,
        errorCode: "UNSUPPORTED_WRITE_TARGET",
        reason: `Target "${resolvedTarget}" must support worktree capability plus cwd, sandbox("workspace-write"), and worktree parameters for isolated-write mode.`,
      };
    }
  }
  return { ok: true, isBuiltin: false, entry, acceptsCwd };
}

function mapBaselineFailure(baselinePrecheck, resolvedCwd) {
  if (!baselinePrecheck) return null;
  if (baselinePrecheck.status === "non_git") {
    return {
      ok: false,
      errorCode: "NOT_A_GIT_REPO",
      reason: `isolated-write mode requires a Git repository for Worktree isolation, but "${resolvedCwd}" is not inside a Git repo.`,
      baselinePrecheck,
    };
  }
  if (baselinePrecheck.status === "git_root_denied") {
    return {
      ok: false,
      errorCode: "ALLOWED_ROOTS_DENIED",
      reason: baselinePrecheck.reason || `Git repository root for "${resolvedCwd}" is outside allowedRoots.`,
      baselinePrecheck,
    };
  }
  if (baselinePrecheck.status === "git_root_project_mismatch") {
    return {
      ok: false,
      errorCode: "PROJECT_SCOPE_DENIED",
      reason: baselinePrecheck.reason || `Git repository root for "${resolvedCwd}" does not match pinned project scope.`,
      baselinePrecheck,
    };
  }
  if (baselinePrecheck.status === "cancelled") {
    return {
      ok: false,
      errorCode: "CANCELLED",
      reason: baselinePrecheck.reason || "Git baseline inspection cancelled.",
      baselinePrecheck,
    };
  }
  if (baselinePrecheck.status === "unknown") {
    return {
      ok: false,
      errorCode: "GIT_BASELINE_UNAVAILABLE",
      reason: `Unable to verify Git baseline at "${resolvedCwd}" (${baselinePrecheck.reason || "git unavailable, timed out, or errored"}); refusing to mark isolated-write plan ready.`,
      baselinePrecheck,
    };
  }
  return null;
}

function resolveDispatchPlanCore(options = {}) {
  const {
    spec = null,
    prompt = "",
    target: explicitTarget = null,
    model: explicitModel = null,
    provider: explicitProvider = null,
    intensity: explicitIntensity = null,
    reasoning_effort: explicitReasoningEffort = null,
    effort: explicitEffort = null,
    access: rawAccess = null,
    write = false,
    cwd = null,
    timeout_sec = null,
    group_id = null,
    job_title = null,
    allowDefaultIntensityFallback = false,
    allowEmptyPrompt = false,
    explicitAutoOverride = false,
    explicit_auto_override = false,
    defaultTarget = null,
    configPath = null,
    registry = null,
    requiredProjectKey = null,
    _skipSyncGit = false,
  } = options;
  const forceAutoOverride = Boolean(explicitAutoOverride || explicit_auto_override);

  const warnings = [];
  const cfg = loadBridgeConfig(configPath);
  if (cfg._meta?.corruptConfig) {
    return {
      ok: false,
      errorCode: "CORRUPT_CONFIG",
      reason: `bridge.config.json is corrupt (fail-closed): ${cfg._meta.loadError || "parse error"}`,
    };
  }

  const access =
    rawAccess === "isolated-write" || write === true
      ? "isolated-write"
      : rawAccess === "read-only" || !rawAccess
        ? "read-only"
        : null;
  if (!access) {
    return {
      ok: false,
      errorCode: "INVALID_ACCESS_MODE",
      reason: `Invalid access mode "${rawAccess}". Supported modes: "read-only", "isolated-write".`,
    };
  }

  const cleanPrompt = typeof prompt === "string" ? prompt.trim() : "";
  if (!allowEmptyPrompt && !cleanPrompt) {
    return {
      ok: false,
      errorCode: "EMPTY_PROMPT",
      reason: "`prompt` is required and must be a non-empty string.",
    };
  }

  const parsedSpec = parseAskShortcut(spec);
  if (!parsedSpec.ok) {
    return parsedSpec;
  }

  // P1-08: Normalize ALL selectors first (including `--target ollama` -> target=llm_run + provider=ollama),
  // then check target & provider conflicts uniformly so `--model @preset` NEVER silently overrides `spec`!
  let explicitNormTarget = null;
  let explicitTargetImpliedProvider = null;
  if (explicitTarget) {
    const tKey = String(explicitTarget).trim().toLowerCase();
    explicitNormTarget = Object.hasOwn(RUNNER_ALIASES, tKey) ? RUNNER_ALIASES[tKey] : String(explicitTarget).trim();
    if (tKey === "ollama") explicitTargetImpliedProvider = "ollama";
  }

  const specTarget = parsedSpec.kind === "target" ? parsedSpec.target : null;
  const specImpliedProvider = parsedSpec.kind === "target" ? parsedSpec.provider : null;
  if (specTarget && explicitNormTarget && specTarget !== explicitNormTarget) {
    return {
      ok: false,
      errorCode: "TARGET_CONFLICT",
      reason: `Shortcut "${parsedSpec.rawSpec}" targets "${specTarget}", which conflicts with explicit target "${explicitNormTarget}".`,
    };
  }

  let resolvedTarget = explicitNormTarget || specTarget || null;
  let resolvedProvider = explicitProvider ? String(explicitProvider).trim() : null;
  let resolvedModel = explicitModel ? String(explicitModel).trim() : null;

  // Enforce implied `ollama` provider consistency (P1-08)
  const impliedProvider = explicitTargetImpliedProvider || specImpliedProvider || null;
  if (impliedProvider) {
    if (resolvedProvider && resolvedProvider !== impliedProvider) {
      return {
        ok: false,
        errorCode: "PROVIDER_CONFLICT",
        reason: `Selector implies provider "${impliedProvider}", which conflicts with explicit provider "${resolvedProvider}".`,
      };
    }
    resolvedProvider = impliedProvider;
  }

  // Detect `@preset` from either `spec` or `explicitModel`
  let presetName = parsedSpec.kind === "preset" ? parsedSpec.presetName : null;
  let modelPresetName = null;
  if (resolvedModel && resolvedModel.startsWith("@")) {
    modelPresetName = resolvedModel.slice(1).trim();
    resolvedModel = null;
  }
  if (presetName && modelPresetName && presetName !== modelPresetName) {
    return {
      ok: false,
      errorCode: "PRESET_CONFLICT",
      reason: `Selector "@${presetName}" conflicts with explicit model preset "@${modelPresetName}".`,
    };
  }
  presetName = presetName || modelPresetName;

  let presetUsed = null;
  let presetIntensity = null;
  const presetsObj = cfg.presets && typeof cfg.presets === "object" ? cfg.presets : {};
  if (presetName) {
    const pDef = Object.hasOwn(presetsObj, presetName) ? presetsObj[presetName] : null;
    if (!pDef) {
      const available = Object.keys(presetsObj).map((k) => `@${k}`);
      return {
        ok: false,
        errorCode: "PRESET_NOT_FOUND",
        reason: `Preset "@${presetName}" is not defined in bridge.config.json.${
          available.length > 0 ? ` Available presets: ${available.join(", ")}.` : " No presets configured yet."
        }`,
      };
    }
    if (resolvedTarget && resolvedTarget !== pDef.target) {
      return {
        ok: false,
        errorCode: "PRESET_TARGET_MISMATCH",
        reason: `Preset "@${presetName}" targets "${pDef.target}", which conflicts with requested runner/target "${resolvedTarget}".`,
      };
    }
    if (resolvedProvider && pDef.provider && resolvedProvider !== pDef.provider) {
      return {
        ok: false,
        errorCode: "PROVIDER_CONFLICT",
        reason: `Preset "@${presetName}" pins provider "${pDef.provider}", which conflicts with provider "${resolvedProvider}".`,
      };
    }
    resolvedTarget = pDef.target;
    if (!resolvedProvider && pDef.provider) resolvedProvider = pDef.provider;
    if (!resolvedModel && pDef.model) resolvedModel = pDef.model;
    presetIntensity = pDef.reasoning_effort || pDef.effort || null;
    presetUsed = {
      name: presetName,
      alias: `@${presetName}`,
      label: pDef.label || presetName,
      target: pDef.target,
      provider: pDef.provider || null,
      model: pDef.model || null,
      reasoning_effort: pDef.reasoning_effort || null,
      effort: pDef.effort || null,
    };
  } else if (parsedSpec.kind === "model") {
    // R2-P2-01: Never silently overwrite a raw model spec with a different explicit `--model`!
    if (resolvedModel && resolvedModel !== parsedSpec.model) {
      return {
        ok: false,
        errorCode: "MODEL_CONFLICT",
        reason: `Selector model "${parsedSpec.model}" conflicts with explicit model "${resolvedModel}".`,
      };
    }
    if (!resolvedModel) resolvedModel = parsedSpec.model;
  }

  // Fallback target selection when only raw model/provider was provided
  if (!resolvedTarget) {
    if (defaultTarget) {
      const dtKey = String(defaultTarget).trim().toLowerCase();
      resolvedTarget = Object.hasOwn(RUNNER_ALIASES, dtKey) ? RUNNER_ALIASES[dtKey] : String(defaultTarget).trim();
      if (dtKey === "ollama" && !resolvedProvider) resolvedProvider = "ollama";
    } else if (resolvedProvider) {
      resolvedTarget = "llm_run";
    } else {
      return {
        ok: false,
        errorCode: "TARGET_REQUIRED",
        reason: resolvedModel
          ? `Model "${resolvedModel}" requires a runner target or @preset (for example: --target dsh_run, --target llm_run --provider ollama, or define a @preset).`
          : "A runner target (`codex`, `dsh`, `agy`, `claude`, `llm`) or `@preset` is required.",
      };
    }
  }

  // P1-09: Validate target existence, async support, and read-only/write safety!
  const targetCheck = validateTargetSafety(resolvedTarget, access, registry);
  if (!targetCheck.ok) {
    return targetCheck;
  }

  if (resolvedProvider && !PROVIDER_CAPABLE_TARGETS.has(resolvedTarget)) {
    warnings.push(`Provider "${resolvedProvider}" is ignored by target "${resolvedTarget}".`);
    resolvedProvider = null;
  }

  // P1-13 / R2-P2-01: 3-state intensity resolution + strict conflict detection!
  // - Never silently overwrite conflicting non-auto intensity inputs (spec suffix vs --intensity vs --reasoning-effort/--effort).
  // - UI default `intensity: "auto"` NEVER clobbers an explicit `:deep` suffix on `spec` unless `explicitAutoOverride=true`.
  const cleanExplicitIntensity =
    explicitIntensity !== undefined && explicitIntensity !== null && String(explicitIntensity).trim() !== ""
      ? String(explicitIntensity).trim().toLowerCase()
      : null;
  const cleanReasoningEffort =
    explicitReasoningEffort !== undefined && explicitReasoningEffort !== null && String(explicitReasoningEffort).trim() !== ""
      ? String(explicitReasoningEffort).trim().toLowerCase()
      : null;
  const cleanEffort =
    explicitEffort !== undefined && explicitEffort !== null && String(explicitEffort).trim() !== ""
      ? String(explicitEffort).trim().toLowerCase()
      : null;

  if (cleanReasoningEffort && cleanEffort && cleanReasoningEffort !== cleanEffort) {
    return {
      ok: false,
      errorCode: "INTENSITY_CONFLICT",
      reason: `Conflicting reasoning_effort ("${cleanReasoningEffort}") and effort ("${cleanEffort}") values.`,
    };
  }
  const cleanNativeEffort = cleanReasoningEffort || cleanEffort || null;

  // Check pairwise conflicts across all explicit non-auto intensity sources!
  const nonAutoSources = [];
  if (parsedSpec.intensity && parsedSpec.intensity !== "auto") {
    nonAutoSources.push({ source: "spec", raw: parsedSpec.intensity });
  }
  if (cleanExplicitIntensity && cleanExplicitIntensity !== "auto") {
    nonAutoSources.push({ source: "intensity", raw: cleanExplicitIntensity });
  }
  if (cleanNativeEffort && cleanNativeEffort !== "auto") {
    nonAutoSources.push({ source: "native_effort", raw: cleanNativeEffort });
  }
  if (nonAutoSources.length > 1) {
    // Compare canonical translated values when possible, or raw strings
    const normalizedVals = new Set(
      nonAutoSources.map((s) => {
        const tr = translateIntensityForTarget(resolvedTarget, s.raw);
        return tr.ok && tr.value ? tr.value : s.raw;
      })
    );
    if (normalizedVals.size > 1) {
      return {
        ok: false,
        errorCode: "INTENSITY_CONFLICT",
        reason: `Conflicting reasoning intensity selectors: ${nonAutoSources.map((s) => `${s.source}="${s.raw}"`).join(", ")}.`,
      };
    }
  }
  if (forceAutoOverride && cleanExplicitIntensity === "auto" && cleanNativeEffort && cleanNativeEffort !== "auto") {
    return {
      ok: false,
      errorCode: "INTENSITY_CONFLICT",
      reason: `Explicit auto intensity conflicts with explicit native effort "${cleanNativeEffort}".`,
    };
  }

  let callerExplicitIntensity = null;
  if (forceAutoOverride && cleanExplicitIntensity === "auto") {
    callerExplicitIntensity = "auto";
  } else if (cleanNativeEffort) {
    callerExplicitIntensity = cleanNativeEffort;
  } else if (cleanExplicitIntensity && cleanExplicitIntensity !== "auto") {
    callerExplicitIntensity = cleanExplicitIntensity;
  } else if (parsedSpec.intensity) {
    callerExplicitIntensity = parsedSpec.intensity;
  }

  const effectiveRequestedIntensity =
    callerExplicitIntensity === "auto"
      ? "auto"
      : callerExplicitIntensity ?? presetIntensity ?? "auto";
  const intensityWasExplicit =
    callerExplicitIntensity !== null &&
    callerExplicitIntensity !== "auto";

  let intensityResolution = translateIntensityForTarget(resolvedTarget, effectiveRequestedIntensity);
  if (!intensityResolution.ok) {
    if (
      intensityResolution.errorCode === "UNSUPPORTED_REASONING_CONTROL" &&
      allowDefaultIntensityFallback
    ) {
      warnings.push(
        `Requested intensity "${intensityResolution.requested}" is not supported by "${resolvedTarget}"; proceeding with runner default because allowDefaultIntensityFallback=true.`
      );
      intensityResolution = {
        ok: true,
        applied: false,
        fallbackApplied: true,
        requested: intensityResolution.requested,
        parameter: null,
        value: null,
        reasoningControl: intensityResolution.reasoningControl,
      };
    } else {
      return {
        ok: false,
        errorCode: intensityResolution.errorCode,
        reason: intensityResolution.reason,
        reasoningControl: intensityResolution.reasoningControl,
        ...(intensityResolution.alternatives ? { alternatives: intensityResolution.alternatives } : {}),
      };
    }
  }

  // P0-03 / R2-P0-02: Pre-Git authorization & sandbox check BEFORE ANY disk/git inspection — for BOTH built-in AND external plugin targets!
  const targetAcceptsCwd = Boolean(targetCheck.acceptsCwd);
  let resolvedCwd = path.resolve(cwd || process.cwd());
  if (access === "isolated-write" || (targetAcceptsCwd && (requiredProjectKey || cwd))) {
    if (access === "isolated-write") {
      try {
        enforceSandboxPolicy("workspace-write");
      } catch (err) {
        return {
          ok: false,
          errorCode: "SANDBOX_POLICY_DENIED",
          reason: err?.message || "workspace-write is disallowed by sandbox policy.",
        };
      }
    }
    try {
      resolvedCwd = resolveWorkingDir(resolvedCwd);
    } catch (err) {
      return {
        ok: false,
        errorCode: "ALLOWED_ROOTS_DENIED",
        reason: err?.message || `Working directory "${resolvedCwd}" is not permitted.`,
      };
    }
    if (requiredProjectKey && !isPathInsideProjectKey(resolvedCwd, requiredProjectKey)) {
      return {
        ok: false,
        errorCode: "PROJECT_SCOPE_DENIED",
        reason: `Working directory "${resolvedCwd}" is outside the pinned project scope.`,
      };
    }
  }

  let baselinePrecheck = null;
  if (access === "isolated-write" && !_skipSyncGit) {
    baselinePrecheck = inspectWorkspaceGitDirty(resolvedCwd, { requiredProjectKey });
    const failed = mapBaselineFailure(baselinePrecheck, resolvedCwd);
    if (failed) return failed;
    if (baselinePrecheck.dirty === true) {
      warnings.push(
        `Working tree at "${resolvedCwd}" has ${baselinePrecheck.dirtyCount} uncommitted change(s) (${baselinePrecheck.sampleFiles.slice(0, 4).join(", ")}). The isolated Worktree will branch from HEAD and will NOT include uncommitted edits.`
      );
    }
  }

  // Build schema-clean worker params (never leak unsupported fields into strict schemas!)
  const params = {};
  if (resolvedTarget === "codex_review") {
    params.cwd = resolvedCwd;
    if (cleanPrompt) params.prompt = cleanPrompt;
    params.uncommitted = true;
  } else {
    if (cleanPrompt) params.prompt = cleanPrompt;
    if (targetAcceptsCwd) {
      params.cwd = resolvedCwd;
    }
    if (WRITE_CAPABLE_TARGETS.has(resolvedTarget)) {
      params.sandbox = access === "isolated-write" ? "workspace-write" : "read-only";
      if (access === "isolated-write") {
        params.worktree = true;
      }
    } else if (!targetCheck.isBuiltin && Object.hasOwn(targetCheck.entry?.tool?.inputSchema?.properties || {}, "sandbox")) {
      params.sandbox = access === "isolated-write" ? "workspace-write" : "read-only";
      if (access === "isolated-write") params.worktree = true;
    }
  }

  if (resolvedProvider && PROVIDER_CAPABLE_TARGETS.has(resolvedTarget)) {
    params.provider = resolvedProvider;
  }
  if (resolvedModel) {
    params.model = resolvedModel;
  }
  if (intensityResolution.applied && intensityResolution.parameter && intensityResolution.value) {
    params[intensityResolution.parameter] = intensityResolution.value;
  }
  if (timeout_sec !== undefined && timeout_sec !== null) {
    const tNum = Number(timeout_sec);
    if (!Number.isFinite(tNum) || tNum < 5 || tNum > 1800) {
      return {
        ok: false,
        errorCode: "INVALID_TIMEOUT",
        reason: `timeout_sec must be between 5 and 1800 (got ${timeout_sec}).`,
      };
    }
    params.timeout_sec = Math.floor(tNum);
  }

  const effectiveSandbox =
    typeof params.sandbox === "string" ? params.sandbox : "read-only";
  const effectiveWorktree = Boolean(params.worktree);

  let route = params;
  if (resolvedTarget === "llm_run") {
    route = resolveLlmRoute(params, cfg);
    if (!route.model) {
      return {
        ok: false,
        errorCode: "INVALID_ARGUMENTS",
        reason: `Choose a model or configure a default model for provider "${route.provider}" before dispatching.`,
      };
    }
  } else if (resolvedTarget === "dsh_run") {
    try {
      const selection = resolveDshModelSelection(params, cfg.adapters?.dsh);
      route = { provider: selection.resolvedProvider, model: selection.resolvedModel };
    } catch (err) {
      return { ok: false, errorCode: err.errorCode || "INVALID_ARGUMENTS", reason: err.message };
    }
  }
  const preview = {
    target: resolvedTarget,
    preset: presetUsed?.alias || null,
    provider: route.provider || null,
    model: route.model || "(runner default)",
    access,
    sandbox: effectiveSandbox,
    worktree: effectiveWorktree,
    cwd: targetAcceptsCwd ? resolvedCwd : null,
    intensity: {
      requested: intensityResolution.requested,
      explicit: intensityWasExplicit,
      applied: Boolean(intensityResolution.applied),
      fallbackApplied: Boolean(intensityResolution.fallbackApplied),
      parameter: intensityResolution.parameter,
      value: intensityResolution.value,
      supported: intensityResolution.reasoningControl.supported,
      allowedValues: intensityResolution.reasoningControl.values,
    },
    ...(baselinePrecheck ? { baselinePrecheck } : {}),
    ...(group_id ? { groupId: String(group_id).trim() } : {}),
    ...(job_title ? { jobTitle: String(job_title).trim() } : {}),
  };

  return {
    ok: true,
    target: resolvedTarget,
    params,
    ...(["llm_run", "dsh_run"].includes(resolvedTarget)
      ? { resolvedRoute: { provider: route.provider || null, model: route.model || null } }
      : {}),
    access,
    preset: presetUsed,
    intensityResolution,
    baselinePrecheck,
    preview,
    warnings,
    ...(group_id ? { group_id: String(group_id).trim() } : {}),
    ...(job_title ? { job_title: String(job_title).trim() } : {}),
  };
}

export function resolveDispatchPlan(options = {}) {
  return resolveDispatchPlanCore(options);
}

/**
 * Non-blocking async dispatch planner (P0-03 / P1-10 / R2-P0-02 / R2-P1-01 / R2-P1-12):
 * Uses `inspectWorkspaceGitDirtyAsync` with AbortSignal support and Git root validation.
 */
export async function resolveDispatchPlanAsync(options = {}) {
  const plan = resolveDispatchPlanCore({ ...options, _skipSyncGit: true });
  if (!plan.ok || plan.access !== "isolated-write") {
    return plan;
  }
  const realCwd = plan.preview.cwd;
  if (!realCwd) {
    return {
      ok: false,
      errorCode: "UNSUPPORTED_WRITE_TARGET",
      reason: `Target "${plan.target}" did not resolve an authorized working directory for isolated-write mode.`,
    };
  }
  const baselinePrecheck = await inspectWorkspaceGitDirtyAsync(realCwd, {
    signal: options.signal || null,
    requiredProjectKey: options.requiredProjectKey || null,
  });
  const failed = mapBaselineFailure(baselinePrecheck, realCwd);
  if (failed) return failed;
  const warnings = [...plan.warnings];
  if (baselinePrecheck.dirty === true) {
    warnings.push(
      `Working tree at "${realCwd}" has ${baselinePrecheck.dirtyCount} uncommitted change(s) (${baselinePrecheck.sampleFiles.slice(0, 4).join(", ")}). The isolated Worktree will branch from HEAD and will NOT include uncommitted edits.`
    );
  }
  return {
    ...plan,
    baselinePrecheck,
    warnings,
    preview: {
      ...plan.preview,
      baselinePrecheck,
    },
  };
}
