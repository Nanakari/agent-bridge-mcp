import { validateChecks, runChecks } from "./checks.mjs";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { createHash } from "node:crypto";
import { getDataDir, normalizeWorkspaceKey } from "../paths.mjs";
import { runGitAsync, runSubprocess, isPathWithinRoot } from "../../core/execution.mjs";
import { getDb } from "../db.mjs";
import { captureWorktreeReviewFingerprint, getActiveJobsUsingWorktree } from "../worktrees.mjs";

const digest = (value) => createHash("sha256").update(value).digest("hex");

async function git(cwd, args) {
  const r = await runGitAsync(args, cwd);
  if (r.exitCode !== 0 || r.timedOut || r.stdoutOverflow) throw Error("Git preflight failed: " + args[0]);
  return r.stdout;
}

export async function cleanBase(cwd) {
  const root = (await git(cwd, ["rev-parse", "--show-toplevel"])).trim();
  if (
    normalizeWorkspaceKey(root) !== normalizeWorkspaceKey(cwd) ||
    (await git(cwd, ["status", "--porcelain", "-uall"])).trim()
  )
    throw Error("A clean Git repository root is required");
  return (await git(cwd, ["rev-parse", "HEAD"])).trim();
}

export function verificationProfile(plan) {
  const dir = getDataDir();
  if (typeof plan.profile !== "string" || !/^[a-zA-Z0-9_-]{1,48}$/.test(plan.profile))
    throw Error("Named verification profile required");
  const catalog = fs.realpathSync.native(path.join(dir, "workflow-checks.json"));
  const profiles = JSON.parse(fs.readFileSync(catalog, "utf8"));
  const entry = Object.hasOwn(profiles, plan.profile) && profiles[plan.profile];
  if (
    !entry ||
    !path.isAbsolute(entry.repo) ||
    (!entry.checks && !path.isAbsolute(entry.script)) ||
    normalizeWorkspaceKey(fs.realpathSync.native(entry.repo)) !== normalizeWorkspaceKey(plan.cwd)
  )
    throw Error("Verification profile does not authorize this repository");
  if (entry.checks) {
    if (entry.script || path.dirname(catalog) !== dir || isPathWithinRoot(dir, plan.cwd))
      throw Error("Invalid external check catalog");
    const checks = validateChecks(entry, plan.cwd);
    const hash = digest(JSON.stringify(entry));
    if (plan.checkHash && hash !== plan.checkHash) throw Error("Verification profile changed");
    return { checks, hash, trustedProcess: entry.trustedProcess === true };
  }
  const script = fs.realpathSync.native(entry.script);
  if (
    path.dirname(script) !== dir ||
    path.dirname(catalog) !== dir ||
    isPathWithinRoot(dir, plan.cwd) ||
    !script.endsWith(".mjs")
  )
    throw Error("Keep trusted .mjs checks in Agent Bridge data outside the repository");
  const hash = digest(JSON.stringify([entry, script, digest(fs.readFileSync(script))]));
  if (plan.checkHash && hash !== plan.checkHash) throw Error("Verification profile changed");
  return { script, hash, trustedProcess: entry.trustedProcess === true };
}

export async function snapshot(plan, jobId, expected) {
  const row = getDb().prepare("SELECT * FROM worktrees WHERE current_job_id=?").get(jobId);
  if (
    !row ||
    row.base_commit !== plan.base ||
    row.operation ||
    ["active", "applied", "cleaned", "cleanup_required"].includes(row.status) ||
    getActiveJobsUsingWorktree(getDb(), row).length
  )
    throw Error("Missing, replaced or busy worktree");
  const snap = await captureWorktreeReviewFingerprint({ job_id: jobId });
  if (
    snap.targetDirty !== false ||
    snap.targetHead !== plan.base ||
    normalizeWorkspaceKey(snap.targetRepoRoot) !== normalizeWorkspaceKey(plan.cwd) ||
    !snap.snapshotComplete ||
    snap.unsafeUntracked.length ||
    snap.divergedFiles.length ||
    (expected && expected !== snap.snapshotFingerprint)
  )
    throw Error("Incomplete or changed delivery snapshot");
  return { cwd: snap.path, fingerprint: snap.snapshotFingerprint };
}

// The read-only CLI need not be granted shell access to enumerate a change.
export async function reviewManifest(plan, snap) {
  const tracked = await git(snap.cwd, ["diff", "-z", "--name-status", "--no-renames", plan.base, "--"]);
  const tokens = tracked.split("\0").slice(0, -1);
  if (tokens.length % 2) throw Error("Incomplete Git file list");
  const changes = [];
  for (let i = 0; i < tokens.length; i += 2) {
    changes.push({ status: tokens[i], path: tokens[i + 1] });
  }
  const others = await git(snap.cwd, ["ls-files", "-z", "--others", "--exclude-standard"]);
  for (const name of others.split("\0").filter(Boolean)) changes.push({ status: "?", path: name });
  const manifest = JSON.stringify(changes);
  if (!changes.length || manifest.length > 12000 || manifest.includes("\uFFFD"))
    throw Error("Empty or unsupported change manifest");
  return manifest;
}

export function parseVerdict(text, cwd, paths) {
  let report;
  try {
    report = JSON.parse(text);
  } catch {
    throw Error("Reviewer did not return JSON");
  }
  if (
    !["pass", "changes"].includes(report?.verdict) ||
    !Array.isArray(report.findings) ||
    report.findings.length > 16 ||
    !Array.isArray(report.unverified) ||
    report.unverified.length
  )
    throw Error(
      report?.unverified?.length
        ? "Incomplete review. Inspect unverified items in the reviewer Job"
        : "Invalid review",
    );
  if (
    !paths?.length ||
    !Array.isArray(report.reviewedPaths) ||
    paths.length !== report.reviewedPaths.length ||
    paths.some((name) => !report.reviewedPaths.includes(name))
  ) {
    throw Error("Review did not cover the complete change manifest");
  }
  const findings = report.findings.map((f) => {
    if (
      !["P0", "P1", "P2"].includes(f?.severity) ||
      typeof f.path !== "string" ||
      !f.path ||
      f.path.length > 256 ||
      path.isAbsolute(f.path) ||
      f.path.split(/[\\/]/).includes("..") ||
      typeof f.evidence !== "string" ||
      !f.evidence.trim() ||
      f.evidence.length > 600 ||
      !Number.isSafeInteger(f.line) ||
      f.line < 1
    )
      throw Error("Invalid finding");
    const file = fs.realpathSync.native(path.join(cwd, f.path));
    if (
      !isPathWithinRoot(file, cwd) ||
      !fs.statSync(file).isFile() ||
      fs.statSync(file).size > 4_000_000 ||
      fs.readFileSync(file, "utf8").split("\n").length < f.line
    )
      throw Error("Invalid review location");
    return { severity: f.severity, path: f.path, line: f.line, evidence: f.evidence };
  });
  if ((report.verdict === "changes") !== findings.some((f) => f.severity !== "P2"))
    throw Error("Review verdict contradicts severity");
  return { verdict: report.verdict, findings, reviewedPaths: paths };
}

// A clean, disposable copy excludes .git, ignored secrets and installed dependencies.
// This is intentionally restricted to trusted repositories, not a system sandbox.
async function copyCandidate(cwd, dest) {
  const names = await git(cwd, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"]);
  let bytes = 0;
  for (const name of new Set(names.split("\0").filter(Boolean))) {
    const src = path.join(cwd, name);
    const out = path.join(dest, name);
    if (!isPathWithinRoot(src, cwd) || !isPathWithinRoot(out, dest) || name.includes("\uFFFD"))
      throw Error("Invalid candidate path");
    const stat = fs.lstatSync(src, { throwIfNoEntry: false });
    if (!stat) continue; // deleted tracked file
    if (
      !stat.isFile() ||
      normalizeWorkspaceKey(fs.realpathSync.native(src)) !== normalizeWorkspaceKey(src) ||
      (bytes += stat.size) > 256 * 1024 * 1024
    )
      throw Error("Unsupported candidate entry or size");
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.copyFileSync(src, out, fs.constants.COPYFILE_EXCL);
  }
}

export async function verify(plan, snap, signal, admit) {
  const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "bridge-check-")));
  try {
    await copyCandidate(snap.cwd, tmp);
    const { script, hash, trustedProcess, checks } = verificationProfile(plan);
    // The local operator alone can opt into spawning project test commands.
    const args = trustedProcess
      ? [script]
      : ["--permission", "--allow-fs-read=" + tmp, "--allow-fs-read=" + script, script];
    const env = { CI: "1" };
    for (const k of ["SystemRoot", "PATH", "TEMP", "TMP", "TMPDIR", "LANG"])
      if (process.env[k]) env[k] = process.env[k];
    const deadlineMs = admit();
    if (checks) {
      const outcome = await runChecks(checks, tmp, env, signal, deadlineMs, plan.timeout);
      return { ...outcome, checkHash: hash, fingerprint: snap.fingerprint, trustedProcess };
    }
    const r = await runSubprocess({
      command: process.execPath,
      args,
      cwd: tmp,
      env,
      signal,
      deadlineMs,
      timeoutSec: Math.min(plan.timeout, 300),
      maxTimeoutSec: 300,
    });
    const marker = r.stdout.trim().split(/\r?\n/).at(-1);
    const valid = !r.cancelled && !r.timedOut && !r.stdoutOverflow && r.childExitConfirmed;
    const result =
      valid && r.exitCode === 0 && marker === "BRIDGE_CHECK_PASS"
        ? "passed"
        : valid && r.exitCode === 1 && marker === "BRIDGE_CHECK_FAIL"
          ? "failed"
          : "unknown";
    return {
      trustedProcess,
      fingerprint: snap.fingerprint,
      checkHash: hash,
      result,
      exitCode: r.exitCode,
      timedOut: r.timedOut,
      durationMs: r.durationMs,
      outputHash: digest(r.stdout),
      steps: [{ id: "registered-script", result, exitCode: r.exitCode, durationMs: r.durationMs }],
    };
  } finally {
    fs.rmSync(tmp, { force: true, recursive: true, maxRetries: 3 });
  }
}
