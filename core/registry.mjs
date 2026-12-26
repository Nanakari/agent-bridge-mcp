/**
 * Adapter Registry, ToolCatalog & Contract Validator (v1.6.3).
 * Enforces unique tool namespaces (intra-adapter, cross-adapter, and core reserved names),
 * tracks plugin load errors, and supports sync/async probe functions.
 */

const VALID_KINDS = new Set(["native-cli-agent", "desktop-harness", "model-provider"]);

export const CORE_RESERVED_TOOL_NAMES = Object.freeze(
  new Set([
    "bridge_status",
    "agent_list",
    "job_submit",
    "job_resume",
    "job_wait",
    "job_status",
    "job_events",
    "job_result",
    "job_cancel",
    "job_list",
    "worktree_list",
    "worktree_inspect",
    "worktree_integrate",
    "worktree_apply",
    "worktree_cleanup",
    "board_post",
    "board_list",
    "board_read",
    "board_update",
    "board_archive",
    "bridge_monitor",
    "app_monitor_snapshot",
    "app_group_list",
    "app_job_detail",
    "app_board_list",
    "app_board_read",
    "app_board_post",
    "app_board_update",
    "app_graph_timeline",
    "app_worktree_list",
    "app_worktree_inspect",
    "app_worktree_apply",
    "app_worktree_integrate",
    "app_worktree_return",
    "app_worktree_cleanup",
    "app_job_cancel",
    "app_job_resume",
  ])
);

export const FORBIDDEN_PLUGIN_TOOL_NAMES = Object.freeze(
  new Set(["app_worktree_approve"])
);

export function validateAdapterContract(adapter) {
  const errors = [];
  if (!adapter || typeof adapter !== "object") {
    return { valid: false, errors: ["Adapter must be an object."] };
  }
  if (!adapter.id || typeof adapter.id !== "string" || !/^[a-z0-9][a-z0-9_-]{1,48}$/.test(adapter.id)) {
    errors.push(`Invalid adapter.id "${adapter.id}": expected lowercase slug.`);
  }
  if (
    !adapter.agentName ||
    typeof adapter.agentName !== "string" ||
    !/^[a-z0-9][a-z0-9_-]{1,32}$/.test(adapter.agentName)
  ) {
    errors.push(`Invalid adapter.agentName "${adapter.agentName}".`);
  }
  if (!adapter.displayName || typeof adapter.displayName !== "string") {
    errors.push("Missing adapter.displayName string.");
  }
  if (!VALID_KINDS.has(adapter.kind)) {
    errors.push(`Invalid adapter.kind "${adapter.kind}". Expected one of: ${[...VALID_KINDS].join(", ")}.`);
  }
  if (typeof adapter.probe !== "function") {
    errors.push("Adapter must implement probe(config).");
  }
  if (!adapter.capabilities || typeof adapter.capabilities !== "object") {
    errors.push("Adapter must declare capabilities object.");
  } else if (adapter.capabilities.budgetEnforced !== undefined && typeof adapter.capabilities.budgetEnforced !== "boolean") {
    errors.push("capabilities.budgetEnforced must be a boolean.");
  }
  if (!Array.isArray(adapter.tools) || adapter.tools.length === 0) {
    errors.push("Adapter must expose at least one tool in tools[].");
  } else {
    const seenInAdapter = new Set();
    for (const tool of adapter.tools) {
      if (!tool?.name || typeof tool.name !== "string") {
        errors.push("Every adapter tool must have a string `name`.");
      } else {
        if (CORE_RESERVED_TOOL_NAMES.has(tool.name)) {
          errors.push(`Tool name "${tool.name}" collides with reserved core tool.`);
        } else if (FORBIDDEN_PLUGIN_TOOL_NAMES.has(tool.name)) {
          errors.push(`Tool name "${tool.name}" is forbidden for adapter plugins.`);
        }
        if (seenInAdapter.has(tool.name)) {
          errors.push(`Duplicate tool name "${tool.name}" inside adapter "${adapter.id}".`);
        }
        seenInAdapter.add(tool.name);
      }
      if (!tool?.description || typeof tool.description !== "string") {
        errors.push(`Tool "${tool?.name}" must have a string \`description\`.`);
      }
      if (!tool?.inputSchema || typeof tool.inputSchema !== "object") {
        errors.push(`Tool "${tool?.name}" must have an \`inputSchema\` object.`);
      }
      if (typeof tool?.run !== "function") {
        errors.push(`Tool "${tool?.name}" must implement run(args, runtimeOpts).`);
      }
    }
  }
  return { valid: errors.length === 0, errors };
}

export class AdapterRegistry {
  constructor() {
    this.adapters = new Map();
    this.toolEntries = new Map();
    this.loadErrors = [];
  }

  recordLoadError(source, error) {
    this.loadErrors.push({
      source: String(source),
      error: error instanceof Error ? error.message : String(error),
    });
  }

  getLoadErrors() {
    return [...this.loadErrors];
  }

  register(adapter, { enabled = true } = {}) {
    const check = validateAdapterContract(adapter);
    if (!check.valid) {
      throw new Error(
        `Adapter contract violation (${adapter?.id || "unknown"}): ${check.errors.join("; ")}`
      );
    }
    if (this.adapters.has(adapter.id)) {
      throw new Error(`Duplicate adapter id: "${adapter.id}".`);
    }
    // Check cross-adapter tool collisions even before mutating Map (ENG-01 / AB16-005)
    for (const tool of adapter.tools) {
      if (this.toolEntries.has(tool.name)) {
        throw new Error(`Duplicate adapter tool name: "${tool.name}".`);
      }
    }

    const record = {
      adapter,
      enabled: Boolean(enabled),
    };
    this.adapters.set(adapter.id, record);
    if (record.enabled) {
      for (const tool of adapter.tools) {
        this.toolEntries.set(tool.name, { adapter, tool });
      }
    }
    return record;
  }

  unregister(adapterId) {
    const rec = this.adapters.get(adapterId);
    if (!rec) return false;
    // Only remove tool entries owned by this exact adapter (ENG-01 / AB16-005)
    for (const tool of rec.adapter.tools) {
      const entry = this.toolEntries.get(tool.name);
      if (entry && entry.adapter.id === adapterId) {
        this.toolEntries.delete(tool.name);
      }
    }
    this.adapters.delete(adapterId);
    return true;
  }

  getAdapter(adapterId) {
    return this.adapters.get(adapterId)?.adapter || null;
  }

  listAdapters({ includeDisabled = true } = {}) {
    const out = [];
    for (const rec of this.adapters.values()) {
      if (!includeDisabled && !rec.enabled) continue;
      out.push({ ...rec });
    }
    return out;
  }

  getToolEntry(toolName) {
    return this.toolEntries.get(toolName) || null;
  }

  getAllToolDefinitions() {
    const defs = [];
    for (const { tool } of this.toolEntries.values()) {
      defs.push({
        name: tool.name,
        description: tool.description,
        ...(tool.annotations ? { annotations: tool.annotations } : {}),
        inputSchema: tool.inputSchema,
      });
    }
    return defs;
  }

  getAsyncTargetNames() {
    const targets = [];
    for (const { tool } of this.toolEntries.values()) {
      if (tool.supportsAsyncJob !== false) {
        targets.push(tool.name);
      }
    }
    return targets;
  }

  getTargetAgentName(toolName) {
    const entry = this.toolEntries.get(toolName);
    if (!entry) return null;
    return entry.adapter.agentName;
  }

  getValidAgentNames() {
    const set = new Set(["antigravity", "codex", "dsh"]);
    for (const rec of this.adapters.values()) {
      if (rec.adapter.agentName) set.add(rec.adapter.agentName);
    }
    return [...set];
  }

  getKillableProcessNames() {
    const set = new Set(["node"]);
    for (const rec of this.adapters.values()) {
      if (Array.isArray(rec.adapter.processNames)) {
        for (const p of rec.adapter.processNames) {
          if (p) set.add(String(p));
        }
      }
    }
    return [...set];
  }

  async dispatchTool(toolName, args = {}, runtimeOpts = {}) {
    const entry = this.toolEntries.get(toolName);
    if (!entry) {
      throw new Error(`Unsupported adapter tool: ${toolName}`);
    }
    return await entry.tool.run(args, runtimeOpts);
  }

  probeAll(configResolver = () => ({})) {
    const results = [];
    for (const { adapter, enabled } of this.adapters.values()) {
      let probe;
      try {
        probe = adapter.probe(configResolver(adapter.id));
      } catch (err) {
        probe = { ok: false, code: "PROBE_ERROR", error: err?.message || String(err) };
      }
      results.push({
        id: adapter.id,
        agentName: adapter.agentName,
        displayName: adapter.displayName,
        kind: adapter.kind,
        version: adapter.version || "1.6.3",
        enabled,
        capabilities: adapter.capabilities,
        tools: adapter.tools.map((t) => t.name),
        probe,
      });
    }
    return results;
  }
}
