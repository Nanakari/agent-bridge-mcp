import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const distDir = path.join(__dirname, "dist");
fs.mkdirSync(distDir, { recursive: true });

const built = await esbuild.build({
  entryPoints: [path.join(__dirname, "src", "main.tsx")],
  bundle: true,
  minify: true,
  format: "iife",
  target: ["es2022"],
  jsx: "automatic",
  jsxImportSource: "preact",
  write: false,
});

const jsBundle = built.outputFiles[0].text.replace(/<\/script>/gi, "<\\/script>");
const css = fs.readFileSync(path.join(__dirname, "monitor.css"), "utf8");

const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Agent Bridge Monitor</title>
<style>${css}</style>
</head>
<body>
<div id="root"></div>
<script>${jsBundle}</script>
</body>
</html>
`;

const outFile = path.join(distDir, "monitor.html");
fs.writeFileSync(outFile, html, "utf8");
const bytes = Buffer.byteLength(html, "utf8");
const kb = (bytes / 1024).toFixed(1);
console.log(`Built ${outFile} (${kb} KiB)`);
if (bytes > 850 * 1024) {
  throw new Error(`Bundle budget exceeded: ${kb} KiB > 850 KiB (Phase 3 limit).`);
}
