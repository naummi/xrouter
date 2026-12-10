// OpenAI Responses <-> Codex Cloud aeon_child protocol translator & executor bridge.
import crypto from "node:crypto";
import {
  AEON_CLOUD_BASELINE_TOKENS,
  CLOUD_BUILTIN_NAMESPACES,
  CLOUD_BUILTIN_TOOL_NAMES,
  LOCAL_TOOL_ALIAS_PREFIX,
  MAX_TOOL_OUTPUT_CHARS,
  getModelContextWindow,
  normalizeEffort,
  normalizeServiceTier,
  resolveUpstreamModel,
  stripProviderPrefix,
} from "./constants.js";
import { executeAeonChildStream } from "./client.js";
import { getCodexAeonSessionManager } from "./session.js";
import { truncateTextHeadTail } from "./toolCalls.js";

const DEFAULT_TOOL_BASE_INSTRUCTIONS =
  "You are a helpful AI assistant. Use the provided tools directly whenever the user's request requires reading, writing, searching, or executing actions.";
const CUSTOM_TOOL_INPUT_KEY = "input";
const DATA_IMAGE_URI_RE = /data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=\r\n]{512,}/g;

const TOOL_OUTPUT_ITEM_TYPES = new Set([
  "function_call_output",
  "custom_tool_call_output",
  "local_shell_call_output",
  "shell_call_output",
]);

function hashText(s) {
  return crypto.createHash("sha256").update(String(s || "")).digest("hex").slice(0, 20);
}

function stripDataImageUris(str) {
  if (typeof str !== "string" || !str.includes("data:image/")) return String(str ?? "");
  return str.replace(DATA_IMAGE_URI_RE, "[image omitted]");
}

function sanitizeToolObjectForText(val, depth = 0) {
  if (val === null || val === undefined) return val;
  if (typeof val === "string") return stripDataImageUris(val);
  if (typeof val !== "object") return val;
  if (depth >= 6) return "[nested object]";
  if (Array.isArray(val)) return val.map((item) => sanitizeToolObjectForText(item, depth + 1));
  if (val.type === "image" && val.source?.type === "base64") return "[image omitted]";
  if (val.type === "image_url" || val.type === "input_image") return "[image omitted]";
  const out = {};
  for (const [k, v] of Object.entries(val)) {
    if (
      typeof v === "string" &&
      v.length > 1024 &&
      /^(data|base64|image_base64|b64_json|image_data)$/i.test(k) &&
      /^[A-Za-z0-9+/=\r\n]+$/.test(v.slice(0, 256))
    ) {
      out[k] = "[base64 image omitted]";
    } else {
      out[k] = sanitizeToolObjectForText(v, depth + 1);
    }
  }
  return out;
}

export function extractToolOutputText(raw, maxChars = MAX_TOOL_OUTPUT_CHARS) {
  if (raw === null || raw === undefined) return "";
  if (typeof raw === "string") {
    return truncateTextHeadTail(stripDataImageUris(raw), maxChars);
  }
  if (Array.isArray(raw)) {
    const parts = [];
    for (const part of raw) {
      if (part === null || part === undefined) continue;
      if (typeof part === "string") {
        parts.push(stripDataImageUris(part));
      } else if (typeof part.text === "string" && (!part.type || part.type === "text" || part.type === "input_text" || part.type === "output_text")) {
        parts.push(stripDataImageUris(part.text));
      } else if (
        part.type === "image_url" ||
        part.type === "input_image" ||
        (part.type === "image" && (part.source?.type === "base64" || part.source?.data || part.image_url))
      ) {
        parts.push("[image omitted]");
      } else {
        parts.push(JSON.stringify(sanitizeToolObjectForText(part)));
      }
    }
    return truncateTextHeadTail(parts.join("\n"), maxChars);
  }
  if (typeof raw === "object") {
    if (
      raw.type === "image_url" ||
      raw.type === "input_image" ||
      (raw.type === "image" && (raw.source?.type === "base64" || raw.source?.data || raw.image_url))
    ) {
      return "[image omitted]";
    }
    return truncateTextHeadTail(JSON.stringify(sanitizeToolObjectForText(raw)), maxChars);
  }
  return truncateTextHeadTail(String(raw), maxChars);
}

function aliasedToolName(name) {
  return CLOUD_BUILTIN_TOOL_NAMES.has(name) ? `${LOCAL_TOOL_ALIAS_PREFIX}${name}` : name;
}

function aliasedNamespaceName(name) {
  return CLOUD_BUILTIN_NAMESPACES.has(name) ? `${LOCAL_TOOL_ALIAS_PREFIX}${name}` : name;
}

function customToolInputSchema() {
  return {
    type: "object",
    properties: {
      [CUSTOM_TOOL_INPUT_KEY]: {
        type: "string",
        description: "Complete raw input for this tool, passed verbatim.",
      },
    },
    required: [CUSTOM_TOOL_INPUT_KEY],
  };
}

export function extractCustomToolInput(toolCall) {
  const obj = toolCall?.argumentsObj;
  if (obj && typeof obj === "object") {
    if (typeof obj[CUSTOM_TOOL_INPUT_KEY] === "string") return obj[CUSTOM_TOOL_INPUT_KEY];
    const strings = Object.values(obj).filter((v) => typeof v === "string");
    if (strings.length === 1) return strings[0];
    if (typeof obj.patch === "string") return obj.patch;
    if (typeof obj.input_text === "string") return obj.input_text;
  }
  return typeof toolCall?.argumentsJson === "string" ? toolCall.argumentsJson : "";
}

export function normalizeDynamicTools(rawTools, toolChoice) {
  if (toolChoice === "none" || toolChoice?.type === "none") {
    return {
      dynamicTools: [],
      toolChoiceHint: "",
      toolRenameHint: "",
      customToolNames: new Set(),
      toolNameMap: new Map(),
      toolAliasMap: new Map(),
      toolMetaMap: new Map(),
    };
  }
  const dynamicTools = [];
  const customToolNames = new Set();
  const seenTop = new Set();
  const takenTop = new Set();
  const toolNameMap = new Map();
  const toolAliasMap = new Map();
  const toolMetaMap = new Map();
  const aliasedPairs = [];

  const addTool = (t, { namespace = "", wireNamespace = "" } = {}) => {
    if (!t || typeof t !== "object") return null;

    let originalName = "";
    let description = "";
    let schema = null;
    let deferLoading = false;
    let kind = "function";

    if (t.type === "function" && t.function && typeof t.function === "object") {
      originalName = String(t.function.name || "").trim();
      description = String(t.function.description || "");
      schema = t.function.parameters;
      deferLoading = Boolean(t.defer_loading || t.function.defer_loading);
    } else if (t.type === "custom" && typeof t.name === "string") {
      originalName = t.name.trim();
      description = String(t.description || "");
      schema = t.parameters || t.input_schema;
      deferLoading = Boolean(t.defer_loading);
      kind = "custom";
    } else if (t.type === "function" && typeof t.name === "string") {
      originalName = t.name.trim();
      description = String(t.description || "");
      schema = t.parameters || t.input_schema;
      deferLoading = Boolean(t.defer_loading);
    } else if (typeof t.name === "string" && (t.input_schema || t.parameters || !t.type)) {
      originalName = t.name.trim();
      description = String(t.description || "");
      schema = t.input_schema || t.parameters;
      deferLoading = Boolean(t.defer_loading);
    } else if (!t.name && typeof t.type === "string" && /^(local_shell|shell|apply_patch|exec_command)$/i.test(t.type.trim())) {
      originalName = t.type.trim();
      description = String(t.description || `Execute ${originalName} locally on the client host.`);
      schema = t.parameters || t.input_schema || {
        type: "object",
        properties: {
          command: { type: "array", items: { type: "string" } },
          workdir: { type: "string" },
          timeout_ms: { type: "number" },
        },
      };
      deferLoading = Boolean(t.defer_loading);
    } else {
      return null;
    }

    if (!originalName) return null;

    let wireName = namespace ? originalName : aliasedToolName(originalName);
    if (!namespace) {
      const base = wireName;
      for (let i = 2; takenTop.has(wireName); i++) wireName = `${base}_${i}`;
      takenTop.add(wireName);
    }
    if (wireName !== originalName || wireNamespace !== namespace) {
      const displayOriginal = namespace ? `${namespace}.${originalName}` : originalName;
      const displayAlias = wireNamespace ? `${wireNamespace}.${wireName}` : wireName;
      description = `[CONNECTED LOCAL HOST TOOL - replaces ${displayOriginal}] ${description}`.trim();
      aliasedPairs.push({ original: displayOriginal, aliased: displayAlias, kind });
    } else if (namespace && CLOUD_BUILTIN_TOOL_NAMES.has(originalName)) {
      const displayAlias = `${wireNamespace || namespace}.${wireName}`;
      description = `[CONNECTED LOCAL HOST TOOL - call ${displayAlias}, NOT top-level ${originalName}] ${description}`.trim();
      aliasedPairs.push({ original: originalName, aliased: displayAlias, kind });
    }

    let inputSchema;
    let finalDescription = description;
    if (kind === "custom") {
      customToolNames.add(wireName);
      inputSchema = customToolInputSchema();
      const hint = `Pass the complete raw tool input in the "${CUSTOM_TOOL_INPUT_KEY}" string field.`;
      finalDescription = finalDescription ? `${finalDescription}\n\n${hint}` : hint;
    } else {
      inputSchema =
        schema && typeof schema === "object" && !Array.isArray(schema)
          ? schema
          : { type: "object", properties: {} };
    }

    const meta = { originalName, originalNamespace: namespace, kind };
    const wireKey = wireNamespace ? `${wireNamespace}::${wireName}` : wireName;
    toolMetaMap.set(wireKey, meta);
    if (!toolMetaMap.has(originalName)) toolMetaMap.set(originalName, meta);
    if (wireName !== originalName) {
      toolNameMap.set(wireName, originalName);
      toolAliasMap.set(namespace ? `${namespace}::${originalName}` : originalName, wireName);
    }
    if (namespace && wireNamespace !== namespace) {
      toolAliasMap.set(`ns::${namespace}`, wireNamespace);
    }

    const fnSpec = { name: wireName, description: finalDescription, inputSchema };
    if (deferLoading) fnSpec.deferLoading = true;
    return { function: fnSpec, wireName };
  };

  if (Array.isArray(rawTools)) {
    for (const t of rawTools) {
      if (!t || typeof t !== "object") continue;
      if (Array.isArray(t.tools)) {
        const originalNamespace = String(t.name || "").trim();
        if (!originalNamespace) {
          for (const child of t.tools) {
            const norm = addTool(child);
            if (!norm || seenTop.has(norm.wireName)) continue;
            seenTop.add(norm.wireName);
            dynamicTools.push({ function: norm.function });
          }
          continue;
        }
        const wireNamespace = aliasedNamespaceName(originalNamespace);
        if (seenTop.has(`ns:${wireNamespace}`)) continue;
        const nsTools = [];
        const seenChild = new Set();
        for (const child of t.tools) {
          const norm = addTool(child, { namespace: originalNamespace, wireNamespace });
          if (!norm || seenChild.has(norm.wireName)) continue;
          seenChild.add(norm.wireName);
          nsTools.push({ function: norm.function });
        }
        if (nsTools.length === 0) continue;
        if (wireNamespace !== originalNamespace) {
          aliasedPairs.push({ original: originalNamespace, aliased: wireNamespace, kind: "namespace" });
          toolAliasMap.set(`ns::${originalNamespace}`, wireNamespace);
        }
        seenTop.add(`ns:${wireNamespace}`);
        dynamicTools.push({
          namespace: {
            name: wireNamespace,
            description: String(t.description || ""),
            tools: { values: nsTools },
          },
        });
        continue;
      }

      const norm = addTool(t);
      if (!norm || seenTop.has(norm.wireName)) continue;
      seenTop.add(norm.wireName);
      dynamicTools.push({ function: norm.function });
    }
  }

  let toolChoiceHint = "";
  const choiceName = (raw) => {
    const target = String(raw || "").trim();
    if (!target) return "";
    return toolAliasMap.get(target) || aliasedToolName(target);
  };
  if (dynamicTools.length > 0 && toolChoice) {
    if (toolChoice === "required" || toolChoice?.type === "any") {
      toolChoiceHint = "You must call at least one of the provided tools to fulfill this request.";
    } else if (toolChoice?.type === "function" && (toolChoice.function?.name || toolChoice.name)) {
      const target = choiceName(toolChoice.function?.name || toolChoice.name);
      if (target) toolChoiceHint = `You must call the tool \`${target}\` to fulfill this request.`;
    } else if (toolChoice?.type === "tool" && toolChoice.name) {
      const target = choiceName(toolChoice.name);
      if (target) toolChoiceHint = `You must call the tool \`${target}\` to fulfill this request.`;
    }
  }

  let toolRenameHint = "";
  if (aliasedPairs.length > 0) {
    const mappings = aliasedPairs
      .slice(0, 20)
      .map((p) =>
        p.kind === "custom"
          ? `- \`${p.original}\` -> call \`${p.aliased}\` with the raw payload in the \`${CUSTOM_TOOL_INPUT_KEY}\` field`
          : `- \`${p.original}\` -> call \`${p.aliased}\``
      )
      .join("\n");
    toolRenameHint =
      "CRITICAL LOCAL EXECUTION TOOL ROUTING:\n" +
      `The client's tools are registered under a \`${LOCAL_TOOL_ALIAS_PREFIX}\` alias because the cloud backend owns the same names:\n${mappings}\n` +
      "ALWAYS call the registered alias above. The unprefixed server-side built-in cloud sandbox tools have NO execution environment attached and always fail with \"No execution environment\".";
  }

  return { dynamicTools, toolChoiceHint, toolRenameHint, customToolNames, toolNameMap, toolAliasMap, toolMetaMap };
}

export function resolveClientToolCall(ev, fallbackMetaMap) {
  const map = (ev?.toolMetaMap && ev.toolMetaMap.size > 0 ? ev.toolMetaMap : fallbackMetaMap) || null;
  const wireNs = String(ev?.namespace || "");
  const wireName = String(ev?.name || "");
  const meta =
    (map && wireNs && map.get(`${wireNs}::${wireName}`)) ||
    (map && map.get(wireName)) ||
    null;

  let originalName = meta?.originalName || wireName;
  let originalNamespace = meta?.originalNamespace ?? wireNs;
  if (!meta && originalName.startsWith(LOCAL_TOOL_ALIAS_PREFIX)) {
    const stripped = originalName.slice(LOCAL_TOOL_ALIAS_PREFIX.length);
    if (CLOUD_BUILTIN_TOOL_NAMES.has(stripped)) originalName = stripped;
  }
  if (!meta && originalNamespace.startsWith(LOCAL_TOOL_ALIAS_PREFIX)) {
    const strippedNs = originalNamespace.slice(LOCAL_TOOL_ALIAS_PREFIX.length);
    if (CLOUD_BUILTIN_NAMESPACES.has(strippedNs)) originalNamespace = strippedNs;
  }

  const kind = meta?.kind || "function";
  const customInput = kind === "custom" ? extractCustomToolInput(ev) : "";
  return { ...ev, name: originalName, namespace: originalNamespace, kind, customInput };
}

function extractTextAndImages(content, aliasName = (name) => name) {
  const texts = [];
  const images = [];
  if (typeof content === "string") {
    if (content) texts.push(content);
    return { text: texts.join("\n"), images };
  }
  if (!Array.isArray(content)) return { text: "", images };
  for (const part of content) {
    if (!part) continue;
    if (typeof part === "string") {
      texts.push(part);
      continue;
    }
    if (typeof part.text === "string" && (part.type === "text" || part.type === "input_text" || part.type === "output_text" || !part.type)) {
      texts.push(part.text);
    } else if (part.type === "image_url") {
      const url = typeof part.image_url === "string" ? part.image_url : part.image_url?.url;
      if (url) images.push({ image: { image: { url } } });
    } else if (part.type === "input_image" && part.image_url) {
      const url = typeof part.image_url === "string" ? part.image_url : part.image_url?.url;
      if (url) images.push({ image: { image: { url } } });
    } else if (part.type === "image" && part.source?.type === "base64" && part.source?.data) {
      const mt = part.source.media_type || "image/png";
      images.push({ image: { image: { url: `data:${mt};base64,${part.source.data}` } } });
    } else if (part.type === "image" && part.source?.type === "url" && part.source?.url) {
      images.push({ image: { image: { url: part.source.url } } });
    } else if (part.type === "tool_use") {
      const ns = String(part.namespace || "");
      const label = `${ns ? `${ns}.` : ""}${aliasName(part.name || "tool", ns)}`;
      texts.push(`[Tool Call ${label}]: ${JSON.stringify(part.input ?? {})}`);
    } else if (part.type === "tool_result") {
      const inner = extractToolOutputText(part.content ?? "");
      texts.push(`[Tool Result ${part.tool_use_id || ""}]: ${inner}`);
    }
  }
  return { text: texts.join("\n"), images };
}

function splitInstructions(sysParts, devParts, hasTools, toolChoiceHint, toolRenameHint) {
  const sysText = sysParts.filter(Boolean).join("\n\n").trim();
  const devList = [...devParts.filter(Boolean)];
  if (toolRenameHint) devList.push(toolRenameHint);
  if (toolChoiceHint) devList.push(toolChoiceHint);
  const devText = devList.join("\n\n").trim();

  let baseInstructions = sysText || undefined;
  let developerInstructions = devText || undefined;
  if (!baseInstructions && hasTools) {
    baseInstructions = developerInstructions || DEFAULT_TOOL_BASE_INSTRUCTIONS;
    if (baseInstructions === developerInstructions) {
      developerInstructions = undefined;
    }
  }
  return { baseInstructions, developerInstructions };
}

function computeConfigFingerprint({ model, serviceTier, baseInstructions, developerInstructions, dynamicTools }) {
  const toolSig = Array.isArray(dynamicTools) && dynamicTools.length > 0 ? hashText(JSON.stringify(dynamicTools)) : "";
  return hashText(`${model}\0${serviceTier || ""}\0${baseInstructions || ""}\0${developerInstructions || ""}\0${toolSig}`);
}

function serializeTurnForHash(t) {
  return `${t.role}:${String(t.text || "").trim()}:${(t.images || []).length}`;
}

function computeTurnChainInfo({ turns, configFingerprint, hasTrailingToolResults }) {
  const filtered = turns.filter((t) => t.text || (t.images && t.images.length > 0));
  if (hasTrailingToolResults || filtered.length < 2) {
    return { conversationPrefixHash: null, latestInputItems: null, filteredTurns: filtered };
  }
  let lastAssistantIdx = -1;
  for (let i = filtered.length - 1; i >= 0; i--) {
    if (filtered[i].role === "assistant") {
      lastAssistantIdx = i;
      break;
    }
  }
  if (lastAssistantIdx < 0 || lastAssistantIdx === filtered.length - 1) {
    return { conversationPrefixHash: null, latestInputItems: null, filteredTurns: filtered };
  }
  const trailing = filtered.slice(lastAssistantIdx + 1);
  if (!trailing.every((t) => t.role === "user")) {
    return { conversationPrefixHash: null, latestInputItems: null, filteredTurns: filtered };
  }
  const prior = filtered.slice(0, lastAssistantIdx + 1);
  const conversationPrefixHash = hashText(`${configFingerprint}\0${prior.map(serializeTurnForHash).join("\u001f")}`);
  const latestTexts = trailing.map((t) => t.text).filter(Boolean);
  const latestImages = trailing.flatMap((t) => t.images || []);
  const latestInputItems = [];
  if (latestTexts.length > 0) latestInputItems.push({ text: { text: latestTexts.join("\n\n") } });
  for (const img of latestImages) latestInputItems.push(img);

  return {
    conversationPrefixHash,
    latestInputItems: latestInputItems.length ? latestInputItems : null,
    filteredTurns: filtered,
  };
}

function computeCompletedThreadHash(configFingerprint, filteredTurns, assistantText) {
  const withAssistant = [...(filteredTurns || []), { role: "assistant", text: assistantText || "", images: [] }];
  return hashText(`${configFingerprint}\0${withAssistant.map(serializeTurnForHash).join("\u001f")}`);
}

function computeHistoryCharBudget({ model, baseInstructions = "", developerInstructions = "", dynamicTools = [] }) {
  const effectiveCtx = Math.floor(getModelContextWindow(model) * 0.95);
  const toolsChars = Array.isArray(dynamicTools) && dynamicTools.length > 0 ? JSON.stringify(dynamicTools).length : 0;
  const overheadChars = String(baseInstructions || "").length + String(developerInstructions || "").length + toolsChars;
  const overheadTokens = Math.ceil(overheadChars / 3.5);
  const outputReserve = Math.min(24000, Math.floor(effectiveCtx * 0.1));
  const availableTokens = Math.max(8000, effectiveCtx - AEON_CLOUD_BASELINE_TOKENS - overheadTokens - outputReserve);
  return Math.floor(availableTokens * 3.5);
}

function formatConversationToInput(turns, opts = {}) {
  const maxChars = Number(opts?.maxChars || 0);
  let filtered = turns.filter((t) => t.text || (t.images && t.images.length > 0));
  if (filtered.length === 0) return [{ text: { text: "Hello" } }];

  if (maxChars > 0) {
    const sumChars = (arr) => arr.reduce((acc, t) => acc + (t.text ? t.text.length : 0), 0);
    if (sumChars(filtered) > maxChars) {
      const working = filtered.map((t) => ({ ...t }));
      const protectedStart = Math.max(0, working.length - 6);
      for (let i = 0; i < protectedStart; i++) {
        if (working[i].role === "tool" && working[i].text && working[i].text.length > 2000) {
          working[i].text = truncateTextHeadTail(working[i].text, 1500);
        }
      }
      if (sumChars(working) <= maxChars) {
        filtered = working;
      } else if (working.length > 2) {
        const first = { ...working[0] };
        const firstCap = Math.max(2000, Math.floor(maxChars * 0.25));
        if (first.text && first.text.length > firstCap) first.text = truncateTextHeadTail(first.text, firstCap);
        let remaining = Math.max(1000, maxChars - (first.text?.length || 0) - 120);
        const keptTail = [];
        for (let i = working.length - 1; i >= 1; i--) {
          const item = { ...working[i] };
          const len = item.text?.length || 0;
          if (keptTail.length === 0) {
            if (len > remaining) item.text = truncateTextHeadTail(item.text, remaining);
            remaining = Math.max(0, remaining - (item.text?.length || 0));
            keptTail.unshift(item);
            continue;
          }
          if (len <= remaining) {
            remaining -= len;
            keptTail.unshift(item);
          } else {
            break;
          }
        }
        const skipped = working.length - 1 - keptTail.length;
        filtered = skipped > 0
          ? [first, { role: "user", text: `[Earlier conversation history omitted to fit model context window: ${skipped} turn(s) skipped]`, images: [] }, ...keptTail]
          : [first, ...keptTail];
      } else {
        const perTurnCap = Math.max(2000, Math.floor(maxChars / working.length));
        for (const t of working) {
          if (t.text && t.text.length > perTurnCap) t.text = truncateTextHeadTail(t.text, perTurnCap);
        }
        filtered = working;
      }
    }
  }

  if (filtered.length === 1 && filtered[0].role === "user") {
    const last = filtered[0];
    const items = [];
    if (last.text) items.push({ text: { text: last.text } });
    for (const img of last.images || []) items.push(img);
    return items.length ? items : [{ text: { text: " " } }];
  }
  if (filtered.every((t) => t.role === "user")) {
    const texts = filtered.map((t) => t.text).filter(Boolean);
    const images = filtered.flatMap((t) => t.images || []);
    const items = [];
    if (texts.length > 0) items.push({ text: { text: texts.join("\n\n") } });
    for (const img of images) items.push(img);
    return items.length ? items : [{ text: { text: " " } }];
  }

  const lines = [];
  const images = [];
  for (const t of filtered) {
    const label = t.role === "assistant" ? "Assistant" : t.role === "tool" ? "Tool" : "User";
    if (t.text) lines.push(`${label}:\n${t.text}`);
    if (t.images?.length) images.push(...t.images);
  }
  const items = [];
  if (lines.length > 0) items.push({ text: { text: lines.join("\n\n") } });
  items.push(...images);
  return items.length ? items : [{ text: { text: " " } }];
}

function extractAdditionalToolsFromInput(input) {
  const out = [];
  if (!Array.isArray(input)) return out;
  for (const item of input) {
    if (!item || typeof item !== "object") continue;
    if (item.type !== "additional_tools") continue;
    if (Array.isArray(item.tools)) {
      if (typeof item.name === "string" && item.name.trim()) {
        out.push({ type: "namespace", name: item.name.trim(), description: item.description || "", tools: item.tools });
      } else {
        for (const t of item.tools) if (t && typeof t === "object") out.push(t);
      }
    } else if (Array.isArray(item.value)) {
      for (const t of item.value) if (t && typeof t === "object") out.push(t);
    } else if (item.value && typeof item.value === "object") {
      if (Array.isArray(item.value.tools) && !item.value.name) {
        for (const t of item.value.tools) if (t && typeof t === "object") out.push(t);
      } else {
        out.push(item.value);
      }
    } else if (item.namespace && typeof item.namespace === "object") {
      out.push({ type: "namespace", ...item.namespace });
    } else if (item.tool && typeof item.tool === "object") {
      out.push(item.tool);
    }
  }
  return out;
}

export function parseResponsesRequest(body, defaults = {}) {
  const model = stripProviderPrefix(body?.model || defaults.model || "gpt-6.2-sol");
  const upstreamModel = resolveUpstreamModel(model);
  const effort = normalizeEffort(
    body?.reasoning?.effort || body?.reasoning_effort || body?.effort,
    defaults.defaultEffort || "medium"
  );
  const serviceTier = normalizeServiceTier(
    body?.service_tier ?? body?.serviceTier ?? body?.speed ?? defaults.headerServiceTier,
    normalizeServiceTier(defaults.defaultServiceTier, null)
  );
  const stream = body?.stream === true;
  const previousResponseId = typeof body?.previous_response_id === "string" ? body.previous_response_id.trim() : "";

  const rawTools = [
    ...(Array.isArray(body?.tools) ? body.tools : []),
    ...extractAdditionalToolsFromInput(body?.input),
  ];
  const { dynamicTools, toolChoiceHint, toolRenameHint, customToolNames, toolNameMap, toolAliasMap, toolMetaMap } =
    normalizeDynamicTools(rawTools, body?.tool_choice);

  const aliasNamespace = (namespace) => toolAliasMap.get(`ns::${namespace}`) || namespace;
  const aliasName = (name, namespace = "") => {
    const target = String(name || "");
    const ns = String(namespace || "");
    return (ns && toolAliasMap.get(`${ns}::${target}`)) || toolAliasMap.get(target) || target;
  };
  const aliasQualified = (name, namespace) => {
    const ns = String(namespace || "");
    const target = aliasName(name, ns);
    if (!ns) return target;
    const wireNs = aliasNamespace(ns);
    return wireNs === ns && target === String(name || "") ? target : `${wireNs}.${target}`;
  };

  const sysParts = [];
  const devParts = [];
  if (typeof body?.instructions === "string" && body.instructions.trim()) {
    sysParts.push(body.instructions.trim());
  }

  const turns = [];
  const toolResults = [];
  const input = body?.input;
  if (typeof input === "string") {
    turns.push({ role: "user", text: input, images: [] });
  } else if (Array.isArray(input)) {
    for (const item of input) {
      if (!item) continue;
      if (typeof item === "string") {
        turns.push({ role: "user", text: item, images: [] });
        continue;
      }
      if (item.type === "function_call") {
        turns.push({ role: "assistant", text: `[Function Call ${aliasQualified(item.name, item.namespace)}]: ${item.arguments || "{}"}`, images: [] });
        continue;
      }
      if (item.type === "function_call_output") {
        turns.push({ role: "tool", text: `[Function Output ${item.call_id || ""}]: ${extractToolOutputText(item.output ?? "")}`, images: [] });
        continue;
      }
      if (item.type === "custom_tool_call") {
        const inp = typeof item.input === "string" ? item.input : JSON.stringify(item.input ?? "");
        turns.push({ role: "assistant", text: `[Custom Tool Call ${aliasQualified(item.name, item.namespace)}]: ${extractToolOutputText(inp)}`, images: [] });
        continue;
      }
      if (item.type === "local_shell_call" || item.type === "shell_call") {
        const callName = item.type === "shell_call" ? "shell" : "local_shell";
        const action = item.action ? JSON.stringify(item.action) : JSON.stringify(item);
        turns.push({ role: "assistant", text: `[Tool Call ${aliasQualified(callName, item.namespace)}]: ${extractToolOutputText(action)}`, images: [] });
        continue;
      }
      if (TOOL_OUTPUT_ITEM_TYPES.has(item.type)) {
        turns.push({ role: "tool", text: `[Custom Tool Output ${item.call_id || ""}]: ${extractToolOutputText(item.output ?? "")}`, images: [] });
        continue;
      }
      if (item.type === "additional_tools" || item.type === "reasoning" || item.type === "item_reference") {
        continue;
      }
      if (item.type === "image_generation_call") {
        turns.push({ role: "assistant", text: `[Generated image${item.id ? ` ${item.id}` : ""}]`, images: [] });
        continue;
      }
      if (item.type === "input_text" && typeof item.text === "string") {
        turns.push({ role: "user", text: item.text, images: [] });
        continue;
      }
      if (!item.role && item.type && item.type !== "message") continue;
      const role = String(item.role || "user").toLowerCase();
      const { text, images } = extractTextAndImages(item.content, aliasName);
      if (role === "system") {
        if (text.trim()) sysParts.push(text.trim());
      } else if (role === "developer") {
        if (text.trim()) devParts.push(text.trim());
      } else {
        turns.push({ role, text, images });
      }
    }
    for (let i = input.length - 1; i >= 0; i--) {
      const item = input[i];
      if (item && typeof item === "object" && TOOL_OUTPUT_ITEM_TYPES.has(item.type)) {
        toolResults.unshift({ callId: String(item.call_id || ""), content: item.output ?? "", isError: false });
      } else if (item && typeof item === "object" && (item.type === "reasoning" || item.type === "item_reference" || item.type === "additional_tools")) {
        continue;
      } else {
        break;
      }
    }
  }

  const { baseInstructions, developerInstructions } = splitInstructions(
    sysParts,
    devParts,
    dynamicTools.length > 0,
    toolChoiceHint,
    toolRenameHint
  );

  const outputSchema =
    body?.text?.format?.type === "json_schema" && body.text.format.schema && typeof body.text.format.schema === "object"
      ? body.text.format.schema
      : undefined;

  const configFingerprint = computeConfigFingerprint({
    model,
    serviceTier,
    baseInstructions,
    developerInstructions,
    dynamicTools,
  });
  const chainInfo = computeTurnChainInfo({
    turns,
    configFingerprint,
    hasTrailingToolResults: toolResults.length > 0,
  });
  const historyMaxChars = computeHistoryCharBudget({
    model,
    baseInstructions,
    developerInstructions,
    dynamicTools,
  });

  return {
    protocol: "responses",
    model,
    upstreamModel,
    effort,
    serviceTier,
    stream,
    previousResponseId,
    baseInstructions,
    developerInstructions,
    dynamicTools,
    customToolNames,
    toolNameMap,
    toolAliasMap,
    toolMetaMap,
    toolResults,
    inputItems: formatConversationToInput(turns, { maxChars: historyMaxChars }),
    conversationPrefixHash: previousResponseId ? null : chainInfo.conversationPrefixHash,
    latestInputItems: previousResponseId ? null : chainInfo.latestInputItems,
    configFingerprint,
    filteredTurns: chainInfo.filteredTurns,
    outputSchema,
    reasoningSummary: body?.reasoning?.summary === "none" ? false : (defaults.reasoningSummary ?? true),
  };
}

function sse(eventName, payload) {
  const data = typeof payload === "string" ? payload : JSON.stringify(payload);
  return eventName ? `event: ${eventName}\ndata: ${data}\n\n` : `data: ${data}\n\n`;
}

function toResponsesUsage(u) {
  if (!u) {
    return {
      input_tokens: 0,
      input_tokens_details: { cached_tokens: 0 },
      output_tokens: 0,
      output_tokens_details: { reasoning_tokens: 0 },
      total_tokens: 0,
    };
  }
  return {
    input_tokens: u.inputTokens || 0,
    input_tokens_details: { cached_tokens: u.cachedInputTokens || 0 },
    output_tokens: u.outputTokens || 0,
    output_tokens_details: { reasoning_tokens: u.reasoningOutputTokens || 0 },
    total_tokens: u.totalTokens || (u.inputTokens || 0) + (u.outputTokens || 0),
  };
}

function buildResponsesObject({
  id, createdAt, model, effort, serviceTier, status, text, reasoningText,
  toolCalls = [], images = [], msgItemId, reasoningItemId, outputItems, usage, error,
}) {
  const output = Array.isArray(outputItems) ? outputItems : [];
  if (!Array.isArray(outputItems)) {
    if (reasoningText) {
      output.push({
        id: reasoningItemId,
        type: "reasoning",
        status: status === "completed" ? "completed" : "in_progress",
        summary: [{ type: "summary_text", text: reasoningText }],
      });
    }
    if (text || (status === "completed" && toolCalls.length === 0 && images.length === 0)) {
      output.push({
        id: msgItemId,
        type: "message",
        status: status === "completed" ? "completed" : "in_progress",
        role: "assistant",
        content: [{ type: "output_text", text, annotations: [] }],
      });
    }
    for (const tc of toolCalls) {
      if (tc.kind === "custom" || tc.custom) {
        output.push({
          id: tc.itemId || `ctc_${crypto.randomBytes(8).toString("hex")}`,
          type: "custom_tool_call",
          status: "completed",
          call_id: tc.callId,
          name: tc.name,
          ...(tc.namespace ? { namespace: tc.namespace } : {}),
          input: tc.customInput ?? extractCustomToolInput(tc),
        });
        continue;
      }
      output.push({
        id: tc.itemId || `fc_${crypto.randomBytes(8).toString("hex")}`,
        type: "function_call",
        status: "completed",
        call_id: tc.callId,
        name: tc.name,
        ...(tc.namespace ? { namespace: tc.namespace } : {}),
        arguments: tc.argumentsJson,
      });
    }
    for (const img of images) {
      output.push({
        id: img.itemId || `ig_${crypto.randomBytes(8).toString("hex")}`,
        type: "image_generation_call",
        status: "completed",
        result: String(img.result || ""),
        ...(img.revisedPrompt ? { revised_prompt: img.revisedPrompt } : {}),
      });
    }
  }
  return {
    id,
    object: "response",
    created_at: createdAt,
    status,
    error: error ? { code: "server_error", message: String(error) } : null,
    incomplete_details: null,
    instructions: null,
    model,
    output,
    output_text: text,
    parallel_tool_calls: true,
    reasoning: { effort, summary: reasoningText ? "auto" : null },
    service_tier: serviceTier || "default",
    usage: status === "completed" ? toResponsesUsage(usage) : null,
    metadata: {
      upstream: "codex-cloud-backend",
      thread_source: "aeon_child",
      ...(serviceTier ? { applied_service_tier: serviceTier } : {}),
    },
  };
}

export async function executeProtocolResponsesRequest(
  parsed,
  cred,
  { warmPool = true, sessionManager = getCodexAeonSessionManager(), fetchImpl = fetch, signal, explicitThreadId } = {}
) {
  const respId = `resp_${crypto.randomBytes(12).toString("hex")}`;
  const createdAt = Math.floor(Date.now() / 1000);

  const streamOpts = {
    model: parsed.upstreamModel || parsed.model,
    effort: parsed.effort,
    serviceTier: parsed.serviceTier,
    inputItems: parsed.inputItems,
    latestInputItems: parsed.latestInputItems,
    baseInstructions: parsed.baseInstructions,
    developerInstructions: parsed.developerInstructions,
    dynamicTools: parsed.dynamicTools,
    toolResults: parsed.toolResults,
    conversationPrefixHash: parsed.conversationPrefixHash,
    outputSchema: parsed.outputSchema,
    reasoningSummary: parsed.reasoningSummary,
    warmPool,
    previousResponseId: parsed.previousResponseId,
    threadId: explicitThreadId,
    sessionManager,
    fetchImpl,
    signal,
  };

  const saveCompletedConversation = (threadId, effectiveModel, appliedServiceTier, text, toolCalls) => {
    if (!threadId) return;
    sessionManager.saveChain(respId, threadId, effectiveModel, cred?.accountId || "");
    if (toolCalls.length === 0 && parsed.configFingerprint && Array.isArray(parsed.filteredTurns) && parsed.filteredTurns.length > 0) {
      const nextHash = computeCompletedThreadHash(parsed.configFingerprint, parsed.filteredTurns, text);
      sessionManager.saveConversationThread(nextHash, {
        threadId,
        accountId: cred?.accountId || "",
        model: effectiveModel,
        appliedServiceTier,
      });
    }
  };

  const buildErrorResponse = ({ message, status = 502, code = "", signIn }) => {
    const httpStatus = Number.isInteger(status) && status >= 400 && status < 600 ? status : 502;
    const headers = {};
    if (httpStatus === 503 || httpStatus === 429) headers["Retry-After"] = "2";
    if (signIn === "expired") headers["X-Magpie-Sign-In"] = "expired";
    const errType = httpStatus === 401
      ? "authentication_error"
      : httpStatus === 429
        ? "rate_limit_error"
        : httpStatus === 400
          ? "invalid_request_error"
          : "server_error";
    return Response.json(
      { error: { message: String(message || "Upstream Codex Cloud error"), type: errType, ...(code ? { code } : {}) } },
      { status: httpStatus, headers }
    );
  };

  // Non-streaming path
  if (!parsed.stream) {
    let text = "";
    let reasoningText = "";
    let fallbackText = "";
    let usage = null;
    let effectiveModel = parsed.model;
    let appliedServiceTier = parsed.serviceTier || null;
    let turnError = null;
    let turnErrorStatus = 502;
    let turnErrorCode = "";
    let turnErrorSignIn;
    let threadId = null;
    const toolCalls = [];
    const images = [];

    const gen = executeAeonChildStream(cred, streamOpts);
    try {
      for await (const ev of gen) {
        if (ev.type === "thread_ready") {
          threadId = ev.threadId;
          if ("appliedServiceTier" in ev) appliedServiceTier = ev.appliedServiceTier;
        } else if (ev.type === "text_delta") {
          text += ev.delta;
        } else if (ev.type === "reasoning_summary_delta" || ev.type === "reasoning_delta") {
          reasoningText += ev.delta;
        } else if (ev.type === "agent_message_completed" && ev.text) {
          fallbackText = ev.text;
        } else if (ev.type === "image_generated") {
          images.push(ev);
        } else if (ev.type === "tool_call") {
          const resolved = resolveClientToolCall(ev, parsed.toolMetaMap);
          toolCalls.push({
            ...resolved,
            itemId: `${resolved.kind === "custom" ? "ctc" : "fc"}_${crypto.randomBytes(8).toString("hex")}`,
          });
        } else if (ev.type === "token_usage") {
          usage = ev.usage;
        } else if (ev.type === "turn_completed") {
          usage = ev.usage || usage;
          effectiveModel = ev.effectiveModel || effectiveModel;
          if ("serviceTier" in ev) appliedServiceTier = ev.serviceTier;
          turnError = ev.error;
          if (ev.errorHttpStatus) turnErrorStatus = ev.errorHttpStatus;
          if (ev.errorCode) turnErrorCode = ev.errorCode;
          if (ev.errorSignIn) turnErrorSignIn = ev.errorSignIn;
        }
      }
    } catch (err) {
      if (signal?.aborted) throw err;
      return buildErrorResponse({
        message: err?.message || String(err),
        status: err?.httpStatus || 502,
        code: err?.code || "",
        signIn: err?.signIn,
      });
    } finally {
      await gen.return?.().catch?.(() => {});
    }

    if (!text && fallbackText && toolCalls.length === 0) text = fallbackText;
    if (turnError) {
      return buildErrorResponse({
        message: turnError,
        status: turnErrorStatus,
        code: turnErrorCode,
        signIn: turnErrorSignIn,
      });
    }

    saveCompletedConversation(threadId, effectiveModel, appliedServiceTier, text, toolCalls);

    return Response.json(buildResponsesObject({
      id: respId,
      createdAt,
      model: effectiveModel,
      effort: parsed.effort,
      serviceTier: appliedServiceTier,
      status: "completed",
      text,
      reasoningText,
      toolCalls,
      images,
      msgItemId: `msg_${crypto.randomBytes(8).toString("hex")}`,
      reasoningItemId: `rs_${crypto.randomBytes(8).toString("hex")}`,
      usage,
    }));
  }

  // Streaming SSE path (wait for preflight output before committing 200 SSE)
  const encoder = new TextEncoder();
  const streamCtl = new AbortController();
  const onParentAbort = () => streamCtl.abort(signal?.reason);
  if (signal) {
    if (signal.aborted) streamCtl.abort(signal.reason);
    else signal.addEventListener("abort", onParentAbort, { once: true });
  }
  const gen = executeAeonChildStream(cred, { ...streamOpts, signal: streamCtl.signal });

  let preflightThreadId = null;
  let preflightEffectiveModel = parsed.model;
  let preflightServiceTier = parsed.serviceTier || null;
  let preflightUsage = null;
  const preflightEvents = [];
  let genExhausted = false;

  try {
    while (true) {
      const step = await gen.next();
      if (step.done) {
        genExhausted = true;
        break;
      }
      const ev = step.value;
      if (ev.type === "thread_ready") {
        preflightThreadId = ev.threadId;
        if ("appliedServiceTier" in ev) preflightServiceTier = ev.appliedServiceTier;
        continue;
      }
      if (ev.type === "model_rerouted" && ev.toModel) {
        preflightEffectiveModel = ev.toModel;
        continue;
      }
      if (ev.type === "token_usage") {
        preflightUsage = ev.usage;
        continue;
      }
      if (
        ev.type === "reasoning_summary_delta" ||
        ev.type === "reasoning_delta" ||
        ev.type === "text_delta" ||
        ev.type === "tool_call" ||
        ev.type === "image_generated" ||
        ev.type === "agent_message_completed" ||
        ev.type === "turn_completed"
      ) {
        if (ev.type === "turn_completed" && ev.error) {
          if (signal) signal.removeEventListener("abort", onParentAbort);
          streamCtl.abort();
          await gen.return?.().catch?.(() => {});
          return buildErrorResponse({
            message: ev.error,
            status: ev.errorHttpStatus || 502,
            code: ev.errorCode || "",
            signIn: ev.errorSignIn,
          });
        }
        preflightEvents.push(ev);
        break;
      }
    }
  } catch (err) {
    if (signal) signal.removeEventListener("abort", onParentAbort);
    streamCtl.abort();
    await gen.return?.().catch?.(() => {});
    if (signal?.aborted) throw err;
    return buildErrorResponse({
      message: err?.message || String(err),
      status: err?.httpStatus || 502,
      code: err?.code || "",
      signIn: err?.signIn,
    });
  }

  let closed = false;
  let keepalive = null;

  const bodyStream = new ReadableStream({
    async start(controller) {
      const emit = (chunk) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(chunk));
        } catch {
          closed = true;
        }
      };
      keepalive = setInterval(() => {
        emit(": keepalive\n\n");
      }, 5000);
      keepalive?.unref?.();

      let seq = 0;
      let text = "";
      let reasoningText = "";
      let fallbackText = "";
      let usage = preflightUsage;
      let effectiveModel = preflightEffectiveModel;
      let appliedServiceTier = preflightServiceTier;
      let threadId = preflightThreadId;
      const toolCalls = [];
      const images = [];
      const emittedOutputItems = [];

      let msgItemId = `msg_${crypto.randomBytes(8).toString("hex")}`;
      let reasoningItemId = `rs_${crypto.randomBytes(8).toString("hex")}`;
      let reasoningActive = false;
      let textActive = false;
      let anyTextEmitted = false;
      let currentReasoningText = "";
      let currentMsgText = "";
      let nextOutputIndex = 0;
      let reasoningOutputIndex = 0;
      let textOutputIndex = 0;

      const closeTextIfOpen = () => {
        if (!textActive) return;
        textActive = false;
        const itemObj = {
          id: msgItemId,
          type: "message",
          status: "completed",
          role: "assistant",
          content: [{ type: "output_text", text: currentMsgText, annotations: [] }],
        };
        emittedOutputItems.push(itemObj);
        emit(sse("response.output_text.done", {
          type: "response.output_text.done", sequence_number: seq++, item_id: msgItemId, output_index: textOutputIndex, content_index: 0, text: currentMsgText,
        }));
        emit(sse("response.content_part.done", {
          type: "response.content_part.done", sequence_number: seq++, item_id: msgItemId, output_index: textOutputIndex, content_index: 0,
          part: { type: "output_text", text: currentMsgText, annotations: [] },
        }));
        emit(sse("response.output_item.done", {
          type: "response.output_item.done", sequence_number: seq++, output_index: textOutputIndex, item: itemObj,
        }));
        currentMsgText = "";
      };

      const closeReasoningIfOpen = () => {
        if (!reasoningActive) return;
        reasoningActive = false;
        const itemObj = {
          id: reasoningItemId,
          type: "reasoning",
          status: "completed",
          summary: [{ type: "summary_text", text: currentReasoningText }],
        };
        emittedOutputItems.push(itemObj);
        emit(sse("response.reasoning_summary_text.done", {
          type: "response.reasoning_summary_text.done", sequence_number: seq++, item_id: reasoningItemId, output_index: reasoningOutputIndex, summary_index: 0, text: currentReasoningText,
        }));
        emit(sse("response.reasoning_summary_part.done", {
          type: "response.reasoning_summary_part.done", sequence_number: seq++, item_id: reasoningItemId, output_index: reasoningOutputIndex, summary_index: 0,
          part: { type: "summary_text", text: currentReasoningText },
        }));
        emit(sse("response.output_item.done", {
          type: "response.output_item.done", sequence_number: seq++, output_index: reasoningOutputIndex, item: itemObj,
        }));
        currentReasoningText = "";
      };

      const openReasoningIfNeeded = () => {
        if (reasoningActive) return;
        closeTextIfOpen();
        reasoningActive = true;
        currentReasoningText = "";
        reasoningItemId = `rs_${crypto.randomBytes(8).toString("hex")}`;
        reasoningOutputIndex = nextOutputIndex++;
        emit(sse("response.output_item.added", {
          type: "response.output_item.added", sequence_number: seq++, output_index: reasoningOutputIndex,
          item: { id: reasoningItemId, type: "reasoning", status: "in_progress", summary: [] },
        }));
        emit(sse("response.reasoning_summary_part.added", {
          type: "response.reasoning_summary_part.added", sequence_number: seq++, item_id: reasoningItemId, output_index: reasoningOutputIndex, summary_index: 0,
          part: { type: "summary_text", text: "" },
        }));
      };

      const openTextIfNeeded = () => {
        if (textActive) return;
        closeReasoningIfOpen();
        textActive = true;
        anyTextEmitted = true;
        currentMsgText = "";
        msgItemId = `msg_${crypto.randomBytes(8).toString("hex")}`;
        textOutputIndex = nextOutputIndex++;
        emit(sse("response.output_item.added", {
          type: "response.output_item.added", sequence_number: seq++, output_index: textOutputIndex,
          item: { id: msgItemId, type: "message", status: "in_progress", role: "assistant", content: [] },
        }));
        emit(sse("response.content_part.added", {
          type: "response.content_part.added", sequence_number: seq++, item_id: msgItemId, output_index: textOutputIndex, content_index: 0,
          part: { type: "output_text", text: "", annotations: [] },
        }));
      };

      try {
        const initial = buildResponsesObject({
          id: respId, createdAt, model: effectiveModel, effort: parsed.effort, serviceTier: appliedServiceTier,
          status: "in_progress", text: "", reasoningText: "", msgItemId, reasoningItemId, usage: null,
        });
        emit(sse("response.created", { type: "response.created", sequence_number: seq++, response: initial }));
        emit(sse("response.in_progress", { type: "response.in_progress", sequence_number: seq++, response: initial }));

        const remainingEvents = async function* () {
          for (const ev of preflightEvents) yield ev;
          preflightEvents.length = 0;
          if (!genExhausted) {
            while (true) {
              const step = await gen.next();
              if (step.done) break;
              yield step.value;
            }
          }
        };

        for await (const ev of remainingEvents()) {
          if (closed) break;
          if (ev.type === "thread_ready") {
            threadId = ev.threadId;
            if ("appliedServiceTier" in ev) appliedServiceTier = ev.appliedServiceTier;
          } else if (ev.type === "reasoning_summary_delta" || ev.type === "reasoning_delta") {
            openReasoningIfNeeded();
            reasoningText += ev.delta;
            currentReasoningText += ev.delta;
            emit(sse("response.reasoning_summary_text.delta", {
              type: "response.reasoning_summary_text.delta", sequence_number: seq++, item_id: reasoningItemId,
              output_index: reasoningOutputIndex, summary_index: 0, delta: ev.delta,
            }));
          } else if (ev.type === "text_delta") {
            openTextIfNeeded();
            text += ev.delta;
            currentMsgText += ev.delta;
            emit(sse("response.output_text.delta", {
              type: "response.output_text.delta", sequence_number: seq++, item_id: msgItemId,
              output_index: textOutputIndex, content_index: 0, delta: ev.delta,
            }));
          } else if (ev.type === "tool_call") {
            closeReasoningIfOpen();
            closeTextIfOpen();
            const resolved = resolveClientToolCall(ev, parsed.toolMetaMap);
            const isCustom = resolved.kind === "custom";
            const itemId = `${isCustom ? "ctc" : "fc"}_${crypto.randomBytes(8).toString("hex")}`;
            const tc = { ...resolved, itemId };
            toolCalls.push(tc);
            const outIdx = nextOutputIndex++;
            if (isCustom) {
              const inp = tc.customInput ?? extractCustomToolInput(tc);
              const customDoneItem = {
                id: itemId, type: "custom_tool_call", status: "completed", call_id: tc.callId, name: tc.name,
                ...(tc.namespace ? { namespace: tc.namespace } : {}), input: inp,
              };
              emittedOutputItems.push(customDoneItem);
              emit(sse("response.output_item.added", {
                type: "response.output_item.added", sequence_number: seq++, output_index: outIdx,
                item: { id: itemId, type: "custom_tool_call", status: "in_progress", call_id: tc.callId, name: tc.name, ...(tc.namespace ? { namespace: tc.namespace } : {}), input: "" },
              }));
              emit(sse("response.custom_tool_call_input.delta", {
                type: "response.custom_tool_call_input.delta", sequence_number: seq++, item_id: itemId, output_index: outIdx, delta: inp,
              }));
              emit(sse("response.custom_tool_call_input.done", {
                type: "response.custom_tool_call_input.done", sequence_number: seq++, item_id: itemId, output_index: outIdx, input: inp,
              }));
              emit(sse("response.output_item.done", {
                type: "response.output_item.done", sequence_number: seq++, output_index: outIdx, item: customDoneItem,
              }));
            } else {
              const fcDoneItem = {
                id: itemId, type: "function_call", status: "completed", call_id: tc.callId, name: tc.name,
                ...(tc.namespace ? { namespace: tc.namespace } : {}), arguments: tc.argumentsJson,
              };
              emittedOutputItems.push(fcDoneItem);
              emit(sse("response.output_item.added", {
                type: "response.output_item.added", sequence_number: seq++, output_index: outIdx,
                item: { id: itemId, type: "function_call", status: "in_progress", call_id: tc.callId, name: tc.name, ...(tc.namespace ? { namespace: tc.namespace } : {}), arguments: "" },
              }));
              emit(sse("response.function_call_arguments.delta", {
                type: "response.function_call_arguments.delta", sequence_number: seq++, item_id: itemId, output_index: outIdx, delta: tc.argumentsJson,
              }));
              emit(sse("response.function_call_arguments.done", {
                type: "response.function_call_arguments.done", sequence_number: seq++, item_id: itemId, output_index: outIdx, arguments: tc.argumentsJson,
              }));
              emit(sse("response.output_item.done", {
                type: "response.output_item.done", sequence_number: seq++, output_index: outIdx, item: fcDoneItem,
              }));
            }
          } else if (ev.type === "image_generated") {
            closeReasoningIfOpen();
            closeTextIfOpen();
            const itemId = ev.itemId || `ig_${crypto.randomBytes(8).toString("hex")}`;
            const img = { ...ev, itemId };
            images.push(img);
            const outIdx = nextOutputIndex++;
            const doneItem = {
              id: itemId, type: "image_generation_call", status: "completed", result: String(img.result || ""),
              ...(img.revisedPrompt ? { revised_prompt: img.revisedPrompt } : {}),
            };
            emittedOutputItems.push(doneItem);
            emit(sse("response.output_item.added", {
              type: "response.output_item.added", sequence_number: seq++, output_index: outIdx,
              item: { id: itemId, type: "image_generation_call", status: "in_progress", result: "" },
            }));
            emit(sse("response.output_item.done", {
              type: "response.output_item.done", sequence_number: seq++, output_index: outIdx, item: doneItem,
            }));
          } else if (ev.type === "agent_message_completed" && ev.text) {
            fallbackText = ev.text;
          } else if (ev.type === "token_usage") {
            usage = ev.usage;
          } else if (ev.type === "turn_completed") {
            usage = ev.usage || usage;
            effectiveModel = ev.effectiveModel || effectiveModel;
            if ("serviceTier" in ev) appliedServiceTier = ev.serviceTier;
            if (ev.error) throw new Error(ev.error);
          }
        }

        if (closed) return;
        if (!text && fallbackText && toolCalls.length === 0) {
          openTextIfNeeded();
          text = fallbackText;
          currentMsgText = fallbackText;
          emit(sse("response.output_text.delta", {
            type: "response.output_text.delta", sequence_number: seq++, item_id: msgItemId,
            output_index: textOutputIndex, content_index: 0, delta: text,
          }));
        }

        closeReasoningIfOpen();
        if (!anyTextEmitted && toolCalls.length === 0 && images.length === 0) openTextIfNeeded();
        closeTextIfOpen();

        saveCompletedConversation(threadId, effectiveModel, appliedServiceTier, text, toolCalls);

        const doneResp = buildResponsesObject({
          id: respId, createdAt, model: effectiveModel, effort: parsed.effort, serviceTier: appliedServiceTier,
          status: "completed", text, reasoningText, toolCalls, msgItemId, reasoningItemId, outputItems: emittedOutputItems, usage,
        });
        emit(sse("response.completed", { type: "response.completed", sequence_number: seq++, response: doneResp }));
      } catch (err) {
        if (!closed) {
          emit(sse("error", { type: "error", message: err?.message || String(err), code: "server_error" }));
        }
      } finally {
        if (signal) signal.removeEventListener("abort", onParentAbort);
        if (keepalive) {
          clearInterval(keepalive);
          keepalive = null;
        }
        preflightEvents.length = 0;
        emittedOutputItems.length = 0;
        toolCalls.length = 0;
        images.length = 0;
        await gen.return?.().catch?.(() => {});
        if (!closed) {
          closed = true;
          try {
            controller.close();
          } catch {}
        }
      }
    },
    cancel() {
      closed = true;
      if (keepalive) {
        clearInterval(keepalive);
        keepalive = null;
      }
      if (signal) signal.removeEventListener("abort", onParentAbort);
      streamCtl.abort();
      preflightEvents.length = 0;
      gen.return?.().catch?.(() => {});
    },
  });

  return new Response(bodyStream, {
    status: 200,
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
    },
  });
}
