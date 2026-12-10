import { NextResponse } from "next/server";
import { createProviderConnection } from "@/models";
import { extractCodexAccountInfo } from "@/lib/oauth/providers";

function parsePastedPayload(rawInput) {
  const trimmed = String(rawInput || "").trim();
  if (!trimmed.startsWith("{")) {
    return { accessToken: trimmed, refreshToken: null, idToken: null, accountId: null };
  }
  try {
    const parsed = JSON.parse(trimmed);
    const src = parsed?.tokens && typeof parsed.tokens === "object" ? parsed.tokens : parsed;
    return {
      accessToken: src?.accessToken || src?.access_token || "",
      refreshToken: src?.refreshToken || src?.refresh_token || null,
      idToken: src?.idToken || src?.id_token || null,
      accountId: src?.account_id || parsed?.account_id || null,
      email: src?.email || parsed?.email || null,
      name: parsed?.name || null,
    };
  } catch {
    return { accessToken: trimmed, refreshToken: null, idToken: null, accountId: null };
  }
}

/**
 * POST /api/oauth/codex-aeon/import-token
 * Import a ChatGPT access token (or Codex CLI auth.json object) as a codex-aeon connection.
 *
 * Body: { accessToken: string, refreshToken?: string, idToken?: string, name?: string }
 */
export async function POST(request) {
  try {
    const body = await request.json();
    const parsed = parsePastedPayload(body?.accessToken);
    const token = String(parsed.accessToken || "").trim();
    const refreshToken = body?.refreshToken || parsed.refreshToken || null;
    const idToken = body?.idToken || parsed.idToken || null;
    const explicitName = body?.name || parsed.name || null;

    if (!token) {
      return NextResponse.json(
        { error: "Access token is required" },
        { status: 400 }
      );
    }

    let email = parsed.email || null;
    const authType = refreshToken ? "oauth" : "access_token";
    const providerSpecificData = {
      authMethod: refreshToken ? "imported_oauth" : "access_token",
    };
    if (parsed.accountId) {
      providerSpecificData.chatgptAccountId = parsed.accountId;
    }

    try {
      const parts = token.split(".");
      if (parts.length === 3) {
        const base64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
        const padded = base64 + "=".repeat((4 - (base64.length % 4)) % 4);
        const payload = JSON.parse(Buffer.from(padded, "base64").toString("utf8"));
        const auth = payload["https://api.openai.com/auth"] || {};
        const profile = payload["https://api.openai.com/profile"] || {};
        email = email || profile.email || payload.email || payload.preferred_username || null;
        if (auth.chatgpt_account_id) providerSpecificData.chatgptAccountId = auth.chatgpt_account_id;
        if (auth.chatgpt_plan_type) providerSpecificData.chatgptPlanType = auth.chatgpt_plan_type;
        if (payload.exp) providerSpecificData.jwtExp = payload.exp;
      }
    } catch {
      // Allow non-JWT opaque tokens
    }

    if (!email || !providerSpecificData.chatgptAccountId || !providerSpecificData.chatgptPlanType) {
      const info = extractCodexAccountInfo(idToken || token);
      if (!email && info.email) email = info.email;
      if (!providerSpecificData.chatgptAccountId && info.chatgptAccountId) {
        providerSpecificData.chatgptAccountId = info.chatgptAccountId;
      }
      if (!providerSpecificData.chatgptPlanType && info.chatgptPlanType) {
        providerSpecificData.chatgptPlanType = info.chatgptPlanType;
      }
    }

    const connectionName = explicitName || email || "Codex Aeon Token";

    const connection = await createProviderConnection({
      provider: "codex-aeon",
      authType,
      accessToken: token,
      ...(refreshToken ? { refreshToken } : {}),
      ...(idToken ? { idToken } : {}),
      name: connectionName,
      email,
      providerSpecificData,
      testStatus: "active",
    });

    return NextResponse.json({
      success: true,
      connection: {
        id: connection.id,
        provider: connection.provider,
        email: connection.email,
        name: connection.name,
        workspace: providerSpecificData.chatgptAccountId || null,
        plan: providerSpecificData.chatgptPlanType || null,
      },
    });
  } catch (error) {
    console.error("[CodexAeon ImportToken] Error:", error);
    return NextResponse.json(
      { error: error.message || "Failed to import token" },
      { status: 500 }
    );
  }
}
