import assert from "node:assert/strict";
import { test } from "node:test";
import { ANTIGRAVITY_PROVIDER_ID, createAntigravityAdapter } from "../src/adapters/antigravity.ts";
import { createCustomAcpAdapter } from "../src/adapters/custom.ts";
import { QWEN_PROVIDER_ID, createQwenAdapter } from "../src/adapters/qwen.ts";
import { AcpAdapterRegistry } from "../src/adapters/registry.ts";
import { parseAcpConfig } from "../src/config.ts";
import { extractModelsFromSession } from "../src/models.ts";
import { JsonRpcError } from "../src/protocol/jsonrpc.ts";

test("AcpAdapterRegistry registers Antigravity and Qwen by default and applies JSONC config overrides", () => {
  const registry = new AcpAdapterRegistry();
  assert.deepEqual(registry.ids(), [ANTIGRAVITY_PROVIDER_ID, QWEN_PROVIDER_ID]);

  const config = parseAcpConfig(`{
    // Global comment
    "defaultPermissionPolicy": "allow-reads",
    "adapters": {
      "antigravity-acp": {
        "args": ["acp", "--sandbox"],
        "permissionPolicy": "auto-approve",
      },
      "qwen-acp": {
        "enabled": false,
      },
      /* Custom future ACP adapter */
      "goose-acp": {
        "name": "Goose (ACP)",
        "command": "goose",
        "args": ["acp"],
        "models": [
          { "id": "default", "name": "Goose Default" },
          { "id": "claude-opus", "name": "Claude Opus via Goose", "contextWindow": 300000 }
        ]
      }
    }
  }`);

  registry.applyConfig(config);
  assert.deepEqual(registry.ids(), ["antigravity-acp", "goose-acp"]);

  const agy = registry.get("antigravity-acp");
  assert.ok(agy);
  assert.deepEqual(agy.args, ["acp", "--sandbox"]);
  assert.equal(agy.defaultPermissionPolicy, "auto-approve");

  const goose = registry.get("goose-acp");
  assert.ok(goose);
  assert.equal(goose.command, "goose");
  assert.equal(goose.defaultPermissionPolicy, "allow-reads");
  assert.equal(goose.defaultModels.length, 2);
  assert.equal(goose.defaultModels[1].contextWindow, 300_000);
});

test("Antigravity adapter builds native systemPrompt append _meta, extracts turnUsage, and formats auth errors", () => {
  const adapter = createAntigravityAdapter();

  const metaWithCap = adapter.buildSessionNewMeta?.({
    cwd: "/repo",
    systemPrompt: "Follow repo conventions.",
    modelId: "default",
    agentCapabilities: {
      _meta: { antigravity: { systemPrompt: { append: true } } },
    },
  });
  assert.deepEqual(metaWithCap, {
    antigravity: { systemPrompt: { append: "Follow repo conventions." } },
  });

  const metaWithoutCap = adapter.buildSessionNewMeta?.({
    cwd: "/repo",
    systemPrompt: "Follow repo conventions.",
    modelId: "default",
    agentCapabilities: {},
  });
  assert.equal(metaWithoutCap, undefined);

  const usage = adapter.extractUsage?.(
    {
      stopReason: "end_turn",
      _meta: { antigravity: { turnUsage: { inputTokens: 10, outputTokens: 20, thoughtTokens: 5 } } },
    },
    [],
  );
  assert.deepEqual(usage, { inputTokens: 10, outputTokens: 20, thoughtTokens: 5 });

  const authMsg = adapter.formatError?.(new JsonRpcError(-32000, "AUTH_REQUIRED"), "");
  assert.ok(authMsg?.includes("agy acp --login"));
});

test("Qwen adapter extracts models from both configOptions and legacy models.availableModels", () => {
  const qwen = createQwenAdapter();

  const fromLegacy = extractModelsFromSession(qwen, {
    sessionId: "s1",
    configOptions: [],
    models: {
      currentModelId: "qwen3-coder-plus",
      availableModels: [
        { modelId: "qwen3-coder-plus", name: "Qwen3 Coder Plus" },
        { modelId: "qwen3-vl-plus", name: "Qwen3 VL Plus" },
      ],
    },
  });
  assert.deepEqual(
    fromLegacy.map((m) => m.id),
    ["default", "qwen3-coder-plus", "qwen3-vl-plus"],
  );
  assert.deepEqual(fromLegacy[2].input, ["text", "image"]);

  const authMsg = qwen.formatError?.(new JsonRpcError(-32000, "not authenticated"), "");
  assert.ok(authMsg?.includes("qwen"));
});

test("parseAcpConfig and createCustomAcpAdapter reject invalid IDs and missing commands", () => {
  assert.throws(() => parseAcpConfig(`{ "adapters": { "BAD ID!": { "command": "x" } } }`), /Invalid ACP adapter ID/);
  assert.throws(() => createCustomAcpAdapter("custom-acp", {}), /must specify a "command"/);
});
