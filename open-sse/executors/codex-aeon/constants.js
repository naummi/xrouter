// Constants & model catalog for Codex Aeon (Codex Cloud App Server Backend / aeon_child).

export const PROVIDER_ID = "codex-aeon";
export const PROVIDER_ALIAS = "ca";
export const PROVIDER_NAME = "Codex Aeon";
export const DISPLAY_PREFIX = "Codex Aeon · ";

export const ASB_BASE_URL = "https://codex-cloud-backend.chatgpt.com";
export const ASB_GRPC_URL = `${ASB_BASE_URL}/grpc`;
export const CHATGPT_WHAM_USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";

export const OAUTH_TOKEN_URL = "https://auth.openai.com/oauth/token";
export const OAUTH_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";

export const CODEX_ORIGINATOR = "Codex Desktop";
export const CODEX_PRODUCT_SKU = "codex";
export const CODEX_USER_AGENT = "Codex Desktop/26.1201.41126 (Windows; x86_64)";

export const ASB_RPC_TIMEOUT_MS = 150_000;
export const ASB_MODEL_CATALOG_TIMEOUT_MS = 10_000;
export const ASB_MODEL_CATALOG_MAX_BYTES = 1024 * 1024;
export const ASB_ATTACH_OPEN_TIMEOUT_MS = 30_000;
export const ASB_ATTACH_RECOVERY_IDLE_MS = 120_000;
export const ASB_PREWARM_REPLENISH_TIMEOUT_MS = 15_000;
export const ASB_INTERRUPT_TIMEOUT_MS = 5_000;
export const ASB_MAX_IMAGE_MESSAGE_BYTES = 4 * 1024 * 1024 - 256 * 1024;
export const ASB_MAX_NDJSON_LINE_BYTES = 16 * 1024 * 1024;

export const ADD_USER_MESSAGE_MODE_START_IF_IDLE = 3;
export const ADD_USER_MESSAGE_RETRY_DELAYS_MS = Object.freeze([300, 900]);

export const RPC_METHODS = Object.freeze({
  LIST_MODELS: "/oaiproto.codex_app_server_backend.DiscoveryService/ListModels",
  READ_RATE_LIMITS: "/oaiproto.codex_app_server_backend.DiscoveryService/ReadAccountRateLimits",
  PREWARM: "/oaiproto.codex_app_server_backend.ThreadService/Prewarm",
  RESUME: "/oaiproto.codex_app_server_backend.ThreadService/Resume",
  ATTACH: "/oaiproto.codex_app_server_backend.ThreadService/Attach",
  ADD_USER_MESSAGE: "/oaiproto.codex_app_server_backend.ThreadService/AddUserMessage",
  RESPOND_SERVER_REQUEST: "/oaiproto.codex_app_server_backend.ThreadService/RespondServerRequest",
  INTERRUPT_TURN: "/oaiproto.codex_app_server_backend.ThreadService/InterruptTurn",
});

export const VALID_EFFORTS = Object.freeze(["low", "medium", "high", "xhigh", "max", "ultra"]);
export const VALID_SERVICE_TIERS = Object.freeze(["fast", "flex", "ultrafast"]);

// Built-in Codex Cloud aeon_child tools & namespaces shadowed unless aliased.
export const LOCAL_TOOL_ALIAS_PREFIX = "client_";
export const CLOUD_BUILTIN_TOOL_NAMES = new Set([
  "exec_command",
  "write_stdin",
  "apply_patch",
  "view_image",
  "list_mcp_resources",
  "list_mcp_resource_templates",
  "read_mcp_resource",
  "wait_for_environment",
  "clock__curr_time",
  "image_gen__imagegen",
  "message_user__request_user_input",
  "exec",
  "wait",
  "request_user_input_async",
  "send_message_to_user_async",
  "spawn_agent",
  "send_message",
  "wait_agent",
  "list_agents",
  "interrupt_agent",
  "followup_task",
  "shell",
  "shell_command",
  "local_shell",
  "update_plan",
  "request_user_input",
  "send_input",
  "close_agent",
  "resume_agent",
]);
export const CLOUD_BUILTIN_NAMESPACES = new Set(["functions", "collaboration"]);

export const AEON_CLOUD_BASELINE_TOKENS = 12000;
export const MAX_TOOL_OUTPUT_CHARS = 80000;

export const DEFAULT_MODELS = Object.freeze([
  {
    id: "gpt-6.2-sol",
    displayName: "GPT-6.2-Sol",
    name: `${DISPLAY_PREFIX}GPT-6.2-Sol`,
    context: 500000,
    output: 128000,
    efforts: ["low", "medium", "high", "xhigh", "max", "ultra"],
    defaultEffort: "medium",
    image: true,
  },
  {
    id: "gpt-6.2-astra",
    displayName: "GPT-6.2-Astra",
    name: `${DISPLAY_PREFIX}GPT-6.2-Astra`,
    context: 272000,
    output: 128000,
    efforts: ["low", "medium", "high", "xhigh", "max", "ultra"],
    defaultEffort: "high",
    image: true,
  },
  {
    id: "gpt-6.1-terra",
    displayName: "GPT-6.1 Terra",
    name: `${DISPLAY_PREFIX}GPT-6.1 Terra`,
    context: 272000,
    output: 128000,
    efforts: ["low", "medium", "high", "xhigh", "max", "ultra"],
    defaultEffort: "medium",
    image: true,
  },
  {
    id: "gpt-6.1-sol",
    displayName: "GPT-6.1-Sol",
    name: `${DISPLAY_PREFIX}GPT-6.1-Sol`,
    context: 272000,
    output: 128000,
    efforts: ["low", "medium", "high", "xhigh", "max", "ultra"],
    defaultEffort: "medium",
    image: true,
  },
  {
    id: "gpt-6-sol",
    displayName: "GPT-6-Sol",
    name: `${DISPLAY_PREFIX}GPT-6-Sol`,
    context: 272000,
    output: 128000,
    efforts: ["low", "medium", "high", "xhigh", "max", "ultra"],
    defaultEffort: "medium",
    image: true,
  },
  {
    id: "gpt-6-luna",
    displayName: "GPT-6-Luna",
    name: `${DISPLAY_PREFIX}GPT-6-Luna`,
    context: 272000,
    output: 128000,
    efforts: ["low", "medium", "high", "xhigh", "max"],
    defaultEffort: "low",
    image: true,
  },
  {
    id: "gpt-6-astra",
    displayName: "GPT-6-Astra",
    name: `${DISPLAY_PREFIX}GPT-6-Astra`,
    context: 272000,
    output: 128000,
    efforts: ["low", "medium", "high", "xhigh", "max", "ultra"],
    defaultEffort: "high",
    image: true,
  },
  {
    id: "gpt-5.6-luna",
    displayName: "GPT-5.6-Luna",
    name: `${DISPLAY_PREFIX}GPT-5.6-Luna`,
    context: 272000,
    output: 128000,
    efforts: ["low", "medium", "high", "xhigh", "max"],
    defaultEffort: "low",
    image: true,
  },
]);

export const IMAGE_MODEL_ALIASES = Object.freeze({
  "gpt-image-2": "gpt-6.2-astra",
});

export function stripProviderPrefix(modelId) {
  if (!modelId || typeof modelId !== "string") return "gpt-6.2-sol";
  let m = modelId.trim();
  const lower = m.toLowerCase();
  if (lower.startsWith(`${PROVIDER_ID}/`)) {
    m = m.slice(PROVIDER_ID.length + 1);
  } else if (lower.startsWith(`${PROVIDER_ALIAS}/`)) {
    m = m.slice(PROVIDER_ALIAS.length + 1);
  }
  if (m.startsWith(DISPLAY_PREFIX)) {
    const label = m.slice(DISPLAY_PREFIX.length).trim().toLowerCase();
    const hit = DEFAULT_MODELS.find((x) => x.displayName.toLowerCase() === label);
    if (hit) return hit.id;
  }
  return m || "gpt-6.2-sol";
}

export function resolveUpstreamModel(modelId) {
  const clean = stripProviderPrefix(modelId);
  return IMAGE_MODEL_ALIASES[clean.toLowerCase()] || clean;
}

export function normalizeEffort(raw, fallback = "medium") {
  if (!raw || typeof raw !== "string") return fallback;
  const v = raw.trim().toLowerCase();
  if (VALID_EFFORTS.includes(v)) return v;
  if (v === "minimal" || v === "none") return "low";
  if (v === "extra_high" || v === "extra-high" || v === "very_high") return "xhigh";
  return fallback;
}

export function normalizeServiceTier(raw, fallback = null) {
  if (raw === undefined) return fallback;
  if (raw === null) return null;
  if (typeof raw !== "string") return fallback;
  const v = raw.trim().toLowerCase();
  if (!v) return fallback;
  if (v === "default" || v === "standard" || v === "auto" || v === "none" || v === "off") return null;
  if (v === "priority" || v === "fast") return "fast";
  if (v === "flex" || v === "ultrafast") return v;
  return fallback;
}

export function getModelContextWindow(modelId) {
  const cleanId = stripProviderPrefix(modelId).toLowerCase();
  const hit = DEFAULT_MODELS.find((m) => m.id.toLowerCase() === cleanId);
  return Number(hit?.context || 272000);
}
