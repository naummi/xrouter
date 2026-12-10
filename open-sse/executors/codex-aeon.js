// Executor for Codex Aeon (Codex Cloud App Server Backend / aeon_child threads).
import { BaseExecutor } from "./base.js";
import { PROVIDERS } from "../config/providers.js";
import { proxyAwareFetch } from "../utils/proxyFetch.js";
import { refreshAccessToken } from "../services/tokenRefresh.js";
import { ASB_GRPC_URL, CODEX_PRODUCT_SKU } from "./codex-aeon/constants.js";
import { decodeJwtAccountId } from "./codex-aeon/rpc.js";
import { executeProtocolResponsesRequest, parseResponsesRequest } from "./codex-aeon/protocol.js";

export class CodexAeonExecutor extends BaseExecutor {
  constructor() {
    super("codex-aeon", PROVIDERS["codex-aeon"] || {
      authType: "oauth",
      authHeader: "authorization",
      tokenType: "Bearer",
      refreshPriority: 100,
    });
  }

  buildCredentials(credentials) {
    const accessToken = credentials?.accessToken || credentials?.apiKey || "";
    const accountId =
      credentials?.providerSpecificData?.chatgptAccountId ||
      credentials?.providerSpecificData?.accountId ||
      decodeJwtAccountId(accessToken) ||
      "";
    return { accessToken, accountId };
  }

  async refreshCredentials(credentials, log) {
    if (!credentials?.refreshToken || credentials?.authType === "access_token") {
      return null;
    }
    return await refreshAccessToken("codex-aeon", credentials.refreshToken, credentials, log);
  }

  needsRefresh(credentials) {
    if (!credentials?.refreshToken || credentials?.authType === "access_token") {
      return false;
    }
    return super.needsRefresh(credentials);
  }

  async execute({ model, body, stream, credentials, signal, proxyOptions = null, providerOverrides = null }) {
    const cred = this.buildCredentials(credentials);
    const headerTier =
      credentials?.rawHeaders?.["x-codex-service-tier"] ||
      credentials?.rawHeaders?.["X-Codex-Service-Tier"] ||
      undefined;

    const parsed = parseResponsesRequest(
      { ...body, model: body?.model || model, stream: Boolean(stream) },
      {
        model,
        headerServiceTier: headerTier ?? providerOverrides?.serviceTier,
      }
    );

    const fetchImpl = (url, init) => proxyAwareFetch(url, init, proxyOptions);
    const response = await executeProtocolResponsesRequest(parsed, cred, {
      fetchImpl,
      signal,
      warmPool: true,
    });

    return {
      response,
      url: ASB_GRPC_URL,
      headers: {
        "Content-Type": "application/json",
        "X-OpenAI-Product-Sku": CODEX_PRODUCT_SKU,
      },
      transformedBody: body,
      responseFormat: "openai-responses",
    };
  }
}

export default CodexAeonExecutor;
