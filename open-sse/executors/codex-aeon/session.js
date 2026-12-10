// Bounded, globalThis-singleton session manager for Codex Aeon threads.
// All collections carry strict caps and TTL sweeps so long-lived containers never leak memory.
import crypto from "node:crypto";
import { ASB_GRPC_URL, ASB_PREWARM_REPLENISH_TIMEOUT_MS, normalizeServiceTier } from "./constants.js";
import { isThreadAccessOrMissingError } from "./rpc.js";
import { prewarmAeonChild, resumeThread } from "./threads.js";

const SESSION_STATE_KEY = "__xrouterCodexAeonSessionState";
const SWEEP_INTERVAL_MS = 60 * 1000;
const ORPHAN_INFLIGHT_MS = 20 * 60 * 1000;

export class AeonChildSessionManager {
  constructor({
    maxStandby = 6,
    standbyTtlMs = 4 * 60 * 1000,
    maxChains = 200,
    chainTtlMs = 30 * 60 * 1000,
    maxPendingTurns = 100,
    maxPendingCallIds = 400,
    pendingTtlMs = 10 * 60 * 1000,
    convTtlMs = 15 * 60 * 1000,
    maxConvThreads = 100,
    maxActiveThreadIds = 100,
    maxReplenishing = 12,
  } = {}) {
    this.maxStandby = maxStandby;
    this.standbyTtlMs = standbyTtlMs;
    this.maxChains = maxChains;
    this.chainTtlMs = chainTtlMs;
    this.maxPendingTurns = maxPendingTurns;
    this.maxPendingCallIds = maxPendingCallIds;
    this.pendingTtlMs = pendingTtlMs;
    this.convTtlMs = convTtlMs;
    this.maxConvThreads = maxConvThreads;
    this.maxActiveThreadIds = maxActiveThreadIds;
    this.maxReplenishing = maxReplenishing;

    this.standby = [];
    this.chains = new Map();
    this.replenishing = new Set();
    this.pendingTurns = new Map();
    this.pendingByCallId = new Map();
    this.convThreads = new Map();
    this.activeThreadIds = new Set();
  }

  _key(cred, model, { developerInstructions = "", baseInstructions = "", dynamicTools = null, serviceTier = "" } = {}) {
    const toolSig = Array.isArray(dynamicTools) && dynamicTools.length > 0 ? JSON.stringify(dynamicTools) : "";
    return crypto
      .createHash("sha256")
      .update(`${cred?.accountId || ""}\0${model}\0${serviceTier || ""}\0${developerInstructions || ""}\0${baseInstructions || ""}\0${toolSig}`)
      .digest("hex")
      .slice(0, 16);
  }

  prune() {
    const now = Date.now();

    // 1. Standby pool TTL + cap
    if (this.standby.length > 0) {
      this.standby = this.standby.filter((x) => now - x.createdAt < this.standbyTtlMs);
      if (this.standby.length > this.maxStandby) {
        this.standby.splice(0, this.standby.length - this.maxStandby);
      }
    }

    // 2. responseId -> threadId chains TTL + LRU cap
    for (const [k, v] of this.chains.entries()) {
      if (now - v.updatedAt > this.chainTtlMs) this.chains.delete(k);
    }
    while (this.chains.size > this.maxChains) {
      const oldest = this.chains.keys().next().value;
      if (oldest === undefined) break;
      this.chains.delete(oldest);
    }

    // 3. Pending tool turns TTL + safety orphan ceiling + cap
    for (const [tid, pending] of this.pendingTurns.entries()) {
      const age = now - pending.updatedAt;
      if ((!pending.inFlight && age > this.pendingTtlMs) || age > ORPHAN_INFLIGHT_MS) {
        this.clearPendingTurn(tid);
      }
    }
    while (this.pendingTurns.size > this.maxPendingTurns) {
      const oldestTid = this.pendingTurns.keys().next().value;
      if (oldestTid === undefined) break;
      this.clearPendingTurn(oldestTid);
    }
    while (this.pendingByCallId.size > this.maxPendingCallIds) {
      const oldestCid = this.pendingByCallId.keys().next().value;
      if (oldestCid === undefined) break;
      this.pendingByCallId.delete(oldestCid);
    }

    // 4. Conversation prefix threads TTL + cap + orphaned activeThreadIds cleanup
    for (const [hash, entry] of this.convThreads.entries()) {
      const age = now - entry.updatedAt;
      if ((!entry.inFlight && age > this.convTtlMs) || age > ORPHAN_INFLIGHT_MS) {
        this.activeThreadIds.delete(entry.threadId);
        this.convThreads.delete(hash);
      }
    }
    if (this.convThreads.size > this.maxConvThreads) {
      const oldest = [...this.convThreads.entries()]
        .filter(([, v]) => !v.inFlight)
        .sort((a, b) => a[1].updatedAt - b[1].updatedAt);
      for (const [k, v] of oldest.slice(0, Math.max(0, this.convThreads.size - this.maxConvThreads))) {
        this.activeThreadIds.delete(v.threadId);
        this.convThreads.delete(k);
      }
    }
    while (this.activeThreadIds.size > this.maxActiveThreadIds) {
      const oldestTid = this.activeThreadIds.values().next().value;
      if (oldestTid === undefined) break;
      this.activeThreadIds.delete(oldestTid);
    }
  }

  clearAll() {
    this.standby.length = 0;
    this.chains.clear();
    this.replenishing.clear();
    this.pendingTurns.clear();
    this.pendingByCallId.clear();
    this.convThreads.clear();
    this.activeThreadIds.clear();
  }

  getChain(responseId, accountId = "") {
    if (!responseId) return null;
    const entry = this.chains.get(String(responseId)) || null;
    if (!entry) return null;
    if (entry.accountId && accountId && entry.accountId !== accountId) return null;
    return entry;
  }

  saveChain(responseId, threadId, model, accountId = "") {
    if (!responseId || !threadId) return;
    const key = String(responseId);
    if (this.chains.has(key)) this.chains.delete(key);
    this.chains.set(key, { threadId, model, accountId: accountId || "", updatedAt: Date.now() });
    this.prune();
  }

  deleteChain(responseId) {
    if (!responseId) return;
    this.chains.delete(String(responseId));
  }

  deleteChainByThreadId(threadId) {
    if (!threadId) return;
    for (const [respId, entry] of this.chains.entries()) {
      if (entry.threadId === threadId) {
        this.chains.delete(respId);
      }
    }
  }

  registerPendingToolCalls({ cred, threadId, turnId, model, appliedServiceTier, calls, answeredRequestIds }) {
    if (!threadId || !Array.isArray(calls) || calls.length === 0) return null;
    const existing = this.pendingTurns.get(threadId);
    if (existing) this.pendingTurns.delete(threadId);
    const pending = existing || {
      threadId,
      turnId: turnId || "",
      model: model || "",
      appliedServiceTier: appliedServiceTier ?? null,
      credAccountId: cred?.accountId || "",
      calls: new Map(),
      answeredRequestIds: new Set(),
      inFlight: false,
      updatedAt: Date.now(),
    };
    pending.turnId = turnId || pending.turnId;
    pending.model = model || pending.model;
    pending.appliedServiceTier = appliedServiceTier ?? pending.appliedServiceTier;
    pending.inFlight = false;
    pending.updatedAt = Date.now();
    if (answeredRequestIds) {
      for (const rid of answeredRequestIds) pending.answeredRequestIds.add(rid);
    }
    for (const c of calls) {
      pending.calls.set(c.callId, {
        callId: c.callId,
        requestId: c.requestId,
        name: c.name,
        answered: false,
      });
      if (this.pendingByCallId.has(c.callId)) this.pendingByCallId.delete(c.callId);
      this.pendingByCallId.set(c.callId, pending);
    }
    this.pendingTurns.set(threadId, pending);
    this.prune();
    return pending;
  }

  matchPendingToolResults(cred, toolResults) {
    this.prune();
    if (!Array.isArray(toolResults) || toolResults.length === 0) return null;
    const acct = cred?.accountId || "";
    for (let i = toolResults.length - 1; i >= 0; i--) {
      const cid = String(toolResults[i]?.callId || "");
      if (!cid) continue;
      const pending = this.pendingByCallId.get(cid);
      if (!pending || pending.inFlight) continue;
      if (pending.credAccountId && acct && pending.credAccountId !== acct) continue;
      const callEntry = pending.calls.get(cid);
      if (callEntry && !callEntry.answered) {
        return pending;
      }
    }
    return null;
  }

  clearPendingTurn(threadId) {
    const pending = this.pendingTurns.get(threadId);
    if (!pending) return;
    for (const cid of pending.calls.keys()) {
      if (this.pendingByCallId.get(cid) === pending) {
        this.pendingByCallId.delete(cid);
      }
    }
    pending.calls.clear();
    pending.answeredRequestIds.clear();
    this.pendingTurns.delete(threadId);
  }

  checkoutConversationThread(cred, prefixHash) {
    this.prune();
    if (!prefixHash) return null;
    const entry = this.convThreads.get(prefixHash);
    if (!entry || entry.inFlight || this.activeThreadIds.has(entry.threadId)) return null;
    if (entry.accountId && cred?.accountId && entry.accountId !== cred.accountId) return null;
    entry.inFlight = true;
    entry.updatedAt = Date.now();
    this.activeThreadIds.add(entry.threadId);
    return entry;
  }

  saveConversationThread(prefixHash, { threadId, accountId, model, appliedServiceTier }) {
    if (!prefixHash || !threadId) return;
    for (const [h, existing] of this.convThreads.entries()) {
      if (existing.threadId === threadId && h !== prefixHash) {
        this.convThreads.delete(h);
      }
    }
    this.convThreads.set(prefixHash, {
      threadId,
      accountId: accountId || "",
      model: model || "",
      appliedServiceTier: appliedServiceTier ?? null,
      updatedAt: Date.now(),
      inFlight: false,
    });
    this.prune();
  }

  releaseConversationThread(prefixHash, { drop = false } = {}) {
    if (!prefixHash) return;
    const entry = this.convThreads.get(prefixHash);
    if (!entry) return;
    this.activeThreadIds.delete(entry.threadId);
    if (drop) {
      this.convThreads.delete(prefixHash);
    } else {
      entry.inFlight = false;
      entry.updatedAt = Date.now();
    }
  }

  async acquireThread(
    cred,
    {
      model,
      serviceTier,
      developerInstructions,
      baseInstructions,
      dynamicTools,
      warmPool = true,
      previousResponseId,
      fetchImpl = fetch,
      signal,
      grpcUrl = ASB_GRPC_URL,
    }
  ) {
    this.prune();
    const tier = normalizeServiceTier(serviceTier, null);
    if (previousResponseId) {
      const existing = this.getChain(previousResponseId, cred?.accountId || "");
      if (existing) {
        let chainAlive = true;
        try {
          await resumeThread(cred, existing.threadId, { wait: true, fetchImpl, signal, grpcUrl });
        } catch (err) {
          if (signal?.aborted || err?.httpStatus === 401 || err?.httpStatus === 429) {
            throw err;
          }
          if (isThreadAccessOrMissingError(err)) {
            this.deleteChain(previousResponseId);
            chainAlive = false;
          }
        }
        if (chainAlive) {
          return { threadId: existing.threadId, reused: true, chained: true, appliedServiceTier: tier };
        }
      }
    }

    const canStandby = Boolean(warmPool);
    const key = this._key(cred, model, {
      developerInstructions,
      baseInstructions,
      dynamicTools,
      serviceTier: tier || "",
    });
    if (canStandby) {
      const idx = this.standby.findIndex((x) => x.key === key);
      if (idx >= 0) {
        const picked = this.standby.splice(idx, 1)[0];
        this._replenishAsync(cred, {
          model,
          serviceTier: tier,
          developerInstructions,
          baseInstructions,
          dynamicTools,
          fetchImpl,
          grpcUrl,
        });
        return { threadId: picked.threadId, reused: true, chained: false, appliedServiceTier: picked.appliedServiceTier ?? tier };
      }
    }

    const pre = await prewarmAeonChild(cred, {
      model,
      serviceTier: tier,
      developerInstructions,
      baseInstructions,
      dynamicTools,
      fetchImpl,
      signal,
      grpcUrl,
    });

    if (canStandby) {
      this._replenishAsync(cred, {
        model,
        serviceTier: tier,
        developerInstructions,
        baseInstructions,
        dynamicTools,
        fetchImpl,
        grpcUrl,
      });
    }

    return { threadId: pre.threadId, reused: false, chained: false, appliedServiceTier: pre.appliedServiceTier };
  }

  _replenishAsync(cred, { model, serviceTier, developerInstructions, baseInstructions, dynamicTools, fetchImpl, grpcUrl }) {
    const tier = normalizeServiceTier(serviceTier, null);
    const key = this._key(cred, model, {
      developerInstructions,
      baseInstructions,
      dynamicTools,
      serviceTier: tier || "",
    });
    if (this.replenishing.has(key)) return;
    if (this.replenishing.size >= this.maxReplenishing) return;
    if (this.standby.some((x) => x.key === key)) return;
    if (this.standby.length >= this.maxStandby) return;

    // Minimal snapshot avoids pinning large connection or request objects in background promises.
    const minimalCred = { accessToken: cred?.accessToken || "", accountId: cred?.accountId || "" };
    if (!minimalCred.accessToken) return;

    this.replenishing.add(key);
    prewarmAeonChild(minimalCred, {
      model,
      serviceTier: tier,
      developerInstructions,
      baseInstructions,
      dynamicTools,
      fetchImpl,
      timeoutMs: ASB_PREWARM_REPLENISH_TIMEOUT_MS,
      grpcUrl,
    })
      .then((res) => {
        this.prune();
        if (this.standby.length < this.maxStandby && !this.standby.some((x) => x.key === key)) {
          this.standby.push({ key, threadId: res.threadId, appliedServiceTier: res.appliedServiceTier, createdAt: Date.now() });
        }
      })
      .catch(() => {})
      .finally(() => {
        this.replenishing.delete(key);
      });
  }
}

export function getCodexAeonSessionManager() {
  let state = globalThis[SESSION_STATE_KEY];
  if (!state || typeof state !== "object") {
    state = globalThis[SESSION_STATE_KEY] = {
      manager: new AeonChildSessionManager(),
      sweepTimer: null,
    };
  }
  if (!state.manager) state.manager = new AeonChildSessionManager();
  if (!state.sweepTimer) {
    state.sweepTimer = setInterval(() => {
      try {
        state.manager?.prune?.();
      } catch {}
    }, SWEEP_INTERVAL_MS);
    state.sweepTimer?.unref?.();
  }
  return state.manager;
}

export function resetCodexAeonSessionManager() {
  const state = globalThis[SESSION_STATE_KEY];
  if (state?.manager) state.manager.clearAll();
}
