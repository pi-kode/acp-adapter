import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { InMemoryModelsStore, type AssistantMessageEvent } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { createAntigravityAdapter } from "../src/adapters/antigravity.ts";
import { createQwenAdapter } from "../src/adapters/qwen.ts";
import { AcpSessionPool } from "../src/bridge/session-pool.ts";
import { createAcpStreamSimple } from "../src/bridge/stream.ts";
import {
  acpApiName,
  acpBaseUrl,
  createRefreshModelsHook,
  toProviderModelConfig,
} from "../src/models.ts";
import type { AcpPermissionPolicy } from "../src/types.ts";

const MOCK_SERVER = resolve("test/fixtures/mock-acp-server.mjs");

async function createRuntimeWithAdapter(
  adapter: ReturnType<typeof createAntigravityAdapter>,
  opts: {
    cwd: string;
    policy?: AcpPermissionPolicy;
    selectChoice?: string;
  },
) {
  let policy: AcpPermissionPolicy = opts.policy ?? "ask";
  const workingMessages: (string | undefined)[] = [];
  const selectCalls: string[] = [];

  const ui: any = {
    select: async (title: string) => {
      selectCalls.push(title);
      return opts.selectChoice ?? "Allow always";
    },
    setWorkingMessage: (msg?: string) => workingMessages.push(msg),
    notify: () => {},
  };

  const pool = new AcpSessionPool({
    idleTimeoutMs: 0,
    getPolicy: () => policy,
    getUI: () => ui,
  });

  const modelsStore = new InMemoryModelsStore();
  const runtime = await ModelRuntime.create({
    authPath: join(opts.cwd, "auth.json"),
    modelsPath: null,
    modelsStore,
    refreshOnCreate: false,
  });

  runtime.registerProvider(adapter.id, {
    name: adapter.name,
    baseUrl: acpBaseUrl(adapter.id),
    api: acpApiName(adapter.id),
    apiKey: "acp-local-cli",
    models: adapter.defaultModels.map((m) => toProviderModelConfig(adapter, m)),
    refreshModels: createRefreshModelsHook(adapter, () => opts.cwd),
    streamSimple: createAcpStreamSimple(adapter, {
      pool,
      getCwd: () => opts.cwd,
      getSessionId: () => "pi-sess-1",
      getUI: () => ui,
      showToolActivity: () => true,
    }),
  });

  return {
    runtime,
    pool,
    modelsStore,
    workingMessages,
    selectCalls,
    setPolicy: (p: AcpPermissionPolicy) => {
      policy = p;
    },
  };
}

test("Antigravity ACP provider streams thinking+text, discovers grouped models, injects systemPrompt meta, and continues session", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "acp-agy-e2e-"));
  const adapter = createAntigravityAdapter({
    command: process.execPath,
    args: [MOCK_SERVER],
    env: {
      MOCK_ACP_MODE: "antigravity",
      MOCK_ACP_REQUIRE_AUTH: "1",
      MOCK_ACP_REQUEST_PERMISSION: "1",
    },
  });

  const { runtime, pool, workingMessages, selectCalls } = await createRuntimeWithAdapter(adapter, {
    cwd,
    policy: "ask",
    selectChoice: "Allow always",
  });

  try {
    // 1. Live model discovery via Pi ModelRuntime.refresh()
    const refreshResult = await runtime.refresh({
      providers: [adapter.id],
      allowNetwork: true,
      force: true,
    });
    assert.equal(refreshResult.errors.size, 0);
    const models = runtime.getModels(adapter.id);
    assert.deepEqual(
      models.map((m) => m.id),
      ["default", "gemini-neon", "gemini-hydrogen"],
    );

    const hydrogen = runtime.getModel(adapter.id, "gemini-hydrogen");
    assert.ok(hydrogen);

    // 2. First turn: verifies auth fallback, model switch, thinking level switch,
    //    systemPrompt native append, interactive permission prompt, streaming order, and turnUsage!
    const events: AssistantMessageEvent[] = [];
    let sawPayload = false;
    let sawResponse = false;
    const streamEvents: unknown[] = [];

    const stream1 = runtime.streamSimple(
      hydrogen,
      {
        systemPrompt: "Custom Pi system instructions",
        messages: [{ role: "user", content: "Hello Antigravity", timestamp: 1 }],
      },
      {
        reasoning: "xhigh",
        sessionId: "pi-sess-1",
        onPayload: (payload) => {
          sawPayload = true;
          return payload;
        },
        onResponse: () => {
          sawResponse = true;
        },
        onProviderStreamEvent: (ev) => {
          streamEvents.push(ev);
        },
      },
    );

    for await (const ev of stream1) {
      events.push(ev);
    }
    const msg1 = await stream1.result();

    assert.equal(sawPayload, true);
    assert.equal(sawResponse, true);
    assert.ok(streamEvents.length >= 3);
    assert.equal(events[0].type, "start");
    assert.equal(events.at(-1)?.type, "done");
    assert.equal(msg1.stopReason, "stop");
    assert.equal(msg1.usage.input, 120);
    assert.equal(msg1.usage.output, 45);
    assert.equal(msg1.usage.reasoning, 15);
    assert.equal(msg1.usage.totalTokens, 165);
    assert.equal(selectCalls.length, 1);
    assert.ok(workingMessages.some((m) => m?.includes("Inspect workspace")));
    assert.equal(workingMessages.at(-1), undefined); // restored in finally

    const thinkingBlock = msg1.content.find((c) => c.type === "thinking");
    const textBlock = msg1.content.find((c) => c.type === "text");
    assert.ok(thinkingBlock && thinkingBlock.type === "thinking");
    assert.ok(thinkingBlock.thinking.includes("gemini-hydrogen"));
    assert.ok(textBlock && textBlock.type === "text");
    assert.ok(textBlock.text.includes("turn=1"));
    assert.ok(textBlock.text.includes("model=gemini-hydrogen"));
    assert.ok(textBlock.text.includes("effort=xhigh"));
    assert.ok(textBlock.text.includes("perm=allow-always"));
    assert.ok(textBlock.text.includes("|sysmeta"));
    assert.ok(!textBlock.text.includes("<pi_system_instructions>")); // injected natively!

    // 3. Second turn in same session: reuses ACP session (turn=2) & remembers "allow_always" (no second UI prompt!)
    const msg2 = await runtime.completeSimple(
      hydrogen,
      {
        systemPrompt: "Custom Pi system instructions",
        messages: [
          { role: "user", content: "Hello Antigravity", timestamp: 1 },
          msg1,
          { role: "user", content: "Second turn", timestamp: 2 },
        ],
      },
      { reasoning: "xhigh", sessionId: "pi-sess-1" },
    );

    assert.equal(selectCalls.length, 1); // remembered allow_always!
    const text2 = msg2.content.find((c) => c.type === "text");
    assert.ok(text2 && text2.type === "text");
    assert.ok(text2.text.includes("turn=2"));
    assert.ok(text2.text.includes("echo=Second turn"));
  } finally {
    await pool.closeAll();
    await rm(cwd, { recursive: true, force: true });
  }
});

test("Qwen ACP provider handles session-scoped model switching, thinking level, and AbortSignal -> session/cancel", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "acp-qwen-e2e-"));
  const adapter = createQwenAdapter({
    command: process.execPath,
    args: [MOCK_SERVER],
    env: {
      MOCK_ACP_MODE: "qwen",
      MOCK_ACP_REQUIRE_AUTH: "1",
      MOCK_ACP_DELAY_MS: "150",
    },
  });

  const { runtime, pool } = await createRuntimeWithAdapter(adapter, { cwd });

  try {
    await runtime.refresh({ providers: [adapter.id], allowNetwork: true, force: true });
    const qwenPlus = runtime.getModel(adapter.id, "qwen3-coder-plus");
    assert.ok(qwenPlus);

    const msg = await runtime.completeSimple(
      qwenPlus,
      {
        systemPrompt: "Qwen system prompt",
        messages: [{ role: "user", content: "Explain ACP", timestamp: 1 }],
      },
      { reasoning: "high", sessionId: "pi-sess-qwen" },
    );

    assert.equal(msg.stopReason, "stop");
    assert.equal(msg.usage.input, 80);
    assert.equal(msg.usage.output, 30);
    const text = msg.content.find((c) => c.type === "text");
    assert.ok(text && text.type === "text");
    assert.ok(text.text.includes("model=qwen3-coder-plus"));
    assert.ok(text.text.includes("effort=high"));
    assert.ok(text.text.includes('modelmeta:{"persistDefault":false}'));

    // Test abort -> session/cancel
    const ac = new AbortController();
    const abortStream = runtime.streamSimple(
      qwenPlus,
      {
        messages: [
          { role: "user", content: "Explain ACP", timestamp: 1 },
          msg,
          { role: "user", content: "Cancel me", timestamp: 2 },
        ],
      },
      { signal: ac.signal, sessionId: "pi-sess-qwen" },
    );
    setTimeout(() => ac.abort(), 30);
    const aborted = await abortStream.result();
    assert.equal(aborted.stopReason, "aborted");
  } finally {
    await pool.closeAll();
    await rm(cwd, { recursive: true, force: true });
  }
});
