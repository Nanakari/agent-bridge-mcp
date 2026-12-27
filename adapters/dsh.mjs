import fs from "node:fs";
import path from "node:path";
import { redactSecrets } from "../lib/paths.mjs";
import { BridgeError } from "../lib/errors.mjs";
import { getAdapterConfig } from "../core/config.mjs";
import { emitAgentEvent } from "../core/events.mjs";
import {
  DEFAULT_SYNC_TIMEOUT_SEC,
  MAX_STDOUT_BYTES,
  assertCallGuard,
  enforceSandboxPolicy,
  resolveWorkingDir,
  buildChildEnv,
  computeDeadline,
  runSubprocess,
  createManagedWorktree,
  safeCleanupEmptyWorktree,
  finalizeWorktreeAfterRun,
  writeCallLog,
  truncateIfNeeded,
  withCrossProcessSessionLock,
  getCallerInfo,
  createTempFilePath,
} from "../core/execution.mjs";

export function resolveDshEntry(adapterCfg = null) {
  const cfg = adapterCfg || getAdapterConfig("dsh");
  const dshExe =
    process.env.AGENT_BRIDGE_DSH_EXE || cfg?.executable || "D:\\DSH\\App\\DeepSeek Harness.exe";
  const dshCli =
    process.env.AGENT_BRIDGE_DSH_CLI ||
    cfg?.script ||
    "D:\\DSH\\App\\resources\\app.asar\\dsh\\node_modules\\@deepseek-ai\\dsh-desktop-host\\lib\\cli.js";
  const dshHome =
    process.env.AGENT_BRIDGE_DSH_HOME || cfg?.home || process.env.DSH_HOME || "D:\\DSH\\data";

  if (fs.existsSync(dshExe)) {
    return {
      ok: true,
      mode: "electron-node",
      executable: dshExe,
      script: dshCli,
      dshHome,
    };
  }
  return {
    ok: false,
    code: "ENTRY_NOT_FOUND",
    error: `DSH executable not found at "${dshExe}". Configure adapters.dsh.executable in bridge.config.json or set AGENT_BRIDGE_DSH_EXE.`,
    dshHome,
  };
}

function getDesktopPatchPath(dshHome) {
  const desktopPatch = path.join(dshHome, "profiles", "desktop", "cordis.patch.yml");
  if (fs.existsSync(desktopPatch)) return desktopPatch;
  const webPatch = path.join(dshHome, "profiles", "web", "cordis.patch.yml");
  if (fs.existsSync(webPatch)) return webPatch;
  return null;
}

function stripYamlQuotes(str) {
  const t = (str || "").trim();
  if (t.length >= 2 && t.startsWith("'") && t.endsWith("'")) {
    // YAML single-quoted string: '' decodes to literal '
    return t.slice(1, -1).replace(/''/g, "'");
  }
  if (t.length >= 2 && t.startsWith('"') && t.endsWith('"')) {
    return t
      .slice(1, -1)
      .replace(/\\(["\\/bfnrt])/g, (_m, ch) => {
        if (ch === "n") return "\n";
        if (ch === "r") return "\r";
        if (ch === "t") return "\t";
        if (ch === "b") return "\b";
        if (ch === "f") return "\f";
        return ch;
      });
  }
  return t;
}

function sanitizePublicOrigin(urlStr) {
  try {
    const u = new URL(String(urlStr || "").trim());
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    if (u.username || u.password) return null;
    return u.origin;
  } catch {
    return null;
  }
}

function stripYamlInlineComment(line) {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === "'" && !inDouble) {
      if (inSingle && line[i + 1] === "'") {
        i++; // escaped single quote inside single-quoted YAML scalar
      } else {
        inSingle = !inSingle;
      }
    } else if (ch === '"' && !inSingle && line[i - 1] !== "\\") {
      inDouble = !inDouble;
    } else if (ch === "#" && !inSingle && !inDouble) {
      if (i === 0 || /\s/.test(line[i - 1])) {
        return line.slice(0, i);
      }
    }
  }
  return line;
}

function parseYamlKeyValue(trimmed) {
  const m = trimmed.match(/^(?:"([^"]+)"|'((?:[^']|'')+)'|([A-Za-z0-9_.-]+))\s*:(.*)$/);
  if (!m) return null;
  const key = m[1] || (m[2] ? m[2].replace(/''/g, "'") : m[3]);
  const rawVal = (m[4] || "").trim();
  return { key, rawVal };
}

function isSensitiveYamlKey(key) {
  return /(?:api[_-]?key|secret|token|password|authorization|credential|header)/i.test(String(key || ""));
}

function isYamlBlockScalarStart(rawVal) {
  // YAML 1.2 block scalar header supports optional anchors (&a) and tags (!tag, !!str, !<uri>)
  // in any order before `|` or `>`, plus chomping-then-indent (`|-2`) or indent-then-chomping (`|2-`).
  return /^(?:(?:&[^\s,[\]{}]+|!(?:<[^>]+>|[^\s,[\]{}]*))\s+)*[|>](?:[+-]\d*|\d+[+-]?)?$/.test(
    String(rawVal || "").trim()
  );
}

function extractYamlAfterUnquotedColon(trimmed) {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (ch === "'" && !inDouble) {
      if (inSingle && trimmed[i + 1] === "'") {
        i++;
      } else {
        inSingle = !inSingle;
      }
    } else if (ch === '"' && !inSingle && trimmed[i - 1] !== "\\") {
      inDouble = !inDouble;
    } else if (ch === ":" && !inSingle && !inDouble) {
      if (i + 1 === trimmed.length || /\s/.test(trimmed[i + 1])) {
        return trimmed.slice(i + 1).trim();
      }
    }
  }
  return null;
}

/**
 * Zero-dependency indent-stack parser for DSH `cordis.patch.yml` (v1.13).
 *
 * Security & correctness guarantees (P0-01, P1-01):
 * - Never returns raw `baseURL`, `apiKey`, `headers`, or credentials (only safe public `origin` without userinfo/query/fragment).
 * - Tracks exact indent path stack so nested keys (e.g. `other.model`, `compat.models`) never pollute top-level fields.
 * - Properly skips YAML block scalars (`|`, `>`), decodes single/double quotes, handles post-positioned `disabled: true`,
 *   supports zero-extra-indent YAML sequences under `models:`, and deterministically overrides duplicate providers.
 * - Marks `parseStatus: "partial"` on `!!js` tags or unsupported flow collections.
 */
function splitDshTopLevelBlocks(raw) {
  const lines = String(raw || "").split(/\r?\n/);
  let hasDynamicJs = false;
  let hasUnsupportedSyntax = false;

  // P1-04: Unified top-level YAML block splitter used by BOTH discovery (`parseDshCordisPatch`)
  // and execution (`buildDshHeadlessPatch`), supporting `id`/`disabled` in ANY field position!
  const blocks = [];
  let curBlock = null;
  let skipBlockScalarIndent = -1;

  for (let idx = 0; idx < lines.length; idx++) {
    const rawLine = lines[idx];
    const lineIndent = rawLine.length - rawLine.trimStart().length;

    if (skipBlockScalarIndent >= 0) {
      if (rawLine.trim() === "" || lineIndent > skipBlockScalarIndent) {
        continue;
      }
      skipBlockScalarIndent = -1;
    }

    const cleaned = stripYamlInlineComment(rawLine);
    const trimmed = cleaned.trim();
    if (!trimmed) continue;

    if (/!!js\b/i.test(trimmed)) {
      hasDynamicJs = true;
    }

    const indent = cleaned.length - cleaned.trimStart().length;
    if (indent === 0 && trimmed.startsWith("-")) {
      if (curBlock) {
        curBlock.endLine = idx - 1;
      }
      const rest = trimmed.slice(1).trim();
      const firstKeyIndent = rest ? trimmed.length - trimmed.slice(1).trimStart().length : -1;
      curBlock = {
        id: null,
        disabled: false,
        startLine: idx,
        endLine: lines.length - 1,
        fieldIndent: firstKeyIndent,
        lines: [],
      };
      blocks.push(curBlock);
      const kv = parseYamlKeyValue(rest);
      if (kv) {
        if (kv.key === "id" && kv.rawVal) curBlock.id = stripYamlQuotes(kv.rawVal);
        else if (kv.key === "disabled" && kv.rawVal) {
          curBlock.disabled = stripYamlQuotes(kv.rawVal).toLowerCase() === "true";
        }
      }
      continue;
    }
    if (!curBlock) continue;

    // Detect block scalars early (including tagged/anchored keys like `!!str apiKey: !!str |2-`,
    // `&key apiKey: |2-`, explicit-key values `: |2-`, AND sequence-item block scalars `- |2-`)
    // so indented scalar content can never leak into public fields.
    const isSeqLine = trimmed.startsWith("-");
    const candidateLine = isSeqLine ? trimmed.slice(1).trim() : trimmed;
    const kvCheck = parseYamlKeyValue(candidateLine);
    const afterColon = kvCheck ? kvCheck.rawVal : extractYamlAfterUnquotedColon(candidateLine);
    const isSeqBlockScalar = isSeqLine && isYamlBlockScalarStart(candidateLine);
    if ((afterColon !== null && isYamlBlockScalarStart(afterColon)) || isSeqBlockScalar) {
      if (!kvCheck && !isSeqBlockScalar) hasUnsupportedSyntax = true;
      if (isSeqLine && !isSeqBlockScalar) {
        // Preserve the sequence item boundary (`-`) AND exact inlineKeyIndent so multi-space
        // sibling keys (e.g. `-  apiKey: |2-\n     SECRET\n   id: shared`) stay scoped cleanly!
        const inlineKeyIndent = indent + (trimmed.length - trimmed.slice(1).trimStart().length);
        curBlock.lines.push({ indent, trimmed: "-", inlineKeyIndent });
        skipBlockScalarIndent = inlineKeyIndent;
      } else {
        skipBlockScalarIndent = indent;
      }
      continue;
    }

    if (curBlock.fieldIndent === -1 && indent > 0 && !trimmed.startsWith("-")) {
      curBlock.fieldIndent = indent;
    }
    if (indent === curBlock.fieldIndent && !trimmed.startsWith("-")) {
      const kv = parseYamlKeyValue(trimmed);
      if (kv) {
        if (kv.key === "id" && kv.rawVal) curBlock.id = stripYamlQuotes(kv.rawVal);
        else if (kv.key === "disabled" && kv.rawVal) {
          curBlock.disabled = stripYamlQuotes(kv.rawVal).toLowerCase() === "true";
        }
      }
    }
    curBlock.lines.push({ indent, trimmed });
  }

  return { lines, blocks, hasDynamicJs, hasUnsupportedSyntax };
}

export function parseDshCordisPatch(raw) {
  const split = splitDshTopLevelBlocks(raw);
  const blocks = split.blocks;
  const hasDynamicJs = split.hasDynamicJs;
  let hasUnsupportedSyntax = split.hasUnsupportedSyntax;
  const warnings = [];

  let defaultProvider = null;
  let defaultModel = null;
  let defaultReasoningEffort = null;
  const providersMap = new Map();

  for (const block of blocks) {
    if (block.disabled) continue;

    if (block.id === "agent-default-model") {
      const pathStack = []; // [{ indent, key }]
      let skipSubtreeIndent = -1;
      for (const { indent, trimmed } of block.lines) {
        if (skipSubtreeIndent >= 0) {
          // R5-01: YAML allows zero-extra-indent sequences (`- ...` at same indent as mapping key)
          // under skipped sensitive/unsupported keys — keep skipping them and all nested children!
          if (indent > skipSubtreeIndent || (indent === skipSubtreeIndent && trimmed.startsWith("-"))) {
            continue;
          }
          skipSubtreeIndent = -1;
        }
        while (pathStack.length > 0 && pathStack[pathStack.length - 1].indent >= indent) {
          pathStack.pop();
        }
        if (trimmed.startsWith("-")) continue;
        const kv = parseYamlKeyValue(trimmed);
        if (!kv) {
          // P0-01: Conservatively skip entire indented subtree under unsupported YAML key syntax
          // (e.g. `!!str key:`, `&anchor key:`, explicit `? key` / `: value`) so inner lines never leak.
          hasUnsupportedSyntax = true;
          skipSubtreeIndent = indent;
          continue;
        }
        if (isSensitiveYamlKey(kv.key)) {
          skipSubtreeIndent = indent;
          continue;
        }
        const parentPath = pathStack.map((p) => p.key).join(".");
        if (!kv.rawVal) {
          pathStack.push({ indent, key: kv.key });
          continue;
        }
        if (parentPath === "" && kv.key === "config" && kv.rawVal) {
          // P1-R08: Flow mapping like `config: {provider: a, model: b}` is unsupported -> mark partial
          hasUnsupportedSyntax = true;
          continue;
        }
        if (parentPath === "config") {
          if (kv.key === "provider") defaultProvider = stripYamlQuotes(kv.rawVal);
          else if (kv.key === "model") defaultModel = stripYamlQuotes(kv.rawVal);
          else if (kv.key === "reasoningEffort") defaultReasoningEffort = stripYamlQuotes(kv.rawVal);
        }
      }
      continue;
    }

    if (block.id === "llm-pi-ai") {
      const pathStack = []; // [{ indent, key }]
      let skipSubtreeIndent = -1;
      let skipSameIndentSeq = false;
      const startSkip = (targetIndent, includeSameIndentSeq = true) => {
        skipSubtreeIndent = targetIndent;
        skipSameIndentSeq = includeSameIndentSeq;
      };
      let currentProvider = null;
      let modelsSeqIndent = -1; // indent of `models:` key
      let modelItemIndent = -1; // indent of `- ...` item
      let modelFieldIndent = -1; // R7-01: dynamic indent of direct model mapping fields (supports `-  key:` & next-line indent)
      let currentModel = null;
      let modelSubSection = null; // "input" | "reasoningEfforts" | null
      let modelSubIndent = -1;

      const finalizeModel = () => {
        if (currentProvider && currentModel && currentModel.id) {
          currentProvider.models.push(currentModel);
        }
        currentModel = null;
        modelFieldIndent = -1;
        modelSubSection = null;
        modelSubIndent = -1;
      };

      for (const { indent, trimmed, inlineKeyIndent: pass1InlineKeyIndent } of block.lines) {
        if (skipSubtreeIndent >= 0) {
          // R5-01 + R6-01: Keep skipping zero-extra-indent sequences ONLY when skipping a mapping key
          // (`skipSameIndentSeq === true`), NEVER when skipping a broken sequence item (so sibling models survive!).
          if (
            indent > skipSubtreeIndent ||
            (skipSameIndentSeq && indent === skipSubtreeIndent && trimmed.startsWith("-"))
          ) {
            continue;
          }
          skipSubtreeIndent = -1;
          skipSameIndentSeq = false;
        }

        // Handle active `models:` sequence (supports both indented and zero-extra-indent YAML sequences!)
        if (modelsSeqIndent >= 0) {
          const isSeqItemHere =
            trimmed.startsWith("-") &&
            ((modelItemIndent === -1 && indent >= modelsSeqIndent) || indent === modelItemIndent);
          const stillInsideModels =
            isSeqItemHere ||
            (modelItemIndent >= 0 && indent > modelItemIndent) ||
            (modelItemIndent === -1 && indent > modelsSeqIndent);

          if (!stillInsideModels) {
            finalizeModel();
            modelsSeqIndent = -1;
            modelItemIndent = -1;
          } else {
            // P1-R08: Allow zero-extra-indent YAML sequences for `input:` (same indent as `input:` key!)
            const isZeroIndentInputItem =
              modelSubSection === "input" && trimmed.startsWith("-") && indent === modelSubIndent;
            if (modelSubSection && indent <= modelSubIndent && !isZeroIndentInputItem) {
              modelSubSection = null;
              modelSubIndent = -1;
            }
            if (isZeroIndentInputItem) {
              const val = stripYamlQuotes(trimmed.slice(1).trim());
              if (val && currentModel && !currentModel.input.includes(val)) currentModel.input.push(val);
              continue;
            }
            if (isSeqItemHere) {
              finalizeModel();
              modelItemIndent = indent;
              currentModel = {
                id: null,
                name: null,
                provider: currentProvider.id,
                providerDisplayName: currentProvider.displayName,
                contextWindow: null,
                input: [],
                reasoningEfforts: [],
                isDefault: false,
              };
              const rest = trimmed.slice(1).trim();
              if (Number.isInteger(pass1InlineKeyIndent) && pass1InlineKeyIndent > indent) {
                modelFieldIndent = pass1InlineKeyIndent;
              } else if (rest) {
                modelFieldIndent = indent + (trimmed.length - trimmed.slice(1).trimStart().length);
              }
              if (rest.startsWith("{") || rest.startsWith("[")) {
                hasUnsupportedSyntax = true;
                startSkip(indent, false);
                continue;
              }
              if (rest) {
                const kv = parseYamlKeyValue(rest);
                if (!kv) {
                  hasUnsupportedSyntax = true;
                  startSkip(indent, false);
                  continue;
                }
                if (isSensitiveYamlKey(kv.key)) {
                  // R6-01 + R7-01: Inline sensitive key on a model sequence item (including multi-space `-  apiKey:`)
                  // skips only children of `apiKey`, preserving sibling fields AND subsequent sibling models!
                  startSkip(modelFieldIndent, true);
                  continue;
                }
                if (kv.key === "id" && kv.rawVal) currentModel.id = stripYamlQuotes(kv.rawVal);
                else if (kv.key === "name" && kv.rawVal) currentModel.name = stripYamlQuotes(kv.rawVal);
              }
              continue;
            }
            if (!currentModel) continue;

            if (modelSubSection === "input" && indent > modelSubIndent) {
              if (trimmed.startsWith("-")) {
                const val = stripYamlQuotes(trimmed.slice(1).trim());
                if (val && !currentModel.input.includes(val)) currentModel.input.push(val);
              }
              continue;
            }
            if (modelSubSection === "reasoningEfforts" && indent > modelSubIndent) {
              const kv = parseYamlKeyValue(trimmed);
              if (kv && kv.key && !currentModel.reasoningEfforts.includes(kv.key)) {
                currentModel.reasoningEfforts.push(kv.key);
              }
              continue;
            }

            // Direct model fields only (dynamic first-level field indent inside model item; skip deeper nested blocks like `compat`)
            if (modelFieldIndent === -1 && indent > modelItemIndent) {
              modelFieldIndent = indent;
            }
            if (indent === modelFieldIndent) {
              const kv = parseYamlKeyValue(trimmed);
              if (!kv) {
                hasUnsupportedSyntax = true;
                startSkip(indent, true);
                continue;
              }
              if (isSensitiveYamlKey(kv.key)) {
                startSkip(indent, true);
                continue;
              }
              if (kv.key === "id" && kv.rawVal) {
                currentModel.id = stripYamlQuotes(kv.rawVal);
              } else if (kv.key === "name" && kv.rawVal) {
                currentModel.name = stripYamlQuotes(kv.rawVal);
              } else if (kv.key === "contextWindow" && kv.rawVal) {
                const num = Number(stripYamlQuotes(kv.rawVal));
                if (Number.isFinite(num) && num > 0) currentModel.contextWindow = Math.floor(num);
              } else if (kv.key === "input") {
                if (!kv.rawVal) {
                  modelSubSection = "input";
                  modelSubIndent = indent;
                } else if (kv.rawVal.startsWith("[") && kv.rawVal.endsWith("]")) {
                  const inner = kv.rawVal.slice(1, -1).trim();
                  if (inner) {
                    for (const part of inner.split(",")) {
                      const val = stripYamlQuotes(part);
                      if (val && !currentModel.input.includes(val)) currentModel.input.push(val);
                    }
                  }
                }
              } else if (kv.key === "reasoningEfforts") {
                if (!kv.rawVal) {
                  modelSubSection = "reasoningEfforts";
                  modelSubIndent = indent;
                } else if (kv.rawVal !== "{}") {
                  hasUnsupportedSyntax = true;
                }
              }
            }
            continue;
          }
        }

        // Regular indent-stack traversal outside `models:`
        while (pathStack.length > 0 && pathStack[pathStack.length - 1].indent >= indent) {
          const popped = pathStack.pop();
          if (popped && pathStack.map((p) => p.key).join(".") === "config.providers") {
            currentProvider = null;
          }
        }
        if (trimmed.startsWith("-")) continue;

        const kv = parseYamlKeyValue(trimmed);
        if (!kv) {
          // P0-01: Conservatively skip entire indented subtree under unsupported YAML key syntax
          // (e.g. `!!str key:`, `&anchor key:`, explicit `? key` / `: value`) so inner lines never leak.
          hasUnsupportedSyntax = true;
          startSkip(indent, true);
          continue;
        }

        const parentPath = pathStack.map((p) => p.key).join(".");

        // P1-R03 + P0-R01: Provider IDs directly under `config.providers` (e.g. `tokenhub`) MUST NOT be skipped
        // by sensitive-key filtering; for actual config properties, ALWAYS skip the entire indented subtree
        // (even when `rawVal` has a tag/anchor/scalar) so multiline/tagged secret values never leak!
        if (parentPath !== "config.providers" && isSensitiveYamlKey(kv.key)) {
          startSkip(indent, true);
          continue;
        }

        // Entering `config` or `config.providers`
        if (parentPath === "" && kv.key === "config" && !kv.rawVal) {
          pathStack.push({ indent, key: "config" });
          continue;
        }
        if (parentPath === "config" && kv.key === "providers") {
          if (!kv.rawVal) {
            pathStack.push({ indent, key: "providers" });
          } else if (kv.rawVal !== "{}") {
            hasUnsupportedSyntax = true;
          }
          continue;
        }

        // Exact provider declaration directly under `config.providers`
        if (parentPath === "config.providers") {
          const pid = stripYamlQuotes(kv.key);
          if (kv.rawVal === "{}") {
            // Deterministic empty override
            providersMap.set(pid, {
              id: pid,
              displayName: pid,
              api: null,
              origin: null,
              disabled: false,
              models: [],
            });
            currentProvider = null;
            continue;
          }
          if (kv.rawVal) {
            hasUnsupportedSyntax = true;
            continue;
          }
          // Deterministic override if duplicate provider key appears later in patch
          const pObj = {
            id: pid,
            displayName: pid,
            api: null,
            origin: null,
            disabled: false,
            models: [],
          };
          providersMap.set(pid, pObj);
          currentProvider = pObj;
          pathStack.push({ indent, key: pid });
          continue;
        }

        // Exact provider direct properties (`config.providers.<pid>`)
        if (
          pathStack.length === 3 &&
          pathStack[0].key === "config" &&
          pathStack[1].key === "providers" &&
          currentProvider
        ) {
          if (kv.key === "models") {
            if (!kv.rawVal) {
              currentProvider.models = [];
              modelsSeqIndent = indent;
              modelItemIndent = -1;
            } else if (kv.rawVal === "[]") {
              currentProvider.models = [];
            } else {
              hasUnsupportedSyntax = true;
            }
            continue;
          }
          if (!kv.rawVal) {
            // Nested object like `compat:` / `headers:` under provider -> track on stack so its inner keys (e.g. `compat.models`) are NEVER confused with provider fields
            pathStack.push({ indent, key: kv.key });
            continue;
          }
          if (kv.key === "displayName") {
            currentProvider.displayName = stripYamlQuotes(kv.rawVal);
          } else if (kv.key === "api") {
            currentProvider.api = stripYamlQuotes(kv.rawVal);
          } else if (kv.key === "baseURL" || kv.key === "baseUrl") {
            // P0-01: NEVER store raw URL (may contain userinfo/query token); store sanitized origin only
            currentProvider.origin = sanitizePublicOrigin(stripYamlQuotes(kv.rawVal));
          } else if (kv.key === "disabled") {
            currentProvider.disabled = stripYamlQuotes(kv.rawVal).toLowerCase() === "true";
          }
          continue;
        }

        // Deeper nested maps -> keep stack accurate
        if (!kv.rawVal) {
          pathStack.push({ indent, key: kv.key });
        }
      }
      finalizeModel();
    }
  }

  if (hasDynamicJs) {
    warnings.push("Detected `!!js` dynamic YAML expressions in cordis.patch.yml; static model list may be partial.");
  }
  if (hasUnsupportedSyntax) {
    warnings.push("Detected unsupported YAML flow collections in cordis.patch.yml; static model list may be partial.");
  }

  const providers = [];
  const disabledProviders = [];
  const catalog = [];
  const flatModels = [];
  const seenFlat = new Set();

  for (const p of providersMap.values()) {
    if (p.disabled) disabledProviders.push(p.id);
    const normalizedModels = [];
    for (const m of p.models) {
      const isDef = Boolean(
        !p.disabled && defaultProvider && defaultModel && p.id === defaultProvider && m.id === defaultModel
      );
      const item = {
        id: m.id,
        name: m.name || m.id,
        provider: p.id,
        providerDisplayName: p.displayName || p.id,
        contextWindow: m.contextWindow,
        input: m.input,
        reasoningEfforts: m.reasoningEfforts,
        isDefault: isDef,
        disabled: Boolean(p.disabled),
      };
      normalizedModels.push(item);
      if (!p.disabled) {
        catalog.push(item);
        if (!seenFlat.has(m.id)) {
          seenFlat.add(m.id);
          flatModels.push(m.id);
        }
      }
    }
    // Public DTO: strictly NO raw baseUrl / apiKey / headers!
    providers.push({
      id: p.id,
      displayName: p.displayName || p.id,
      api: p.api,
      origin: p.origin,
      disabled: Boolean(p.disabled),
      models: normalizedModels,
    });
  }

  return {
    provider: defaultProvider,
    model: defaultModel,
    reasoningEffort: defaultReasoningEffort,
    models: flatModels,
    providers,
    disabledProviders,
    catalog,
    parseStatus: hasDynamicJs || hasUnsupportedSyntax ? "partial" : "ok",
    warnings,
  };
}

export function inspectDshModelDefaults(adapterCfg = null) {
  const { dshHome } = resolveDshEntry(adapterCfg);
  const patchPath = getDesktopPatchPath(dshHome);
  if (!patchPath) {
    return {
      patchPath: null,
      provider: null,
      model: null,
      reasoningEffort: null,
      models: [],
      providers: [],
      disabledProviders: [],
      catalog: [],
      parseStatus: "missing",
      warnings: [],
    };
  }
  const raw = fs.readFileSync(patchPath, "utf8");
  const parsed = parseDshCordisPatch(raw);
  return {
    patchPath,
    ...parsed,
  };
}

/**
 * Resolve effective DSH provider + model BEFORE execution so the job's model identity
 * is frozen at start time (preventing drift if desktop default changes mid-run).
 *
 * Strict routing guarantees (P1-02):
 * - Rejects explicitly disabled providers.
 * - Rejects ambiguous models when default provider is NOT in the matching provider set (`AMBIGUOUS_MODEL`).
 * - Rejects explicit provider with no enabled models instead of silently borrowing another provider's default model.
 * - Never auto-routes to a disabled default provider.
 */
export function resolveDshModelSelection({ provider, model } = {}, adapterCfg = null) {
  const defaults = inspectDshModelDefaults(adapterCfg);
  const reqProvider = provider ? String(provider).trim() : null;
  const reqModel = model ? String(model).trim() : null;
  const disabledSet = new Set(defaults.disabledProviders || []);
  const declaredProviderIds = new Set((defaults.providers || []).map((p) => p.id));

  if (reqProvider && disabledSet.has(reqProvider)) {
    throw new BridgeError(
      "INVALID_ARGUMENTS",
      `DSH provider "${reqProvider}" is disabled in cordis.patch.yml.`
    );
  }

  let resolvedProvider = reqProvider || null;
  let resolvedModel = reqModel || null;
  let modelSource = "unknown";

  if (reqModel && reqProvider) {
    modelSource = "explicit_arg";
  } else if (reqModel && !reqProvider) {
    const matches = (defaults.catalog || []).filter((m) => m.id === reqModel && !m.disabled);
    const uniqueProviders = [...new Set(matches.map((m) => m.provider))];
    if (uniqueProviders.length === 1) {
      resolvedProvider = uniqueProviders[0];
      modelSource = "explicit_model_inferred_provider";
    } else if (uniqueProviders.length > 1) {
      if (defaults.provider && uniqueProviders.includes(defaults.provider) && !disabledSet.has(defaults.provider)) {
        resolvedProvider = defaults.provider;
        modelSource = "explicit_model_default_provider";
      } else {
        throw new BridgeError(
          "AMBIGUOUS_MODEL",
          `DSH model "${reqModel}" exists in multiple providers (${uniqueProviders.join(", ")}). Specify \`provider\` explicitly to avoid routing to an unintended subscription.`
        );
      }
    } else if (defaults.provider && !disabledSet.has(defaults.provider)) {
      resolvedProvider = defaults.provider;
      modelSource = "explicit_model_default_provider";
    } else {
      // P1-03: Never accept an explicit model with `resolvedProvider=null` (which Headless Patch would drop!)
      throw new BridgeError(
        "INVALID_ARGUMENTS",
        `DSH model "${reqModel}" was not found in cordis.patch.yml and no enabled default provider is configured. Specify \`provider\` explicitly.`
      );
    }
  } else if (!reqModel && reqProvider) {
    const provModels = (defaults.catalog || []).filter((m) => m.provider === reqProvider && !m.disabled);
    if (defaults.provider === reqProvider && defaults.model) {
      resolvedModel = defaults.model;
      modelSource = "resolved_config";
    } else if (provModels.length > 0) {
      resolvedModel = provModels[0].id;
      modelSource = "resolved_config";
    } else if (declaredProviderIds.has(reqProvider)) {
      throw new BridgeError(
        "INVALID_ARGUMENTS",
        `DSH provider "${reqProvider}" has no enabled models configured in cordis.patch.yml.`
      );
    } else {
      throw new BridgeError(
        "INVALID_ARGUMENTS",
        `DSH provider "${reqProvider}" was not found in cordis.patch.yml and no \`model\` was specified. Specify \`model\` explicitly.`
      );
    }
  } else {
    if (defaults.provider && disabledSet.has(defaults.provider)) {
      throw new BridgeError(
        "INVALID_ARGUMENTS",
        `DSH default provider "${defaults.provider}" is disabled in cordis.patch.yml. Specify an enabled provider/model explicitly.`
      );
    }
    resolvedProvider = defaults.provider || null;
    resolvedModel = defaults.model || null;
    modelSource = resolvedModel ? "resolved_config" : "unknown";
  }

  return {
    defaults,
    requestedProvider: reqProvider,
    requestedModel: reqModel,
    resolvedProvider,
    resolvedModel,
    modelSource,
  };
}

export function buildDshHeadlessPatch(
  dshHome,
  { provider, model, frozen = false } = {}
) {
  const linesOut = [
    "- id: credentials",
    '  name: "@deepseek-ai/dsh-credentials-local"',
    "  disabled: false",
  ];

  const sourcePatchPath = getDesktopPatchPath(dshHome);
  let hasDefaultModelBlock = false;

  if (sourcePatchPath) {
    const raw = fs.readFileSync(sourcePatchPath, "utf8");
    const parsed = parseDshCordisPatch(raw);
    // P1-04: Reuse the exact same unified YAML block splitter so blocks with `id` in any field position
    // (e.g. `- name: demo\n  id: llm-pi-ai`) and `disabled: true` match discovery 100%!
    const { lines, blocks } = splitDshTopLevelBlocks(raw);
    const llmBlock = [];
    const defaultModelBlock = [];

    for (const block of blocks) {
      if (block.disabled) continue;
      if (block.id === "llm-pi-ai") {
        llmBlock.push(...lines.slice(block.startLine, block.endLine + 1));
      } else if (block.id === "agent-default-model") {
        defaultModelBlock.push(...lines.slice(block.startLine, block.endLine + 1));
      }
    }

    if (llmBlock.length > 0) linesOut.push(...llmBlock);

    // P1-R03 + P1-R06: When frozen identity was passed OR caller explicitly specified provider without model,
    // NEVER silently borrow a different provider's desktop default model!
    const finalProvider = provider || (frozen ? null : parsed.provider);
    const finalModel =
      model || (frozen || (provider && provider !== parsed.provider) ? null : parsed.model);
    if (finalProvider && finalModel) {
      hasDefaultModelBlock = true;
      linesOut.push(
        "- id: agent-default-model",
        '  name: "@deepseek-ai/dsh-agent-default-model"',
        "  config:",
        `    provider: ${JSON.stringify(finalProvider)}`,
        `    model: ${JSON.stringify(finalModel)}`
      );
    } else if (!frozen && !provider && !model && defaultModelBlock.length > 0) {
      hasDefaultModelBlock = true;
      linesOut.push(...defaultModelBlock);
    }
  }

  if (!hasDefaultModelBlock && provider && model) {
    linesOut.push(
      "- id: agent-default-model",
      '  name: "@deepseek-ai/dsh-agent-default-model"',
      "  config:",
      `    provider: ${JSON.stringify(provider)}`,
      `    model: ${JSON.stringify(model)}`
    );
  }

  const tmpPath = createTempFilePath("dsh-patch", "yml");
  fs.writeFileSync(tmpPath, linesOut.join("\n") + "\n", "utf8");
  return tmpPath;
}

export async function runDshHeadless(params, runtimeOpts = {}) {
  const cleanSid = params?.session_id ? String(params.session_id).trim() : "";
  const { deadlineMs: localDeadline } = computeDeadline(
    params?.timeout_sec,
    Boolean(runtimeOpts.allowLongTimeout)
  );
  const deadlineMs = Math.min(localDeadline, runtimeOpts.deadlineMs ?? Infinity);
  const sanitizedParams = { ...params };
  if (cleanSid) sanitizedParams.session_id = cleanSid;
  else delete sanitizedParams.session_id;
  return await withCrossProcessSessionLock(
    "dsh",
    cleanSid,
    runtimeOpts.signal || null,
    ({ signal }) =>
      runDshHeadlessImpl(sanitizedParams, { ...runtimeOpts, signal, deadlineMs }),
    { deadlineMs }
  );
}

async function runDshHeadlessImpl(
  {
    prompt,
    cwd,
    session_id,
    model,
    provider,
    sandbox,
    permission_mode,
    worktree = false,
    add_dirs = [],
    timeout_sec,
  },
  runtimeOpts = {}
) {
  assertCallGuard("dsh");
  if (!prompt || typeof prompt !== "string" || !prompt.trim()) {
    throw new Error("`prompt` is required and must be a non-empty string.");
  }

  const requestedMode = sandbox || permission_mode || "read-only";
  const effectiveSandbox = enforceSandboxPolicy(requestedMode);
  if (worktree && effectiveSandbox === "read-only") {
    throw new Error(
      `worktree=true is disallowed in read-only sandbox. Pass sandbox="workspace-write" when delegating edits.`
    );
  }

  const baseWorkdir = resolveWorkingDir(cwd);
  const entry = resolveDshEntry();
  if (!entry.ok) {
    throw new Error(`${entry.code}: ${entry.error}`);
  }

  let effectiveCwd = baseWorkdir;
  let createdWorktree = null;
  let tmpPatch = null;
  const extraDirs = [];
  if (Array.isArray(add_dirs)) {
    for (const d of add_dirs) {
      if (d) extraDirs.push(resolveWorkingDir(String(d)));
    }
  }

  const parsed = {
    sessionId: null,
    observedModel: null,
    observedProvider: null,
    sawFinal: false,
    errorMessage: null,
    finalText: null,
    reason: null,
    textChunks: [],
    textBytes: 0,
    usage: null,
  };

  const onStdoutLine = (rawLine) => {
    const line = rawLine.trim();
    if (!line || !line.startsWith("{")) return;
    try {
      const evt = JSON.parse(line);
      emitAgentEvent(runtimeOpts, "dsh", evt);
      if (evt.model && typeof evt.model === "string" && evt.model.trim()) {
        parsed.observedModel = evt.model.trim();
        // P2-R02: Always reset observedProvider when observedModel updates so prior-event provider never mixes with a new model!
        parsed.observedProvider =
          evt.provider && typeof evt.provider === "string" && evt.provider.trim()
            ? evt.provider.trim()
            : null;
      }
      if (evt.sessionId) {
        const cleanSid = String(evt.sessionId).trim();
        if (cleanSid) {
          if (!parsed.sessionId) parsed.sessionId = cleanSid;
          // P1-06: Always route observed sessionId through onSessionId guard!
          try {
            runtimeOpts.onSessionId?.(cleanSid, { resumable: true, resumeTarget: "dsh_run" });
          } catch {}
        }
      }
      if (evt.type === "error" && evt.message) {
        parsed.errorMessage = String(evt.message).slice(0, 8192);
      } else if (evt.type === "text" && typeof evt.text === "string") {
        const bytes = Buffer.byteLength(evt.text, "utf8");
        if (parsed.textBytes + bytes <= MAX_STDOUT_BYTES) {
          parsed.textChunks.push(evt.text);
          parsed.textBytes += bytes;
        }
      } else if (evt.type === "final") {
        parsed.sawFinal = true;
        if (evt.sessionId && !parsed.sessionId) parsed.sessionId = String(evt.sessionId).trim();
        if (typeof evt.text === "string") {
          parsed.finalText =
            Buffer.byteLength(evt.text, "utf8") <= MAX_STDOUT_BYTES
              ? evt.text
              : evt.text.slice(0, MAX_STDOUT_BYTES);
        }
        if (evt.reason) parsed.reason = evt.reason;
      } else if (evt.type === "status" && evt.phase === "step_end") {
        // A per-step field missing anywhere cannot establish a job-wide total.
        const totals = {};
        for (const key of ["inputTokens", "outputTokens", "totalTokens", "cacheReadTokens"]) {
          const value = evt.usage?.[key];
          const prior = parsed.usage === null ? 0 : parsed.usage[key];
          totals[key] = prior !== null && Number.isSafeInteger(value) && value >= 0 ? prior + value : null;
        }
        parsed.usage = totals;
      }
    } catch {}
  };

  try {
    if (worktree) {
      createdWorktree = await createManagedWorktree(baseWorkdir, "dsh", {
        signal: runtimeOpts.signal || null,
        jobId: runtimeOpts.jobId || null,
        onEvent: runtimeOpts.onEvent,
      });
      effectiveCwd = createdWorktree.path;
      if (!extraDirs.includes(createdWorktree.gitCommonDir)) {
        extraDirs.push(createdWorktree.gitCommonDir);
      }
    }

    // P1-R06: Consume frozen identity unconditionally whenever submitJob froze one (even if provider/model were null)
    // so Worker NEVER drifts by re-reading live desktop defaults that appeared after submit!
    const frozen = runtimeOpts.frozenModelIdentity || null;
    const hasFrozenRoute = Boolean(frozen && frozen.resolvedRoute && typeof frozen.resolvedRoute === "object");
    const preRunSelection = hasFrozenRoute
      ? {
          requestedProvider: frozen.requestedProvider ?? (provider || null),
          requestedModel: frozen.requestedModel ?? (model || null),
          resolvedProvider: frozen.resolvedRoute.provider ?? null,
          resolvedModel: frozen.resolvedRoute.model ?? null,
          modelSource: frozen.modelSource || "resolved_config",
        }
      : resolveDshModelSelection({ provider, model });
    tmpPatch = buildDshHeadlessPatch(entry.dshHome, {
      provider: preRunSelection.resolvedProvider,
      model: preRunSelection.resolvedModel,
      frozen: hasFrozenRoute,
    });

    const cliArgs = [
      "--profile",
      "headless",
      "--patch",
      tmpPatch,
      "--json",
      "--approval-policy",
      "never",
    ];
    if (session_id) cliArgs.push("--session-id", String(session_id));
    if (effectiveSandbox === "workspace-write" || effectiveSandbox === "danger-full-access") {
      cliArgs.push("--permission-mode", effectiveSandbox);
    }
    for (const dir of extraDirs) {
      cliArgs.push("--add-dir", dir);
    }
    cliArgs.push("-");

    const { maxTimeout, clampedTimeoutSec } = computeDeadline(
      timeout_sec,
      Boolean(runtimeOpts.allowLongTimeout)
    );
    const env = buildChildEnv("dsh", {
      DSH_HOME: entry.dshHome,
      DSH_PERMISSION_MODE: effectiveSandbox,
      ELECTRON_RUN_AS_NODE: "1",
    });

    const res = await runSubprocess({
      command: entry.executable,
      args: ["--expose-internals", entry.script, ...cliArgs],
      cwd: effectiveCwd,
      env,
      stdinText: prompt,
      timeoutSec: clampedTimeoutSec,
      maxTimeoutSec: maxTimeout,
      deadlineMs: runtimeOpts.deadlineMs || null,
      signal: runtimeOpts.signal || null,
      onSpawn: runtimeOpts.onSpawn || null,
      onStdoutLine,
    });

    const fullText =
      parsed.finalText !== null
        ? parsed.finalText
        : parsed.textChunks.join("").trim() || parsed.errorMessage || "";

    const completedCleanly = parsed.sawFinal && parsed.reason?.kind === "completed";
    const ok = res.exitCode === 0 && !res.timedOut && !res.cancelled && completedCleanly;
    const resumable = Boolean(parsed.sessionId || session_id);
    const worktreeInfo = await finalizeWorktreeAfterRun(createdWorktree, ok, {
      preserveIfResumable: Boolean(res.timedOut && resumable),
      terminationUnconfirmed: Boolean(res.terminationUnconfirmed),
    });
    const effectiveProvider = parsed.observedProvider || preRunSelection.resolvedProvider || null;
    const effectiveModel = parsed.observedModel || preRunSelection.resolvedModel || null;
    const modelSource = parsed.observedModel ? "observed_runtime" : preRunSelection.modelSource;
    const modelIdentity = {
      requestedProvider: frozen ? frozen.requestedProvider ?? null : preRunSelection.requestedProvider,
      requestedModel: frozen ? frozen.requestedModel ?? null : preRunSelection.requestedModel,
      ...(frozen?.preset ? { preset: frozen.preset } : {}),
      resolvedRoute: {
        target: "dsh_run",
        provider: preRunSelection.resolvedProvider,
        model: preRunSelection.resolvedModel,
      },
      observedProvider: parsed.observedProvider,
      observedModel: parsed.observedModel,
      modelSource,
    };
    const { caller, depth } = getCallerInfo();

    const logFile = writeCallLog({
      timestamp: new Date().toISOString(),
      caller,
      depth,
      tool: "dsh_run",
      ok,
      exitCode: res.exitCode,
      timedOut: res.timedOut,
      cancelled: res.cancelled,
      stdoutOverflow: res.stdoutOverflow,
      durationMs: res.durationMs,
      cwd: effectiveCwd,
      requestedSandbox: requestedMode,
      effectiveSandbox,
      provider: effectiveProvider,
      model: effectiveModel,
      modelIdentity,
      sessionId: parsed.sessionId,
      sawFinal: parsed.sawFinal,
      reason: parsed.reason,
      usage: parsed.usage,
      worktree: worktreeInfo,
      promptChars: prompt.length,
      promptPreview: prompt.slice(0, 500),
      fullText,
      stderrTail: (res.stderrTail || "").trim().slice(-2000),
    });

    const clipped = runtimeOpts.noTruncate
      ? { text: fullText, truncated: false, totalChars: fullText.length }
      : truncateIfNeeded(fullText, logFile);

    return {
      ok,
      exitCode: res.exitCode,
      timedOut: res.timedOut,
      cancelled: res.cancelled,
      stdoutOverflow: res.stdoutOverflow,
      childExitConfirmed: res.childExitConfirmed,
      terminationStatus: res.terminationStatus,
      ...(res.terminationUnconfirmed ? { terminationUnconfirmed: true } : {}),
      ...(res.treeUnconfirmed ? { treeUnconfirmed: true } : {}),
      durationMs: res.durationMs,
      cwd: effectiveCwd,
      sandbox: effectiveSandbox,
      requestedSandbox: requestedMode,
      effectiveSandbox,
      provider: effectiveProvider,
      model: effectiveModel,
      modelIdentity,
      sessionId: parsed.sessionId,
      sawFinal: parsed.sawFinal,
      reason: parsed.reason,
      usage: parsed.usage,
      ...(worktreeInfo ? { worktree: worktreeInfo } : {}),
      truncated: clipped.truncated,
      totalChars: clipped.totalChars,
      logFile,
      response: clipped.text,
      stderrTail: ok ? undefined : redactSecrets((res.stderrTail || "").trim().slice(-1200)),
    };
  } catch (err) {
    if (createdWorktree) {
      await safeCleanupEmptyWorktree(createdWorktree);
    }
    throw err;
  } finally {
    try {
      if (tmpPatch && fs.existsSync(tmpPatch)) fs.unlinkSync(tmpPatch);
    } catch {}
  }
}

export const dshAdapter = {
  id: "dsh",
  agentName: "dsh",
  displayName: "DeepSeek Harness (DSH)",
  kind: "desktop-harness",
  version: "1.6.0",
  processNames: ["DeepSeek Harness", "node"],
  capabilities: {
    streaming: true,
    sessionResume: true,
    structuredOutput: false,
    fileEditing: true,
    worktree: true,
    usageReporting: true,
  },
  probe: (cfg) => ({
    ...resolveDshEntry(cfg),
    defaults: inspectDshModelDefaults(cfg),
  }),
  tools: [
    {
      name: "dsh_run",
      description:
        "Delegate a task to local DeepSeek Harness (`dsh --profile headless`) inside a detached worker with Wait-then-Promote (auto-promotes to background after `wait_sec`, up to `timeout_sec` 1800s). Defaults to enforced read-only sandbox; supports workspace-write, Bridge-managed Git worktree isolation, live JSONL event streaming, and SQLite-serialized `session_id` resume.",
      supportsAsyncJob: true,
      inputSchema: {
        type: "object",
        required: ["prompt"],
        properties: {
          prompt: { type: "string", description: "Task prompt for DeepSeek Harness." },
          cwd: { type: "string", description: "Absolute working directory path." },
          sandbox: {
            type: "string",
            enum: ["read-only", "workspace-write", "danger-full-access"],
            description:
              "Sandbox mode (default: read-only; danger-full-access disabled unless AGENT_BRIDGE_ALLOW_DANGEROUS=1).",
          },
          permission_mode: {
            type: "string",
            enum: ["read-only", "workspace-write", "danger-full-access"],
            description: "Backward-compatible alias for `sandbox`.",
          },
          worktree: {
            type: "boolean",
            description:
              "Create an isolated Bridge-managed Git worktree branch for DSH (requires sandbox='workspace-write').",
          },
          session_id: {
            type: "string",
            description:
              "Existing DSH sessionId to continue a prior conversation (serialized across all processes via SQLite Fencing lease).",
          },
          model: {
            type: "string",
            description:
              "Optional model override (e.g. deepseek-v4.1-flash-1214, deepseek-v4-pro, qwen4-max).",
          },
          provider: {
            type: "string",
            description: "Optional provider override (defaults to desktop profile provider).",
          },
          add_dirs: {
            type: "array",
            items: { type: "string" },
            description: "Additional absolute directories allowed under workspace-write.",
          },
          wait_sec: {
            type: "integer",
            minimum: 1,
            maximum: 150,
            description: "Foreground wait window in seconds before seamlessly promoting to background (Wait-then-Promote).",
          },
          request_key: {
            type: "string",
            description: "Optional idempotency key to prevent duplicate runs on client retry/disconnect.",
          },
          timeout_sec: {
            type: "integer",
            minimum: 5,
            maximum: 1800,
            description: "Total worker timeout in seconds (default: 600s, max: 1800s).",
          },
        },
        additionalProperties: false,
      },
      run: runDshHeadless,
    },
  ],
};

export default dshAdapter;
