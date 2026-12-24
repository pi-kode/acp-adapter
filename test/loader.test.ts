import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { createEventBus, discoverAndLoadExtensions } from "@earendil-works/pi-coding-agent";
import {
  ACP_CONFIG_FILENAME,
  ACP_EXTENSION_EVENT,
  ANTIGRAVITY_PROVIDER_ID,
  QWEN_PROVIDER_ID,
  type AcpAdapterDefinition,
} from "../src/index.ts";

test("Pi's actual extension loader registers Antigravity, Qwen, /acp command, and lifecycle hooks", async () => {
  const dir = await mkdtemp(join(tmpdir(), "acp-loader-test-"));
  const prev = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const result = await discoverAndLoadExtensions([resolve("src/index.ts")], dir, dir);
    assert.deepEqual(result.errors, []);
    assert.equal(result.extensions.length, 1);

    const ext = result.extensions[0];
    assert.ok(ext.commands.has("acp"));
    assert.ok(ext.handlers.has("session_start"));
    assert.ok(ext.handlers.has("session_shutdown"));

    const providerNames = result.runtime.pendingProviderRegistrations.map((r) => r.name);
    assert.deepEqual(providerNames, [ANTIGRAVITY_PROVIDER_ID, QWEN_PROVIDER_ID]);

    for (const reg of result.runtime.pendingProviderRegistrations) {
      assert.equal(typeof reg.config.streamSimple, "function");
      assert.equal(typeof reg.config.refreshModels, "function");
      assert.ok(reg.config.models && reg.config.models.length >= 1);
    }
  } finally {
    if (prev === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prev;
    await rm(dir, { recursive: true, force: true });
  }
});

test("Pi's extension loader loads custom adapters from acp-adapters.json and supports event-bus extension", async () => {
  const dir = await mkdtemp(join(tmpdir(), "acp-loader-custom-"));
  const prev = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    await writeFile(
      join(dir, ACP_CONFIG_FILENAME),
      JSON.stringify({
        adapters: {
          "codex-acp": {
            name: "Codex (ACP)",
            command: "codex-acp",
            args: ["--stdio"],
          },
        },
      }),
    );

    const eventBus = createEventBus();
    const result = await discoverAndLoadExtensions([resolve("src/index.ts")], dir, dir, eventBus);
    assert.deepEqual(result.errors, []);
    assert.deepEqual(
      result.runtime.pendingProviderRegistrations.map((r) => r.name),
      [ANTIGRAVITY_PROVIDER_ID, QWEN_PROVIDER_ID, "codex-acp"],
    );

    // Dynamically register a 4th adapter via the inter-extension event bus!
    const dynamicAdapter: AcpAdapterDefinition = {
      id: "claude-acp",
      name: "Claude Code (ACP)",
      description: "Dynamic extension ACP adapter",
      command: "claude-acp",
      args: [],
      installHint: "Install claude-acp",
      loginHint: "Login to Claude Code",
      defaultModels: [
        {
          id: "default",
          name: "Claude Code Default",
          reasoning: true,
          input: ["text", "image"],
          contextWindow: 200_000,
          maxTokens: 32_768,
        },
      ],
    };

    eventBus.emit(ACP_EXTENSION_EVENT, { adapter: dynamicAdapter });
    assert.ok(result.runtime.pendingProviderRegistrations.some((r) => r.name === "claude-acp"));
  } finally {
    if (prev === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prev;
    await rm(dir, { recursive: true, force: true });
  }
});
