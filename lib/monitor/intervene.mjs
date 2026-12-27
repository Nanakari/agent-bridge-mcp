/**
 * Monitor UI Quick Dispatch, Restricted Preset Editing & 4-Action Real-Time Intervention (v1.15 Step 2).
 *
 * Hardened Invariants (P0-03, P1-04..P1-09, P1-12..P1-14):
 * - Quick Dispatch defaults to `read-only`; `isolated-write` validates `enforceSandboxPolicy`, `resolveWorkingDir`
 *   (`allowedRoots`), and non-blocking async Git baseline before returning ready.
 * - Preview & submit bind `expected_raw_hash` + `expected_plan_digest` so concurrent preset edits cannot silently
 *   redirect a confirmed dispatch to a different target/model/provider/sandbox (`CONFIG_CONFLICT` / `DISPATCH_PLAN_CHANGED`).
 * - `buildMonitorModelsSnapshot` verifies config rawHash stability across async discovery so `presets` and `rawHash`
 *   always reflect the same snapshot.
 * - `redirect` strictly cancels & confirms termination before resuming (`REDIRECT_CANCEL_UNCONFIRMED` on failure),
 *   rejects unapplicable override params on resume, and requires explicit `fallback_relaunch: true` when non-resumable.
 * - `retry` & `redirect` relaunch with `write: true` resolve managed Worktree `cwd` back to its authorized `repo_root`
 *   so a fresh Worktree is derived from `repo_root` HEAD without ever polluting the source Worktree's status or proofs!
 * - `handoff` validates managed Worktree identity via `authorizeManagedWorktree()` (never `fs.existsSync()`),
 *   pre-validates follow-up dispatch target/cwd capability BEFORE posting to Board (eliminating partial-success orphans),
 *   uses fixed-length SHA-256 derived sub-keys (never exceeding 128 chars), and keeps Board content deterministic for retries.
 */

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import {
  loadBridgeConfig,
  isAdapterEnabledInConfig,
  listPresets,
  upsertPreset,
  deletePreset,
  setFavorite,
} from "../../core/config.mjs";
import { discoverModelsCatalog } from "../../core/models.mjs";
import { parseAskShortcut, resolveDispatchPlanAsync, translateIntensityForTarget } from "../../core/dispatch.mjs";
import { getCallerInfo, resolveWorkingDir } from "../../core/execution.mjs";
import { getDb, runInTransaction } from "../db.mjs";
import { readBoardItem } from "../board.mjs";
import { getJobStatus, submitJob, cancelJob, resumeJobSession } from "../jobs.mjs";
import { authorizeManagedWorktree, findManagedWorktreeForPath } from "../worktrees.mjs";
import { BridgeError } from "../errors.mjs";
import { appBoardPost } from "./commands.mjs";
import { formatStructuredHandoffMarkdown } from "./handoff.mjs";

const ACTIVE_STATUSES = new Set(["queued", "running", "cancelling", "cancel_failed"]);
const CWD_CAPABLE_TARGETS = new Set(["codex_run", "codex_review", "agy_run", "dsh_run", "claude_run"]);

function resolveEffectiveDefaultRoute(plan, cfg) {
  let provider = plan.params?.provider || null;
  let model = plan.params?.model || null;
  if (plan.target === "llm_run" && cfg?.providers && typeof cfg.providers === "object") {
    if (!provider) {
      provider = Object.hasOwn(cfg.providers, "ollama")
        ? "ollama"
        : Object.keys(cfg.providers)[0] || null;
    }
    if (!model && provider && Object.hasOwn(cfg.providers, provider)) {
      model = cfg.providers[provider]?.defaultModel || null;
    }
  } else if (plan.target === "dsh_run") {
    const dshCfg = cfg?.adapters?.dsh;
    if (!provider && typeof dshCfg?.defaultProvider === "string" && dshCfg.defaultProvider.trim()) {
      provider = dshCfg.defaultProvider.trim();
    }
    if (!model && typeof dshCfg?.defaultModel === "string" && dshCfg.defaultModel.trim()) {
      model = dshCfg.defaultModel.trim();
    }
  }
  return { provider, model };
}

function computePlanDigest(plan, cfg = loadBridgeConfig()) {
  const effectiveRoute = resolveEffectiveDefaultRoute(plan, cfg);
  return crypto
    .createHash("sha256")
    .update(
      JSON.stringify({
        target: plan.target,
        provider: effectiveRoute.provider,
        model: effectiveRoute.model,
        access: plan.access,
        sandbox: plan.preview?.sandbox || "read-only",
        worktree: Boolean(plan.preview?.worktree),
        cwd: plan.preview?.cwd || null,
        groupId: plan.group_id || null,
        jobTitle: plan.job_title || null,
        intensityParam: plan.preview?.intensity?.parameter || null,
        intensityVal: plan.preview?.intensity?.value || null,
      })
    )
    .digest("hex")
    .slice(0, 16);
}

/**
 * Derive a deterministic, bounded (<= 64 char) sub-key for compound actions (P1-07).
 */
function deriveScopedRequestKey(baseKey, suffix) {
  if (!baseKey || typeof baseKey !== "string" || !baseKey.trim()) return undefined;
  const h = crypto.createHash("sha256").update(`${baseKey.trim()}::${suffix}`).digest("hex").slice(0, 32);
  return `ab-${suffix}-${h}`;
}

function checkTargetCallable(target, { registry } = {}) {
  const cfg = loadBridgeConfig();
  if (cfg._meta?.corruptConfig) {
    return {
      callable: false,
      reason: "bridge.config.json is corrupt (fail-closed).",
    };
  }
  const { caller, depth, maxDepth } = getCallerInfo();
  if (depth >= maxDepth) {
    return {
      callable: false,
      reason: `Current call depth (${depth}) reached maxDepth (${maxDepth}).`,
    };
  }
  const entry = registry?.getToolEntry?.(target);
  if (!entry) {
    return {
      callable: false,
      reason: `Tool target "${target}" is not registered.`,
    };
  }
  if (entry.tool?.supportsAsyncJob === false) {
    return {
      callable: false,
      reason: `Tool target "${target}" does not support async job execution.`,
    };
  }
  const adapter = entry.adapter;
  const rec = registry?.getAdapterRecord?.(adapter.id);
  const enabled =
    Boolean(rec?.enabled) &&
    isAdapterEnabledInConfig(adapter.id, cfg, { pluginEntry: rec?.pluginEntry || null });
  if (!enabled) {
    return {
      callable: false,
      reason: `Adapter "${adapter.id}" is disabled in bridge.config.json.`,
    };
  }
  if (adapter.agentName && caller === adapter.agentName) {
    return {
      callable: false,
      reason: `Current caller "${caller}" cannot self-delegate to "${adapter.agentName}".`,
    };
  }
  return { callable: true, reason: null };
}

/**
 * P1-05: When retrying or relaunching with `write: true`, NEVER pass a managed Worktree path
 * as `cwd` (which would rebind/pollute the source Worktree!). Resolve its authorized `repo_root` instead.
 */
function resolveSafeCwdForRetry(source, explicitCwd, writeMode) {
  const candidate = explicitCwd || source?.paramsSummary?.cwd || process.cwd();
  if (!writeMode) return candidate;
  const db = getDb();
  const matched = findManagedWorktreeForPath(db, candidate);
  if (matched) {
    const auth = authorizeManagedWorktree({ worktree_path: matched.path, requireWrite: true });
    return auth.realRepoRoot;
  }
  if (source?.worktreeId) {
    const srcWtPath = path.resolve(source.worktreeId);
    if (path.resolve(candidate).toLowerCase() === srcWtPath.toLowerCase()) {
      const auth = authorizeManagedWorktree({ worktree_path: source.worktreeId, requireWrite: true });
      return auth.realRepoRoot;
    }
  }
  return candidate;
}

/**
 * P1-06 / R2-P1-06: Verify whether a source job owns/points to a real, authorized, non-cleaned managed Worktree on disk.
 * Explicitly distinguishes "no worktree" (`hasCandidate: false`) from "known worktree authorization failed" (`authFailed: true`).
 */
function resolveAuthorizedSourceWorktree(source) {
  let dbWorktreeId = null;
  try {
    const row = getDb().prepare(`SELECT worktree_id FROM jobs WHERE job_id = ?`).get(source?.jobId || "");
    dbWorktreeId = row?.worktree_id || null;
  } catch {}
  const candidatePath =
    dbWorktreeId ||
    source?.worktreeId ||
    source?.summary?.delivery?.worktreePath ||
    source?.meta?.worktree?.path ||
    source?.paramsSummary?.worktree_path ||
    null;
  if (!candidatePath) {
    return { hasCandidate: false, reusable: false, authFailed: false, worktreePath: null, realRepoRoot: null, reason: null };
  }
  try {
    const auth = authorizeManagedWorktree({ worktree_path: candidatePath, requireWrite: false });
    if (auth.row.status === "cleaned") {
      return {
        hasCandidate: true,
        reusable: false,
        authFailed: false,
        worktreePath: null,
        realRepoRoot: auth.realRepoRoot,
        reason: "原任务关联的受管 Worktree 已被清理。",
      };
    }
    if (!fs.existsSync(auth.resolvedPath)) {
      return {
        hasCandidate: true,
        reusable: false,
        authFailed: false,
        worktreePath: null,
        realRepoRoot: auth.realRepoRoot,
        reason: "原任务关联的受管 Worktree 目录已不存在。",
      };
    }
    const jobIds = new Set([auth.row.owner_job_id, auth.row.current_job_id].filter(Boolean));
    const jobMatches =
      jobIds.has(source.jobId) ||
      jobIds.has(source.rootJobId) ||
      Boolean(dbWorktreeId && path.resolve(dbWorktreeId).toLowerCase() === auth.resolvedPath.toLowerCase());
    if (!jobMatches) {
      return {
        hasCandidate: true,
        reusable: false,
        authFailed: true,
        worktreePath: null,
        realRepoRoot: null,
        reason: "该 Worktree 归属已变更，拒绝自动复用或降级。",
      };
    }
    return {
      hasCandidate: true,
      reusable: true,
      authFailed: false,
      worktreePath: auth.resolvedPath,
      realRepoRoot: auth.realRepoRoot,
      reason: null,
    };
  } catch (err) {
    return {
      hasCandidate: true,
      reusable: false,
      authFailed: true,
      worktreePath: null,
      realRepoRoot: null,
      reason: `原路径未通过受管 Worktree 校验（${err?.errorCode || "UNVERIFIED"}），拒绝自动降级复用。`,
    };
  }
}

/**
 * Read-only model catalog + editable preset snapshot for Monitor UI (`app_monitor_snapshot(mode="models")`).
 * P1-14 / R2-P1-10: Bounded retry (up to 3 attempts) verifies config rawHash stability across async discovery;
 * fails with CONFIG_CONFLICT instead of returning mismatched rawHash/catalog if config keeps changing!
 */
export async function buildMonitorModelsSnapshot(args = {}, { registry, signal = null, projectKey = null } = {}) {
  const MAX_ATTEMPTS = 3;
  let lastErrorHash = null;
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const beforeMeta = listPresets();
    const catalog = await discoverModelsCatalog({
      registry,
      adapter: args.adapter || null,
      capability: args.capability || null,
      refresh: attempt === 0 ? Boolean(args.refresh) : false,
      include_unavailable: args.include_unavailable !== false,
      detail: "compact",
      projectKey,
      signal,
    });
    const afterMeta = listPresets();
    if (afterMeta.rawHash === beforeMeta.rawHash) {
      return {
        ...catalog,
        rawHash: afterMeta.rawHash,
        favorites: afterMeta.favorites,
        rawPresets: afterMeta.presets,
        configPath: afterMeta.configPath,
      };
    }
    lastErrorHash = afterMeta.rawHash;
  }
  throw new BridgeError(
    "CONFIG_CONFLICT",
    `Bridge config changed repeatedly during model discovery (latest rawHash="${lastErrorHash}"). Please retry.`,
    { retryable: true }
  );
}

/**
 * Non-blocking read-only Quick Dispatch preview (`app_monitor_snapshot(mode="dispatch_preview")`).
 * P0-03 / P1-12: Pre-validates allowedRoots/sandbox before async Git check and returns `configRawHash` + `planDigest`.
 */
export async function previewQuickDispatch(args = {}, { registry, signal = null, requiredProjectKey = null } = {}) {
  const presetSnap = listPresets();
  const cfgBefore = loadBridgeConfig();
  const plan = await resolveDispatchPlanAsync({
    spec: args.spec || null,
    prompt: typeof args.prompt === "string" ? args.prompt : "",
    target: args.target || null,
    model: args.model || null,
    provider: args.provider || null,
    intensity: args.intensity ?? null,
    explicitAutoOverride: Boolean(args.explicit_auto_override || args.explicitAutoOverride),
    reasoning_effort: args.reasoning_effort || null,
    effort: args.effort || null,
    write: Boolean(args.write),
    cwd: args.cwd || process.cwd(),
    timeout_sec: args.timeout_sec ?? null,
    group_id: args.group_id || null,
    job_title: args.job_title || null,
    allowDefaultIntensityFallback: Boolean(args.allow_default_intensity),
    allowEmptyPrompt: true,
    registry,
    requiredProjectKey,
    signal,
  });
  if (!plan.ok) {
    return { ok: false, configRawHash: presetSnap.rawHash, ...plan };
  }
  const availability = checkTargetCallable(plan.target, { registry });
  const effectiveRoute = resolveEffectiveDefaultRoute(plan, cfgBefore);
  return {
    ok: true,
    callable: availability.callable,
    ...(availability.reason ? { unavailableReason: availability.reason } : {}),
    configRawHash: presetSnap.rawHash,
    planDigest: computePlanDigest(plan, cfgBefore),
    target: plan.target,
    access: plan.access,
    preset: plan.preset,
    preview: {
      ...plan.preview,
      ...(effectiveRoute.provider && !plan.preview.provider ? { provider: effectiveRoute.provider } : {}),
      ...(effectiveRoute.model && plan.preview.model === "(runner default)" ? { model: effectiveRoute.model } : {}),
    },
    baselinePrecheck: plan.baselinePrecheck,
    warnings: plan.warnings,
  };
}

/**
 * Execute a Quick Dispatch submission from Monitor UI (`app_quick_dispatch`).
 * P1-12 / R2-P1-08: Enforces `expected_raw_hash` BEFORE planning AND right before `submitJob()`,
 * plus `expected_plan_digest` binding final effective provider/model/cwd/sandbox/group/title!
 */
export async function executeQuickDispatch(args = {}, { registry, signal = null } = {}) {
  const expectedHash =
    typeof args.expected_raw_hash === "string" && args.expected_raw_hash.trim()
      ? args.expected_raw_hash.trim()
      : null;
  const presetSnap = listPresets();
  if (expectedHash && expectedHash !== presetSnap.rawHash) {
    throw new BridgeError(
      "CONFIG_CONFLICT",
      `Bridge config changed since preview (expected rawHash="${expectedHash}", actual="${presetSnap.rawHash}"). Refresh preview before dispatching.`,
      { retryable: true }
    );
  }

  const plan = await resolveDispatchPlanAsync({
    spec: args.spec || null,
    prompt: typeof args.prompt === "string" ? args.prompt : "",
    target: args.target || null,
    model: args.model || null,
    provider: args.provider || null,
    intensity: args.intensity ?? null,
    explicitAutoOverride: Boolean(args.explicit_auto_override || args.explicitAutoOverride),
    reasoning_effort: args.reasoning_effort || null,
    effort: args.effort || null,
    write: Boolean(args.write),
    cwd: args.cwd || process.cwd(),
    timeout_sec: args.timeout_sec ?? null,
    group_id: args.group_id || null,
    job_title: args.job_title || null,
    allowDefaultIntensityFallback: Boolean(args.allow_default_intensity),
    allowEmptyPrompt: false,
    registry,
    signal,
  });
  if (!plan.ok) {
    throw new BridgeError(plan.errorCode || "INVALID_ARGUMENTS", plan.reason || "Invalid dispatch request.");
  }

  // R2-P1-08: Re-verify config rawHash right before admission so concurrent edits during async Git precheck cannot slip in!
  const postPlanSnap = listPresets();
  if (expectedHash && expectedHash !== postPlanSnap.rawHash) {
    throw new BridgeError(
      "CONFIG_CONFLICT",
      `Bridge config changed during dispatch precheck (expected rawHash="${expectedHash}", actual="${postPlanSnap.rawHash}"). Refresh preview before dispatching.`,
      { retryable: true }
    );
  }
  if (!expectedHash && postPlanSnap.rawHash !== presetSnap.rawHash) {
    throw new BridgeError(
      "CONFIG_CONFLICT",
      "Bridge config changed during dispatch precheck. Retry dispatch.",
      { retryable: true }
    );
  }

  const liveCfg = loadBridgeConfig();
  const actualDigest = computePlanDigest(plan, liveCfg);
  if (
    typeof args.expected_plan_digest === "string" &&
    args.expected_plan_digest.trim() &&
    args.expected_plan_digest.trim() !== actualDigest
  ) {
    throw new BridgeError(
      "DISPATCH_PLAN_CHANGED",
      "Resolved dispatch target, model, provider, sandbox, or intensity changed since preview. Refresh preview and confirm again.",
      { retryable: true, details: { expectedPlanDigest: args.expected_plan_digest.trim(), actualPlanDigest: actualDigest } }
    );
  }

  const availability = checkTargetCallable(plan.target, { registry });
  if (!availability.callable) {
    throw new BridgeError("ADAPTER_UNAVAILABLE", availability.reason || `Target "${plan.target}" is not callable.`);
  }

  // Pin resolved effective default provider/model into submitted params when llm_run defaulted so execution matches preview!
  const finalParams = { ...plan.params };
  const effectiveRoute = resolveEffectiveDefaultRoute(plan, liveCfg);
  if (plan.target === "llm_run") {
    if (!finalParams.provider && effectiveRoute.provider) finalParams.provider = effectiveRoute.provider;
    if (!finalParams.model && effectiveRoute.model) finalParams.model = effectiveRoute.model;
  }

  const sub = await submitJob({
    target: plan.target,
    params: finalParams,
    group_id: plan.group_id || undefined,
    job_title: plan.job_title || undefined,
    idempotency_key: args.request_key || undefined,
    origin: "monitor_dispatch",
  });

  return {
    ok: true,
    deduplicated: Boolean(sub.deduplicated),
    jobId: sub.jobId,
    groupId: sub.groupId || null,
    target: plan.target,
    status: sub.status,
    planDigest: actualDigest,
    preview: plan.preview,
    warnings: plan.warnings,
  };
}

/**
 * Restricted Preset & Favorite CRUD from Monitor UI (`app_preset_manage`).
 */
export function managePresetsFromMonitor(args = {}) {
  const action = String(args.action || "").trim();
  const expectedRawHash =
    typeof args.expected_raw_hash === "string" && args.expected_raw_hash.trim()
      ? args.expected_raw_hash.trim()
      : null;

  if (action === "upsert") {
    const rawSpec = args.spec && typeof args.spec === "object" && !Array.isArray(args.spec) ? { ...args.spec } : {};
    if (rawSpec.intensity && !rawSpec.reasoning_effort && !rawSpec.effort) {
      const tr = translateIntensityForTarget(rawSpec.target, rawSpec.intensity);
      if (!tr.ok) {
        throw new BridgeError(tr.errorCode || "INVALID_ARGUMENTS", tr.reason);
      }
      if (tr.applied && tr.parameter) {
        rawSpec[tr.parameter] = tr.value;
      }
    }
    delete rawSpec.intensity;
    return upsertPreset(args.name, rawSpec, { expectedRawHash });
  }

  if (action === "delete") {
    return deletePreset(args.name, { expectedRawHash });
  }

  if (action === "favorite") {
    return setFavorite(args.entry, args.enabled !== false, {
      expectedRawHash,
      clearInheritedPresets: Array.isArray(args.clear_inherited_presets) ? args.clear_inherited_presets : [],
    });
  }

  throw new BridgeError(
    "INVALID_ARGUMENTS",
    `Invalid preset action "${action}". Expected one of: upsert, delete, favorite.`
  );
}

/**
 * 4-Action Real-Time Intervention Closed Loop (`app_job_intervene`).
 */
export async function executeJobIntervention(args = {}, { registry, signal = null } = {}) {
  const action = String(args.action || "").trim();
  const jobId = typeof args.job_id === "string" ? args.job_id.trim() : "";
  if (!jobId) {
    throw new BridgeError("INVALID_ARGUMENTS", "`job_id` is required.");
  }

  // R2-P1-08: Enforce declared `expected_raw_hash` optimistic concurrency check across all intervention actions!
  const expectedRawHash =
    typeof args.expected_raw_hash === "string" && args.expected_raw_hash.trim()
      ? args.expected_raw_hash.trim()
      : null;
  const expectedPlanDigest =
    typeof args.expected_plan_digest === "string" && args.expected_plan_digest.trim()
      ? args.expected_plan_digest.trim()
      : null;
  if (expectedRawHash) {
    const curHash = listPresets().rawHash;
    if (curHash !== expectedRawHash) {
      throw new BridgeError(
        "CONFIG_CONFLICT",
        `Bridge config changed before intervention (expected rawHash="${expectedRawHash}", actual="${curHash}"). Refresh and retry.`,
        { retryable: true }
      );
    }
  }
  const verifyPlanDigestIfProvided = (plan) => {
    if (!expectedPlanDigest) return;
    const actualDigest = computePlanDigest(plan, loadBridgeConfig());
    if (actualDigest !== expectedPlanDigest) {
      throw new BridgeError(
        "DISPATCH_PLAN_CHANGED",
        "Resolved intervention dispatch plan changed since preview. Refresh preview and retry.",
        { retryable: true, details: { expectedPlanDigest, actualPlanDigest: actualDigest } }
      );
    }
  };

  if (action === "resume") {
    // P1-13: Reject unsupported override fields on `resume` instead of silently ignoring them!
    const ignored = [
      "spec",
      "target",
      "model",
      "provider",
      "intensity",
      "reasoning_effort",
      "effort",
      "write",
      "cwd",
      "to",
      "goal",
      "dispatch_followup",
      "fallback_relaunch",
    ].filter((k) => args[k] !== undefined && args[k] !== null && args[k] !== "" && args[k] !== false);
    if (ignored.length > 0) {
      throw new BridgeError(
        "INVALID_ARGUMENTS",
        `Action "resume" preserves frozen session settings and does not accept overrides: ${ignored.join(", ")}. Use "retry" to change model/intensity.`
      );
    }
    const res = await resumeJobSession(jobId, {
      prompt: args.prompt,
      timeout_sec: args.timeout_sec,
      request_key: args.request_key,
    });
    return {
      ok: true,
      action: "resume",
      mode: "resume",
      sourceJobId: jobId,
      jobId: res.jobId,
      groupId: res.groupId || null,
      status: res.status || "queued",
      result: res,
    };
  }

  if (action === "redirect") {
    const cleanPrompt = typeof args.prompt === "string" ? args.prompt.trim() : "";
    if (!cleanPrompt) {
      throw new BridgeError("INVALID_ARGUMENTS", "`prompt` is required for redirect (steering instruction).");
    }

    const before = await getJobStatus(jobId);
    const wasActive = ACTIVE_STATUSES.has(before.status);
    const resumeUnsupportedOverrides = [
      "spec",
      "target",
      "model",
      "provider",
      "intensity",
      "reasoning_effort",
      "effort",
      "write",
      "cwd",
    ].filter((k) => args[k] !== undefined && args[k] !== null && args[k] !== "" && args[k] !== false);

    // R2-P1-09: Validate unsupported overrides BEFORE cancelling a running job!
    if ((before.resumable && before.sessionId) || !args.fallback_relaunch) {
      if (resumeUnsupportedOverrides.length > 0) {
        throw new BridgeError(
          "INVALID_ARGUMENTS",
          `Redirecting an existing resumable session preserves frozen model/intensity/sandbox/cwd and cannot apply: ${resumeUnsupportedOverrides.join(", ")}. Use "retry" to switch model, intensity, or write mode.`
        );
      }
    }

    let cancelResult = null;
    if (wasActive) {
      cancelResult = await cancelJob(jobId);
      const afterCancel = await getJobStatus(jobId);
      if (ACTIVE_STATUSES.has(afterCancel.status)) {
        throw new BridgeError(
          "REDIRECT_CANCEL_UNCONFIRMED",
          `Cannot redirect job ${jobId}: cancellation did not confirm process termination (current status="${afterCancel.status}"). Retry cancel first before redirecting.`,
          {
            jobId,
            retryable: true,
            details: { status: afterCancel.status, cancelResult },
          }
        );
      }
    }

    const terminalSource = await getJobStatus(jobId);
    const canResume = Boolean(terminalSource.resumable && terminalSource.sessionId);

    if (canResume) {
      if (resumeUnsupportedOverrides.length > 0) {
        // Session ID was captured during cancel shutdown while caller requested relaunch overrides:
        // report explicit partial-success error rather than silently dropping overrides!
        throw new BridgeError(
          "REDIRECT_SESSION_CAPTURED_ON_CANCEL",
          `Source job ${jobId} was safely stopped and captured a resumable session, which cannot apply overrides (${resumeUnsupportedOverrides.join(", ")}). Resume in-place without overrides or use "retry" to launch with new settings.`,
          {
            jobId,
            retryable: false,
            details: { cancelled: wasActive, sessionCaptured: true, unsupportedOverrides: resumeUnsupportedOverrides },
          }
        );
      }
      const resumed = await resumeJobSession(jobId, {
        prompt: cleanPrompt,
        timeout_sec: args.timeout_sec,
        request_key: args.request_key,
      });
      return {
        ok: true,
        action: "redirect",
        mode: "cancel_then_resume",
        sourceJobId: jobId,
        cancelled: wasActive,
        jobId: resumed.jobId,
        groupId: resumed.groupId || terminalSource.groupId || null,
        status: resumed.status || "queued",
        result: resumed,
      };
    }

    if (!args.fallback_relaunch) {
      throw new BridgeError(
        "FALLBACK_RELAUNCH_REQUIRED",
        `Source job ${jobId} (${terminalSource.target}) has no resumable session captured.${
          wasActive ? " The active run has been safely stopped." : ""
        } Confirm \`fallback_relaunch: true\` to launch a fresh job with your new instruction.`,
        {
          jobId,
          retryable: false,
          details: {
            sourceJobId: jobId,
            cancelled: wasActive,
            target: terminalSource.target,
            hasSessionId: Boolean(terminalSource.sessionId),
          },
        }
      );
    }

    const ps = terminalSource.paramsSummary || {};
    // P1-05: If relaunching with write=true from a managed worktree cwd, resolve back to repo_root!
    const safeCwd = resolveSafeCwdForRetry(terminalSource, args.cwd || null, Boolean(args.write));
    // R2-P1-09: Only inherit old reasoning_effort/effort when caller did NOT pass a new spec/intensity/effort!
    const parsedNewSpec = args.spec ? parseAskShortcut(args.spec) : null;
    const callerSuppliedIntensity = Boolean(
      args.intensity ||
        args.reasoning_effort ||
        args.effort ||
        (parsedNewSpec?.ok && (parsedNewSpec.intensity || parsedNewSpec.kind === "preset"))
    );
    const relaunchPlan = await resolveDispatchPlanAsync({
      spec: args.spec || null,
      target: args.target || (args.spec ? null : terminalSource.target),
      model: args.model || (args.spec ? null : ps.model || null),
      provider: args.provider || (args.spec ? null : ps.provider || null),
      intensity: args.intensity ?? null,
      explicitAutoOverride: Boolean(args.explicit_auto_override || args.explicitAutoOverride),
      reasoning_effort: callerSuppliedIntensity ? args.reasoning_effort || null : ps.reasoning_effort || null,
      effort: callerSuppliedIntensity ? args.effort || null : ps.effort || null,
      allowDefaultIntensityFallback: Boolean(args.allow_default_intensity),
      prompt: cleanPrompt,
      write: Boolean(args.write),
      cwd: safeCwd,
      timeout_sec: args.timeout_sec ?? ps.timeout_sec ?? null,
      group_id: terminalSource.groupId || undefined,
      job_title: args.job_title || `纠偏重派 · ${ps.title || terminalSource.target}`,
      registry,
      signal,
    });
    if (!relaunchPlan.ok) {
      throw new BridgeError(relaunchPlan.errorCode || "INVALID_ARGUMENTS", relaunchPlan.reason);
    }
    verifyPlanDigestIfProvided(relaunchPlan);
    const availability = checkTargetCallable(relaunchPlan.target, { registry });
    if (!availability.callable) {
      throw new BridgeError("ADAPTER_UNAVAILABLE", availability.reason);
    }
    const launched = await submitJob({
      target: relaunchPlan.target,
      params: relaunchPlan.params,
      group_id: terminalSource.groupId || undefined,
      job_title: relaunchPlan.job_title,
      parentJobId: jobId,
      idempotency_key: args.request_key || undefined,
      origin: "monitor_redirect_relaunch",
    });
    return {
      ok: true,
      action: "redirect",
      mode: "cancel_then_relaunch",
      sourceJobId: jobId,
      cancelled: wasActive,
      jobId: launched.jobId,
      groupId: launched.groupId || null,
      target: relaunchPlan.target,
      status: launched.status,
      warnings: [
        "原任务无可用会话，已按确认降级为全新会话重派（保留同任务组与父子谱系）。",
        ...relaunchPlan.warnings,
      ],
    };
  }

  if (action === "retry") {
    const cleanPrompt = typeof args.prompt === "string" ? args.prompt.trim() : "";
    if (!cleanPrompt) {
      throw new BridgeError("INVALID_ARGUMENTS", "`prompt` is required for retry.");
    }
    const source = await getJobStatus(jobId);
    const ps = source.paramsSummary || {};
    // P1-05: Never pass an existing managed worktree path as cwd when write=true!
    const safeCwd = resolveSafeCwdForRetry(source, args.cwd || null, Boolean(args.write));
    const plan = await resolveDispatchPlanAsync({
      spec: args.spec || null,
      target: args.target || (args.spec ? null : source.target),
      model: args.model || null,
      provider: args.provider || null,
      intensity: args.intensity ?? null,
      explicitAutoOverride: Boolean(args.explicit_auto_override || args.explicitAutoOverride),
      reasoning_effort: args.reasoning_effort || null,
      effort: args.effort || null,
      allowDefaultIntensityFallback: Boolean(args.allow_default_intensity),
      prompt: cleanPrompt,
      write: Boolean(args.write),
      cwd: safeCwd,
      timeout_sec: args.timeout_sec ?? ps.timeout_sec ?? null,
      group_id: source.groupId || args.group_id || null,
      job_title: args.job_title || `换模型重试 · ${ps.title || source.target}`,
      registry,
      signal,
    });
    if (!plan.ok) {
      throw new BridgeError(plan.errorCode || "INVALID_ARGUMENTS", plan.reason);
    }
    verifyPlanDigestIfProvided(plan);
    const availability = checkTargetCallable(plan.target, { registry });
    if (!availability.callable) {
      throw new BridgeError("ADAPTER_UNAVAILABLE", availability.reason);
    }

    const warnings = [...plan.warnings];
    if (source.hasWorktree) {
      warnings.push(
        args.write
          ? "原任务拥有受管 Worktree；本次重试已从原仓库 HEAD 派生全新的隔离 Worktree，原 Worktree 产物与交付状态保持不变。"
          : "原任务拥有受管 Worktree；本次重试以只读模式执行，原 Worktree 产物完整保留。"
      );
    }

    const sub = await submitJob({
      target: plan.target,
      params: plan.params,
      group_id: source.groupId || plan.group_id || undefined,
      job_title: plan.job_title,
      parentJobId: jobId,
      idempotency_key: args.request_key || undefined,
      origin: "monitor_retry",
    });

    return {
      ok: true,
      action: "retry",
      mode: "retry_with_model",
      sourceJobId: jobId,
      deduplicated: Boolean(sub.deduplicated),
      jobId: sub.jobId,
      groupId: sub.groupId || null,
      target: plan.target,
      status: sub.status,
      preview: plan.preview,
      warnings,
    };
  }

  if (action === "handoff") {
    if (args.dispatch_followup && !args.spec && !args.target) {
      throw new BridgeError(
        "INVALID_ARGUMENTS",
        "`dispatch_followup=true` requires `spec` or `target` specifying the receiving Agent."
      );
    }
    const source = await getJobStatus(jobId);
    const ps = source.paramsSummary || {};
    const recipient = String(args.to || "all").trim();
    const goal =
      (typeof args.goal === "string" && args.goal.trim()) ||
      `接续任务：${ps.title || source.target} (${jobId})`;
    const note = typeof args.prompt === "string" ? args.prompt.trim() : "";

    // P1-06 / R2-P1-06: Distinguish "no worktree" from "known worktree authorization failed"!
    const wtCheck = resolveAuthorizedSourceWorktree(source);
    const worktreeReusable = wtCheck.reusable;
    const worktreePath = wtCheck.worktreePath;
    const warnings = [];
    if (wtCheck.reason) warnings.push(wtCheck.reason);

    // Resolve safe non-worktree workspace path for Board & follow-up
    const rawSourceCwd = ps.cwd || process.cwd();
    let safeWorkspaceCwd = null;
    if (wtCheck.hasCandidate && !worktreeReusable) {
      if (wtCheck.authFailed) {
        // Known worktree failed authorization/ownership: NEVER silently fall back to raw sourceCwd (which may be that unauthorized worktree)!
        if (args.cwd && typeof args.cwd === "string" && args.cwd.trim()) {
          const explicitSafe = resolveWorkingDir(args.cwd.trim());
          if (findManagedWorktreeForPath(getDb(), explicitSafe)) {
            throw new BridgeError(
              "WORKTREE_AUTHORIZATION_FAILED",
              "Refusing handoff fallback to a managed Worktree path after authorization failure."
            );
          }
          safeWorkspaceCwd = explicitSafe;
        } else if (args.dispatch_followup) {
          throw new BridgeError(
            "WORKTREE_AUTHORIZATION_FAILED",
            wtCheck.reason || "Source Worktree failed authorization; refusing automatic fallback to raw cwd."
          );
        } else {
          safeWorkspaceCwd = "";
        }
      } else {
        // Worktree was cleaned or removed, but its repo_root passed authorization -> use verified realRepoRoot!
        safeWorkspaceCwd = wtCheck.realRepoRoot ? resolveWorkingDir(wtCheck.realRepoRoot) : resolveWorkingDir(args.cwd || rawSourceCwd);
      }
    } else if (worktreeReusable) {
      safeWorkspaceCwd = wtCheck.realRepoRoot || resolveWorkingDir(rawSourceCwd);
    } else {
      safeWorkspaceCwd = resolveWorkingDir(args.cwd || rawSourceCwd);
    }

    // P1-07: Pre-validate follow-up dispatch BEFORE creating Board post so invalid/self-call/disabled targets
    // NEVER leave an orphan Board item behind!
    let preparedFollowupPlan = null;
    let followupCwd = null;
    if (args.dispatch_followup) {
      if (!args.spec && !args.target) {
        throw new BridgeError(
          "INVALID_ARGUMENTS",
          "`dispatch_followup=true` requires `spec` or `target` specifying the receiving Agent."
        );
      }
      followupCwd = worktreeReusable ? worktreePath : resolveWorkingDir(safeWorkspaceCwd);
      const probePlan = await resolveDispatchPlanAsync({
        spec: args.spec || null,
        target: args.target || null,
        model: args.model || null,
        provider: args.provider || null,
        intensity: args.intensity ?? null,
        explicitAutoOverride: Boolean(args.explicit_auto_override || args.explicitAutoOverride),
        reasoning_effort: args.reasoning_effort || null,
        effort: args.effort || null,
        allowDefaultIntensityFallback: Boolean(args.allow_default_intensity),
        prompt: "handoff-precheck",
        write: false,
        cwd: followupCwd,
        timeout_sec: args.timeout_sec ?? null,
        group_id: source.groupId || undefined,
        job_title: args.job_title || `交接跟进 · ${goal.slice(0, 48)}`,
        registry,
        signal,
      });
      if (!probePlan.ok) {
        throw new BridgeError(probePlan.errorCode || "INVALID_ARGUMENTS", probePlan.reason);
      }
      verifyPlanDigestIfProvided(probePlan);
      if (worktreeReusable && !CWD_CAPABLE_TARGETS.has(probePlan.target)) {
        throw new BridgeError(
          "UNSUPPORTED_HANDOFF_TARGET",
          `Target "${probePlan.target}" cannot read a local repository/Worktree directory; pick a repo-capable runner (codex_run, dsh_run, agy_run, claude_run) for Worktree handoff.`
        );
      }
      const availability = checkTargetCallable(probePlan.target, { registry });
      if (!availability.callable) {
        throw new BridgeError("ADAPTER_UNAVAILABLE", availability.reason);
      }
      preparedFollowupPlan = probePlan;
      warnings.push(...probePlan.warnings);
    }

    // R2-P1-07: Persist compound handoff request fingerprint + stage state (`app_handoff`) in `app_idempotency`.
    // On retry with the same request_key, recover the already-created Board item directly without rebuilding dynamic markdown
    // (eliminating IDEMPOTENCY_CONFLICT even if source meta or Worktree state changed between attempts!).
    const callerName = getCallerInfo().caller || "unknown";
    const compoundPayload = {
      jobId,
      recipient,
      goal,
      note,
      dispatchFollowup: Boolean(args.dispatch_followup),
      spec: args.spec || null,
      target: args.target || null,
      model: args.model || null,
      provider: args.provider || null,
      intensity: args.intensity || null,
    };
    const compoundFingerprint = crypto
      .createHash("sha256")
      .update(JSON.stringify(compoundPayload))
      .digest("hex");
    const effectiveBaseKey =
      typeof args.request_key === "string" && args.request_key.trim()
        ? args.request_key.trim()
        : compoundFingerprint.slice(0, 32);

    const nowMs = Date.now();
    const existingStage = getDb()
      .prepare(
        `SELECT fingerprint, response_json, expires_at FROM app_idempotency WHERE caller = ? AND scope = 'app_handoff' AND request_key = ?`
      )
      .get(callerName, effectiveBaseKey);

    let boardRes = null;
    if (existingStage && !(Number(existingStage.expires_at || 0) > 0 && Number(existingStage.expires_at) <= nowMs)) {
      if (existingStage.fingerprint !== compoundFingerprint) {
        throw new BridgeError(
          "IDEMPOTENCY_CONFLICT",
          `request_key "${effectiveBaseKey}" was already used with different handoff arguments.`
        );
      }
      let savedStage = null;
      try {
        savedStage = JSON.parse(existingStage.response_json || "{}");
      } catch {}
      if (savedStage?.boardItemId) {
        try {
          const existingBoard = readBoardItem(savedStage.boardItemId);
          boardRes = { ok: true, deduplicated: true, item: existingBoard };
        } catch {}
      }
    }

    if (!boardRes) {
      const completed = [
        `来自源任务 ${jobId}（${source.target}）的跨 Agent 交接`,
        ...(worktreeReusable ? [`受管 Worktree 已通过校验并保留于 ${worktreePath}`] : []),
      ];
      const remaining = note ? [note] : ["请审阅或继续推进该任务并回报进展。"];

      const handoffMarkdown = formatStructuredHandoffMarkdown({
        schemaVersion: 1,
        goal,
        completed,
        changed_files: [],
        verification: {
          status: "unknown",
          note: "由 Monitor 交接创建，尚未经 Bridge 自动验证。",
        },
        remaining,
        suggested_next_agent: recipient === "all" ? "codex" : recipient,
        ...(worktreeReusable ? { worktree_path: worktreePath } : {}),
        source_job_ids: [jobId],
      });

      const boardReqKey = deriveScopedRequestKey(effectiveBaseKey, "board");
      boardRes = appBoardPost(
        {
          title: `交接 · ${goal.slice(0, 120)}`,
          content: handoffMarkdown,
          to: recipient,
          kind: "handoff",
          tags: ["handoff", "monitor"],
          workspace: safeWorkspaceCwd || "",
          job_id: jobId,
          request_key: boardReqKey,
        },
        // R2-P1-06: Pass explicit verified Worktree path (or null) so appBoardPost NEVER re-attaches unverified paths!
        { resolvedWorktreePathOverride: worktreeReusable ? worktreePath : null }
      );

      runInTransaction((txDb) => {
        txDb
          .prepare(
            `INSERT OR REPLACE INTO app_idempotency (caller, scope, request_key, fingerprint, response_json, created_at, expires_at)
             VALUES (?, 'app_handoff', ?, ?, ?, ?, ?)`
          )
          .run(
            callerName,
            effectiveBaseKey,
            compoundFingerprint,
            JSON.stringify({ boardItemId: boardRes.item.id, worktreePath: worktreeReusable ? worktreePath : null }),
            new Date(nowMs).toISOString(),
            nowMs + 24 * 60 * 60 * 1000
          );
      });
    }

    let followupJob = null;
    if (preparedFollowupPlan) {
      const followupPrompt = [
        `你正在接手来自任务 ${jobId} 的跨 Agent 交接（关联协同板事项：${boardRes.item.id}）。`,
        `交接目标：${goal}`,
        worktreeReusable
          ? `受管 Worktree 目录：${worktreePath}（请直接在该目录检查实际文件与 git diff，不要依赖截断摘要）。`
          : `工作区目录：${followupCwd}`,
        note ? `具体要求：\n${note}` : "请检查当前进度与代码状态并给出明确结论或下一步建议。",
      ].join("\n\n");

      const finalParams = { ...preparedFollowupPlan.params, prompt: followupPrompt };
      const jobReqKey = deriveScopedRequestKey(effectiveBaseKey, "job");
      try {
        const sub = await submitJob({
          target: preparedFollowupPlan.target,
          params: finalParams,
          group_id: source.groupId || undefined,
          job_title: preparedFollowupPlan.job_title,
          board_item_id: boardRes.item.id,
          parentJobId: jobId,
          idempotency_key: jobReqKey,
          origin: "monitor_handoff",
        });
        followupJob = {
          jobId: sub.jobId,
          groupId: sub.groupId || null,
          target: preparedFollowupPlan.target,
          status: sub.status,
          cwd: CWD_CAPABLE_TARGETS.has(preparedFollowupPlan.target) ? followupCwd : null,
          reusedWorktree: Boolean(worktreeReusable && CWD_CAPABLE_TARGETS.has(preparedFollowupPlan.target)),
        };
      } catch (err) {
        // Surface already-created Board item ID cleanly so caller can retry idempotently without confusion!
        throw new BridgeError(
          err?.errorCode || "HANDOFF_FOLLOWUP_FAILED",
          `Board handoff ${boardRes.item.id} was created, but follow-up job submission failed: ${err?.message || String(err)}`,
          {
            retryable: Boolean(err?.retryable),
            details: { boardItemId: boardRes.item.id, boardCreated: true, deduplicatedBoard: Boolean(boardRes.deduplicated) },
          }
        );
      }
    }

    return {
      ok: true,
      action: "handoff",
      mode: followupJob ? "handoff_and_dispatch" : "handoff_board_only",
      sourceJobId: jobId,
      boardItem: boardRes.item,
      boardDeduplicated: Boolean(boardRes.deduplicated),
      worktreePath: worktreeReusable ? worktreePath : null,
      reusedWorktree: worktreeReusable,
      ...(followupJob ? { followupJob, jobId: followupJob.jobId } : {}),
      warnings,
    };
  }

  throw new BridgeError(
    "INVALID_ARGUMENTS",
    `Invalid intervention action "${action}". Expected one of: resume, redirect, retry, handoff.`
  );
}
