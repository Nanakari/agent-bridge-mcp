import fs from "node:fs";
const read = file => fs.readFileSync(new URL("../" + file, import.meta.url), "utf8").replaceAll("\r\n", "\n");
const rules = read("ORCHESTRATION.md").trim();
if (!rules.startsWith("# Agent Bridge ") || rules.length > 2400) throw Error("Invalid orchestration rulebook");
const body = rules.slice(rules.indexOf("\n")).trim();
const check = process.argv.includes("--check");
function project(file, next) {
  const url = new URL("../" + file, import.meta.url);
  if (fs.existsSync(url) && read(file) === next) return;
  if (check) throw Error("Stale " + file + ". Run npm run sync:rules");
  fs.writeFileSync(url, next);
}
project("core/orchestration.generated.mjs",
  "// Generated from ORCHESTRATION.md by npm run sync:rules\nexport const rules = " + JSON.stringify(body.replace(/\n+/g, " ")) + ";\n");
for (const name of ["workflow", "agent-bridge-collab"]) {
  const file = "skills/" + name + "/SKILL.md";
  const before = read(file);
  const start = "<!-- orchestration:start -->";
  const end = "<!-- orchestration:end -->";
  const block = start + "\n## 通用编排规则\n\n" + body + "\n" + end;
  const index = before.indexOf(start);
  if (index < 0 || before.indexOf(end) < index) throw Error("Missing markers in " + file);
  project(file, before.slice(0, index) + block + before.slice(before.indexOf(end) + end.length));
}
