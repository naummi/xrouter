const GPT_6_AEON_ULTRA_LEVELS = ["low", "medium", "high", "xhigh", "max", "ultra"];
const GPT_6_AEON_LITE_LEVELS = ["low", "medium", "high", "xhigh", "max"];

export default {
  id: "codex-aeon",
  priority: 31,
  alias: "ca",
  uiAlias: "ca",
  display: {
    name: "Codex Aeon",
    icon: "code",
    color: "#60A5FA",
    website: "https://chatgpt.com/codex",
    notice: {
      signupUrl: "https://chatgpt.com/codex",
    },
  },
  category: "oauth",
  thinkingConfig: {
    options: [
      "auto",
      "none",
      "low",
      "medium",
      "high",
    ],
    defaultMode: "auto",
  },
  transport: {
    baseUrl: "https://codex-cloud-backend.chatgpt.com/grpc",
    format: "openai-responses",
    forceStream: true,
    usage: {
      url: "https://chatgpt.com/backend-api/wham/usage",
      resetCreditsUrl: "https://chatgpt.com/backend-api/wham/rate-limit-reset-credits",
      resetCreditsConsumeUrl: "https://chatgpt.com/backend-api/wham/rate-limit-reset-credits/consume",
    },
  },
  models: [
    { id: "gpt-6.2-sol", name: "GPT 6.2 Sol", thinkingLevels: GPT_6_AEON_ULTRA_LEVELS },
    { id: "gpt-6.2-sol[1m]", name: "GPT 6.2 Sol (extended context)", upstreamModelId: "gpt-6.2-sol", thinkingLevels: GPT_6_AEON_ULTRA_LEVELS },
    { id: "gpt-6.2-astra", name: "GPT 6.2 Astra", thinkingLevels: GPT_6_AEON_ULTRA_LEVELS },
    { id: "gpt-6.2-astra[1m]", name: "GPT 6.2 Astra (extended context)", upstreamModelId: "gpt-6.2-astra", thinkingLevels: GPT_6_AEON_ULTRA_LEVELS },
    { id: "gpt-6.1-terra", name: "GPT 6.1 Terra", thinkingLevels: GPT_6_AEON_ULTRA_LEVELS },
    { id: "gpt-6.1-terra[1m]", name: "GPT 6.1 Terra (extended context)", upstreamModelId: "gpt-6.1-terra", thinkingLevels: GPT_6_AEON_ULTRA_LEVELS },
    { id: "gpt-6.1-sol", name: "GPT 6.1 Sol", thinkingLevels: GPT_6_AEON_ULTRA_LEVELS },
    { id: "gpt-6.1-sol[1m]", name: "GPT 6.1 Sol (extended context)", upstreamModelId: "gpt-6.1-sol", thinkingLevels: GPT_6_AEON_ULTRA_LEVELS },
    { id: "gpt-6-sol", name: "GPT 6.0 Sol", thinkingLevels: GPT_6_AEON_ULTRA_LEVELS },
    { id: "gpt-6-sol[1m]", name: "GPT 6.0 Sol (extended context)", upstreamModelId: "gpt-6-sol", thinkingLevels: GPT_6_AEON_ULTRA_LEVELS },
    { id: "gpt-6-luna", name: "GPT 6.0 Luna", thinkingLevels: GPT_6_AEON_LITE_LEVELS },
    { id: "gpt-6-luna[1m]", name: "GPT 6.0 Luna (extended context)", upstreamModelId: "gpt-6-luna", thinkingLevels: GPT_6_AEON_LITE_LEVELS },
    { id: "gpt-6-astra", name: "GPT 6.0 Astra", thinkingLevels: GPT_6_AEON_ULTRA_LEVELS },
    { id: "gpt-6-astra[1m]", name: "GPT 6.0 Astra (extended context)", upstreamModelId: "gpt-6-astra", thinkingLevels: GPT_6_AEON_ULTRA_LEVELS },
    { id: "gpt-5.6-luna", name: "GPT 5.6 Luna", thinkingLevels: GPT_6_AEON_LITE_LEVELS },
    { id: "gpt-5.6-luna[1m]", name: "GPT 5.6 Luna (extended context)", upstreamModelId: "gpt-5.6-luna", thinkingLevels: GPT_6_AEON_LITE_LEVELS },
    { id: "gpt-image-2", name: "GPT Image 2", upstreamModelId: "gpt-6.2-astra", capabilities: ["text2img", "edit", "multiImage"], params: ["size", "quality", "background", "image_detail", "output_format"], kind: "image" },
  ],
  serviceKinds: ["llm", "image"],
  oauth: {
    clientId: "app_EMoamEEZ73f0CkXaXp7hrann",
    authorizeUrl: "https://auth.openai.com/oauth/authorize",
    tokenUrl: "https://auth.openai.com/oauth/token",
    scope: "openid profile email offline_access",
    codeChallengeMethod: "S256",
    fixedPort: 1455,
    callbackPath: "/auth/callback",
    extraParams: {
      id_token_add_organizations: "true",
      codex_cli_simplified_flow: "true",
      originator: "codex_cli_rs",
    },
    refreshLeadMs: 600000,
    refresh: {
      encoding: "form",
      scope: "openid profile email offline_access",
    },
    maxRefreshAgeMs: 691200000,
    trackRefreshAt: true,
  },
  features: {
    usage: true,
  },
};
