import { NextResponse } from "next/server";
import { createProviderConnection } from "@/models";
import { extractCodexAccountInfo } from "@/lib/oauth/providers";

function normalizeCodexAeonImportItem(raw) {
  const {
    id: _id,
    provider: _provider,
    authType: _authType,
    createdAt: _createdAt,
    updatedAt: _updatedAt,
    tokens: cliTokens,
    ...rest
  } = raw;

  const item = { ...rest };
  // Support Codex CLI ~/.codex/auth.json shape ({ tokens: { access_token, ... }, last_refresh })
  if (cliTokens && typeof cliTokens === "object") {
    if (!item.accessToken && cliTokens.access_token) item.accessToken = cliTokens.access_token;
    if (!item.refreshToken && cliTokens.refresh_token) item.refreshToken = cliTokens.refresh_token;
    if (!item.idToken && cliTokens.id_token) item.idToken = cliTokens.id_token;
    if (!item.accountId && cliTokens.account_id) item.accountId = cliTokens.account_id;
  }
  if (!item.accessToken && item.access_token) item.accessToken = item.access_token;
  if (!item.refreshToken && item.refresh_token) item.refreshToken = item.refresh_token;
  if (!item.idToken && item.id_token) item.idToken = item.id_token;
  if (!item.lastRefreshAt && item.last_refresh) item.lastRefreshAt = item.last_refresh;
  if (!item.expiresIn && typeof item.expires_in === "number") item.expiresIn = item.expires_in;

  delete item.access_token;
  delete item.refresh_token;
  delete item.id_token;
  delete item.last_refresh;
  delete item.expires_in;
  delete item.auth_mode;
  delete item.OPENAI_API_KEY;

  return item;
}

/**
 * POST /api/oauth/codex-aeon/bulk-import
 * Bulk import codex-aeon OAuth account JSON objects (supports XRouter JSON and Codex CLI auth.json).
 * Tokens are NEVER echoed back in the response.
 */
export async function POST(request) {
  let body;
  try {
    body = await request.json();
  } catch (err) {
    return NextResponse.json(
      { error: `Invalid JSON body: ${err.message}` },
      { status: 400 }
    );
  }

  let accounts;
  if (Array.isArray(body)) {
    accounts = body;
  } else if (body && typeof body === "object" && Array.isArray(body.accounts)) {
    accounts = body.accounts;
  } else if (body && typeof body === "object") {
    accounts = [body];
  } else {
    accounts = null;
  }

  if (!Array.isArray(accounts) || accounts.length === 0) {
    return NextResponse.json(
      { error: "No accounts provided" },
      { status: 400 }
    );
  }

  const results = [];
  let success = 0;
  let failed = 0;

  for (let i = 0; i < accounts.length; i++) {
    const raw = accounts[i];
    try {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        throw new Error("Item is not an object");
      }

      const item = normalizeCodexAeonImportItem(raw);
      if (!item.accessToken || typeof item.accessToken !== "string") {
        throw new Error("Missing accessToken");
      }

      const psd = { ...(item.providerSpecificData || {}) };
      if (item.accountId && !psd.chatgptAccountId) {
        psd.chatgptAccountId = item.accountId;
      }
      delete item.accountId;

      const needsEmail = !item.email;
      const needsAccountId = !psd.chatgptAccountId;
      const needsPlanType = !psd.chatgptPlanType;

      if (needsEmail || needsAccountId || needsPlanType) {
        const info = extractCodexAccountInfo(item.idToken || item.accessToken) || {};
        if (needsEmail && info.email) item.email = info.email;
        if (needsAccountId && info.chatgptAccountId) psd.chatgptAccountId = info.chatgptAccountId;
        if (needsPlanType && info.chatgptPlanType) psd.chatgptPlanType = info.chatgptPlanType;
      }
      if (Object.keys(psd).length > 0) {
        item.providerSpecificData = psd;
      }

      if (!item.expiresAt && typeof item.expiresIn === "number" && item.expiresIn > 0) {
        item.expiresAt = new Date(Date.now() + item.expiresIn * 1000).toISOString();
      }
      if (item.testStatus === undefined) item.testStatus = "active";
      if (item.isActive === undefined) item.isActive = true;
      if (!item.lastRefreshAt) item.lastRefreshAt = new Date().toISOString();

      const authType = item.refreshToken ? "oauth" : "access_token";
      const created = await createProviderConnection({
        provider: "codex-aeon",
        authType,
        ...item,
      });

      results.push({ index: i, ok: true, id: created.id });
      success++;
    } catch (e) {
      results.push({ index: i, ok: false, error: e.message || "Unknown error" });
      failed++;
    }
  }

  return NextResponse.json({ success, failed, results });
}
