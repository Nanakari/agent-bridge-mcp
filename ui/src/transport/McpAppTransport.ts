import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps";
import { z } from "zod";
import { toSafeFileUri, type OverviewSnapshot } from "../contracts/monitor.ts";
import { redactSecretDeep, sanitizeErrorCode, sanitizeSensitiveText } from "./sanitize.ts";
export { redactSecretDeep, sanitizeErrorCode, sanitizeSensitiveText } from "./sanitize.ts";
import {
  TransportError,
  type HostBridge,
  type HostTheme,
  type MonitorOperations,
  type OpenFileResult,
  type OpenFileSupport,
  type Transport,
  type TransportCapabilities,
  type TransportEvent,
} from "./types.ts";

const TOGGLE_AUX_PANE_SCHEMA = z.object({ isError: z.boolean().optional() }).passthrough();

const OP_TO_TOOL: Record<keyof MonitorOperations, string> = {
  overview: "app_monitor_snapshot",
  resources: "app_monitor_snapshot",
  models: "app_monitor_snapshot",
  dispatchPreview: "app_monitor_snapshot",
  presetManage: "app_preset_manage",
  quickDispatch: "app_quick_dispatch",
  jobIntervene: "app_job_intervene",
  groups: "app_group_list",
  jobDetail: "app_job_detail",
  cancelJob: "app_job_cancel",
  resumeJob: "app_job_resume",
  boardList: "app_board_list",
  boardRead: "app_board_read",
  boardPost: "app_board_post",
  boardUpdate: "app_board_update",
  graphTimeline: "app_graph_timeline",
  workflowDecision: "workflow",
  worktreeList: "app_worktree_list",
  worktreeInspect: "app_worktree_inspect",
  worktreeApply: "app_worktree_apply",
  worktreeIntegrate: "app_worktree_integrate",
  worktreeReturn: "app_worktree_return",
  worktreeCleanup: "app_worktree_cleanup",
};

export function parseToolPayload(res: unknown, extraSecrets: Iterable<string> = []): unknown {
  const obj = res as {
    isError?: boolean;
    structuredContent?: Record<string, unknown>;
    content?: Array<{ type?: string; text?: string }>;
  };
  let payload: unknown = obj?.structuredContent;
  if (payload === undefined) {
    const txt = obj?.content?.find((c) => c.type === "text")?.text;
    if (txt) {
      try {
        payload = JSON.parse(txt);
      } catch {
        payload = { message: txt };
      }
    }
  }
  if (obj?.isError) {
    const pObj = payload as { error?: Record<string, unknown>; code?: string; message?: string; nextAction?: unknown } | undefined;
    const errObj = pObj?.error;
    const code = sanitizeErrorCode(errObj?.code || pObj?.code || "TOOL_ERROR", extraSecrets);
    const rawMsg = String(
      errObj?.message ||
        pObj?.message ||
        obj?.content?.find((c) => c.type === "text")?.text ||
        "服务端工具调用失败"
    );
    const msg = sanitizeSensitiveText(rawMsg, extraSecrets);
    // P1-N06: Read both top-level `payload.nextAction` and nested `error.nextAction`!
    const rawNextAction = errObj?.nextAction ?? pObj?.nextAction;
    throw new TransportError(code, msg, {
      retryable: Boolean(errObj?.retryable),
      retryAfterMs: typeof errObj?.retryAfterMs === "number" ? errObj.retryAfterMs : undefined,
      details: redactSecretDeep(errObj?.details, extraSecrets),
      nextAction: redactSecretDeep(rawNextAction, extraSecrets),
    });
  }
  return payload;
}

export class McpAppTransport implements Transport, HostBridge {
  private app: App;
  private listeners = new Set<(event: TransportEvent) => void>();
  private themeListeners = new Set<(theme: HostTheme) => void>();
  private activeSecrets = new Set<string>();
  private currentTheme: HostTheme = { theme: "dark" };
  private capabilities: TransportCapabilities = {
    canOpenFile: false,
    openFileSupport: "unknown",
    canAttachContext: false,
    canSendMessage: false,
  };
  private disposed = false;
  private displayModes: string[] = [];

  constructor(version = "1.19.0", appInstance?: App) {
    this.app = appInstance || new App({ name: "Agent Bridge Monitor", version }, {});
  }

  private emit(event: TransportEvent): void {
    for (const fn of this.listeners) {
      try {
        fn(event);
      } catch {}
    }
  }

  private handleHostContext(ctx: Record<string, unknown> | undefined): void {
    if (!ctx) return;
    const rawTheme = ctx.theme === "light" ? "light" : ctx.theme === "dark" ? "dark" : this.currentTheme.theme;
    const styles = ctx.styles as { variables?: Record<string, string> } | undefined;
    if (ctx.theme === "light" || ctx.theme === "dark") {
      try {
        applyDocumentTheme(ctx.theme);
      } catch {}
    }
    if (styles?.variables) {
      try {
        applyHostStyleVariables(styles.variables as Parameters<typeof applyHostStyleVariables>[0]);
      } catch {}
    }
    if (Array.isArray(ctx.availableDisplayModes)) this.displayModes = ctx.availableDisplayModes;
    const canExpand = this.displayModes.includes("fullscreen") && this.displayModes.includes("inline");
    const fullscreen = ctx.displayMode === undefined ? Boolean(this.capabilities.fullscreen) : ctx.displayMode === "fullscreen";
    if (this.capabilities.canExpand !== canExpand || this.capabilities.fullscreen !== fullscreen) {
      this.capabilities = { ...this.capabilities, canExpand, fullscreen };
      this.emit({ type: "display_mode", canExpand, fullscreen });
    }
    this.currentTheme = { theme: rawTheme, variables: styles?.variables ?? this.currentTheme.variables };
    for (const fn of this.themeListeners) {
      try {
        fn(this.currentTheme);
      } catch {}
    }
  }

  async connect(): Promise<TransportCapabilities> {
    this.app.onhostcontextchanged = (ctx: Record<string, unknown>) => {
      this.handleHostContext(ctx);
    };
    this.app.ontoolinput = (params: { arguments?: { job_id?: string; group_id?: string } }) => {
      this.focusTask(params?.arguments?.job_id, params?.arguments?.group_id, true);
    };
    this.app.ontoolresult = (result: unknown) => {
      try {
        const sc = (result as { structuredContent?: OverviewSnapshot & { jobId?: string; groupId?: string } })?.structuredContent;
        if (sc && sc.apiVersion === 2 && Array.isArray(sc.jobs)) {
          this.emit({ type: "initial_snapshot", snapshot: sc });
          if (!sc.scope?.scopeConflict) this.focusTask(sc.selectedJobId, sc.scope?.groupId);
        } else if (sc?.jobId) {
          this.focusTask(sc.jobId, sc.groupId);
        }
      } catch {}
    };
    // P1-N06: NEVER pass raw host error strings into disconnected events / Store / UI
    // because async host errors could echo in-flight sensitive approval_token payloads!
    this.app.onerror = () => {
      this.emit({ type: "disconnected", reason: "宿主传输通道异常，请检查连接或刷新面板" });
    };

    await this.app.connect();
    const ctx = this.app.getHostContext() as Record<string, unknown> | undefined;
    this.handleHostContext(ctx);
    const caps = (this.app.getHostCapabilities() || {}) as Record<string, unknown>;
    const hostVersion =
      typeof (this.app as unknown as { getHostVersion?: () => { name?: string } | undefined }).getHostVersion ===
      "function"
        ? (this.app as unknown as { getHostVersion: () => { name?: string } | undefined }).getHostVersion()
        : undefined;
    // P1-10: Check BOTH hostVersion.name and ctx.hostName without short-circuit masking;
    // treat brand detection as a hint ("supported" vs "unknown"), and dynamically cache "unsupported" on -32601.
    const candidateNames = [hostVersion?.name, ctx?.hostName]
      .filter((s): s is string => typeof s === "string" && s.trim().length > 0)
      .map((s) => s.trim().toLowerCase());
    const exts = (caps.extensions && typeof caps.extensions === "object" ? caps.extensions : {}) as Record<
      string,
      unknown
    >;
    const exp = (caps.experimental && typeof caps.experimental === "object" ? caps.experimental : {}) as Record<
      string,
      unknown
    >;
    const isAntigravityBrand = (n: string) =>
      n === "antigravity" || n === "google antigravity" || n === "agy" || n.startsWith("antigravity ");
    const hasAgyHint =
      candidateNames.some(isAntigravityBrand) ||
      Object.keys(exts).some((k) => k.toLowerCase().startsWith("com.google.antigravity/")) ||
      Object.keys(exp).some((k) => k.toLowerCase().startsWith("com.google.antigravity/")) ||
      Boolean(ctx && Object.keys(ctx).some((k) => k.toLowerCase().startsWith("com.google.antigravity/")));
    const openFileSupport: OpenFileSupport = hasAgyHint ? "supported" : "unknown";
    this.capabilities = {
      ...this.capabilities,
      canOpenFile: openFileSupport === "supported",
      openFileSupport,
      canAttachContext: Boolean(caps.updateModelContext),
      canSendMessage: Boolean(caps.message),
    };
    this.emit({ type: "connected", capabilities: this.capabilities });
    return this.capabilities;
  }

  private focusTask(jobId: unknown, groupId: unknown, fromInput = false): void {
    const group = typeof groupId === "string" && /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(groupId) ? groupId : undefined;
    if (typeof jobId === "string" && /^job-\d{8}-[0-9a-f]{10,16}$/.test(jobId)) {
      this.emit({ type: "focus_job", jobId, ...(group ? { groupId: group } : {}), fromInput });
    } else if (group) {
      this.emit({ type: "focus_group", groupId: group, fromInput });
    }
  }

  async setFullscreen(enabled: boolean): Promise<boolean> {
    if (!this.capabilities.canExpand || this.disposed) return false;
    try {
      const { mode } = await this.app.requestDisplayMode({ mode: enabled ? "fullscreen" : "inline" });
      if (this.disposed) return false;
      this.handleHostContext({ displayMode: mode });
      return (mode === "fullscreen") === enabled;
    } catch {
      return false;
    }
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
    const toolName = OP_TO_TOOL[operation];
    const sensitiveToken =
      operation === "worktreeApply" &&
      input &&
      typeof (input as { approval_token?: unknown }).approval_token === "string"
        ? (input as { approval_token?: string }).approval_token
        : undefined;
    if (sensitiveToken) this.activeSecrets.add(sensitiveToken);
    const secrets = [...this.activeSecrets];
    try {
      // R2-P2-07: Forward AbortSignal to `callServerTool` AND race with signal abort so cancellation
      // propagates immediately to both the MCP SDK request and the waiting UI caller!
      const signal = options?.signal;
      const callPromise = this.app.callServerTool(
        {
          name: toolName,
          arguments: input as unknown as Record<string, unknown>,
        },
        signal ? { signal } : undefined
      );
      let res: Awaited<typeof callPromise>;
      if (signal) {
        let onAbort: (() => void) | null = null;
        try {
          res = await Promise.race([
            callPromise,
            new Promise<never>((_, reject) => {
              if (signal.aborted) {
                reject(new TransportError("ABORTED", "Request aborted."));
                return;
              }
              onAbort = () => reject(new TransportError("ABORTED", "Request aborted."));
              signal.addEventListener("abort", onAbort, { once: true });
            }),
          ]);
        } finally {
          if (onAbort) signal.removeEventListener("abort", onAbort);
        }
      } else {
        res = await callPromise;
      }
      if (signal?.aborted) {
        throw new TransportError("ABORTED", "Request aborted.");
      }
      return parseToolPayload(res, secrets) as MonitorOperations[K]["output"];
    } catch (err) {
      if (err instanceof TransportError) {
        throw new TransportError(
          sanitizeErrorCode(err.code, secrets),
          sanitizeSensitiveText(err.message, secrets),
          {
            retryable: err.retryable,
            retryAfterMs: err.retryAfterMs,
            details: redactSecretDeep(err.details, secrets),
            nextAction: redactSecretDeep(err.nextAction, secrets),
          }
        );
      }
      const rawMsg = err instanceof Error ? err.message : String(err);
      throw new TransportError("RPC_ERROR", sanitizeSensitiveText(rawMsg, secrets), {
        retryable: true,
      });
    } finally {
      if (sensitiveToken) this.activeSecrets.delete(sensitiveToken);
    }
  }

  subscribe(listener: (event: TransportEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  dispose(): void {
    this.disposed = true;
    this.activeSecrets.clear();
    this.listeners.clear();
    this.themeListeners.clear();
    try {
      const closable = this.app as unknown as { close?: () => Promise<void> | void };
      void closable.close?.();
    } catch {}
  }

  getTheme(): HostTheme {
    return this.currentTheme;
  }

  onThemeChanged(listener: (theme: HostTheme) => void): () => void {
    this.themeListeners.add(listener);
    return () => this.themeListeners.delete(listener);
  }

  async openFile(absPath: string): Promise<OpenFileResult> {
    if (this.capabilities.openFileSupport === "unsupported") {
      return { ok: false, unsupported: true, reason: "METHOD_NOT_SUPPORTED" };
    }
    try {
      const uri = toSafeFileUri(absPath);
      const res = await this.app.request(
        {
          method: "com.google.antigravity/toggle-aux-pane",
          params: { tabType: "fileView", uri },
        } as unknown as Parameters<App["request"]>[0],
        TOGGLE_AUX_PANE_SCHEMA
      );
      if (res?.isError) {
        return { ok: false, unsupported: false, reason: "SURFACE_OR_FILE_UNAVAILABLE" };
      }
      this.capabilities = { ...this.capabilities, canOpenFile: true, openFileSupport: "supported" };
      return { ok: true };
    } catch (err) {
      const errObj = err as { code?: number; message?: string };
      const isMethodNotFound =
        errObj?.code === -32601 ||
        String(errObj?.message || "").includes("-32601") ||
        /method not found/i.test(String(errObj?.message || ""));
      if (isMethodNotFound) {
        this.capabilities = { ...this.capabilities, canOpenFile: false, openFileSupport: "unsupported" };
        return { ok: false, unsupported: true, reason: "METHOD_NOT_SUPPORTED" };
      }
      return { ok: false, unsupported: false, reason: "REQUEST_FAILED" };
    }
  }

  async attachContext(text: string, label: string, description: string): Promise<boolean> {
    if (!this.capabilities.canAttachContext) return false;
    try {
      const res = (await this.app.updateModelContext({
        content: [
          {
            type: "text",
            text,
            _meta: {
              "com.google.antigravity/ui": { label, description },
            },
          },
        ],
      })) as { isError?: boolean } | undefined;
      return !res?.isError;
    } catch {
      return false;
    }
  }

  async sendMessage(text: string): Promise<boolean> {
    if (!this.capabilities.canSendMessage) return false;
    try {
      // P2-04: Respect `{ isError: true }` returned by MCP App host!
      const res = (await this.app.sendMessage({ role: "user", content: [{ type: "text", text }] })) as
        | { isError?: boolean }
        | undefined;
      return !res?.isError;
    } catch {
      return false;
    }
  }
}
