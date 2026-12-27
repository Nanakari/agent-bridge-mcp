/**
 * Adapter Registry, ToolCatalog & Contract Validator (v1.6.3).
 * Enforces unique tool namespaces (intra-adapter, cross-adapter, and core reserved names),
 * tracks plugin load errors, and supports sync/async probe functions.
 */

import path from "node:path";

const VALID_KINDS = new Set(["native-cli-agent", "desktop-harness", "model-provider"]);
const VALID_TOOL_NAME_RE = /^[a-z][a-z0-9_-]{0,63}$/;

const CORE_RESERVED_LIST = Object.freeze([
  "bridge_status",
  "agent_list",
  "model_list",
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
  "app_preset_manage",
  "app_quick_dispatch",
  "app_job_intervene",
]);

const FORBIDDEN_PLUGIN_LIST = Object.freeze(["app_worktree_approve"]);

const PRIVATE_CORE_RESERVED = new Set(CORE_RESERVED_LIST);
const PRIVATE_FORBIDDEN_PLUGIN = new Set(FORBIDDEN_PLUGIN_LIST);

function createReadOnlySetView(items) {
  const backing = new Set(items);
  const view = Object.freeze({
    get size() {
      return backing.size;
    },
    has(v) {
      return backing.has(typeof v === "string" ? v.trim().toLowerCase() : v);
    },
    values() {
      return backing.values();
    },
    keys() {
      return backing.keys();
    },
    entries() {
      return backing.entries();
    },
    forEach(cb, thisArg) {
      for (const v of backing) {
        cb.call(thisArg, v, v, view);
      }
    },
    [Symbol.iterator]() {
      return backing[Symbol.iterator]();
    },
  });
  return view;
}

export const CORE_RESERVED_TOOL_NAMES = createReadOnlySetView(CORE_RESERVED_LIST);
export const FORBIDDEN_PLUGIN_TOOL_NAMES = createReadOnlySetView(FORBIDDEN_PLUGIN_LIST);

export function normalizeToolName(name) {
  return typeof name === "string" ? name.trim().toLowerCase() : "";
}

export function isReservedCoreToolName(name) {
  return PRIVATE_CORE_RESERVED.has(normalizeToolName(name));
}

export function isForbiddenPluginToolName(name) {
  return PRIVATE_FORBIDDEN_PLUGIN.has(normalizeToolName(name));
}

function readDataPropertyStrict(obj, prop, errors, label) {
  if (!obj || typeof obj !== "object") return undefined;
  let cur = obj;
  while (cur && cur !== Object.prototype) {
    const desc = Object.getOwnPropertyDescriptor(cur, prop);
    if (desc) {
      if (typeof desc.get === "function" || typeof desc.set === "function") {
        errors.push(`Dynamic accessor property "${prop}" is forbidden on ${label}.`);
        return undefined;
      }
      return desc.value;
    }
    cur = Object.getPrototypeOf(cur);
  }
  return undefined;
}

function snapshotAndValidateAdapter(adapter) {
  const errors = [];
  if (!adapter || typeof adapter !== "object") {
    return { valid: false, errors: ["Adapter must be an object."], snapshot: null };
  }
  const id = readDataPropertyStrict(adapter, "id", errors, "adapter");
  const agentName = readDataPropertyStrict(adapter, "agentName", errors, "adapter");
  const displayName = readDataPropertyStrict(adapter, "displayName", errors, "adapter");
  const kind = readDataPropertyStrict(adapter, "kind", errors, "adapter");
  const probe = readDataPropertyStrict(adapter, "probe", errors, "adapter");
  const capabilities = readDataPropertyStrict(adapter, "capabilities", errors, "adapter");
  const rawTools = readDataPropertyStrict(adapter, "tools", errors, "adapter");

  if (!id || typeof id !== "string" || !/^[a-z0-9][a-z0-9_-]{1,48}$/.test(id)) {
    errors.push(`Invalid adapter.id "${id}": expected lowercase slug.`);
  }
  if (!agentName || typeof agentName !== "string" || !/^[a-z0-9][a-z0-9_-]{1,32}$/.test(agentName)) {
    errors.push(`Invalid adapter.agentName "${agentName}".`);
  }
  if (!displayName || typeof displayName !== "string") {
    errors.push("Missing adapter.displayName string.");
  }
  if (!VALID_KINDS.has(kind)) {
    errors.push(`Invalid adapter.kind "${kind}". Expected one of: ${[...VALID_KINDS].join(", ")}.`);
  }
  if (typeof probe !== "function") {
    errors.push("Adapter must implement probe(config).");
  }
  if (!capabilities || typeof capabilities !== "object") {
    errors.push("Adapter must declare capabilities object.");
  } else {
    const budgetEnforced = readDataPropertyStrict(capabilities, "budgetEnforced", errors, "adapter.capabilities");
    if (budgetEnforced !== undefined && typeof budgetEnforced !== "boolean") {
      errors.push("capabilities.budgetEnforced must be a boolean.");
    }
  }

  const frozenTools = [];
  if (!Array.isArray(rawTools) || rawTools.length === 0) {
    errors.push("Adapter must expose at least one tool in tools[].");
  } else {
    const seenInAdapter = new Set();
    for (let i = 0; i < rawTools.length; i++) {
      const tool = rawTools[i];
      if (!tool || typeof tool !== "object") {
        errors.push(`Tool at index ${i} must be an object.`);
        continue;
      }
      const label = `adapter.tools[${i}]`;
      const name = readDataPropertyStrict(tool, "name", errors, label);
      const description = readDataPropertyStrict(tool, "description", errors, label);
      const inputSchema = readDataPropertyStrict(tool, "inputSchema", errors, label);
      const run = readDataPropertyStrict(tool, "run", errors, label);
      const annotations = readDataPropertyStrict(tool, "annotations", errors, label);
      const supportsAsyncJob = readDataPropertyStrict(tool, "supportsAsyncJob", errors, label);

      if (!name || typeof name !== "string") {
        errors.push("Every adapter tool must have a string `name`.");
      } else {
        const normalized = normalizeToolName(name);
        if (!VALID_TOOL_NAME_RE.test(name)) {
          errors.push(`Invalid tool name "${name}": expected lowercase slug matching ${VALID_TOOL_NAME_RE}.`);
        }
        if (isReservedCoreToolName(normalized)) {
          errors.push(`Tool name "${name}" collides with reserved core tool.`);
        } else if (isForbiddenPluginToolName(normalized)) {
          errors.push(`Tool name "${name}" is forbidden for adapter plugins.`);
        }
        if (seenInAdapter.has(normalized)) {
          errors.push(`Duplicate tool name "${name}" inside adapter "${id}".`);
        }
        seenInAdapter.add(normalized);
      }
      if (!description || typeof description !== "string") {
        errors.push(`Tool "${name}" must have a string \`description\`.`);
      }
      if (!inputSchema || typeof inputSchema !== "object") {
        errors.push(`Tool "${name}" must have an \`inputSchema\` object.`);
      }
      if (typeof run !== "function") {
        errors.push(`Tool "${name}" must implement run(args, runtimeOpts).`);
      }
      if (errors.length === 0) {
        frozenTools.push(
          Object.freeze({
            name,
            description,
            inputSchema,
            run,
            ...(annotations && typeof annotations === "object"
              ? { annotations: Object.freeze({ ...annotations }) }
              : {}),
            ...(supportsAsyncJob !== undefined ? { supportsAsyncJob } : {}),
          })
        );
      }
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    snapshot:
      errors.length === 0
        ? { id, agentName, tools: Object.freeze(frozenTools) }
        : null,
  };
}

export function validateAdapterContract(adapter) {
  const { valid, errors } = snapshotAndValidateAdapter(adapter);
  return { valid, errors };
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

  register(adapter, { enabled = true, pluginEntry = null } = {}) {
    // P1-R08: Snapshot once, reject dynamic getters, validate, check collisions, and register from the EXACT same frozen snapshot!
    const check = snapshotAndValidateAdapter(adapter);
    if (!check.valid || !check.snapshot) {
      throw new Error(
        `Adapter contract violation (${adapter?.id || "unknown"}): ${check.errors.join("; ")}`
      );
    }
    const { id, tools: frozenTools } = check.snapshot;
    if (this.adapters.has(id)) {
      throw new Error(`Duplicate adapter id: "${id}".`);
    }
    // Check cross-adapter tool collisions on the frozen snapshot BEFORE mutating Map
    for (const tool of frozenTools) {
      const norm = normalizeToolName(tool.name);
      if (this.toolEntries.has(norm)) {
        throw new Error(`Duplicate adapter tool name: "${tool.name}".`);
      }
    }

    const record = {
      adapter,
      tools: frozenTools,
      enabled: Boolean(enabled),
      pluginEntry: pluginEntry ? path.resolve(pluginEntry) : null,
    };
    this.adapters.set(id, record);
    if (record.enabled) {
      for (const tool of frozenTools) {
        this.toolEntries.set(normalizeToolName(tool.name), { adapter, tool });
      }
    }
    return record;
  }

  unregister(adapterId) {
    const rec = this.adapters.get(adapterId);
    if (!rec) return false;
    // Only remove tool entries owned by this exact adapter (ENG-01 / AB16-005)
    for (const tool of rec.tools) {
      const norm = normalizeToolName(tool.name);
      const entry = this.toolEntries.get(norm);
      if (entry && entry.adapter.id === adapterId) {
        this.toolEntries.delete(norm);
      }
    }
    this.adapters.delete(adapterId);
    return true;
  }

  getAdapter(adapterId) {
    return this.adapters.get(adapterId)?.adapter || null;
  }

  getAdapterRecord(adapterId) {
    const rec = this.adapters.get(adapterId);
    return rec ? { ...rec } : null;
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

  probeAll(
    configResolver = () => ({}),
    { corruptConfig = false, isEnabled = null, forceProbe = false } = {}
  ) {
    const results = [];
    for (const { adapter, enabled, pluginEntry } of this.adapters.values()) {
      const adapterCfg = corruptConfig ? {} : configResolver(adapter.id);
      // P1-R01 + P2-02: Never invoke `adapter.probe()` on disabled adapters or corrupt config,
      // EXCEPT when `init --reprobe` explicitly passes `forceProbe: true` on a healthy config!
      const liveEnabled =
        Boolean(enabled) &&
        !corruptConfig &&
        adapterCfg?.enabled !== false &&
        (typeof isEnabled === "function" ? Boolean(isEnabled(adapter.id, { pluginEntry })) : true);
      const shouldProbe = !corruptConfig && (liveEnabled || Boolean(forceProbe));
      let probe;
      if (!shouldProbe) {
        probe = { ok: false, code: corruptConfig ? "CORRUPT_CONFIG" : "DISABLED" };
      } else {
        try {
          probe = adapter.probe(adapterCfg);
        } catch (err) {
          probe = { ok: false, code: "PROBE_ERROR", error: err?.message || String(err) };
        }
      }
      results.push({
        id: adapter.id,
        agentName: adapter.agentName,
        displayName: adapter.displayName,
        kind: adapter.kind,
        version: adapter.version || "1.13.0",
        enabled: liveEnabled,
        capabilities: adapter.capabilities,
        tools: adapter.tools.map((t) => t.name),
        probe,
      });
    }
    return results;
  }
}
