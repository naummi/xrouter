import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";

import { PROVIDERS } from "../../open-sse/config/providers.js";
import { PROVIDER_MODELS } from "../../open-sse/config/providerModels.js";
import { PROVIDER_CAPABILITIES } from "../../open-sse/providers/capabilities.js";
import { getThinkingLevels } from "../../open-sse/providers/thinkingLevels.js";
import { getExecutorAsync } from "../../open-sse/executors/index.js";
import { CodexAeonExecutor } from "../../open-sse/executors/codex-aeon.js";
import { RPC_METHODS } from "../../open-sse/executors/codex-aeon/constants.js";
import { AeonChildSessionManager, resetCodexAeonSessionManager } from "../../open-sse/executors/codex-aeon/session.js";
import { callAsbUnary, classifyCloudTurnError, listLiveModels } from "../../open-sse/executors/codex-aeon/rpc.js";
import { checkFallbackError } from "../../open-sse/services/accountFallback.js";
import { iterNdjsonEnvelopes } from "../../open-sse/executors/codex-aeon/threads.js";
import { executeProtocolResponsesRequest, parseResponsesRequest } from "../../open-sse/executors/codex-aeon/protocol.js";
import { getProviderIconSrc } from "../../src/shared/utils/providerIcon.js";

function makeFakeJwt(payload) {
  const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${header}.${body}.sig`;
}

function makeNdjsonStream(lines, { onCancel } = {}) {
  const enc = new TextEncoder();
  let idx = 0;
  return new ReadableStream({
    pull(controller) {
      if (idx < lines.length) {
        controller.enqueue(enc.encode(`${lines[idx++]}\n`));
      } else {
        controller.close();
      }
    },
    cancel(reason) {
      onCancel?.(reason);
    },
  });
}

function parseSseEvents(rawText) {
  const events = [];
  for (const block of rawText.split("\n\n")) {
    const trimmed = block.trim();
    if (!trimmed) continue;
    let eventName = null;
    const dataLines = [];
    for (const line of trimmed.split("\n")) {
      if (line.startsWith("event:")) eventName = line.slice(6).trim();
      else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
    }
    if (dataLines.length > 0) {
      events.push({ event: eventName, data: JSON.parse(dataLines.join("\n")) });
    }
  }
  return events;
}

describe("Codex Aeon native provider wiring", () => {
  it("registers codex-aeon & ca across PROVIDERS, models, capabilities, thinkingLevels, icons, and executors", async () => {
    assert.ok(PROVIDERS["codex-aeon"], "PROVIDERS['codex-aeon'] must exist");
    assert.equal(PROVIDERS["codex-aeon"].format, "openai-responses");
    assert.equal(PROVIDERS["codex-aeon"].clientId, "app_EMoamEEZ73f0CkXaXp7hrann");

    assert.ok(Array.isArray(PROVIDER_MODELS.ca) && PROVIDER_MODELS.ca.length >= 8);
    assert.ok(PROVIDER_MODELS.ca.some((m) => m.id === "gpt-6.2-sol"));

    assert.equal(PROVIDER_CAPABILITIES["codex-aeon"]["gpt-6.2-sol"].contextWindow, 500000);
    assert.equal(PROVIDER_CAPABILITIES.ca["gpt-image-2"].imageGeneration, true);

    assert.deepEqual(getThinkingLevels("codex-aeon", "gpt-6.2-sol"), ["low", "medium", "high", "xhigh", "max", "ultra"]);
    assert.deepEqual(getThinkingLevels("ca", "gpt-6-luna"), ["low", "medium", "high", "xhigh", "max"]);

    assert.equal(getProviderIconSrc("codex-aeon"), "/providers/codex-aeon.svg");
    assert.equal(getProviderIconSrc("ca"), "/providers/codex-aeon.svg");

    const execById = await getExecutorAsync("codex-aeon");
    const execByAlias = await getExecutorAsync("ca");
    assert.ok(execById instanceof CodexAeonExecutor);
    assert.equal(execById, execByAlias);
    assert.equal(execById.config, PROVIDERS["codex-aeon"]);

    const jwt = makeFakeJwt({
      "https://api.openai.com/auth": { chatgpt_account_id: "acct_jwt_123" },
      "https://api.openai.com/profile": { email: "aeon@example.com" },
    });
    const creds = execById.buildCredentials({ accessToken: jwt });
    assert.equal(creds.accountId, "acct_jwt_123");
    assert.equal(creds.accessToken, jwt);
  });

  it("unwraps protobuf .values lists in listLiveModels and classifies modelNotFound as 400", async () => {
    const live = await listLiveModels(
      { accessToken: "tok", accountId: "acct_free" },
      {
        fetchImpl: async () =>
          new Response(JSON.stringify({
            data: {
              values: [
                {
                  id: "gpt-6-luna",
                  model: "gpt-6-luna",
                  displayName: "GPT-6-Luna",
                  hidden: false,
                  isDefault: true,
                  defaultReasoningEffort: "medium",
                  supportedReasoningEfforts: {
                    values: [{ reasoningEffort: "low" }, { reasoningEffort: "max" }],
                  },
                  inputModalities: {
                    values: ["INPUT_MODALITY_TEXT", "INPUT_MODALITY_IMAGE"],
                  },
                },
              ],
            },
          }), { status: 200 }),
      }
    );
    assert.equal(live.length, 1);
    assert.equal(live[0].id, "gpt-6-luna");
    assert.equal(live[0].isDefault, true);
    assert.deepEqual(live[0].efforts, ["low", "max"]);
    assert.equal(live[0].image, true);

    const classified = classifyCloudTurnError({
      error: {
        message: "The 'gpt-6.2-sol' model is not supported when using Codex with a ChatGPT account.: Original Codex error code: modelNotFound",
        codexErrorInfo: { string: "CODEX_ERROR_INFO_STRING_OTHER" },
      },
    });
    assert.equal(classified.httpStatus, 400);
    const fb = checkFallbackError(classified.httpStatus, classified.msg, 0, "codex-aeon");
    assert.equal(fb.shouldFallback, true);
    assert.ok(fb.cooldownMs > 0);
  });
});

describe("Codex Aeon protocol translation & tool loop", () => {
  beforeEach(() => {
    resetCodexAeonSessionManager();
  });

  afterEach(() => {
    resetCodexAeonSessionManager();
  });

  it("aliases builtin tools and custom tools cleanly during parseResponsesRequest", () => {
    const parsed = parseResponsesRequest({
      model: "codex-aeon/gpt-6.2-sol",
      service_tier: "flex",
      reasoning: { effort: "extra_high" },
      tools: [
        { type: "function", name: "exec_command", description: "run cmd", parameters: { type: "object", properties: { cmd: { type: "string" } } } },
        { type: "custom", name: "my_patcher", description: "apply custom patch" },
      ],
      input: [{ role: "user", content: "hi" }],
    });

    assert.equal(parsed.model, "gpt-6.2-sol");
    assert.equal(parsed.effort, "xhigh");
    assert.equal(parsed.serviceTier, "flex");
    assert.equal(parsed.dynamicTools[0].function.name, "client_exec_command");
    assert.equal(parsed.dynamicTools[1].function.name, "my_patcher");
    assert.ok(parsed.dynamicTools[1].function.inputSchema.properties.input);
    assert.equal(parsed.toolNameMap.get("client_exec_command"), "exec_command");
  });

  it("streams SSE responses + dynamicToolCall and completes round-trip via RespondServerRequest", async () => {
    const rpcCalls = [];
    let attachCount = 0;
    const jwt = makeFakeJwt({ "https://api.openai.com/auth": { chatgpt_account_id: "acct_loop_1" } });

    const mockFetch = async (_url, opts) => {
      const payload = JSON.parse(opts.body);
      rpcCalls.push(payload.method);
      const req = payload.request || {};

      if (payload.method === RPC_METHODS.PREWARM) {
        return new Response(JSON.stringify({
          thread: { id: "thr_aeon_1" },
          serviceTier: { string: req.serviceTier?.string || "fast" },
        }), { status: 200 });
      }
      if (payload.method === RPC_METHODS.ATTACH) {
        attachCount += 1;
        // 1st Attach emits dynamicToolCall; 2nd Attach (turn 2 continuation) emits final answer
        const lines = attachCount === 1
          ? [
              JSON.stringify({ result: { notification: { turnStarted: { params: { turn: { id: "turn_1" } } } } } }),
              JSON.stringify({
                result: {
                  serverRequest: {
                    itemToolCall: {
                      id: { requestId: "srv_req_1" },
                      params: {
                        callId: "call_abc",
                        turnId: "turn_1",
                        tool: "client_exec_command",
                        arguments: JSON.stringify({ cmd: "echo ok" }),
                      },
                    },
                  },
                },
              }),
            ]
          : [
              JSON.stringify({
                result: { notification: { itemAgentMessageDelta: { params: { turnId: "turn_1", delta: "Command output confirmed." } } } },
              }),
              JSON.stringify({
                result: { notification: { turnCompleted: { params: { turn: { id: "turn_1", status: "COMPLETED" } } } } },
              }),
            ];
        return new Response(makeNdjsonStream(lines), {
          status: 200,
          headers: { "content-type": "application/x-ndjson" },
        });
      }
      if (payload.method === RPC_METHODS.ADD_USER_MESSAGE) {
        return new Response(JSON.stringify({ admissionOutcome: "ADMISSION_OUTCOME_STARTED" }), { status: 200 });
      }
      if (payload.method === RPC_METHODS.RESPOND_SERVER_REQUEST) {
        return new Response(JSON.stringify({}), { status: 200 });
      }
      if (payload.method === RPC_METHODS.RESUME) {
        return new Response(JSON.stringify({ thread: { id: req.threadId } }), { status: 200 });
      }
      throw new Error(`Unexpected RPC call: ${payload.method}`);
    };

    const cred = { accessToken: jwt, accountId: "acct_loop_1" };

    // Turn 1: SSE stream returning unaliased function_call
    const parsed1 = parseResponsesRequest({
      model: "ca/gpt-6.2-sol",
      stream: true,
      tools: [{ type: "function", name: "exec_command", parameters: { type: "object", properties: { cmd: { type: "string" } } } }],
      input: [{ role: "user", content: "Run echo" }],
    });
    const turn1Res = await executeProtocolResponsesRequest(parsed1, cred, { fetchImpl: mockFetch });

    assert.equal(turn1Res.status, 200);
    const turn1Events = parseSseEvents(await turn1Res.text());
    const completed1 = turn1Events.find((e) => e.event === "response.completed")?.data?.response;
    assert.ok(completed1);
    const fnCall = completed1.output.find((o) => o.type === "function_call");
    assert.equal(fnCall.name, "exec_command", "Aliased built-in tool name must be restored in output");
    assert.equal(fnCall.call_id, "call_abc");

    // Turn 2: non-streaming JSON continuation submitting function_call_output
    const parsed2 = parseResponsesRequest({
      model: "ca/gpt-6.2-sol",
      stream: false,
      previous_response_id: completed1.id,
      tools: [{ type: "function", name: "exec_command", parameters: { type: "object", properties: { cmd: { type: "string" } } } }],
      input: [
        { type: "function_call_output", call_id: "call_abc", output: "ok\n" },
      ],
    });
    const turn2Res = await executeProtocolResponsesRequest(parsed2, cred, { fetchImpl: mockFetch });

    assert.equal(turn2Res.status, 200, await turn2Res.clone().text());
    const turn2Json = await turn2Res.json();
    assert.equal(turn2Json.status, "completed");
    assert.equal(turn2Json.output[0].content[0].text, "Command output confirmed.");
    assert.ok(rpcCalls.includes(RPC_METHODS.RESPOND_SERVER_REQUEST));
  });
});

describe("Codex Aeon memory-leak prevention & resource bounds", () => {
  it("enforces hard bounds and evicts expired & orphan inFlight entries in AeonChildSessionManager", () => {
    const mgr = new AeonChildSessionManager({
      maxStandby: 2,
      standbyTtlMs: 500,
      maxChains: 3,
      chainTtlMs: 500,
      maxPendingTurns: 2,
      maxPendingCallIds: 3,
      pendingTtlMs: 500,
      convTtlMs: 500,
      maxConvThreads: 2,
      maxActiveThreadIds: 2,
    });

    const now = Date.now();
    mgr.standby.push(
      { key: "k", threadId: "t1", createdAt: now - 1000 }, // expired
      { key: "k", threadId: "t2", createdAt: now },
      { key: "k", threadId: "t3", createdAt: now },
      { key: "k", threadId: "t4", createdAt: now }
    );
    mgr.saveChain("r1", "t1", "gpt-6.2-sol");
    mgr.saveChain("r2", "t2", "gpt-6.2-sol");
    mgr.saveChain("r3", "t3", "gpt-6.2-sol");
    mgr.saveChain("r4", "t4", "gpt-6.2-sol");

    // Register 3 pending turns + 4 call IDs
    mgr.registerPendingToolCalls({ cred: { accountId: "a" }, threadId: "pt1", turnId: "1", calls: [{ callId: "c1", requestId: "r1", name: "f" }] });
    mgr.registerPendingToolCalls({ cred: { accountId: "a" }, threadId: "pt2", turnId: "2", calls: [{ callId: "c2", requestId: "r2", name: "f" }, { callId: "c3", requestId: "r3", name: "f" }] });
    mgr.registerPendingToolCalls({ cred: { accountId: "a" }, threadId: "pt3", turnId: "3", calls: [{ callId: "c4", requestId: "r4", name: "f" }] });

    // Force orphan inFlight entry (> 20m)
    const orphan = mgr.pendingTurns.get("pt2");
    if (orphan) {
      orphan.inFlight = true;
      orphan.updatedAt = now - (25 * 60 * 1000);
    }

    mgr.activeThreadIds.add("at1");
    mgr.activeThreadIds.add("at2");
    mgr.activeThreadIds.add("at3");
    mgr.prune();

    assert.ok(mgr.standby.length <= 2, "standby must cap at maxStandby");
    assert.ok(mgr.standby.every((s) => s.threadId !== "t1"), "expired standby must be evicted");
    assert.equal(mgr.chains.size, 3, "chains must cap at maxChains");
    assert.ok(!mgr.chains.has("r1"), "oldest chain must be evicted");
    assert.ok(mgr.pendingTurns.size <= 2, "pendingTurns must cap at maxPendingTurns");
    assert.ok(!mgr.pendingTurns.has("pt2"), "orphaned inFlight pending turn must be evicted");
    assert.ok(mgr.pendingByCallId.size <= 3, "pendingByCallId must cap at maxPendingCallIds");
    assert.ok(mgr.activeThreadIds.size <= 2, "activeThreadIds must cap at maxActiveThreadIds");

    mgr.clearAll();
  });

  it("cancels underlying ReadableStream reader on early break and oversize error", async () => {
    let canceledReason = null;
    const stream = makeNdjsonStream(
      [JSON.stringify({ a: 1 }), JSON.stringify({ b: 2 }), JSON.stringify({ c: 3 })],
      { onCancel: (r) => { canceledReason = r ?? "canceled"; } }
    );

    for await (const env of iterNdjsonEnvelopes(stream)) {
      assert.equal(env.a, 1);
      break;
    }
    assert.ok(canceledReason !== null, "reader.cancel() must run on early consumer break");

    let oversizeCanceled = false;
    const oversizeStream = makeNdjsonStream(["x".repeat(200)], {
      onCancel: () => { oversizeCanceled = true; },
    });
    await assert.rejects(async () => {
      // eslint-disable-next-line no-unused-vars
      for await (const _ of iterNdjsonEnvelopes(oversizeStream, { maxLineBytes: 32 })) {
        // never reached
      }
    }, /exceeded 32 bytes/);
    assert.equal(oversizeCanceled, true, "reader.cancel() must run on oversize NDJSON line");
  });

  it("cancels unread oversized error bodies in callAsbUnary and aborts SSE streams on client cancel", async () => {
    let bodyCanceled = false;
    const oversizedBody = new ReadableStream({
      pull(ctrl) {
        ctrl.enqueue(new Uint8Array(64));
      },
      cancel() {
        bodyCanceled = true;
      },
    });
    const fakeRes = new Response(oversizedBody, { status: 200 });
    await assert.rejects(
      callAsbUnary(RPC_METHODS.LIST_MODELS, {}, { accessToken: "t" }, {
        fetchImpl: async () => fakeRes,
        maxBytes: 16,
      }),
      /exceeded 16 bytes/
    );
    assert.equal(bodyCanceled, true, "unread oversized response body must be canceled");

    // Verify client SSE cancel() interrupts upstream and cleans listeners
    resetCodexAeonSessionManager();
    let attachCanceled = false;
    let interrupted = false;
    const parsedCancel = parseResponsesRequest({
      model: "gpt-6.2-sol",
      stream: true,
      input: [{ role: "user", content: "wait" }],
    });
    const res = await executeProtocolResponsesRequest(
      parsedCancel,
      { accessToken: "t", accountId: "acct_cancel" },
      {
        fetchImpl: async (_u, opts) => {
          const m = JSON.parse(opts.body).method;
          if (m === RPC_METHODS.PREWARM) return new Response(JSON.stringify({ thread: { id: "thr_c1" } }), { status: 200 });
          if (m === RPC_METHODS.ADD_USER_MESSAGE) return new Response(JSON.stringify({ admissionOutcome: "ADMISSION_OUTCOME_STARTED" }), { status: 200 });
          if (m === RPC_METHODS.INTERRUPT_TURN) {
            interrupted = true;
            return new Response(JSON.stringify({}), { status: 200 });
          }
          if (m === RPC_METHODS.ATTACH) {
            let emittedStart = false;
            return new Response(new ReadableStream({
              pull(ctrl) {
                if (!emittedStart) {
                  emittedStart = true;
                  ctrl.enqueue(new TextEncoder().encode(
                    `${JSON.stringify({ result: { notification: { turnStarted: { params: { turn: { id: "turn_c1" } } } } } })}\n` +
                    `${JSON.stringify({ result: { notification: { itemAgentMessageDelta: { params: { turnId: "turn_c1", delta: "Hi" } } } } })}\n`
                  ));
                }
                // Leave subsequent pull pending until cancel() fires
              },
              cancel() {
                attachCanceled = true;
              },
            }), { status: 200, headers: { "content-type": "application/x-ndjson" } });
          }
          return new Response("{}", { status: 200 });
        },
      }
    );

    const reader = res.body.getReader();
    const firstChunk = await reader.read();
    assert.equal(firstChunk.done, false);
    await reader.cancel("client closed");
    // Give async finally cleanup a microtask tick
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(attachCanceled, true, "closing SSE stream must cancel Attach NDJSON stream");
    assert.equal(interrupted, true, "closing SSE stream must invoke InterruptTurn cleanup");
  });
});
