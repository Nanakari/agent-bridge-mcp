/**
 * Monitor App Tool Contracts & Strict Validators (Phase 1 / v1.10).
 */

import { BridgeError } from "../errors.mjs";
import { validateGroupId } from "../job_budget.mjs";

export const MONITOR_CURSOR_VERSION = 1;

export function encodeMonitorCursor(sortKey, id) {
  const payload = JSON.stringify({ v: MONITOR_CURSOR_VERSION, k: String(sortKey ?? ""), id: String(id ?? "") });
  return Buffer.from(payload, "utf8").toString("base64url");
}

export function decodeMonitorCursor(raw) {
  if (raw === undefined || raw === null || raw === "") return null;
  if (typeof raw !== "string" || raw.length > 512) {
    throw new BridgeError("INVALID_ARGUMENTS", "Invalid monitor cursor.");
  }
  let parsed;
  try {
    parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
  } catch {
    throw new BridgeError("INVALID_ARGUMENTS", "Malformed monitor cursor.");
  }
  if (
    !parsed ||
    typeof parsed !== "object" ||
    parsed.v !== MONITOR_CURSOR_VERSION ||
    typeof parsed.k !== "string" ||
    typeof parsed.id !== "string" ||
    !parsed.id
  ) {
    throw new BridgeError("INVALID_ARGUMENTS", "Invalid monitor cursor payload.");
  }
  return { sortKey: parsed.k, id: parsed.id };
}

const MAX_PROJECT_PATH_CHARS = 4096;

// P0-R02: NEVER silently truncate identity path keys (`project_key` / `workspace`), which could
// map a deep child project onto its parent repo! Reject oversized keys with INVALID_ARGUMENTS.
function validatePathFilterArg(raw, fieldName) {
  if (raw === undefined || raw === null || raw === "") return null;
  if (typeof raw !== "string") {
    throw new BridgeError("INVALID_ARGUMENTS", `\`${fieldName}\` must be a string.`);
  }
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.length > MAX_PROJECT_PATH_CHARS) {
    throw new BridgeError(
      "INVALID_ARGUMENTS",
      `\`${fieldName}\` exceeds max length (${MAX_PROJECT_PATH_CHARS} chars).`
    );
  }
  return trimmed;
}

export function validateOverviewArgs(args = {}) {
  const mode = ["overview", "resources", "recovery"].includes(args.mode) ? args.mode : "legacy";
  const hasGroup = args.group_id !== undefined && args.group_id !== null && args.group_id !== "";
  const ungrouped = args.ungrouped === true;
  if (hasGroup && ungrouped) {
    throw new BridgeError("INVALID_ARGUMENTS", "Cannot specify both `group_id` and `ungrouped=true`.");
  }
  const groupId = hasGroup ? validateGroupId(args.group_id) : null;
  const projectKey = validatePathFilterArg(args.project_key, "project_key");
  const workspace = validatePathFilterArg(args.workspace, "workspace");
  const cursor = decodeMonitorCursor(args.cursor);
  const limit = Math.max(1, Math.min(100, Math.floor(Number(args.limit) || 30)));
  return { mode, groupId, ungrouped, projectKey, workspace, cursor, limit, jobId: args.job_id || null };
}

export function validateGroupListArgs(args = {}) {
  const cursor = decodeMonitorCursor(args.cursor);
  const limit = Math.max(1, Math.min(100, Math.floor(Number(args.limit) || 30)));
  const query = typeof args.query === "string" ? args.query.trim().slice(0, 128) : "";
  return { cursor, limit, query };
}

const VALID_DETAIL_PARTS = new Set(["summary", "timeline", "output", "diff"]);

export function validateJobDetailArgs(args = {}) {
  if (typeof args.job_id !== "string" || !args.job_id.trim()) {
    throw new BridgeError("INVALID_ARGUMENTS", "Missing required `job_id`.");
  }
  const part = args.part;
  if (!VALID_DETAIL_PARTS.has(part)) {
    throw new BridgeError("INVALID_ARGUMENTS", `Invalid detail part "${String(part)}". Expected summary|timeline|output|diff.`);
  }
  return {
    jobId: args.job_id.trim(),
    part,
    afterSeq: Math.max(0, Math.floor(Number(args.after_seq) || 0)),
    byteOffset: Math.max(0, Math.floor(Number(args.byte_offset) || 0)),
    limit:
      part === "output"
        ? Math.max(100, Math.min(48000, Math.floor(Number(args.limit) || 24000)))
        : Math.max(1, Math.min(500, Math.floor(Number(args.limit) || 200))),
    offset: Math.max(0, Math.floor(Number(args.offset) || 0)),
  };
}

const FORBIDDEN_APP_BOARD_KEYS = [
  "senderOverride",
  "authorOverride",
  "bypassClaimGuard",
  "linkedJobId",
  "worktreePath",
];

function assertNoForbiddenKeys(args) {
  for (const k of FORBIDDEN_APP_BOARD_KEYS) {
    if (Object.prototype.hasOwnProperty.call(args, k) && args[k] !== undefined) {
      throw new BridgeError("INVALID_ARGUMENTS", `Forbidden internal field "${k}" is not allowed in App commands.`);
    }
  }
}

export function validateBoardListArgs(args = {}) {
  const hasGroup = args.group_id !== undefined && args.group_id !== null && args.group_id !== "";
  const ungrouped = args.ungrouped === true;
  if (hasGroup && ungrouped) {
    throw new BridgeError("INVALID_ARGUMENTS", "Cannot specify both `group_id` and `ungrouped=true`.");
  }
  const groupId = hasGroup ? validateGroupId(args.group_id) : null;
  const projectKey = validatePathFilterArg(args.project_key, "project_key");
  const cursor = decodeMonitorCursor(args.cursor);
  const limit = Math.max(1, Math.min(100, Math.floor(Number(args.limit) || 30)));
  const afterSeq = Math.max(0, Math.floor(Number(args.after_seq) || 0));
  const rawThrough = args.through_seq;
  const throughSeq =
    rawThrough !== undefined && rawThrough !== null && rawThrough !== ""
      ? Math.max(0, Math.floor(Number(rawThrough) || 0))
      : null;
  const scopeSignature =
    typeof args.scope_signature === "string" && args.scope_signature.trim()
      ? args.scope_signature.trim().slice(0, 64)
      : null;
  return {
    groupId,
    ungrouped,
    projectKey,
    from: typeof args.from === "string" && args.from.trim() ? args.from.trim() : null,
    to: typeof args.to === "string" && args.to.trim() ? args.to.trim() : null,
    status: typeof args.status === "string" && args.status.trim() ? args.status.trim() : null,
    kind: typeof args.kind === "string" && args.kind.trim() ? args.kind.trim() : null,
    workspace: validatePathFilterArg(args.workspace, "workspace"),
    query: typeof args.query === "string" ? args.query.trim().slice(0, 128) : "",
    includeArchived: args.include_archived === true,
    afterSeq,
    throughSeq,
    scopeSignature,
    cursor,
    limit,
  };
}

export function validateBoardPostArgs(args = {}) {
  assertNoForbiddenKeys(args);
  if (typeof args.request_key !== "string" || !args.request_key.trim() || args.request_key.length > 128) {
    throw new BridgeError("INVALID_ARGUMENTS", "`request_key` (1-128 chars) is required for idempotent board post.");
  }
  if (typeof args.title !== "string" || !args.title.trim()) {
    throw new BridgeError("INVALID_ARGUMENTS", "`title` is required.");
  }
  if (typeof args.content !== "string" || !args.content.trim()) {
    throw new BridgeError("INVALID_ARGUMENTS", "`content` is required.");
  }
  return {
    requestKey: args.request_key.trim(),
    title: args.title.trim(),
    content: args.content,
    to: typeof args.to === "string" && args.to.trim() ? args.to.trim() : "all",
    kind: typeof args.kind === "string" && args.kind.trim() ? args.kind.trim() : "note",
    tags: Array.isArray(args.tags) ? args.tags.map(String) : [],
    workspace: typeof args.workspace === "string" ? args.workspace.trim() : "",
    jobId: typeof args.job_id === "string" && args.job_id.trim() ? args.job_id.trim() : null,
  };
}

export function validateBoardUpdateArgs(args = {}) {
  assertNoForbiddenKeys(args);
  if (typeof args.id !== "string" || !args.id.trim()) {
    throw new BridgeError("INVALID_ARGUMENTS", "`id` is required.");
  }
  if (!Number.isInteger(args.expected_revision) || args.expected_revision < 1) {
    throw new BridgeError("INVALID_ARGUMENTS", "`expected_revision` (positive integer) is required for optimistic locking.");
  }
  return {
    id: args.id.trim(),
    expectedRevision: args.expected_revision,
    comment: args.comment !== undefined ? String(args.comment) : undefined,
    status: args.status !== undefined ? String(args.status) : undefined,
    to: args.to !== undefined ? String(args.to) : undefined,
    claim: args.claim === true,
    releaseClaim: args.release_claim === true,
  };
}

export function validateGraphTimelineArgs(args = {}) {
  const hasGroup = args.group_id !== undefined && args.group_id !== null && args.group_id !== "";
  const ungrouped = args.ungrouped === true;
  if (hasGroup && ungrouped) {
    throw new BridgeError("INVALID_ARGUMENTS", "Cannot specify both `group_id` and `ungrouped=true`.");
  }
  const groupId = hasGroup ? validateGroupId(args.group_id) : null;
  const projectKey = validatePathFilterArg(args.project_key, "project_key");
  const rootJobId = typeof args.root_job_id === "string" && args.root_job_id.trim() ? args.root_job_id.trim() : null;
  const jobId = typeof args.job_id === "string" && args.job_id.trim() ? args.job_id.trim() : null;
  const until = typeof args.until === "string" && args.until.trim() ? args.until.trim() : null;
  const window = args.window === "latest" ? "latest" : "oldest";
  let afterEventId = null;
  if (args.after_event_id !== undefined && args.after_event_id !== null && args.after_event_id !== "") {
    if (typeof args.after_event_id !== "string" || args.after_event_id.trim().length > 256) {
      throw new BridgeError("INVALID_ARGUMENTS", "`after_event_id` must be a string <= 256 characters.");
    }
    afterEventId = args.after_event_id.trim();
  }
  let windowFingerprint = null;
  if (args.window_fingerprint !== undefined && args.window_fingerprint !== null && args.window_fingerprint !== "") {
    if (typeof args.window_fingerprint !== "string" || args.window_fingerprint.trim().length > 128) {
      throw new BridgeError("INVALID_ARGUMENTS", "`window_fingerprint` must be a string <= 128 characters.");
    }
    windowFingerprint = args.window_fingerprint.trim();
  }
  const rawKnownTotal = args.known_total;
  const knownTotal =
    rawKnownTotal !== undefined && rawKnownTotal !== null && rawKnownTotal !== ""
      ? Math.max(0, Math.floor(Number(rawKnownTotal) || 0))
      : null;
  const offset = Math.max(0, Math.floor(Number(args.offset) || 0));
  const limit = Math.max(1, Math.min(500, Math.floor(Number(args.limit) || 300)));
  return {
    groupId,
    ungrouped,
    projectKey,
    rootJobId,
    jobId,
    until,
    window,
    afterEventId,
    windowFingerprint,
    knownTotal,
    offset,
    limit,
  };
}

const VALID_WT_LIST_STATUSES = new Set([
  "review_pending",
  "active",
  "preserved",
  "reviewing",
  "applied",
  "cleanup_required",
  "cleaned",
]);

export function validateRecoveryArgs(args = {}) {
  const hasGroup = args.group_id !== undefined && args.group_id !== null && args.group_id !== "";
  const ungrouped = args.ungrouped === true;
  if (hasGroup && ungrouped) {
    throw new BridgeError("INVALID_ARGUMENTS", "Cannot specify both `group_id` and `ungrouped=true`.");
  }
  const groupId = hasGroup ? validateGroupId(args.group_id) : null;
  const projectKey = validatePathFilterArg(args.project_key, "project_key");
  const workspace = validatePathFilterArg(args.workspace, "workspace");
  const limit = Math.max(1, Math.min(50, Math.floor(Number(args.limit) || 12)));
  return { workspace, projectKey, groupId, ungrouped, limit };
}

export function validateWorktreeListArgs(args = {}) {
  const hasGroup = args.group_id !== undefined && args.group_id !== null && args.group_id !== "";
  const ungrouped = args.ungrouped === true;
  if (hasGroup && ungrouped) {
    throw new BridgeError("INVALID_ARGUMENTS", "Cannot specify both `group_id` and `ungrouped=true`.");
  }
  const groupId = hasGroup ? validateGroupId(args.group_id) : null;
  const projectKey = validatePathFilterArg(args.project_key, "project_key");
  const status = typeof args.status === "string" && args.status.trim() ? args.status.trim() : null;
  if (status && !VALID_WT_LIST_STATUSES.has(status)) {
    throw new BridgeError("INVALID_ARGUMENTS", `Invalid worktree status filter "${status}".`);
  }
  const cursor = decodeMonitorCursor(args.cursor);
  const limit = Math.max(1, Math.min(100, Math.floor(Number(args.limit) || 50)));
  return { groupId, ungrouped, projectKey, status, cursor, limit };
}

export function validateWorktreeInspectArgs(args = {}) {
  if (typeof args.worktree_path !== "string" || !args.worktree_path.trim()) {
    throw new BridgeError("INVALID_ARGUMENTS", "`worktree_path` is required.");
  }
  return {
    worktreePath: args.worktree_path.trim(),
    includePatch: args.include_patch !== false,
    includeUntracked: args.include_untracked !== false,
    observeOnly: args.observe_only === true,
  };
}

const VALID_DELIVERY_STRATEGIES = new Set(["auto", "merge", "patch"]);

export function validateWorktreeApplyArgs(args = {}) {
  if (typeof args.worktree_path !== "string" || !args.worktree_path.trim()) {
    throw new BridgeError("INVALID_ARGUMENTS", "`worktree_path` is required.");
  }
  const strategy = args.strategy === undefined ? "auto" : String(args.strategy);
  if (!VALID_DELIVERY_STRATEGIES.has(strategy)) {
    throw new BridgeError("INVALID_ARGUMENTS", `Invalid delivery strategy "${strategy}". Expected auto|merge|patch.`);
  }
  const dryRun = args.dry_run !== false;
  const reviewId = typeof args.review_id === "string" && args.review_id.trim() ? args.review_id.trim() : null;
  const approvalToken =
    args.approval_token !== undefined && args.approval_token !== null && args.approval_token !== ""
      ? String(args.approval_token)
      : undefined;
  return { worktreePath: args.worktree_path.trim(), strategy, dryRun, reviewId, approvalToken };
}

export function validateWorktreeIntegrateArgs(args = {}) {
  if (!Array.isArray(args.worktree_paths) || args.worktree_paths.length === 0) {
    throw new BridgeError("INVALID_ARGUMENTS", "`worktree_paths` must be a non-empty ordered array.");
  }
  const worktreePaths = args.worktree_paths.map((p) => {
    if (typeof p !== "string" || !p.trim()) {
      throw new BridgeError("INVALID_ARGUMENTS", "Every item in `worktree_paths` must be a non-empty string.");
    }
    return p.trim();
  });
  const strategy = args.strategy === undefined ? "auto" : String(args.strategy);
  if (!VALID_DELIVERY_STRATEGIES.has(strategy)) {
    throw new BridgeError("INVALID_ARGUMENTS", `Invalid integration strategy "${strategy}". Expected auto|merge|patch.`);
  }
  const dryRun = args.dry_run !== false;
  const reviewId = typeof args.review_id === "string" && args.review_id.trim() ? args.review_id.trim() : null;
  return { worktreePaths, strategy, dryRun, reviewId };
}

export function validateWorktreeReturnArgs(args = {}) {
  if (typeof args.job_id !== "string" || !args.job_id.trim()) {
    throw new BridgeError("INVALID_ARGUMENTS", "`job_id` is required.");
  }
  if (typeof args.comment !== "string" || !args.comment.trim() || args.comment.length > 16_000) {
    throw new BridgeError("INVALID_ARGUMENTS", "`comment` (1-16000 chars) is required.");
  }
  if (typeof args.request_key !== "string" || !args.request_key.trim() || args.request_key.length > 128) {
    throw new BridgeError("INVALID_ARGUMENTS", "`request_key` (1-128 chars) is required.");
  }
  let expectedRevision = undefined;
  if (args.expected_revision !== undefined && args.expected_revision !== null) {
    if (!Number.isInteger(args.expected_revision) || args.expected_revision < 1) {
      throw new BridgeError("INVALID_ARGUMENTS", "`expected_revision` must be a positive integer.");
    }
    expectedRevision = args.expected_revision;
  }
  let timeoutSec = undefined;
  if (args.timeout_sec !== undefined && args.timeout_sec !== null) {
    const n = Number(args.timeout_sec);
    if (!Number.isInteger(n) || n < 5 || n > 1800) {
      throw new BridgeError("INVALID_ARGUMENTS", "`timeout_sec` must be an integer between 5 and 1800.");
    }
    timeoutSec = n;
  }
  return {
    jobId: args.job_id.trim(),
    comment: args.comment.trim(),
    requestKey: args.request_key.trim(),
    expectedRevision,
    timeoutSec,
  };
}

export function validateWorktreeCleanupArgs(args = {}) {
  if (Object.prototype.hasOwnProperty.call(args, "force")) {
    throw new BridgeError("INVALID_ARGUMENTS", "`force` is forbidden in App worktree cleanup; only safe cleanup is allowed.");
  }
  if (typeof args.worktree_path !== "string" || !args.worktree_path.trim()) {
    throw new BridgeError("INVALID_ARGUMENTS", "`worktree_path` is required.");
  }
  if (typeof args.review_id !== "string" || !args.review_id.trim()) {
    throw new BridgeError("INVALID_ARGUMENTS", "`review_id` from inspect is required for safe cleanup.");
  }
  return {
    worktreePath: args.worktree_path.trim(),
    reviewId: args.review_id.trim(),
  };
}
