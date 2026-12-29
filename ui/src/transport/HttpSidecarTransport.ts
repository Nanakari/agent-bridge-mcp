import { sanitizeErrorCode, sanitizeSensitiveText } from "./sanitize.ts";
import {
  TransportError,
  type HostBridge,
  type HostTheme,
  type MonitorOperations,
  type Transport,
  type TransportCapabilities,
  type TransportEvent,
} from "./types.ts";

const VALID_JOB_ID_RE = /^job-\d{8}-[0-9a-f]{10,16}$/;
const VALID_GROUP_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

export interface MonitorRoute {
  jobId?: string;
  groupId?: string;
}

export function parseMonitorRoute(loc?: { hash?: string; search?: string } | null): MonitorRoute {
  if (!loc) return {};
  const rawHash = typeof loc.hash === "string" ? loc.hash.replace(/^#/, "").trim() : "";
  const rawSearch = typeof loc.search === "string" ? loc.search.replace(/^\?/, "").trim() : "";
  const hashParams = rawHash ? new URLSearchParams(rawHash) : null;
  const searchParams = rawSearch ? new URLSearchParams(rawSearch) : null;

  const rawJob =
    hashParams?.get("job") ||
    hashParams?.get("job_id") ||
    searchParams?.get("job") ||
    searchParams?.get("job_id") ||
    "";
  const rawGroup =
    hashParams?.get("group") ||
    hashParams?.get("group_id") ||
    searchParams?.get("group") ||
    searchParams?.get("group_id") ||
    "";

  const out: MonitorRoute = {};
  if (VALID_JOB_ID_RE.test(rawJob)) out.jobId = rawJob;
  if (VALID_GROUP_ID_RE.test(rawGroup)) out.groupId = rawGroup;
  return out;
}

export function formatMonitorRouteHash(route: { jobId?: string | null; groupId?: string | null }): string {
  const parts: string[] = [];
  if (typeof route.groupId === "string" && VALID_GROUP_ID_RE.test(route.groupId)) {
    parts.push(`group=${encodeURIComponent(route.groupId)}`);
  }
  if (typeof route.jobId === "string" && VALID_JOB_ID_RE.test(route.jobId)) {
    parts.push(`job=${encodeURIComponent(route.jobId)}`);
  }
  return parts.length > 0 ? `#${parts.join("&")}` : "";
}

/**
 * Loopback HTTP Sidecar Transport for Standalone Web Monitor (`agent-bridge ui`, v1.15 V15-12).
 *
 * Hardened (P2-06, P2-08):
 * - Authenticates via per-instance `HttpOnly; SameSite=Strict` session cookie + `X-Agent-Bridge-Client: monitor-web`.
 * - Reads `<meta name="agent-bridge-pinned-project" content="1">` to advertise `pinnedProject: true`.
 * - Tracks all in-flight `AbortController` instances and aborts every pending request on `dispose()`.
 */
export class HttpSidecarTransport implements Transport, HostBridge {
  private listeners = new Set<(event: TransportEvent) => void>();
  private themeListeners = new Set<(theme: HostTheme) => void>();
  private inFlight = new Set<AbortController>();
  private disposed = false;
  private endpoint: string;
  private rpcToken: string;
  private fetchImpl: typeof fetch;
  private mediaQuery: MediaQueryList | null = null;
  private mediaHandler: ((ev: MediaQueryListEvent) => void) | null = null;
  private hashChangeHandler: (() => void) | null = null;
  private locationProvider: () => { hash?: string; search?: string; pathname?: string } | null;
  private routeSyncHandler: ((hash: string) => void) | null = null;
  private currentTheme: HostTheme = { theme: "dark" };
  private capabilities: TransportCapabilities;

  constructor(
    opts: {
      endpoint?: string;
      rpcToken?: string;
      fetchImpl?: typeof fetch;
      pinnedProject?: boolean;
      locationProvider?: () => { hash?: string; search?: string; pathname?: string } | null;
      onRouteSync?: (hash: string) => void;
    } = {}
  ) {
    this.endpoint = opts.endpoint || "/api/rpc";
    this.fetchImpl = opts.fetchImpl || globalThis.fetch.bind(globalThis);
    this.locationProvider =
      opts.locationProvider ||
      (() => (typeof globalThis.location === "object" && globalThis.location ? globalThis.location : null));
    this.routeSyncHandler = opts.onRouteSync || null;
    let pinnedProject = Boolean(opts.pinnedProject);
    let rpcToken = typeof opts.rpcToken === "string" ? opts.rpcToken : "";
    try {
      if (typeof document !== "undefined") {
        if (!opts.pinnedProject) {
          pinnedProject =
            document.querySelector('meta[name="agent-bridge-pinned-project"]')?.getAttribute("content") === "1";
        }
        if (!rpcToken) {
          rpcToken =
            document.querySelector('meta[name="agent-bridge-rpc-token"]')?.getAttribute("content") || "";
        }
      }
    } catch {}
    this.rpcToken = rpcToken;
    this.capabilities = {
      canOpenFile: false,
      openFileSupport: "unsupported",
      canAttachContext: false,
      canSendMessage: false,
      observeOnly: true,
      pinnedProject,
    };
    try {
      if (typeof globalThis.matchMedia === "function") {
        this.mediaQuery = globalThis.matchMedia("(prefers-color-scheme: light)");
        this.currentTheme = { theme: this.mediaQuery.matches ? "light" : "dark" };
      }
    } catch {}
  }

  private emit(event: TransportEvent): void {
    for (const fn of this.listeners) {
      try {
        fn(event);
      } catch {}
    }
  }

  private emitCurrentRoute(emitHomeWhenEmpty = false): void {
    const route = parseMonitorRoute(this.locationProvider());
    if (route.jobId) {
      this.emit({
        type: "focus_job",
        jobId: route.jobId,
        ...(route.groupId ? { groupId: route.groupId } : {}),
        fromInput: true,
      });
    } else if (route.groupId) {
      this.emit({ type: "focus_group", groupId: route.groupId, fromInput: true });
    } else if (emitHomeWhenEmpty) {
      this.emit({ type: "focus_home", fromInput: true });
    }
  }

  async connect(): Promise<TransportCapabilities> {
    if (this.mediaQuery && !this.mediaHandler) {
      this.mediaHandler = (ev: MediaQueryListEvent) => {
        this.currentTheme = { theme: ev.matches ? "light" : "dark" };
        for (const fn of this.themeListeners) {
          try {
            fn(this.currentTheme);
          } catch {}
        }
      };
      try {
        this.mediaQuery.addEventListener("change", this.mediaHandler);
      } catch {}
    }
    if (typeof globalThis.addEventListener === "function" && !this.hashChangeHandler) {
      this.hashChangeHandler = () => {
        if (!this.disposed) this.emitCurrentRoute(true);
      };
      try {
        globalThis.addEventListener("hashchange", this.hashChangeHandler);
      } catch {}
    }
    this.emit({ type: "connected", capabilities: this.capabilities });
    this.emitCurrentRoute(false);
    return this.capabilities;
  }

  syncRoute(route: { jobId?: string | null; groupId?: string | null }): void {
    if (this.disposed) return;
    const nextHash = formatMonitorRouteHash(route);
    if (this.routeSyncHandler) {
      this.routeSyncHandler(nextHash);
      return;
    }
    try {
      const loc = this.locationProvider();
      const curHash = typeof loc?.hash === "string" ? loc.hash : "";
      if (curHash === nextHash) return;
      if (typeof globalThis.history?.replaceState === "function") {
        const base = typeof loc?.pathname === "string" && loc.pathname ? loc.pathname : "/";
        globalThis.history.replaceState(null, "", nextHash ? `${base}${nextHash}` : base);
      }
    } catch {}
  }

  async request<K extends keyof MonitorOperations>(
    operation: K,
    input: MonitorOperations[K]["input"],
    options?: { signal?: AbortSignal }
  ): Promise<MonitorOperations[K]["output"]> {
    if (this.disposed) {
      throw new TransportError("DISPOSED", "Transport has been disposed.");
    }
    if (options?.signal?.aborted) {
      throw new TransportError("ABORTED", "Request aborted.");
    }
    const ctrl = new AbortController();
    this.inFlight.add(ctrl);
    const onExternalAbort = () => ctrl.abort();
    if (options?.signal) {
      options.signal.addEventListener("abort", onExternalAbort, { once: true });
    }

    // R2-P2-07: Keep AbortController registered in `this.inFlight` across BOTH headers AND body (`resp.json()`)
    // so `dispose()` immediately aborts in-progress response body reads and never updates UI state!
    type RpcEnvelope = {
      ok?: boolean;
      data?: unknown;
      error?: { code?: string; message?: string; retryable?: boolean };
    };
    let resp: Response;
    let parsed: RpcEnvelope | null = null;
    try {
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        "X-Agent-Bridge-Client": "monitor-web",
      };
      if (this.rpcToken) {
        headers["X-Agent-Bridge-Token"] = this.rpcToken;
      }
      resp = await this.fetchImpl(this.endpoint, {
        method: "POST",
        credentials: "same-origin",
        headers,
        body: JSON.stringify({ operation, input }),
        signal: ctrl.signal,
      });
      if (this.disposed || ctrl.signal.aborted || options?.signal?.aborted) {
        throw new TransportError(this.disposed ? "DISPOSED" : "ABORTED", "Request aborted.");
      }
      try {
        parsed = (await resp.json()) as RpcEnvelope;
      } catch (jsonErr) {
        if (this.disposed || ctrl.signal.aborted || options?.signal?.aborted) {
          throw new TransportError(this.disposed ? "DISPOSED" : "ABORTED", "Request aborted.");
        }
        parsed = null;
      }
      if (this.disposed || ctrl.signal.aborted || options?.signal?.aborted) {
        throw new TransportError(this.disposed ? "DISPOSED" : "ABORTED", "Request aborted.");
      }
    } catch (err) {
      if (err instanceof TransportError) throw err;
      if (this.disposed || ctrl.signal.aborted || options?.signal?.aborted) {
        throw new TransportError(this.disposed ? "DISPOSED" : "ABORTED", "Request aborted.");
      }
      throw new TransportError(
        "NETWORK_ERROR",
        sanitizeSensitiveText(err instanceof Error ? err.message : String(err)),
        { retryable: true }
      );
    } finally {
      this.inFlight.delete(ctrl);
      if (options?.signal) {
        options.signal.removeEventListener("abort", onExternalAbort);
      }
    }

    if (!resp.ok || !parsed || !parsed.ok) {
      const code = sanitizeErrorCode(parsed?.error?.code || `HTTP_${resp.status}`);
      const msg = sanitizeSensitiveText(
        parsed?.error?.message ||
          (resp.status === 401
            ? "会话已失效，请在终端运行 `agent-bridge ui --auth` 重新授权后刷新"
            : `请求失败 (HTTP ${resp.status})`)
      );
      if (resp.status === 401) {
        this.emit({ type: "disconnected", reason: msg });
      }
      throw new TransportError(code, msg, { retryable: Boolean(parsed?.error?.retryable) });
    }
    return parsed.data as MonitorOperations[K]["output"];
  }

  subscribe(listener: (event: TransportEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  getTheme(): HostTheme {
    return this.currentTheme;
  }

  onThemeChanged(listener: (theme: HostTheme) => void): () => void {
    this.themeListeners.add(listener);
    return () => this.themeListeners.delete(listener);
  }

  dispose(): void {
    this.disposed = true;
    for (const ctrl of this.inFlight) {
      try {
        ctrl.abort();
      } catch {}
    }
    this.inFlight.clear();
    if (this.mediaQuery && this.mediaHandler) {
      try {
        this.mediaQuery.removeEventListener("change", this.mediaHandler);
      } catch {}
    }
    this.mediaHandler = null;
    if (this.hashChangeHandler && typeof globalThis.removeEventListener === "function") {
      try {
        globalThis.removeEventListener("hashchange", this.hashChangeHandler);
      } catch {}
    }
    this.hashChangeHandler = null;
    this.listeners.clear();
    this.themeListeners.clear();
  }
}
