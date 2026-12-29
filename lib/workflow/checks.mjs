import fs from "node:fs";
import path from "node:path";
import { runSubprocess, isPathWithinRoot } from "../../core/execution.mjs";

// Discovery reads manifests only. A repository cannot register commands or
// grant itself process access. Only the external operator catalog enables checks.
const safeFile = (root, rel) => {
  const file = path.join(root, rel);
  try {
    return fs.lstatSync(file).isFile() && isPathWithinRoot(fs.realpathSync.native(file), root);
  } catch {
    return false;
  }
};
export function discoverChecks(root) {
  const suggestions = [];
  const add = (id, label, process = true) => suggestions.push({ id, label, requiresTrustedProcess: process });
  const files = fs.readdirSync(root);
  if (safeFile(root, "package.json")) {
    let scripts = {};
    try {
      scripts = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).scripts || {};
    } catch {}
    for (const name of ["test", "typecheck", "build", "lint", "test:e2e"])
      if (typeof scripts[name] === "string") add("npm-" + name, "npm run " + name);
  }
  if (files.some((f) => /\.(?:test|spec)\.[cm]?js$/i.test(f)) || safeFile(root, "package.json"))
    add("node-test", "node --test");
  if (files.some((f) => /\.py$|^(?:pytest.ini|pyproject.toml|requirements.txt|setup.cfg)$/.test(f)))
    add("pytest", "python -m pytest -q");
  if (files.some((f) => /\.md$/i.test(f))) add("markdown", "根目录 Markdown 本地链接与空文件检查", false);
  if (files.some((f) => /\.(?:json|jsonl)$/i.test(f))) add("json", "根目录 JSON 与 JSONL 完整性检查", false);
  return suggestions;
}

function checkFiles(id, root) {
  const ext = id === "json" ? /\.jsonl?$/i : /\.md$/i;
  const files = fs.readdirSync(root).filter((n) => ext.test(n) && safeFile(root, n));
  if (!files.length) return { result: "unknown", count: 0 };
  try {
    for (const name of files) {
      const text = fs
        .readFileSync(path.join(root, name), "utf8")
        .replace(/^\uFEFF/, "")
        .trim();
      if (!text) throw Error();
      if (id === "json") {
        if (/\.jsonl$/i.test(name)) for (const line of text.split(/\r?\n/)) JSON.parse(line);
        else JSON.parse(text);
      } else {
        for (const m of text.matchAll(/\]\(([^)\s]+)\)/g)) {
          const rel = decodeURIComponent(m[1].split(/[?#]/)[0]);
          if (!rel || /^(?:[a-z]+:|\/)/i.test(rel)) continue;
          const file = path.resolve(root, rel);
          if (!isPathWithinRoot(file, root) || !fs.existsSync(file)) throw Error();
        }
      }
    }
    return { result: "passed", count: files.length };
  } catch {
    return { result: "failed", count: files.length };
  }
}

export function validateChecks(entry, root) {
  const checks = entry.checks;
  if (!Array.isArray(checks) || !checks.length || checks.length > 8 || new Set(checks).size !== checks.length)
    throw Error("Expected a nonempty list of distinct registered checks");
  const choices = discoverChecks(root);
  for (const key of checks) {
    const match = choices.find((x) => x.id === key);
    if (!match || (match.requiresTrustedProcess && entry.trustedProcess !== true))
      throw Error("Check not discovered or not authorized by project operator: " + key);
  }
  return checks;
}

export async function runChecks(checks, cwd, env, signal, deadlineMs, timeoutSec) {
  const steps = [];
  const start = Date.now();
  const stop = Math.min(deadlineMs ?? Infinity, start + Math.min(timeoutSec, 300) * 1000);
  for (const id of checks) {
    if (signal?.aborted || Date.now() >= stop) {
      steps.push({ id, result: "unknown", timedOut: true });
      break;
    }
    if (["markdown", "json"].includes(id)) {
      steps.push({ id, ...checkFiles(id, cwd) });
      continue;
    }
    let command = process.execPath,
      args = ["--test"];
    if (id === "pytest") {
      command = "python";
      args = ["-m", "pytest", "-q"];
    }
    if (id.startsWith("npm-")) {
      const npm = path.join(path.dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
      if (process.platform === "win32") {
        args = [npm, "run", id.slice(4)];
      } else {
        command = "npm";
        args = ["run", id.slice(4)];
      }
    }
    try {
      const r = await runSubprocess({
        command,
        args,
        cwd,
        env,
        signal,
        deadlineMs: stop,
        timeoutSec: Math.min(timeoutSec, 300),
        maxTimeoutSec: 300,
      });
      const output = r.stdout.replace(/\x1b\[[0-9;]*m/g, "");
      const count = Number(
        output.match(/(?:^|\n)[^\n]*?\bpass\s+(\d+)\b/i)?.[1] ||
          output.match(/\b(\d+) (?:passed|passing)\b/i)?.[1] ||
          0,
      );
      const test = ["node-test", "pytest", "npm-test", "npm-test:e2e"].includes(id);
      const valid = !r.cancelled && !r.timedOut && !r.stdoutOverflow && r.childExitConfirmed;
      const result =
        !valid || r.exitCode === null
          ? "unknown"
          : r.exitCode !== 0
            ? id === "pytest" && r.exitCode === 5
              ? "unknown"
              : "failed"
            : test && !count
              ? "unknown"
              : "passed";
      steps.push({ id, result, exitCode: r.exitCode, durationMs: r.durationMs, ...(test ? { count } : {}) });
    } catch {
      steps.push({ id, result: "unknown" });
    }
  }
  const result = steps.some((s) => s.result === "failed")
    ? "failed"
    : steps.length === checks.length && steps.every((s) => s.result === "passed")
      ? "passed"
      : "unknown";
  return { steps, result, durationMs: Date.now() - start };
}
