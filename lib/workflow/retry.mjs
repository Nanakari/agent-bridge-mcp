import { getBudgetPolicy } from "../../core/execution.mjs";
import { milestone } from "./progress.mjs";
import { updateNode } from "./store.mjs";

export function retryChoice(plan, def, job, previous) {
  if (
    plan.kind !== "research" ||
    !def.assignment ||
    plan.retries === undefined ||
    !["failed", "timed_out", "interrupted"].includes(job.status) ||
    job.meta?.childExitConfirmed === false ||
    job.meta?.budgetExpired ||
    job.meta?.deniedActions?.length ||
    job.meta?.cancelled ||
    /(?:\b40[13]\b|permission|unauthori[sz]ed|forbidden|sandbox|budget|quota|authentication|api.key|access denied)/i.test(
      job.error || "",
    )
  )
    return null;
  const category = job.diagnostic?.category;
  const transient = ["model_network_timeout", "rate_limited", "timeout", "worker_interrupted"].includes(category);
  if (!transient && category !== "cli_not_found") return null;
  if (previous.some((e) => e.kind === "fallback")) return null;
  if (transient && previous.length < plan.retries) {
    const base = category === "rate_limited" ? 10000 : 1500;
    return { kind: "retry", delay: base * 2 ** previous.length, category, route: def.assignment };
  }
  return def.backup ? { kind: "fallback", delay: 0, category, route: def.backup } : null;
}

// Replace the failed binding only in the same transaction as its audit event.
// A crash during backoff cannot lose the previous attempt or reset the limit.
export function scheduleRetry(db, owner, node, def, job) {
  const previous = db
    .prepare("SELECT kind FROM workflow_events WHERE run_id=? AND node_id=? AND kind IN ('retry','fallback')")
    .all(owner.id, node.id);
  const choice = retryChoice(owner.plan, def, job, previous);
  if (!choice) return false;
  // Leave the last available slots for the other analyses and synthesis.
  const used = db.prepare("SELECT count(*) AS n FROM jobs WHERE group_id=?").get(owner.id).n;
  const pending = db
    .prepare("SELECT count(*) AS n FROM workflow_nodes WHERE run_id=? AND status='pending'")
    .get(owner.id).n;
  if (used + pending >= getBudgetPolicy().maxGroupJobs) return false;
  const { kind, delay, category, route } = choice;
  updateNode(
    db,
    owner,
    node,
    "pending",
    { retryAt: Date.now() + delay, nextTarget: route.target, prior: job.jobId },
    null,
  );
  milestone(db, owner.id, kind, {
    node: node.id,
    job: job.jobId,
    target: job.target,
    detail: category + " → " + route.target + " · " + delay / 1000 + "s",
  });
  return true;
}
