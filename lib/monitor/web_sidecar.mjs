/**
 * Hardened Standalone Local Web Monitor Sidecar Server — Observe-Only Edition (v1.15 Step 3: V15-12).
 *
 * Security Invariants (Hardened per P0-01..P0-04, P1-01, P1-02, P2-07, P2-08):
 * - Strictly binds `127.0.0.1` only (default ephemeral port `0`).
 * - Strict `Host` header check (`127.0.0.1:<port>` | `localhost:<port>`) + exact Host==Origin pairing.
 * - Per-instance unique Cookie name (`ab_monitor_sid_<instId>`) preventing cross-port cookie overwrites on same host.
 * - One-time 256-bit bootstrap token redeemed via `GET /?token=...` into `HttpOnly; SameSite=Strict` cookie + `302 /`.
 * - Every `POST /api/rpc` enforces session cookie, exact Host-paired `Origin`, `Sec-Fetch-Site: same-origin` (if present),
 *   `X-Agent-Bridge-Client: monitor-web`, strict media-type `application/json`, and graceful 64 KiB body cap (`413`).
 * - Exact SHA-256 CSP `script-src 'sha256-...'` (zero `script-src 'unsafe-inline'`), `frame-ancestors 'none'`, `no-store`.
 * - Strictly Observe-Only allowlist: ALL mutating operations AND `dispatchPreview` return `403 OBSERVE_ONLY_MODE`;
 *   `jobDetail` runs with `observeOnly: true` (ZERO reconcile, ZERO kill, ZERO JSONL/SQLite writes!);
 *   `worktreeInspect` forces `observe_only: true` AND single-resolution `requiredProjectKey`.
 * - When `--project <path>` is pinned, server-side strict project isolation applies across ALL endpoints
 *   (`overview`, `resources`, `groups`, `jobDetail`, `boardList`, `boardRead`, `graphTimeline`, `worktreeList`, `worktreeInspect`).
 */

import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import crypto from "node:crypto";
import { PROJECT_ROOT } from "../paths.mjs";
import { getJobsSummary } from "../jobs.mjs";
import { runWithReadOnlyDb } from "../db.mjs";
import { buildOverviewSnapshot, listMonitorGroups, getMonitorJobDetail } from "./queries.mjs";
import { buildDetailedResourceSnapshot } from "./resources.mjs";
import { listMonitorBoardItems, readMonitorBoardItem } from "./board_queries.mjs";
import { buildGraphTimeline } from "./replay.mjs";
import { listMonitorWorktrees, inspectMonitorWorktree } from "./delivery.mjs";
import { buildMonitorModelsSnapshot } from "./intervene.mjs";
import { resolveWatchProjectKey } from "./cli_watch.mjs";

const MAX_RPC_BODY_BYTES = 64 * 1024;
const HARD_DROP_BODY_BYTES = 256 * 1024;
const CLIENT_HEADER = "x-agent-bridge-client";
const CLIENT_HEADER_VALUE = "monitor-web";
const RPC_TOKEN_HEADER = "x-agent-bridge-token";
const MAX_ACTIVE_SESSIONS = 16;
const MAX_PENDING_AUTH_TOKENS = 16;
const DEFAULT_AUTH_TOKEN_TTL_MS = 5 * 60_000;

export function hashAuthToken(token) {
  return crypto.createHash("sha256").update(String(token || ""), "utf8").digest("hex");
}

function readAuthTokenStore(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return [];
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, "utf8"));
    if (!Array.isArray(raw?.tokens)) return [];
    const now = Date.now();
    return raw.tokens.filter(
      (entry) =>
        entry &&
        typeof entry === "object" &&
        typeof entry.tokenHash === "string" &&
        /^[0-9a-f]{64}$/i.test(entry.tokenHash) &&
        typeof entry.instanceId === "string" &&
        entry.instanceId.length > 0 &&
        Number.isFinite(entry.expiresAt) &&
        entry.expiresAt > now
    );
  } catch {
    return [];
  }
}

function writeAuthTokenStore(filePath, tokens) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  const payload = JSON.stringify({ version: 1, tokens: tokens.slice(-MAX_PENDING_AUTH_TOKENS) }, null, 2) + "\n";
  fs.writeFileSync(tmpPath, payload, { encoding: "utf8", mode: 0o600 });
  try {
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {}
    throw err;
  }
}

export function issueAuthTokenToFile({
  authTokensFilePath,
  instanceId,
  ttlMs = DEFAULT_AUTH_TOKEN_TTL_MS,
} = {}) {
  if (!authTokensFilePath || !instanceId) {
    throw new Error("authTokensFilePath and instanceId are required to issue a short-lived auth token.");
  }
  const safeTtl = Math.max(10_000, Math.min(30 * 60_000, Number(ttlMs) || DEFAULT_AUTH_TOKEN_TTL_MS));
  const token = crypto.randomBytes(32).toString("hex");
  const tokenHash = hashAuthToken(token);
  const expiresAt = Date.now() + safeTtl;
  const existing = readAuthTokenStore(authTokensFilePath).filter((e) => e.instanceId === instanceId);
  existing.push({ tokenHash, instanceId, expiresAt });
  writeAuthTokenStore(authTokensFilePath, existing);
  return { token, tokenHash, expiresAt };
}

function sanitizeNextHash(rawNext) {
  if (typeof rawNext !== "string") return "";
  const trimmed = rawNext.trim();
  if (!/^#[A-Za-z0-9_=&%.-]{1,256}$/.test(trimmed)) return "";
  return trimmed;
}

function buildUnauthorizedHtml({
  reason = "本机浏览器尚未完成授权，或后台 Web Monitor 已重启。",
  authCommand = "agent-bridge ui --auth --no-open",
  isShared = false,
} = {}) {
  const esc = (s) =>
    String(s || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  const inlineScript = `(function(){var f=document.getElementById('ab-auth-form');var n=document.getElementById('ab-next');var t=document.getElementById('ab-token');if(n&&location.hash){n.value=location.hash;}if(f&&t){f.addEventListener('submit',function(){var v=(t.value||'').trim();if(v.indexOf('token=')!==-1){try{var u=new URL(v);var q=u.searchParams.get('token');if(q)t.value=q.trim();}catch(_){var m=v.match(/[?&]token=([0-9a-f]+)/i);if(m)t.value=m[1];}}else{t.value=v;}if(n&&location.hash&&!n.value){n.value=location.hash;}});}})();`;
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Agent Bridge Web Monitor · 需要本机授权</title>
<style>
  :root { color-scheme: light dark; }
  body {
    margin: 0; padding: 32px 20px; font-family: system-ui, -apple-system, "Segoe UI", sans-serif;
    background: #0f1117; color: #e6edf3; display: flex; justify-content: center;
  }
  @media (prefers-color-scheme: light) {
    body { background: #f6f8fa; color: #1f2328; }
    .card { background: #ffffff; border-color: #d0d7de; }
    pre, input { background: #f6f8fa; border-color: #d0d7de; color: #1f2328; }
    .muted { color: #57606a; }
  }
  .card {
    max-width: 580px; width: 100%; background: #161b22; border: 1px solid #30363d;
    border-radius: 12px; padding: 24px 26px; box-sizing: border-box;
  }
  h1 { margin: 0 0 10px; font-size: 18px; }
  p { margin: 8px 0; line-height: 1.6; font-size: 14px; }
  pre {
    margin: 12px 0; padding: 12px 14px; border-radius: 8px; overflow-x: auto;
    background: #0d1117; border: 1px solid #30363d; font-size: 13px; user-select: all;
  }
  form { display: flex; gap: 8px; margin: 14px 0 8px; }
  input[type="text"] {
    flex: 1; padding: 9px 12px; border-radius: 8px; border: 1px solid #30363d;
    background: #0d1117; color: #e6edf3; font-size: 13px; font-family: ui-monospace, monospace;
  }
  button {
    padding: 9px 16px; border-radius: 8px; border: none; cursor: pointer;
    background: #2f81f7; color: #ffffff; font-weight: 600; font-size: 13px; white-space: nowrap;
  }
  button:hover { background: #1f6feb; }
  .muted { color: #8b949e; font-size: 13px; }
  ul { margin: 10px 0 0; padding-left: 18px; line-height: 1.7; font-size: 13px; }
</style>
</head>
<body>
  <main class="card">
    <h1>Agent Bridge Web Monitor · 需要授权当前浏览器</h1>
    <p>${esc(reason)}</p>
    <p>请在运行 Agent Bridge 的本机终端获取一次性授权码（不同浏览器/内置浏览器各自独立保存 Cookie，只需在当前浏览器授权一次）：</p>
    <pre><code>${esc(authCommand)}</code></pre>
    <form id="ab-auth-form" method="GET" action="/">
      <input id="ab-next" type="hidden" name="next" value="" />
      <input id="ab-token" type="text" name="token" required autocomplete="off" spellcheck="false" placeholder="粘贴终端输出的一次性授权码（或完整授权链接）" />
      <button type="submit">授权并打开</button>
    </form>
    <ul class="muted">
      <li>${
        isShared
          ? "提交后将自动为当前浏览器（含 IDE 内置浏览器）写入只读会话 Cookie，并直接跳转到刚才点击的任务。"
          : "也可以直接打开终端打印的一次性启动链接完成授权。"
      }</li>
      <li>写操作（取消、续聊、干预、合入审批）请继续使用 MCP App（<code>bridge_monitor</code>）或本地 CLI。</li>
      <li>如在远程工作区无法访问 <code>127.0.0.1</code>，请直接使用 <code>job_result(job_id)</code> 或 <code>job_events(job_id)</code> 查看输出。</li>
    </ul>
  </main>
  <script>${inlineScript}</script>
</body>
</html>`;
}

export const OBSERVE_ONLY_ALLOWED_OPS = Object.freeze(
  new Set([
    "overview",
    "resources",
    "models",
    "groups",
    "jobDetail",
    "boardList",
    "boardRead",
    "graphTimeline",
    "worktreeList",
    "worktreeInspect",
  ])
);

export const MUTATING_OPS_DENIED = Object.freeze(
  new Set([
    "dispatchPreview",
    "cancelJob",
    "resumeJob",
    "boardPost",
    "boardUpdate",
    "worktreeApply",
    "worktreeIntegrate",
    "worktreeReturn",
    "worktreeCleanup",
    "presetManage",
    "quickDispatch",
    "jobIntervene",
  ])
);

function buildSecurityHeaders(scriptSha256List = [], { allowSelfForm = false } = {}) {
  const scriptSrc =
    scriptSha256List.length > 0
      ? scriptSha256List.map((h) => `'sha256-${h}'`).join(" ")
      : "'none'";
  const formAction = allowSelfForm ? "'self'" : "'none'";
  return Object.freeze({
    "Cache-Control": "no-store, max-age=0",
    Pragma: "no-cache",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
    "Content-Security-Policy": `default-src 'none'; script-src ${scriptSrc}; style-src 'unsafe-inline'; img-src data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action ${formAction}`,
  });
}

function computeInlineScriptHashes(html) {
  const hashes = [];
  const re = /<script\b[^>]*>([\s\S]*?)<\/script>/gi;
  let m;
  while ((m = re.exec(html)) !== null) {
    const hash = crypto.createHash("sha256").update(m[1], "utf8").digest("base64");
    hashes.push(hash);
  }
  return hashes;
}

function timingSafeEqualStr(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const ba = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ba.length !== bb.length || ba.length === 0) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function parseCookies(cookieHeader) {
  const out = {};
  if (typeof cookieHeader !== "string" || !cookieHeader) return out;
  for (const part of cookieHeader.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = v;
  }
  return out;
}

function isStrictJsonMediaType(headerVal) {
  const raw = String(headerVal || "").trim();
  if (!raw) return false;
  const essence = raw.split(";")[0].trim().toLowerCase();
  return essence === "application/json";
}

function readBoundedJsonBody(req, maxBytes = MAX_RPC_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let oversized = false;
    let settled = false;

    const finishErr = (statusCode, code, message) => {
      if (settled) return;
      settled = true;
      reject(Object.assign(new Error(message), { statusCode, errorCode: code }));
    };

    req.on("data", (chunk) => {
      if (settled) return;
      total += chunk.byteLength;
      if (total > maxBytes) {
        oversized = true;
        chunks.length = 0;
        // Stop buffering and fail fast with 413 so response handler can flush HTTP 413 with Connection: close
        // before tearing down a flooding connection.
        if (total > HARD_DROP_BODY_BYTES) {
          req.pause();
          finishErr(413, "PAYLOAD_TOO_LARGE", `Request body exceeded ${maxBytes} bytes.`);
        }
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (settled) return;
      if (oversized) {
        finishErr(413, "PAYLOAD_TOO_LARGE", `Request body exceeded ${maxBytes} bytes.`);
        return;
      }
      settled = true;
      try {
        const raw = Buffer.concat(chunks, total).toString("utf8");
        const parsed = JSON.parse(raw || "{}");
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          reject(Object.assign(new Error("Request body must be a JSON object."), { statusCode: 400, errorCode: "INVALID_JSON" }));
          return;
        }
        resolve(parsed);
      } catch {
        reject(Object.assign(new Error("Invalid JSON body."), { statusCode: 400, errorCode: "INVALID_JSON" }));
      }
    });
    req.on("error", () => {
      finishErr(400, "READ_ERROR", "Failed to read request body.");
    });
  });
}

export function injectWebObserveMeta(html, { pinnedProjectKey = null, rpcToken = null } = {}) {
  const metaTag = `<meta name="agent-bridge-mode" content="web-observe" />${
    pinnedProjectKey ? `<meta name="agent-bridge-pinned-project" content="1" />` : ""
  }${rpcToken ? `<meta name="agent-bridge-rpc-token" content="${rpcToken}" />` : ""}`;
  if (html.includes("</head>")) {
    return html.replace("</head>", `${metaTag}\n</head>`);
  }
  return `${metaTag}\n${html}`;
}

/**
 * Start the local loopback observe-only Web Monitor sidecar server.
 */
export async function startWebMonitorSidecar({
  port = 0,
  project = null,
  registry = null,
  serverInfo = null,
  monitorHtmlPath = path.join(PROJECT_ROOT, "ui", "dist", "monitor.html"),
  fallbackToEphemeral = false,
  authTokensFilePath = null,
  mode = "standalone",
  dataDirHash = null,
  onActivity = null,
} = {}) {
  const portNum = Number(port);
  if (!Number.isInteger(portNum) || portNum < 0 || portNum > 65535) {
    throw new Error(`Invalid port "${port}": expected integer 0..65535.`);
  }
  if (!fs.existsSync(monitorHtmlPath)) {
    throw new Error(`Monitor UI bundle not found at "${monitorHtmlPath}". Run \`npm run build:ui\` first.`);
  }

  const pinnedProjectKey = resolveWatchProjectKey(project);
  const instanceId = crypto.randomBytes(6).toString("hex");
  const cookieName = `ab_monitor_sid_${instanceId}`;
  const bootstrapToken = crypto.randomBytes(32).toString("hex");
  const primarySessionId = crypto.randomBytes(32).toString("hex");
  const validSessionIds = new Set([primarySessionId]);
  const consumedTokenHashes = new Set();
  // R2-P2-07: Per-instance origin-bound RPC token embedded in authenticated HTML <meta> (invisible to other loopback ports).
  const rpcToken = crypto.randomBytes(24).toString("hex");
  const rawHtml = fs.readFileSync(monitorHtmlPath, "utf8");
  const servedHtml = injectWebObserveMeta(rawHtml, { pinnedProjectKey, rpcToken });
  const securityHeaders = buildSecurityHeaders(computeInlineScriptHashes(servedHtml));
  const isShared = mode === "shared";
  const sameSitePolicy = isShared ? "Lax" : "Strict";
  const authCommand = isShared ? "agent-bridge ui --auth --no-open" : "agent-bridge ui";
  let bootstrapConsumed = false;
  let actualPort = portNum;

  const sendJson = (res, statusCode, payload, extraHeaders = {}) => {
    const body = JSON.stringify(payload);
    res.writeHead(statusCode, {
      ...securityHeaders,
      "Content-Type": "application/json; charset=utf-8",
      "Content-Length": Buffer.byteLength(body, "utf8"),
      ...extraHeaders,
    });
    res.end(body);
  };

  const sendText = (res, statusCode, text, extraHeaders = {}) => {
    res.writeHead(statusCode, {
      ...securityHeaders,
      "Content-Type": "text/plain; charset=utf-8",
      "Content-Length": Buffer.byteLength(text, "utf8"),
      ...extraHeaders,
    });
    res.end(text);
  };

  const sendUnauthorizedPage = (res, reason) => {
    const html = buildUnauthorizedHtml({ reason, authCommand, isShared });
    const unauthHeaders = buildSecurityHeaders(computeInlineScriptHashes(html), { allowSelfForm: true });
    res.writeHead(401, {
      ...unauthHeaders,
      "Content-Type": "text/html; charset=utf-8",
      "Content-Length": Buffer.byteLength(html, "utf8"),
    });
    res.end(html);
  };

  const isAllowedHost = (hostHeader) => {
    const h = String(hostHeader || "").trim().toLowerCase();
    return h === `127.0.0.1:${actualPort}` || h === `localhost:${actualPort}`;
  };

  // P2-07: Origin MUST strictly match the exact Host of this request (same origin, no localhost<->127.0.0.1 mix).
  const isOriginPairedWithHost = (originHeader, hostHeader) => {
    const o = String(originHeader || "").trim().toLowerCase();
    const h = String(hostHeader || "").trim().toLowerCase();
    return Boolean(h) && o === `http://${h}`;
  };

  const hasValidSessionCookie = (req) => {
    const cookies = parseCookies(req.headers.cookie);
    const candidate = cookies[cookieName];
    if (typeof candidate !== "string" || !candidate) return false;
    let matched = false;
    for (const sid of validSessionIds) {
      if (timingSafeEqualStr(candidate, sid)) matched = true;
    }
    return matched;
  };

  const mintSessionId = () => {
    const sid = crypto.randomBytes(32).toString("hex");
    validSessionIds.add(sid);
    while (validSessionIds.size > MAX_ACTIVE_SESSIONS) {
      const oldest = validSessionIds.values().next().value;
      if (oldest) validSessionIds.delete(oldest);
      else break;
    }
    return sid;
  };

  const tryRedeemAuthToken = (queryToken, { mintSession = true } = {}) => {
    if (typeof queryToken !== "string" || !queryToken) return null;
    if (!bootstrapConsumed && timingSafeEqualStr(queryToken, bootstrapToken)) {
      bootstrapConsumed = true;
      return primarySessionId;
    }
    if (!authTokensFilePath) return null;
    const candidateHash = hashAuthToken(queryToken);
    if (consumedTokenHashes.has(candidateHash)) return null;
    const entries = readAuthTokenStore(authTokensFilePath);
    let matchedIdx = -1;
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      if (entry.instanceId === instanceId && timingSafeEqualStr(entry.tokenHash, candidateHash)) {
        matchedIdx = i;
        break;
      }
    }
    if (matchedIdx < 0) return null;
    consumedTokenHashes.add(candidateHash);
    if (consumedTokenHashes.size > 256) {
      const oldest = consumedTokenHashes.values().next().value;
      if (oldest) consumedTokenHashes.delete(oldest);
    }
    entries.splice(matchedIdx, 1);
    try {
      writeAuthTokenStore(authTokensFilePath, entries);
    } catch {}
    return mintSession ? mintSessionId() : true;
  };

  async function dispatchObserveOnlyRpc(operation, rawInput) {
    const input = rawInput && typeof rawInput === "object" && !Array.isArray(rawInput) ? { ...rawInput } : {};

    if (MUTATING_OPS_DENIED.has(operation)) {
      throw Object.assign(
        new Error(
          `Operation "${operation}" is disabled: Standalone Web Monitor runs in observe-only mode. Use MCP Monitor or CLI for write/dispatch/intervention actions.`
        ),
        { statusCode: 403, errorCode: "OBSERVE_ONLY_MODE" }
      );
    }
    if (!OBSERVE_ONLY_ALLOWED_OPS.has(operation)) {
      throw Object.assign(new Error(`Unknown monitor operation "${String(operation)}".`), {
        statusCode: 400,
        errorCode: "UNKNOWN_OPERATION",
      });
    }

    if (pinnedProjectKey) {
      input.project_key = pinnedProjectKey;
      delete input.workspace;
    }

    // R2-P0-01: Run ALL observe-only RPC queries inside strict read-only SQLite + zero-mkdir FS context!
    return await runWithReadOnlyDb(async () => {
      switch (operation) {
        case "overview":
          return buildOverviewSnapshot(
            { ...input, mode: "overview" },
            { serverInfo, registry, strictProjectIsolation: Boolean(pinnedProjectKey) }
          );
        case "resources":
          return await buildDetailedResourceSnapshot({
            forceDiskRefresh: Boolean(input.force_disk_refresh),
            globalSummary: pinnedProjectKey ? null : getJobsSummary(),
            projectKey: pinnedProjectKey,
          });
        case "models":
          return await buildMonitorModelsSnapshot(input, {
            registry,
            projectKey: pinnedProjectKey,
          });
        case "groups":
          return listMonitorGroups(input, { projectKey: pinnedProjectKey });
        case "jobDetail":
          return await getMonitorJobDetail(input, {
            registry,
            observeOnly: true,
            projectKey: pinnedProjectKey,
          });
        case "boardList":
          return listMonitorBoardItems(input);
        case "boardRead":
          return readMonitorBoardItem(input.id, { projectKey: pinnedProjectKey });
        case "graphTimeline":
          return buildGraphTimeline(input, { registry });
        case "worktreeList":
          return listMonitorWorktrees(input);
        case "worktreeInspect":
          return await inspectMonitorWorktree(
            { ...input, observe_only: true },
            { requiredProjectKey: pinnedProjectKey }
          );
        default:
          throw Object.assign(new Error(`Unsupported operation "${operation}".`), {
            statusCode: 400,
            errorCode: "UNKNOWN_OPERATION",
          });
      }
    });
  }

  const server = http.createServer(async (req, res) => {
    try {
      if (!isAllowedHost(req.headers.host)) {
        sendText(res, 403, "Forbidden: invalid Host header.");
        return;
      }

      if (typeof onActivity === "function") {
        try {
          onActivity();
        } catch {}
      }

      const urlObj = new URL(req.url || "/", `http://${req.headers.host}`);
      const pathname = urlObj.pathname;

      if (req.method === "GET" && pathname === "/healthz") {
        sendJson(res, 200, {
          ok: true,
          instanceId,
          mode,
          observeOnly: true,
          pinnedProject: Boolean(pinnedProjectKey),
          ...(dataDirHash ? { dataDirHash } : {}),
        });
        return;
      }

      if (req.method === "GET" && pathname === "/") {
        const queryToken = urlObj.searchParams.get("token");
        const nextHash = sanitizeNextHash(urlObj.searchParams.get("next"));
        const redirectLocation = nextHash ? `/${nextHash}` : "/";
        if (queryToken !== null) {
          if (hasValidSessionCookie(req)) {
            // Consume any matching one-time token so re-running --auth cleans up pending tokens
            tryRedeemAuthToken(queryToken, { mintSession: false });
            res.writeHead(302, { ...securityHeaders, Location: redirectLocation });
            res.end();
            return;
          }
          const redeemedSessionId = tryRedeemAuthToken(queryToken);
          if (redeemedSessionId) {
            res.writeHead(302, {
              ...securityHeaders,
              "Set-Cookie": `${cookieName}=${redeemedSessionId}; HttpOnly; SameSite=${sameSitePolicy}; Path=/`,
              Location: redirectLocation,
            });
            res.end();
            return;
          }
          sendUnauthorizedPage(res, "授权令牌无效、已过期或已被使用，请重新生成授权链接。");
          return;
        }

        if (!hasValidSessionCookie(req)) {
          sendUnauthorizedPage(
            res,
            isShared
              ? "本机浏览器尚未授权访问当前 Web Monitor，或后台服务已重启导致旧会话失效。"
              : "当前页面需要通过终端打印的一次性启动链接完成授权。"
          );
          return;
        }

        res.writeHead(200, {
          ...securityHeaders,
          "Content-Type": "text/html; charset=utf-8",
          "Content-Length": Buffer.byteLength(servedHtml, "utf8"),
        });
        res.end(servedHtml);
        return;
      }

      if (req.method === "POST" && pathname === "/api/rpc") {
        if (!hasValidSessionCookie(req)) {
          sendJson(res, 401, { ok: false, error: { code: "UNAUTHORIZED", message: "Missing or invalid session cookie." } });
          return;
        }
        if (String(req.headers[CLIENT_HEADER] || "").trim() !== CLIENT_HEADER_VALUE) {
          sendJson(res, 403, { ok: false, error: { code: "CSRF_HEADER_REQUIRED", message: "Missing required X-Agent-Bridge-Client header." } });
          return;
        }
        if (!timingSafeEqualStr(String(req.headers[RPC_TOKEN_HEADER] || "").trim(), rpcToken)) {
          sendJson(res, 403, { ok: false, error: { code: "INVALID_RPC_TOKEN", message: "Missing or invalid origin-bound X-Agent-Bridge-Token header." } });
          return;
        }
        if (!isOriginPairedWithHost(req.headers.origin, req.headers.host)) {
          sendJson(res, 403, { ok: false, error: { code: "INVALID_ORIGIN", message: "Cross-origin or Host-mismatched Origin blocked." } });
          return;
        }
        const secFetchSite = req.headers["sec-fetch-site"];
        if (secFetchSite && String(secFetchSite).toLowerCase() !== "same-origin") {
          sendJson(res, 403, { ok: false, error: { code: "CROSS_SITE_BLOCKED", message: "Cross-site fetch blocked." } });
          return;
        }
        if (!isStrictJsonMediaType(req.headers["content-type"])) {
          sendJson(res, 415, { ok: false, error: { code: "UNSUPPORTED_MEDIA_TYPE", message: "Content-Type must be strictly application/json." } });
          return;
        }

        const body = await readBoundedJsonBody(req);
        const operation = typeof body.operation === "string" ? body.operation.trim() : "";
        const data = await dispatchObserveOnlyRpc(operation, body.input);
        sendJson(res, 200, { ok: true, data });
        return;
      }

      sendText(res, 404, "Not found.");
    } catch (err) {
      const code = err?.errorCode || "RPC_ERROR";
      const status =
        Number(err?.statusCode) ||
        (code === "PROJECT_SCOPE_DENIED" || code === "OBSERVE_ONLY_MODE"
          ? 403
          : code === "JOB_NOT_FOUND" || code === "BOARD_NOT_FOUND" || code === "WORKTREE_MISSING"
            ? 404
            : code === "DB_UNAVAILABLE" || code === "DB_SCHEMA_OUTDATED"
              ? 503
              : 400);
      // Only the hard limit leaves unread bytes. A fully drained request can
      // safely reuse its connection and avoids a reset during the 413 read.
      const hardDrop = status === 413 && !req.readableEnded;
      const extraHeaders = hardDrop ? { Connection: "close" } : {};
      sendJson(
        res,
        status,
        {
          ok: false,
          error: {
            code,
            message: err?.message || String(err),
            retryable: Boolean(err?.retryable),
          },
        },
        extraHeaders
      );
      if (hardDrop) {
        res.once("finish", () => {
          try {
            req.destroy();
          } catch {}
        });
      }
    }
  });

  server.requestTimeout = 30_000;
  server.headersTimeout = 10_000;

  const listenOnPort = (targetPort) =>
    new Promise((resolve, reject) => {
      const onError = (err) => {
        server.removeListener("listening", onListening);
        reject(err);
      };
      const onListening = () => {
        server.removeListener("error", onError);
        const addr = server.address();
        actualPort = typeof addr === "object" && addr ? addr.port : targetPort;
        resolve();
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(targetPort, "127.0.0.1");
    });

  try {
    await listenOnPort(portNum);
  } catch (err) {
    if (fallbackToEphemeral && portNum > 0 && err?.code === "EADDRINUSE") {
      await listenOnPort(0);
    } else {
      throw err;
    }
  }

  const baseUrl = `http://127.0.0.1:${actualPort}`;
  const bootstrapUrl = `${baseUrl}/?token=${bootstrapToken}`;

  return {
    server,
    instanceId,
    mode,
    host: "127.0.0.1",
    port: actualPort,
    cookieName,
    rpcToken,
    baseUrl,
    bootstrapUrl,
    pinnedProjectKey,
    observeOnly: true,
    issueAuthUrl: ({ jobId = null, groupId = null, ttlMs = DEFAULT_AUTH_TOKEN_TTL_MS } = {}) => {
      if (!authTokensFilePath) {
        throw new Error("Dynamic auth token issuance requires authTokensFilePath.");
      }
      const { token, expiresAt } = issueAuthTokenToFile({
        authTokensFilePath,
        instanceId,
        ttlMs,
      });
      const hashParts = [];
      if (groupId) hashParts.push(`group=${encodeURIComponent(groupId)}`);
      if (jobId) hashParts.push(`job=${encodeURIComponent(jobId)}`);
      const hash = hashParts.length > 0 ? `#${hashParts.join("&")}` : "";
      return {
        authUrl: `${baseUrl}/?token=${token}${hash}`,
        expiresAt,
      };
    },
    close: (timeoutMs = 3000) =>
      new Promise((resolve) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(() => {
          try {
            server.closeAllConnections?.();
          } catch {}
          finish();
        }, Math.max(100, timeoutMs));
        server.close(() => finish());
        try {
          server.closeIdleConnections?.();
        } catch {}
      }),
  };
}
