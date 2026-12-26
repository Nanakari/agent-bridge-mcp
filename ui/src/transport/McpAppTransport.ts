import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps";
import { z } from "zod";
import { toSafeFileUri, type OverviewSnapshot } from "../contracts/monitor.ts";
import {
  TransportError,
  type HostBridge,
  type HostTheme,
  type MonitorOperations,
  type Transport,
  type TransportCapabilities,
  type TransportEvent,
} from "./types.ts";

const TOGGLE_AUX_PANE_SCHEMA = z.object({ isError: z.boolean().optional() }).passthrough();

const OP_TO_TOOL: Record<keyof MonitorOperations, string> = {
  overview: "app_monitor_snapshot",
  groups: "app_group_list",
  jobDetail: "app_job_detail",
  cancelJob: "app_job_cancel",
  resumeJob: "app_job_resume",
  boardList: "app_board_list",
  boardRead: "app_board_read",
  boardPost: "app_board_post",
  boardUpdate: "app_board_update",
  graphTimeline: "app_graph_timeline",
  worktreeList: "app_worktree_list",
  worktreeInspect: "app_worktree_inspect",
  worktreeApply: "app_worktree_apply",
  worktreeIntegrate: "app_worktree_integrate",
  worktreeReturn: "app_worktree_return",
  worktreeCleanup: "app_worktree_cleanup",
};

function parseToolPayload(res: unknown): unknown {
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
    const errObj = (payload as { error?: Record<string, unknown> })?.error;
    const code = String(errObj?.code || (payload as { code?: string })?.code || "TOOL_ERROR");
    const msg = String(
      errObj?.message ||
        (payload as { message?: string })?.message ||
        obj?.content?.find((c) => c.type === "text")?.text ||
        "服务端工具调用失败"
    );
    throw new TransportError(code, msg, {
      retryable: Boolean(errObj?.retryable),
      retryAfterMs: typeof errObj?.retryAfterMs === "number" ? errObj.retryAfterMs : undefined,
      details: errObj?.details,
      nextAction: errObj?.nextAction,
    });
  }
  return payload;
}

function redactSecretDeep(val: unknown, secret: string, seen = new WeakSet<object>()): unknown {
  if (!secret || val == null) return val;
  if (typeof val === "string") {
    return val.includes(secret) ? val.replaceAll(secret, "[REDACTED_TOKEN]") : val;
  }
  if (typeof val !== "object") return val;
  if (seen.has(val as object)) return val;
  seen.add(val as object);
  if (Array.isArray(val)) {
    return val.map((item) => redactSecretDeep(item, secret, seen));
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
    out[k] = redactSecretDeep(v, secret, seen);
  }
  return out;
}

export class McpAppTransport implements Transport, HostBridge {
  private app: App;
  private listeners = new Set<(event: TransportEvent) => void>();
  private themeListeners = new Set<(theme: HostTheme) => void>();
  private currentTheme: HostTheme = { theme: "dark" };
  private capabilities: TransportCapabilities = {
    canOpenFile: false,
    canAttachContext: false,
    canSendMessage: false,
  };
  private disposed = false;

  constructor(version = "1.12.0") {
    this.app = new App({ name: "Agent Bridge Monitor", version }, {});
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
    this.currentTheme = { theme: rawTheme, variables: styles?.variables };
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
    this.app.ontoolinput = (params: { arguments?: { job_id?: string } }) => {
      const focusId = params?.arguments?.job_id;
      if (focusId) this.emit({ type: "focus_job", jobId: focusId });
    };
    this.app.ontoolresult = (result: unknown) => {
      try {
        const sc = (result as { structuredContent?: OverviewSnapshot })?.structuredContent;
        if (sc && sc.apiVersion === 2 && Array.isArray(sc.jobs)) {
          this.emit({ type: "initial_snapshot", snapshot: sc });
        }
      } catch {}
    };
    this.app.onerror = (err: unknown) => {
      this.emit({ type: "disconnected", reason: err instanceof Error ? err.message : String(err) });
    };

    await this.app.connect();
    const ctx = this.app.getHostContext() as Record<string, unknown> | undefined;
    this.handleHostContext(ctx);
    const caps = (this.app.getHostCapabilities() || {}) as Record<string, unknown>;
    this.capabilities = {
      canOpenFile: true,
      canAttachContext: Boolean(caps.updateModelContext),
      canSendMessage: Boolean(caps.message),
    };
    this.emit({ type: "connected", capabilities: this.capabilities });
    return this.capabilities;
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
    try {
      const res = await this.app.callServerTool({
        name: toolName,
        arguments: input as unknown as Record<string, unknown>,
      });
      if (options?.signal?.aborted) {
        throw new TransportError("ABORTED", "Request aborted.");
      }
      return parseToolPayload(res) as MonitorOperations[K]["output"];
    } catch (err) {
      if (err instanceof TransportError) {
        if (sensitiveToken) {
          throw new TransportError(
            err.code,
            err.message.includes(sensitiveToken) ? err.message.replaceAll(sensitiveToken, "[REDACTED_TOKEN]") : err.message,
            {
              retryable: err.retryable,
              retryAfterMs: err.retryAfterMs,
              details: redactSecretDeep(err.details, sensitiveToken),
              nextAction: redactSecretDeep(err.nextAction, sensitiveToken),
            }
          );
        }
        throw err;
      }
      const rawMsg = err instanceof Error ? err.message : String(err);
      const safeMsg = sensitiveToken && rawMsg.includes(sensitiveToken)
        ? rawMsg.replaceAll(sensitiveToken, "[REDACTED_TOKEN]")
        : rawMsg;
      throw new TransportError("RPC_ERROR", safeMsg, {
        retryable: true,
      });
    }
  }

  subscribe(listener: (event: TransportEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  dispose(): void {
    this.disposed = true;
    this.listeners.clear();
    this.themeListeners.clear();
  }

  getTheme(): HostTheme {
    return this.currentTheme;
  }

  onThemeChanged(listener: (theme: HostTheme) => void): () => void {
    this.themeListeners.add(listener);
    return () => this.themeListeners.delete(listener);
  }

  async openFile(absPath: string): Promise<boolean> {
    try {
      const uri = toSafeFileUri(absPath);
      const res = await this.app.request(
        {
          method: "com.google.antigravity/toggle-aux-pane",
          params: { tabType: "fileView", uri },
        } as unknown as Parameters<App["request"]>[0],
        TOGGLE_AUX_PANE_SCHEMA
      );
      return !res?.isError;
    } catch {
      return false;
    }
  }

  async attachContext(text: string, label: string, description: string): Promise<boolean> {
    if (!this.capabilities.canAttachContext) return false;
    try {
      await this.app.updateModelContext({
        content: [
          {
            type: "text",
            text,
            _meta: {
              "com.google.antigravity/ui": { label, description },
            },
          },
        ],
      });
      return true;
    } catch {
      return false;
    }
  }

  async sendMessage(text: string): Promise<boolean> {
    if (!this.capabilities.canSendMessage) return false;
    try {
      await this.app.sendMessage({ role: "user", content: [{ type: "text", text }] });
      return true;
    } catch {
      return false;
    }
  }
}
