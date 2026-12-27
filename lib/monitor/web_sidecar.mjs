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

function buildSecurityHeaders(scriptSha256List = []) {
  const scriptSrc =
    scriptSha256List.length > 0
      ? scriptSha256List.map((h) => `'sha256-${h}'`).join(" ")
      : "'none'";
  return Object.freeze({
    "Cache-Control": "no-store, max-age=0",
    Pragma: "no-cache",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
    "Content-Security-Policy": `default-src 'none'; script-src ${scriptSrc}; style-src 'unsafe-inline'; img-src data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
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
  const sessionId = crypto.randomBytes(32).toString("hex");
  // R2-P2-07: Per-instance origin-bound RPC token embedded in authenticated HTML <meta> (invisible to other loopback ports).
  const rpcToken = crypto.randomBytes(24).toString("hex");
  const rawHtml = fs.readFileSync(monitorHtmlPath, "utf8");
  const servedHtml = injectWebObserveMeta(rawHtml, { pinnedProjectKey, rpcToken });
  const securityHeaders = buildSecurityHeaders(computeInlineScriptHashes(servedHtml));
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
    return timingSafeEqualStr(cookies[cookieName], sessionId);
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

      const urlObj = new URL(req.url || "/", `http://${req.headers.host}`);
      const pathname = urlObj.pathname;

      if (req.method === "GET" && pathname === "/") {
        const queryToken = urlObj.searchParams.get("token");
        if (queryToken !== null) {
          if (hasValidSessionCookie(req)) {
            res.writeHead(302, { ...securityHeaders, Location: "/" });
            res.end();
            return;
          }
          if (!bootstrapConsumed && timingSafeEqualStr(queryToken, bootstrapToken)) {
            bootstrapConsumed = true;
            res.writeHead(302, {
              ...securityHeaders,
              "Set-Cookie": `${cookieName}=${sessionId}; HttpOnly; SameSite=Strict; Path=/`,
              Location: "/",
            });
            res.end();
            return;
          }
          sendText(res, 401, "Unauthorized: bootstrap token is invalid or already redeemed.");
          return;
        }

        if (!hasValidSessionCookie(req)) {
          sendText(res, 401, "Unauthorized: open Monitor using the one-time startup URL printed by `agent-bridge ui`.");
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

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(portNum, "127.0.0.1", () => {
      server.removeListener("error", reject);
      const addr = server.address();
      actualPort = typeof addr === "object" && addr ? addr.port : portNum;
      resolve();
    });
  });

  const baseUrl = `http://127.0.0.1:${actualPort}`;
  const bootstrapUrl = `${baseUrl}/?token=${bootstrapToken}`;

  return {
    server,
    host: "127.0.0.1",
    port: actualPort,
    cookieName,
    rpcToken,
    baseUrl,
    bootstrapUrl,
    pinnedProjectKey,
    observeOnly: true,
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
