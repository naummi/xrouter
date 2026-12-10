// Codex Cloud app-server backend unary gRPC-JSON client, headers, and error classification.
import {
  ASB_GRPC_URL,
  ASB_MODEL_CATALOG_MAX_BYTES,
  ASB_MODEL_CATALOG_TIMEOUT_MS,
  ASB_RPC_TIMEOUT_MS,
  CODEX_ORIGINATOR,
  CODEX_PRODUCT_SKU,
  CODEX_USER_AGENT,
  DEFAULT_MODELS,
  DISPLAY_PREFIX,
  RPC_METHODS,
  normalizeEffort,
  normalizeServiceTier,
} from "./constants.js";

export class AsbRpcError extends Error {
  constructor(message, { code, httpStatus, body, signIn } = {}) {
    super(message);
    this.name = "AsbRpcError";
    this.code = code;
    this.httpStatus = httpStatus;
    this.body = body;
    if (signIn) this.signIn = signIn;
  }
}

export function isThreadAccessOrMissingError(err) {
  if (!err) return false;
  const status = Number(err.httpStatus || 0);
  if (status === 403 || status === 404) return true;
  const msg = String(err.message || "").toLowerCase();
  return (
    msg.includes("thread access denied") ||
    msg.includes("thread not found") ||
    msg.includes("is archived") ||
    msg.includes("unknown thread")
  );
}

export function classifyCloudTurnError(ep) {
  const errObj = ep?.error && typeof ep.error === "object" ? ep.error : {};
  const infoStr = String(
    errObj?.codexErrorInfo?.string ||
    (typeof errObj?.codexErrorInfo === "string" ? errObj.codexErrorInfo : "") ||
    ""
  );
  const additional = String(errObj?.additionalDetails || "").trim();
  const baseMsg = String(errObj?.message || ep?.message || "Cloud turn error").trim();
  const msg = additional && !baseMsg.includes(additional)
    ? (/^reconnecting\b/i.test(baseMsg) ? additional : `${baseMsg}: ${additional}`)
    : baseMsg;

  let httpStatus = 502;
  let signIn;
  if (/SERVER_OVERLOADED|OVERLOADED|CAPACITY/i.test(infoStr) || /at capacity|overloaded|try a different model/i.test(msg)) {
    httpStatus = 503;
  } else if (/USAGE_LIMIT|RATE_LIMIT/i.test(infoStr) || /rate limit|too many requests|usage limit/i.test(msg)) {
    httpStatus = 429;
  } else if (/UNAUTHORIZED|UNAUTHENTICATED|AUTH/i.test(infoStr) || /unauthorized|invalid_token/i.test(msg)) {
    httpStatus = 401;
    signIn = "expired";
  } else if (/CONTEXT_WINDOW|TOO_LONG/i.test(infoStr) || /context.*length|too long/i.test(msg)) {
    httpStatus = 400;
  } else if (/MODEL_NOT_FOUND|UNSUPPORTED_MODEL/i.test(infoStr) || /modelnotfound|not supported when using codex/i.test(msg)) {
    httpStatus = 400;
  }

  return { msg, infoStr, httpStatus, signIn };
}

export function decodeJwtAccountId(jwt) {
  if (!jwt || typeof jwt !== "string") return "";
  const parts = jwt.split(".");
  if (parts.length < 2) return "";
  try {
    const b64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
    const payload = JSON.parse(Buffer.from(padded, "base64").toString("utf8"));
    const authClaim = payload?.["https://api.openai.com/auth"] || {};
    return String(authClaim.chatgpt_account_id || payload?.account_id || "");
  } catch {
    return "";
  }
}

export function buildAsbHeaders(cred, accept = "application/json") {
  if (!cred?.accessToken) {
    const err = new Error("Codex Aeon is not signed in (missing ChatGPT access_token)");
    err.signIn = "expired";
    throw err;
  }
  const headers = {
    "Content-Type": "application/json",
    Accept: accept,
    Authorization: `Bearer ${cred.accessToken}`,
    "X-OpenAI-Product-Sku": CODEX_PRODUCT_SKU,
    originator: CODEX_ORIGINATOR,
    "User-Agent": CODEX_USER_AGENT,
  };
  if (cred.accountId) {
    headers["ChatGPT-Account-Id"] = cred.accountId;
  }
  return headers;
}

function timeoutError(method, ms) {
  return new AsbRpcError(`ASB ${method} timed out after ${Math.round(ms / 1000)}s`, {
    code: "DEADLINE_EXCEEDED",
    httpStatus: 504,
  });
}

export async function readBoundedText(res, maxBytes, method) {
  if (!maxBytes || !res.body || typeof res.body.getReader !== "function") {
    const text = await res.text();
    if (maxBytes && Buffer.byteLength(text) > maxBytes) {
      throw new AsbRpcError(`ASB ${method} response exceeded ${maxBytes} bytes`, { httpStatus: 502 });
    }
    return text;
  }
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  let finished = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        finished = true;
        break;
      }
      total += value.byteLength;
      if (total > maxBytes) {
        throw new AsbRpcError(`ASB ${method} response exceeded ${maxBytes} bytes`, { httpStatus: 502 });
      }
      chunks.push(value);
    }
    const text = Buffer.concat(chunks.map((c) => Buffer.from(c))).toString("utf8");
    return text;
  } finally {
    chunks.length = 0;
    if (!finished) {
      await reader.cancel().catch(() => {});
    }
    try {
      reader.releaseLock();
    } catch {}
  }
}

export async function callAsbUnary(
  method,
  request,
  cred,
  { fetchImpl = fetch, signal, grpcUrl = ASB_GRPC_URL, timeoutMs = ASB_RPC_TIMEOUT_MS, maxBytes = 0 } = {}
) {
  const timeoutCtl = new AbortController();
  const timer = timeoutMs > 0 ? setTimeout(() => timeoutCtl.abort(), timeoutMs) : null;
  if (timer && typeof timer.unref === "function") timer.unref();
  const combined = signal ? AbortSignal.any([signal, timeoutCtl.signal]) : timeoutCtl.signal;
  let res;
  let rawText;
  try {
    res = await fetchImpl(grpcUrl, {
      method: "POST",
      headers: buildAsbHeaders(cred, "application/json"),
      body: JSON.stringify({ method, request: request ?? {} }),
      signal: combined,
      redirect: "error",
    });
    rawText = await readBoundedText(res, maxBytes || 2 * 1024 * 1024, method);
  } catch (err) {
    if (res?.body && !res.bodyUsed) {
      await res.body.cancel().catch(() => {});
    }
    if (timeoutCtl.signal.aborted && !signal?.aborted) throw timeoutError(method, timeoutMs);
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
  }

  let parsed = null;
  try {
    parsed = rawText ? JSON.parse(rawText) : {};
  } catch {
    parsed = null;
  }

  if (!res.ok) {
    const msg = parsed?.message || parsed?.detail || parsed?.error?.message || rawText.slice(0, 300) || `HTTP ${res.status}`;
    const signIn = res.status === 401 ? "expired" : undefined;
    throw new AsbRpcError(`ASB ${method} failed (HTTP ${res.status}): ${msg}`, {
      code: parsed?.code,
      httpStatus: res.status,
      body: parsed ?? rawText.slice(0, 300),
      signIn,
    });
  }

  if (parsed && typeof parsed === "object" && "code" in parsed && "message" in parsed && !("thread" in parsed) && !("data" in parsed)) {
    throw new AsbRpcError(`ASB ${method} RPC error (${parsed.code}): ${parsed.message}`, {
      code: parsed.code,
      httpStatus: res.status,
      body: parsed,
    });
  }

  return parsed ?? {};
}

function unwrapProtoList(val) {
  if (Array.isArray(val)) return val;
  if (val && typeof val === "object" && Array.isArray(val.values)) return val.values;
  return null;
}

function extractTierList(row) {
  const raw =
    unwrapProtoList(row.supportedServiceTiers) ||
    unwrapProtoList(row.serviceTiers) ||
    unwrapProtoList(row.additionalSpeedTiers) ||
    (row.serviceTiers && typeof row.serviceTiers === "object" ? Object.keys(row.serviceTiers) : []);
  const tiers = raw.map((t) => normalizeServiceTier(t, null)).filter(Boolean);
  return tiers.length ? [...new Set(tiers)] : ["fast", "ultrafast"];
}

export async function listLiveModels(cred, { fetchImpl = fetch, signal, grpcUrl = ASB_GRPC_URL, includeHidden = false } = {}) {
  const req = includeHidden ? { limit: 100, includeHidden: true } : { limit: 100 };
  const res = await callAsbUnary(RPC_METHODS.LIST_MODELS, req, cred, {
    fetchImpl,
    signal,
    grpcUrl,
    timeoutMs: ASB_MODEL_CATALOG_TIMEOUT_MS,
    maxBytes: ASB_MODEL_CATALOG_MAX_BYTES,
  });
  const rows = unwrapProtoList(res?.data) || unwrapProtoList(res?.models) || [];
  if (rows.length === 0) return DEFAULT_MODELS.map((m) => ({ ...m }));

  const fallbackById = new Map(DEFAULT_MODELS.map((m) => [m.id, m]));
  return rows
    .filter((row) => row && (row.model || row.id))
    .map((row) => {
      const id = String(row.model || row.id || "");
      const fb = fallbackById.get(id);
      const effortRows = unwrapProtoList(row.supportedReasoningEfforts) || [];
      const efforts = effortRows.length
        ? effortRows.map((e) => e?.reasoningEffort).filter(Boolean)
        : fb?.efforts || ["low", "medium", "high"];
      const displayName = row.displayName || fb?.displayName || id;
      const modalities = unwrapProtoList(row.inputModalities);
      return {
        id,
        displayName,
        name: `${DISPLAY_PREFIX}${displayName}`,
        context: fb?.context || 272000,
        output: fb?.output || 128000,
        efforts,
        defaultEffort: normalizeEffort(row.defaultReasoningEffort, fb?.defaultEffort || "medium"),
        serviceTiers: extractTierList(row),
        hidden: Boolean(row.hidden),
        isDefault: Boolean(row.isDefault),
        image: modalities ? modalities.includes("INPUT_MODALITY_IMAGE") : (fb?.image ?? true),
      };
    });
}

export async function readAccountRateLimits(cred, { fetchImpl = fetch, signal, grpcUrl = ASB_GRPC_URL } = {}) {
  return callAsbUnary(RPC_METHODS.READ_RATE_LIMITS, {}, cred, { fetchImpl, signal, grpcUrl });
}
