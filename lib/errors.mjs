import { redactSecrets, redactDeep } from "./paths.mjs";

export class BridgeError extends Error {
  constructor(
    code,
    message,
    {
      retryable = undefined,
      retryAfterMs = null,
      jobId = null,
      details = null,
      nextAction = null,
    } = {}
  ) {
    const prefixed =
      code && !String(message || "").startsWith(`${code}:`)
        ? `${code}: ${message}`
        : String(message || code || "Bridge error");
    super(prefixed);
    this.name = "BridgeError";
    this.errorCode = code || "BRIDGE_ERROR";
    // P1-11: Preserve `undefined` when caller didn't explicitly specify retryable so rule table defaults apply
    this.retryable = typeof retryable === "boolean" ? retryable : undefined;
    this.retryAfterMs = retryAfterMs;
    this.jobId = jobId;
    this.details = details;
    this.nextAction = nextAction;
  }
}

const KNOWN_ERROR_RULES = [
  ...["APPROVAL_REQUIRED", "APPROVAL_INVALID", "APPROVAL_STALE", "REVIEW_INVALID", "REVIEW_STALE", "BOARD_SUPERSEDED"].map(code => ({
    code, match: new RegExp(code), retryable: false,
  })),
  ...["RESUME_LIMIT_EXCEEDED", "GROUP_JOB_LIMIT_EXCEEDED", "BUDGET_EXCEEDED"].map((code) => ({
    code,
    match: new RegExp(`^${code}:`, "i"),
    retryable: false,
    buildNextAction: () => ({ action: "human_review", hint: "Stop execution and review the limit and usage with the operator." }),
  })),
  {
    code: "SESSION_ALREADY_ACTIVE",
    match: /SESSION_ALREADY_ACTIVE/i,
    retryable: true,
    retryAfterMs: 5000,
    buildNextAction: (ctx) =>
      ctx.activeJobId || ctx.jobId
        ? { tool: "job_status", arguments: { job_id: ctx.activeJobId || ctx.jobId } }
        : { tool: "job_list", arguments: { status: "running", detail: "minimal" } },
  },
  {
    code: "SESSION_LEASE_LOST",
    match: /SESSION_LEASE_LOST/i,
    retryable: true,
    retryAfterMs: 3000,
    buildNextAction: (ctx) =>
      ctx.jobId
        ? { tool: "job_status", arguments: { job_id: ctx.jobId } }
        : { tool: "job_list", arguments: { status: "running", detail: "minimal" } },
  },
  {
    code: "SESSION_CLAIM_FAILED",
    match: /SESSION_CLAIM_FAILED/i,
    retryable: true,
    retryAfterMs: 2000,
    buildNextAction: (ctx) =>
      ctx.jobId ? { tool: "job_status", arguments: { job_id: ctx.jobId } } : null,
  },
  {
    code: "SESSION_NOT_RESUMABLE",
    match: /SESSION_NOT_RESUMABLE/i,
    retryable: false,
    buildNextAction: (ctx) =>
      ctx.jobId ? { tool: "job_result", arguments: { job_id: ctx.jobId } } : null,
  },
  {
    code: "CONCURRENCY_LIMIT",
    match: /CONCURRENCY_LIMIT|Max concurrent background jobs/i,
    retryable: true,
    retryAfterMs: 5000,
    buildNextAction: () => ({
      tool: "job_list",
      arguments: { status: "running", detail: "minimal" },
    }),
  },
  {
    code: "WORKTREE_MISSING",
    match: /WORKTREE_MISSING/i,
    retryable: false,
    buildNextAction: () => ({ tool: "worktree_list", arguments: {} }),
  },
  {
    code: "WORKTREE_ACTIVE_JOBS",
    match: /WORKTREE_ACTIVE_JOBS/i,
    retryable: true,
    retryAfterMs: 5000,
    buildNextAction: (ctx) =>
      ctx.activeJobId
        ? { tool: "job_status", arguments: { job_id: ctx.activeJobId } }
        : { tool: "job_list", arguments: { status: "running", detail: "minimal" } },
  },
  {
    code: "WORKTREE_STAGED_DIVERGENCE",
    match: /WORKTREE_STAGED_DIVERGENCE/i,
    retryable: false,
    buildNextAction: (ctx) => ({ tool: "worktree_inspect", arguments: { worktree_path: ctx.worktreePath } }),
  },
  {
    code: "WORKTREE_HAS_UNAPPLIED_CHANGES",
    match: /WORKTREE_HAS_UNAPPLIED_CHANGES/i,
    retryable: false,
    buildNextAction: (ctx) =>
      ctx.worktreePath
        ? { tool: "worktree_inspect", arguments: { worktree_path: ctx.worktreePath } }
        : { tool: "worktree_list", arguments: {} },
  },
  {
    code: "WORKTREE_DIRTY_TARGET",
    match: /WORKTREE_DIRTY_TARGET/i,
    retryable: false,
    buildNextAction: (ctx) =>
      ctx.worktreePath
        ? { tool: "worktree_inspect", arguments: { worktree_path: ctx.worktreePath } }
        : null,
  },
  {
    code: "WORKTREE_APPLY_CONFLICT",
    match: /WORKTREE_APPLY_CONFLICT/i,
    retryable: false,
    buildNextAction: (ctx) =>
      ctx.worktreePath
        ? { tool: "worktree_inspect", arguments: { worktree_path: ctx.worktreePath } }
        : null,
  },
  {
    code: "RESULT_EXPIRED",
    match: /RESULT_EXPIRED|expired by GC/i,
    retryable: false,
    buildNextAction: (ctx) =>
      ctx.jobId ? { tool: "job_status", arguments: { job_id: ctx.jobId } } : null,
  },
  {
    code: "CONFIG_CORRUPT",
    match: /CONFIG_CORRUPT/i,
    retryable: false,
    buildNextAction: () => ({ tool: "bridge_status", arguments: {} }),
  },
  {
    code: "TERMINATION_UNCONFIRMED",
    match: /TERMINATION_UNCONFIRMED|Cancel incomplete/i,
    retryable: true,
    retryAfterMs: 3000,
    buildNextAction: (ctx) =>
      ctx.jobId ? { tool: "job_cancel", arguments: { job_id: ctx.jobId } } : null,
  },
  {
    code: "BOARD_ALREADY_CLAIMED",
    match: /BOARD_ALREADY_CLAIMED/i,
    retryable: false,
    buildNextAction: (ctx) =>
      ctx.boardItemId ? { tool: "board_read", arguments: { id: ctx.boardItemId } } : null,
  },
  {
    code: "REVISION_CONFLICT",
    match: /REVISION_CONFLICT|Revision conflict/i,
    retryable: true,
    retryAfterMs: 500,
    buildNextAction: (ctx) =>
      ctx.boardItemId ? { tool: "board_read", arguments: { id: ctx.boardItemId } } : null,
  },
  {
    code: "RATE_LIMITED",
    match: /RATE_LIMITED/i,
    retryable: true,
    retryAfterMs: 10000,
    buildNextAction: () => null,
  },
  {
    code: "IDEMPOTENCY_CONFLICT",
    match: /IDEMPOTENCY_CONFLICT|Idempotency key conflict/i,
    retryable: false,
    buildNextAction: (ctx) =>
      ctx.jobId ? { tool: "job_status", arguments: { job_id: ctx.jobId } } : null,
  },
  {
    code: "WORKTREE_OPERATION_BUSY",
    match: /WORKTREE_OPERATION_BUSY/i,
    retryable: true,
    retryAfterMs: 3000,
    buildNextAction: () => ({ tool: "worktree_list", arguments: {} }),
  },
  {
    code: "WORKTREE_HAS_UNCOMMITTED_CHANGES",
    match: /WORKTREE_HAS_UNCOMMITTED_CHANGES/i,
    retryable: false,
    buildNextAction: (ctx) =>
      ctx.worktreePath
        ? { tool: "worktree_inspect", arguments: { worktree_path: ctx.worktreePath } }
        : { tool: "worktree_list", arguments: {} },
  },
  {
    code: "WORKTREE_UNSAFE_PATH",
    match: /WORKTREE_UNSAFE_PATH/i,
    retryable: false,
    buildNextAction: (ctx) =>
      ctx.worktreePath
        ? { tool: "worktree_inspect", arguments: { worktree_path: ctx.worktreePath } }
        : { tool: "worktree_list", arguments: {} },
  },
  {
    code: "ADAPTER_UNAVAILABLE",
    match: /ENTRY_NOT_FOUND|not registered|ADAPTER_UNAVAILABLE/i,
    retryable: false,
    buildNextAction: () => ({ tool: "agent_list", arguments: {} }),
  },
];

export function buildStructuredErrorPayload(err, extraContext = {}) {
  const rawMessage = redactSecrets(err?.message || String(err || "Unknown error"));
  const safeDetails = err?.details ? redactDeep(err.details) : null;
  const ctx = {
    ...extraContext,
    ...(err?.jobId ? { jobId: err.jobId } : {}),
    ...(safeDetails && typeof safeDetails === "object" ? safeDetails : {}),
  };

  if (!ctx.jobId) {
    const m = rawMessage.match(/\b(job-[0-9]{8}-[0-9a-f]{10,16})\b/);
    if (m) ctx.jobId = m[1];
  }
  if (!ctx.boardItemId) {
    const m = rawMessage.match(/\b(msg-[0-9]{8}-[0-9a-f]{10,16})\b/);
    if (m) ctx.boardItemId = m[1];
  }

  const rawCode = typeof err?.errorCode === "string" ? err.errorCode.trim() : "";
  let code = /^[A-Z][A-Z0-9_]{1,63}$/.test(rawCode) ? rawCode : null;
  let retryable = typeof err?.retryable === "boolean" ? err.retryable : undefined;
  let retryAfterMs = err?.retryAfterMs ?? null;
  let nextAction = err?.nextAction ? redactDeep(err.nextAction) : null;

  // P1-11: Exact errorCode match takes strict precedence over regex fallback!
  const matchedRule = code
    ? KNOWN_ERROR_RULES.find((r) => r.code === code) || null
    : KNOWN_ERROR_RULES.find((r) => r.match.test(rawMessage)) || null;
  if (matchedRule) {
    if (!code) code = matchedRule.code;
    if (retryable === undefined) retryable = matchedRule.retryable;
    if (retryAfterMs === null && matchedRule.retryAfterMs) {
      retryAfterMs = matchedRule.retryAfterMs;
    }
    if (!nextAction && typeof matchedRule.buildNextAction === "function") {
      nextAction = matchedRule.buildNextAction(ctx);
    }
  }

  if (!code) {
    const prefix = rawMessage.match(/^([A-Z][A-Z0-9_]{2,}):/);
    code = prefix ? prefix[1] : "TOOL_ERROR";
  }

  if (!nextAction && ctx.jobId) {
    nextAction = { tool: "job_status", arguments: { job_id: ctx.jobId } };
  }

  return {
    ok: false,
    ...(ctx.jobId ? { jobId: ctx.jobId } : {}),
    error: {
      code,
      message: rawMessage,
      retryable: Boolean(retryable),
      ...(retryAfterMs ? { retryAfterMs } : {}),
      ...(safeDetails ? { details: safeDetails } : {}),
    },
    ...(nextAction ? { nextAction } : {}),
  };
}
