import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { pathToFileURL } from "node:url";
import { loadBridgeConfig } from "../core/config.mjs";
import { AdapterRegistry } from "../core/registry.mjs";
import { createHeadlessAdapter } from "./cli-headless.mjs";
import { codexAdapter } from "./codex.mjs";
import { dshAdapter } from "./dsh.mjs";
import { antigravityAdapter } from "./antigravity.mjs";
import { claudeCodeAdapter } from "./claude-code.mjs";
import { openAiCompatibleAdapter } from "./openai-compatible.mjs";

export const BUILTIN_ADAPTERS = [
  codexAdapter,
  dshAdapter,
  antigravityAdapter,
  claudeCodeAdapter,
  openAiCompatibleAdapter,
];

let singletonRegistryPromise = null;

/**
 * Normalize external plugin entry (FIX-04 / AB16-003):
 * Supports declarative PluginManifest `{ id, entry, enabled, integrity }` OR legacy path string.
 * Checks `enabled === false` and SHA-256 `integrity` BEFORE calling `import()` so disabled
 * or tampered plugins NEVER execute top-level module code!
 */
export function normalizePluginManifest(rawEntry) {
  if (typeof rawEntry === "string") {
    return {
      id: null,
      entry: rawEntry.trim(),
      enabled: true,
      integrity: null,
    };
  }
  if (!rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) {
    throw new Error("Plugin manifest must be a file path string or manifest object.");
  }
  if (!rawEntry.entry || typeof rawEntry.entry !== "string" || !rawEntry.entry.trim()) {
    throw new Error(`Plugin manifest (${rawEntry.id || "unknown"}) is missing string \`entry\`.`);
  }
  if (rawEntry.enabled !== undefined && typeof rawEntry.enabled !== "boolean") {
    throw new Error(`Plugin manifest (${rawEntry.id || "unknown"}) \`enabled\` must be a boolean.`);
  }
  return {
    id: typeof rawEntry.id === "string" ? rawEntry.id : null,
    entry: rawEntry.entry.trim(),
    enabled: rawEntry.enabled !== false,
    integrity: typeof rawEntry.integrity === "string" ? rawEntry.integrity.trim() : null,
  };
}

export async function loadPluginAdapter(manifestOrPath, cfgAdapters = {}) {
  const manifest = normalizePluginManifest(manifestOrPath);

  // Check manifest & adapter-section disabled state BEFORE executing import() (FIX-04)!
  if (!manifest.enabled) {
    return { skipped: true, reason: "manifest_disabled", manifest };
  }
  if (manifest.id && cfgAdapters?.[manifest.id]?.enabled === false) {
    return { skipped: true, reason: "config_disabled", manifest };
  }

  const abs = path.resolve(manifest.entry);
  if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
    throw new Error(`Plugin entry not found: "${abs}".`);
  }

  // Optional SHA-256 integrity verification BEFORE executing module code (FIX-04)
  const headless = abs.endsWith(".headless.json");
  if (headless && (!manifest.integrity || !manifest.id || !path.isAbsolute(manifest.entry)))
    throw Error("Headless manifest requires id, absolute entry and SHA-256 integrity");
  let rawBytes;
  if (manifest.integrity) {
    rawBytes = fs.readFileSync(abs);
    const actualHash = crypto.createHash("sha256").update(rawBytes).digest("hex");
    const expectedHash = manifest.integrity.replace(/^sha256:/i, "").toLowerCase();
    if (actualHash !== expectedHash) {
      throw new Error(
        `Plugin integrity mismatch for "${abs}": expected sha256:${expectedHash}, got sha256:${actualHash}.`
      );
    }
  }

  // Parse the exact bytes we hashed. Never import a declarative entry as executable JS.
  if (headless) {
    let spec;
    try { spec = JSON.parse(rawBytes.toString("utf8").replace(/^\uFEFF/, "")); }
    catch { throw Error("Invalid headless JSON"); }
    return { skipped: false, adapter: createHeadlessAdapter(manifest.id, spec), manifest };
  }
  const mod = await import(pathToFileURL(abs).href);
  const adapter = mod.default || mod.adapter;
  if (!adapter) {
    throw new Error(`Plugin adapter "${abs}" must export default or named \`adapter\`.`);
  }
  if (manifest.id && adapter.id !== manifest.id) {
    throw new Error(
      `Plugin manifest id "${manifest.id}" does not match exported adapter.id "${adapter.id}".`
    );
  }
  return { skipped: false, adapter, manifest };
}

export async function createDefaultRegistry({ loadExternalPlugins = true, configPath = null } = {}) {
  const cfg = loadBridgeConfig(configPath);
  const registry = new AdapterRegistry();

  for (const adapter of BUILTIN_ADAPTERS) {
    const adapterCfg = cfg.adapters?.[adapter.id];
    const enabled = adapterCfg?.enabled !== false;
    registry.register(adapter, { enabled });
  }

  if (loadExternalPlugins && Array.isArray(cfg.pluginAdapters)) {
    for (const rawPlugin of cfg.pluginAdapters) {
      const label = typeof rawPlugin === "string" ? rawPlugin : rawPlugin?.id || rawPlugin?.entry || "unknown";
      try {
        const loaded = await loadPluginAdapter(rawPlugin, cfg.adapters);
        if (loaded.skipped) continue;
        const pluginCfg = cfg.adapters?.[loaded.adapter.id];
        const enabled = pluginCfg?.enabled !== false;
        registry.register(loaded.adapter, {
          enabled,
          pluginEntry: path.resolve(loaded.manifest.entry),
        });
      } catch (err) {
        registry.recordLoadError(label, err);
        process.stderr.write(
          `[agent-bridge] Failed to load external plugin adapter "${label}": ${err?.message || err}\n`
        );
      }
    }
  }

  return registry;
}

/**
 * Caches the initialization Promise (not just resolved value) to eliminate concurrent double-init (AB16-007).
 */
export function getDefaultRegistry() {
  if (!singletonRegistryPromise) {
    singletonRegistryPromise = createDefaultRegistry().catch((err) => {
      singletonRegistryPromise = null;
      throw err;
    });
  }
  return singletonRegistryPromise;
}

export function resetDefaultRegistry() {
  singletonRegistryPromise = null;
}
