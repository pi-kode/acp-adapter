import assert from "node:assert/strict";
import { test } from "node:test";
import { ANTIGRAVITY_PROVIDER_ID, QWEN_PROVIDER_ID } from "../src/index.ts";
import { AcpAdapterRegistry } from "../src/adapters/registry.ts";
import { AcpSessionPool } from "../src/bridge/session-pool.ts";
import { registerAcpCommands } from "../src/commands.ts";
import type { AcpPermissionPolicy } from "../src/types.ts";

test("/acp command supports status, policy, login, reset, refresh, and argument completions", async () => {
  const registry = new AcpAdapterRegistry();
  const policies = new Map<string, AcpPermissionPolicy>();
  const notifications: Array<{ message: string; level?: string }> = [];
  let registeredCmd: any;

  const pi: any = {
    registerCommand: (name: string, def: any) => {
      assert.equal(name, "acp");
      registeredCmd = def;
    },
  };

  const pool = new AcpSessionPool({
    idleTimeoutMs: 0,
    getPolicy: (a) => policies.get(a.id) ?? a.defaultPermissionPolicy ?? "ask",
    getUI: () => undefined,
  });

  const lifetime = new AbortController();
  registerAcpCommands(pi, {
    registry,
    pool,
    getPolicy: (a) => policies.get(a.id) ?? a.defaultPermissionPolicy ?? "ask",
    setPolicy: (id, p) => policies.set(id, p),
    lifetimeSignal: lifetime.signal,
  });

  const ctx: any = {
    hasUI: true,
    waitForIdle: async () => {},
    modelRegistry: {
      getProvider: () => ({ getModels: () => [{ id: "default" }] }),
      refresh: async () => ({ aborted: false, errors: new Map() }),
    },
    ui: {
      notify: (message: string, level?: string) => notifications.push({ message, level }),
      select: async () => undefined,
    },
  };

  // Status
  await registeredCmd.handler("status", ctx);
  assert.ok(notifications.at(-1)?.message.includes(ANTIGRAVITY_PROVIDER_ID));
  assert.ok(notifications.at(-1)?.message.includes(QWEN_PROVIDER_ID));

  // Policy update
  await registeredCmd.handler(`policy ${ANTIGRAVITY_PROVIDER_ID} allow-reads`, ctx);
  assert.equal(policies.get(ANTIGRAVITY_PROVIDER_ID), "allow-reads");

  // Login hint
  await registeredCmd.handler(`login ${QWEN_PROVIDER_ID}`, ctx);
  assert.ok(notifications.at(-1)?.message.includes("qwen"));

  // Refresh
  await registeredCmd.handler(`refresh ${ANTIGRAVITY_PROVIDER_ID}`, ctx);
  assert.ok(notifications.at(-1)?.message.includes("discovered 1 chat model"));

  // Reset
  await registeredCmd.handler("reset", ctx);
  assert.ok(notifications.at(-1)?.message.includes("Reset 0 active ACP session"));

  // Completions
  const subCompletions = registeredCmd.getArgumentCompletions("p");
  assert.deepEqual(subCompletions, [{ value: "policy", label: "policy" }]);

  const adapterCompletions = registeredCmd.getArgumentCompletions("refresh q");
  assert.deepEqual(adapterCompletions, [{ value: `refresh ${QWEN_PROVIDER_ID}`, label: QWEN_PROVIDER_ID }]);

  const policyCompletions = registeredCmd.getArgumentCompletions(`policy ${ANTIGRAVITY_PROVIDER_ID} auto-`);
  assert.deepEqual(policyCompletions, [
    { value: `policy ${ANTIGRAVITY_PROVIDER_ID} auto-approve`, label: "auto-approve" },
    { value: `policy ${ANTIGRAVITY_PROVIDER_ID} auto-reject`, label: "auto-reject" },
  ]);

  await pool.closeAll();
});
