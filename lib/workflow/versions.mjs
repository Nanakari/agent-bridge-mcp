import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { runGitAsync, isPathWithinRoot } from "../../core/execution.mjs";
import { normalizeWorkspaceKey, getTmpDir } from "../paths.mjs";

export const digest = (value) => createHash("sha256").update(value).digest("hex");

export async function git(cwd, args, accepted = [0]) {
  const r = await runGitAsync(args, cwd);
  if (!accepted.includes(r.exitCode) || r.timedOut || r.cancelled || r.stdoutOverflow)
    throw Error("Git refused " + args[0] + " for this version");
  return r.stdout;
}

export function fileState(cwd, rel) {
  const file = path.resolve(cwd, rel);
  if (
    !rel ||
    path.isAbsolute(rel) ||
    !isPathWithinRoot(file, cwd) ||
    /[\\:\x00-\x1f\uFFFD]/.test(rel) ||
    rel.split("/").some((x) => !x || x === "." || x === ".." || x.toLowerCase() === ".git")
  )
    throw Error("Unsupported delivery path");
  const s = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!s) return null;
  if (
    !s.isFile() ||
    s.size > 64 * 1024 * 1024 ||
    normalizeWorkspaceKey(fs.realpathSync.native(file)) !== normalizeWorkspaceKey(file)
  )
    throw Error("Unsafe or oversized file in delivery");
  return digest(fs.readFileSync(file)) + ":" + String(s.mode & 0o111);
}

export function manifest(cwd, changes) {
  const entries = changes.map((c) => ({ path: c.path, hash: fileState(cwd, c.path), status: c.status }));
  if (entries.some((e) => !e.hash && e.status !== "D")) throw Error("Candidate file disappeared");
  return entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

export function compareVersions(before, after) {
  const a = new Map(before.map((x) => [x.path, x.hash]));
  const b = new Map(after.map((x) => [x.path, x.hash]));
  return [...new Set([...a.keys(), ...b.keys()])].filter((k) => a.get(k) !== b.get(k));
}

// Rebuild outstanding violations from each immutable parent manifest. A
// rejected candidate is a diff baseline, never permission to keep its edits.
// Computing from history also protects chains created before this check.
export function requiredCorrections(db, revision, files) {
  if (!revision) return [];
  const chain = [];
  const seen = new Set();
  const lookup = db.prepare("SELECT plan_json FROM workflow_runs WHERE run_id=?");
  while (revision) {
    if (seen.has(revision.parentId)) throw Error("Invalid revision lineage");
    seen.add(revision.parentId);
    chain.push({ revision, files });
    files = revision.before;
    const parent = lookup.get(revision.parentId);
    if (!parent) throw Error("Missing revision lineage");
    revision = JSON.parse(parent.plan_json).revision;
  }
  const pending = new Map();
  for (const { revision: rev, files: current } of chain.reverse()) {
    const actual = new Map(current.map((f) => [f.path, f.hash]));
    const inherited = new Set(pending.keys());
    for (const [name, expected] of pending) {
      if (actual.get(name) === expected) pending.delete(name);
    }
    if (!rev.keep && !rev.scope) continue;
    const before = rev.keep ? rev.before.filter((f) => rev.keep.includes(f.path)) : rev.before;
    const expected = new Map(before.map((f) => [f.path, f.hash]));
    for (const name of compareVersions(before, current)) {
      // Restoring a rejected path is allowed outside the new edit scope.
      if (!rev.keep && (inherited.has(name) || rev.scope.some((p) => name === p || name.startsWith(p + "/"))))
        continue;
      if (!pending.has(name)) pending.set(name, expected.get(name));
    }
  }
  return [...pending.keys()];
}

export function checkScope(db, revision, files) {
  if (!revision) return [];
  const rejected = requiredCorrections(db, revision, files);
  if (rejected.length) {
    const reason = revision.keep
      ? "Selected files differ from the requested subset"
      : "Revision changed files outside the approved scope";
    throw Error(reason + ". Restore before delivery: " + rejected.join(", ").slice(0, 300));
  }
  return compareVersions(revision.before, files);
}

// Produce one reversible patch, including isolated new files. No user index,
// refs or working files are changed by capture.
export async function exportVersion(cwd, base, entries) {
  fs.mkdirSync(getTmpDir(), { recursive: true });
  const dir = fs.mkdtempSync(path.join(getTmpDir(), "revision-"));
  const output = path.join(dir, "version.patch");
  const opts = [
    "--binary",
    "--full-index",
    "--no-renames",
    "--no-textconv",
    "--no-ext-diff",
    "--src-prefix=a/",
    "--dst-prefix=b/",
    "--output=" + output,
  ];
  let total = 0;
  const chunks = [];
  const append = () => {
    if (!fs.existsSync(output)) return;
    total += fs.statSync(output).size;
    if (total > 64 * 1024 * 1024) throw Error("Version patch exceeds 64 MiB");
    chunks.push(fs.readFileSync(output));
    fs.unlinkSync(output);
  };
  try {
    await git(cwd, ["diff", ...opts, base, "--"]);
    append();
    for (const f of entries.filter((x) => x.status === "?")) {
      await git(cwd, ["diff", "--no-index", ...opts, "--", "/dev/null", f.path], [1]);
      append();
    }
    const patch = Buffer.concat(chunks);
    if (!patch.length) throw Error("Empty delivery version");
    fs.writeFileSync(output, patch, { flag: "wx" });
    const stat = await git(cwd, ["apply", "--numstat", "-z", output]);
    const rows = stat
      .split("\0")
      .filter(Boolean)
      .map((line) => {
        const [add, del, ...p] = line.split("\t");
        return { path: p.join("\t"), added: Number(add) || 0, deleted: Number(del) || 0, binary: add === "-" };
      });
    if (rows.length !== entries.length || entries.some((f) => !rows.some((x) => x.path === f.path)))
      throw Error("Patch does not cover the reviewed file list");
    return { patch, hash: digest(patch), stats: rows };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}

export async function applyVersion(cwd, record, { reverse = false, checkOnly = true, guard } = {}) {
  if (!record.patch || digest(record.patch) !== record.patch_hash)
    throw Error("Missing or damaged version archive");
  fs.mkdirSync(getTmpDir(), { recursive: true });
  const dir = fs.mkdtempSync(path.join(getTmpDir(), "rollback-"));
  const file = path.join(dir, "version.patch");
  try {
    fs.writeFileSync(file, record.patch, { flag: "wx" });
    const args = ["apply", ...(reverse ? ["--reverse"] : []), "--whitespace=nowarn"];
    await git(cwd, [...args, "--check", file]);
    if (!checkOnly) {
      await guard();
      if (digest(fs.readFileSync(file)) !== record.patch_hash) throw Error("Archive changed");
      await git(cwd, [...args, file]);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}
