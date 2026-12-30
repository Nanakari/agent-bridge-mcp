import { loadBridgeConfig } from "../../core/config.mjs";
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { resolveWorkingDir } from "../../core/execution.mjs";
import { discoverChecks } from "./checks.mjs";
import {
  compareRevision,
  inspectAcceptance,
  assessment,
  hold,
  revise,
  deliverCandidate,
  rollback,
  reconcileDelivery,
} from "./acceptance.mjs";
import { decide } from "./decision.mjs";
import { preference, flushNotifications } from "./notify.mjs";
import { milestone, progressSnapshot } from "./progress.mjs";
import { automaticPlan, describePlan, requestText } from "./automatic.mjs";
import { acknowledge, inbox, readReport, replay, requestIdentity, waitForWorkflow } from "./results.mjs";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { getDb, runInTransaction } from "../db.mjs";
import { snapshot, verificationProfile } from "./verification.mjs";
import { compilePlan, contextHash } from "./plan.mjs";
import { createRun, listRuns, readRun, transition, transitionTx, viewRun, active } from "./store.mjs";

export const workflowTool = {
  name: "workflow",
  _meta: { ui: { visibility: ["model", "app"] } },
  description:
    "Use decide for free local routing and auto for authorized requests. Simple tasks return local, prior work returns matches, complex goals run a team. Use progress with after and update with note for pending research. Read-only transient failures retry once, fallback only to approved runners. Windows alerts work without Monitor. preview shows assignments without launching. start accepts the same fields plus request_key or a legacy plan. Default read-only. Use write=true only for authorized implementation with a registered check and manual delivery. wait and status return the report. Use inbox for unread completions and ack after presenting them. For feature workflows use discover, acceptance, compare, hold/release, rework with note and optional scope or keep, deliver and rollback. Rework requires confirm. For delivery or rollback first preview, then use confirm plus review_id only after explicit approval. pause/resume/cancel/recover use run_id. After an interrupted apply or rollback, recover checks the target and reconciles metadata only.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    required: ["action"],
    properties: {
      action: {
        type: "string",
        enum: [
          "discover",
          "acceptance",
          "compare",
          "hold",
          "release",
          "rework",
          "deliver",
          "rollback",
          "decide",
          "auto",
          "progress",
          "update",
          "preview",
          "start",
          "list",
          "status",
          "pause",
          "resume",
          "cancel",
          "recover",
          "wait",
          "inbox",
          "ack",
        ],
      },
      run_id: { type: "string" },
      confirm: { type: "boolean", description: "Only true for an explicitly confirmed action." },
      scope: {
        type: "array",
        items: { type: "string" },
        description: "Rework allowed paths relative to the project.",
      },
      keep: {
        type: "array",
        items: { type: "string" },
        description: "Rework to retain exactly this subset of previous changes.",
      },
      review_id: { type: "string" },
      approval_token: { type: "string", description: "Human-issued delivery approval if required." },
      retries: {
        type: "integer",
        minimum: 0,
        maximum: 2,
        description: "Same-runner retries per automatic read-only node.",
      },
      fallback: {
        type: "array",
        items: { type: "string" },
        description: "Authorized fallback runners in preferred order. At most one switch per node.",
      },
      preview_only: {
        type: "boolean",
        description: "For auto, return the routing decision and projected plan before dispatch.",
      },
      notify: { type: "string", enum: ["off", "all", "attention"] },
      user_requested: { type: "boolean", description: "True only when the user explicitly requested delegation. Required for manual workflow dispatch." },
      delegate: { type: "boolean", description: "Set false to force local handling in decide or auto." },
      note: { type: "string", description: "Additional instructions for unstarted read-only steps." },
      after: { type: "integer", minimum: 0 },
      goal: { type: "string", description: "Natural language task in the user's language." },
      cwd: { type: "string", description: "Absolute project directory. Also scopes inbox." },
      mode: { type: "string", enum: ["quick", "auto", "deep"] },
      briefs: {
        type: "array",
        description: "Optional 1-5 custom read-only subtasks. Bridge assigns runners and combines results.",
        items: {
          type: "object",
          required: ["role", "task"],
          additionalProperties: false,
          properties: {
            role: { type: "string", enum: ["code", "research", "review", "ui"] },
            task: { type: "string" },
          },
        },
      },
      write: { type: "boolean", description: "Explicit isolated implementation, requires project validation." },
      profile: { type: "string" },
      autoRework: { type: "boolean" },
      request_key: { type: "string", description: "Reuse this unique key when retrying the same start." },
      timeout_sec: { type: "integer", minimum: 5, maximum: 1800 },
      wait_sec: { type: "integer", minimum: 0, maximum: 110 },
      plan: {
        type: "object",
        properties: {
          kind: { type: "string", enum: ["research", "feature"] },
          cwd: { type: "string" },
          nodes: { type: "array", items: { type: "object" } },
          task: { type: "string" },
          coder: { type: "string" },
          reviewer: { type: "string" },
          profile: { type: "string" },
          autoRework: { type: "boolean" },
          timeout_sec: { type: "integer" },
        },
        required: ["kind", "cwd"],
        additionalProperties: false,
      },
    },
  },
};

async function launch(id) {
  const child = spawn(process.execPath, [fileURLToPath(new URL("./supervisor.mjs", import.meta.url)), id], {
    stdio: "ignore",
    windowsHide: true,
    detached: true,
  });
  await once(child, "spawn");
  child.unref();
}

export async function workflow({ action, run_id: id, plan, request_key, wait_sec, ...options }, runtime = {}) {
  if (action === "discover") {
    if (typeof options.cwd !== "string" || !path.isAbsolute(options.cwd)) throw Error("Absolute cwd required");
    const cwd = resolveWorkingDir(options.cwd);
    return { cwd, checks: discoverChecks(cwd), executed: false };
  }
  if (["acceptance", "compare", "hold", "release", "rework", "deliver", "rollback"].includes(action)) {
    if (!id || plan) throw Error("Use the feature run_id");
    if (options.preview_only && (options.confirm || ["hold", "release"].includes(action)))
      throw Error("Conflicting confirmation and preview");
    if (action === "acceptance") return inspectAcceptance(id);
    if (action === "compare") return compareRevision(id);
    if (action === "hold" || action === "release") return hold(id, action === "hold");
    if (action === "rework") return revise(id, { ...options, request_key }, launch);
    if (action === "deliver") return deliverCandidate(id, options);
    return rollback(id, options, runtime.operator === true);
  }
  const requested = options.user_requested;
  if (requested !== undefined && typeof requested !== "boolean") throw Error("Expected boolean user_requested");
  delete options.user_requested;
  let decision;
  if (action === "decide" || action === "auto") {
    if (id || plan) throw Error("Routing expects a goal and cwd");
    decision = decide({ ...options, user_requested: requested });
    if (action === "decide" || decision.route === "local") return { decision };
    if (decision.route === "existing") {
      if (options.preview_only) return { decision };
      const context = contextHash();
      const request = requestIdentity(request_key, { continuation: options, context });
      // A replay must never retarget another paused workflow, even after the
      // original has finished. Reserve the key in the same transaction as resume.
      const choice = runInTransaction((db) => {
        const hit = replay(db, request);
        if (hit) return { runId: hit, replayed: true };
        const match = decision.matches.length === 1 && decision.matches[0];
        if (!match || match.kind !== "research" || !["running", "paused"].includes(match.status)) return;
        const current = readRun(match.runId, db);
        if (current.status !== match.status || current.context_hash !== context) return;
        if (match.status === "paused") {
          if (!/^(?:请|帮我)?(?:继续|恢复|resume\b|continue\b)/i.test(options.goal.trim())) return;
          transitionTx(db, match.runId, "resume", context);
        }
        if (request)
          db.prepare("INSERT INTO workflow_continuations(request_hash,fingerprint,run_id) VALUES(?,?,?)").run(
            request.key,
            request.fingerprint,
            match.runId,
          );
        return { runId: match.runId, launch: match.status === "paused" || !(current.expires_ms > Date.now()) };
      });
      if (!choice) return { decision };
      if (choice.launch) await launch(choice.runId);
      const status = await workflow({ action: "status", run_id: choice.runId });
      if (choice.replayed)
        decision = {
          ...decision,
          reason: "已返回首次接续的流程，未重复启动",
          matches: [{ runId: status.runId, status: status.status, kind: status.kind }],
        };
      return { ...status, decision, continued: true, replayed: !!choice.replayed };
    }
    action = decision.route === "preview" || options.preview_only ? "preview" : "start";
    delete options.preview_only;
  }
  if (action === "inbox") return inbox(options.cwd);
  if (action === "list") return { workflows: listRuns() };
  if (action === "start" || action === "preview") {
    if (options.preview_only) action = "preview";
    if (id || (plan && Object.keys(options).some((k) => k !== "notify")))
      throw Error("Use either a goal and cwd or a plan");
    const cfg = loadBridgeConfig();
    const { dispatchMode, defaultDepth } = cfg.orchestration;
    if (action === "start" && dispatchMode === "manual" && requested !== true)
      throw Error("Manual workflow requires explicit user_requested=true");
    if (options.delegate === false) throw Error("Delegation disabled");
    const request = requestIdentity(
      request_key,
      plan ? { plan, notify: options.notify } : decision ? { ...options, automatic: true } : options,
    );
    if (action === "start" && request) {
      const existing = replay(getDb(), request);
      if (existing) return { ...(await workflow({ action: "status", run_id: existing })), replayed: true };
    }
    const compiled = plan
      ? await compilePlan(plan)
      : await automaticPlan({
          ...options,
          mode: decision?.mode ?? (options.mode === undefined && !options.briefs ? defaultDepth : options.mode),
          minimumAnalysts: decision?.analysts,
        });
    compiled.notify = preference(options.notify);
    const preview = describePlan(compiled);
    preview.notify = compiled.notify;
    if (action === "preview") return { preview, decision };
    if (cfg._meta.configRevision !== loadBridgeConfig()._meta.configRevision)
      throw Error("Workflow configuration changed during planning. Preview again.");
    const proposed = "wf-" + randomUUID();
    id = createRun(compiled, contextHash(), request, proposed);
    if (id !== proposed) return { ...(await workflow({ action: "status", run_id: id })), replayed: true };
    await launch(id);
    return { ...viewRun(id), preview, decision };
  } else {
    if (!id || typeof id !== "string" || plan) throw Error("Expected run_id without plan");
    if (action === "ack") return acknowledge(id);
    if (action === "progress") {
      const r = readRun(id);
      const after = options.after ?? 0;
      if (!Number.isSafeInteger(after) || after < 0) throw Error("Invalid cursor");
      return { runId: id, status: r.status, ...progressSnapshot(id, getDb(), after) };
    }
    if (action === "update") {
      const note = requestText(options.note, 1200);
      return runInTransaction((db) => {
        const row = readRun(id, db);
        const current = JSON.parse(row.plan_json);
        if (
          row.context_hash !== contextHash() ||
          !["running", "paused"].includes(row.status) ||
          current.kind !== "research"
        )
          throw Error("Updates require the original caller and active read-only tasks");
        const pending = db
          .prepare("SELECT node_id FROM workflow_nodes WHERE run_id=? AND status='pending' ORDER BY rowid")
          .all(id)
          .map((n) => n.node_id);
        if (!pending.length) throw Error("No pending tasks. Running and completed jobs cannot be changed.");
        current.notes ??= [];
        if (current.notes.includes(note)) return { runId: id, pending, replayed: true };
        if (current.notes.length >= 5) throw Error("Up to five additional instructions allowed");
        current.notes.push(note);
        db.prepare("UPDATE workflow_runs SET plan_json=?,updated_ms=? WHERE run_id=?").run(
          JSON.stringify(current),
          Date.now(),
          id,
        );
        milestone(db, id, "updated", { detail: pending.join(", ") });
        return { runId: id, pending };
      });
    }
    const wait = action === "wait" ? await waitForWorkflow(id, wait_sec, runtime) : null;
    const r = readRun(id);
    if (action === "status" || action === "wait") {
      const result = { ...viewRun(id), ...wait, report: readReport(id) };
      if (JSON.parse(r.plan_json).acceptance) result.acceptance = assessment(id);
      if (active.includes(r.status) && !result.schedulerAlive) {
        result.reason = "调度器尚未就绪。若进程已退出，请运行 workflow recover " + id;
      }
      if (["applying", "rolling_back"].includes(result.currentStatus)) {
        result.reason = "交付操作未确认。待进程退出、锁过期后运行 workflow recover " + id;
      }
      if (result.report && wait) {
        Object.assign(result, { conditionMet: true, waitExpired: false });
        delete result.attention;
      }
      if (
        result.status === "awaiting_delivery" &&
        !["applied", "rolled_back", "revised", "applying", "rolling_back"].includes(result.acceptance?.state)
      ) {
        // Historical evidence stays immutable. Recheck the current candidate
        // before presenting it as ready to the operator.
        const review = result.nodes.findLast((n) => n.evidence?.writer)?.evidence;
        try {
          if (contextHash() !== r.context_hash) throw Error("Caller or policy changed");
          const frozen = JSON.parse(r.plan_json);
          verificationProfile(frozen);
          await snapshot(frozen, review.writer, review.fingerprint);
          result.snapshotCurrent = true;
        } catch {
          result.snapshotCurrent = false;
          result.reason = "Delivery snapshot is stale or unavailable. Repeat review and verification.";
          if (result.acceptance) result.acceptance.gate = "blocked";
          if (result.report) {
            result.report.headline = "交付快照已变化或不可用，请重新评审和验证";
            result.report.nextAction = "repeat_review_and_verification";
          }
        }
      }
      return result;
    }
    if (action !== "cancel" && r.context_hash !== contextHash())
      throw Error("Use the original caller and policy for workflow control");
    if (action === "recover") {
      if (JSON.parse(r.plan_json).acceptance && ["applying", "rolling_back"].includes(viewRun(id).currentStatus))
        return reconcileDelivery(id);
      if (!active.includes(r.status)) throw Error("Workflow is not active");
      if (r.expires_ms > Date.now()) return viewRun(id);
    } else transition(id, action, contextHash());
    if (action !== "pause") {
      if (action === "recover")
        getDb()
          .prepare("UPDATE workflow_runs SET updated_ms=?,expires_ms=0 WHERE run_id=? AND expires_ms<=?")
          .run(Date.now(), id, Date.now());
      await launch(id);
    }
  }
  return viewRun(id);
}

export async function workflowCli(flags) {
  const [cmd, action, arg] = flags._;
  const approvalToken = process.env.AGENT_BRIDGE_APPROVAL_TOKEN;
  delete process.env.AGENT_BRIDGE_APPROVAL_TOKEN;
  if (flags._.length > 3 || flags.unknownFlags.length) throw Error("Unexpected workflow arguments");
  if (cmd === "scheduler" && action === "watch" && !arg) {
    // Optional user-supervised process, safe to run alongside MCP callers.
    for (;;) {
      await workflowCli({ _: ["scheduler", "recover"], unknownFlags: [] });
      await sleep(10000);
    }
  }
  if (cmd === "scheduler") {
    if (action !== "recover" || arg) throw Error("Expected scheduler recover or watch");
    const recovered = [];
    const stale = getDb()
      .prepare(
        "SELECT run_id FROM workflow_runs WHERE status IN ('running','stopping','cancelling') AND expires_ms<=? AND context_hash=?",
      )
      .all(Date.now(), contextHash());
    for (const row of stale) {
      await workflow({ action: "recover", run_id: row.run_id });
      recovered.push(row.run_id);
    }
    await flushNotifications();
    return { recovered };
  }
  const common = ["_", "unknownFlags", "config", "json"];
  const special = {
    discover: ["cwd"],
    acceptance: [],
    compare: [],
    hold: [],
    release: [],
    rework: ["note", "scope", "files", "requestKey", "confirm"],
    deliver: ["reviewId", "confirm", "dryRun"],
    rollback: ["reviewId", "confirm", "dryRun"],
  };
  if (Object.hasOwn(special, action)) {
    for (const k of Object.keys(flags))
      if (!common.includes(k) && !special[action].includes(k)) throw Error("Invalid workflow option " + k);
    if (flags.dryRun && flags.confirm) throw Error("Conflicting dry run and confirmation");
    return workflow(
      {
        action,
        run_id: arg,
        cwd: action === "discover" ? path.resolve(flags.cwd || process.cwd()) : undefined,
        note: flags.note,
        scope: flags.scope?.split(","),
        keep: flags.files?.split(","),
        request_key: flags.requestKey,
        confirm: flags.confirm,
        review_id: flags.reviewId,
        approval_token: action === "deliver" && flags.confirm ? approvalToken : undefined,
      },
      { operator: true },
    );
  }
  const allowed = ["preview", "run", "auto", "decide"].includes(action)
    ? [
        "cwd",
        "mode",
        "profile",
        "write",
        "autoRework",
        "requestKey",
        "timeout",
        "async",
        "dryRun",
        "fallback",
        "notify",
        "retries",
        "local",
        "userRequested",
      ]
    : action === "progress"
      ? ["after"]
      : action === "update"
        ? ["note"]
        : action === "start"
          ? ["requestKey", "dryRun", "userRequested"]
          : action === "wait"
            ? ["waitSec"]
            : action === "inbox"
              ? ["cwd"]
              : [];
  for (const k of Object.keys(flags))
    if (!common.includes(k) && !allowed.includes(k)) throw Error("Unsupported workflow option: " + k);
  if (["run", "preview", "auto", "decide"].includes(action)) {
    const preview = action === "preview" || flags.dryRun;
    const args = {
      action: action === "decide" ? "decide" : action === "auto" ? "auto" : preview ? "preview" : "start",
      preview_only: action === "auto" ? preview : undefined,
      fallback: flags.fallback?.split(","),
      retries: flags.retries,
      notify: flags.notify,
      user_requested: flags.userRequested,
      delegate: flags.local ? false : undefined,
      goal: arg,
      cwd: path.resolve(flags.cwd || process.cwd()),
      mode: flags.mode,
      write: flags.write,
      profile: flags.profile,
      autoRework: flags.autoRework,
      timeout_sec: flags.timeout,
      request_key: flags.requestKey,
    };
    const result = await workflow(args);
    if (!result.runId || preview || flags.async) return result;
    if (!flags.json) console.error("Workflow " + result.runId);
    let end,
      last = 0;
    const onProgress = flags.json
      ? null
      : ({ progress, message }) => {
          if (progress > last) {
            last = progress;
            console.error(message);
          }
        };
    do {
      end = await workflow({ action: "wait", run_id: result.runId, wait_sec: 30 }, { onProgress });
    } while (end.waitExpired && end.schedulerAlive);
    return end;
  }
  if (action === "inbox") return inbox(flags.cwd);
  if (action === "start")
    return workflow({
      action: flags.dryRun ? "preview" : "start",
      user_requested: flags.userRequested,
      plan: JSON.parse(fs.readFileSync(arg, "utf8").replace(/^\uFEFF/, "")),
      request_key: flags.requestKey,
    });
  return workflow({ action, run_id: arg, wait_sec: flags.waitSec, note: flags.note, after: flags.after });
}
