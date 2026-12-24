import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { AcpWorkspaceHandlers } from "../src/bridge/workspace-handlers.ts";
import { AcpClient } from "../src/protocol/client.ts";

const MOCK_SERVER = resolve("test/fixtures/mock-acp-server.mjs");

test("AcpClient connects, initializes, streams prompt updates, and handles permission/fs/terminal requests", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "acp-client-test-"));
  const workspaceHandlers = new AcpWorkspaceHandlers(workspace);
  const caps = { fs: { readTextFile: true, writeTextFile: true }, terminal: true };
  let permRequests = 0;

  const client = new AcpClient({
    command: process.execPath,
    args: [MOCK_SERVER],
    cwd: workspace,
    env: {
      MOCK_ACP_MODE: "antigravity",
      MOCK_ACP_REQUEST_PERMISSION: "1",
      MOCK_ACP_USE_FS: "1",
      MOCK_ACP_USE_TERMINAL: "1",
    },
    clientCapabilities: caps,
    handlers: {
      requestPermission: async (params) => {
        permRequests++;
        return { outcome: { outcome: "selected", optionId: params.options[0].optionId } };
      },
      ...workspaceHandlers.toClientHandlers(caps),
    },
  });

  try {
    const init = await client.connect();
    assert.equal(init.protocolVersion, 1);
    assert.equal(init.agentInfo?.name, "Mock antigravity ACP");

    const session = await client.newSession({ cwd: workspace });
    assert.ok(session.sessionId.startsWith("sess_"));

    const chunks: string[] = [];
    const thoughts: string[] = [];
    const result = await client.prompt(
      { sessionId: session.sessionId, prompt: [{ type: "text", text: "hello world" }] },
      (update) => {
        if (update.sessionUpdate === "agent_message_chunk" && update.content && "text" in update.content) {
          chunks.push(String(update.content.text));
        }
        if (update.sessionUpdate === "agent_thought_chunk" && update.content && "text" in update.content) {
          thoughts.push(String(update.content.text));
        }
      },
    );

    assert.equal(result.stopReason, "end_turn");
    assert.equal(permRequests, 1);
    assert.ok(thoughts.join("").includes("Thinking on gemini-neon"));
    const fullText = chunks.join("");
    assert.ok(fullText.includes("perm=allow-once"));
    assert.ok(fullText.includes("fs:line2"));
    assert.ok(fullText.includes("term:term-ok:0"));
    assert.ok(fullText.includes("echo=hello world"));

    const written = await readFile(join(workspace, "hello.txt"), "utf8");
    assert.equal(written, "line1\nline2\nline3");
  } finally {
    workspaceHandlers.disposeAll();
    await client.close();
    await rm(workspace, { recursive: true, force: true });
  }
});

test("AcpWorkspaceHandlers blocks path traversal outside workspace root", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "acp-fs-escape-"));
  const handlers = new AcpWorkspaceHandlers(workspace);
  try {
    await assert.rejects(
      handlers.writeTextFile({ sessionId: "s1", path: "../escape.txt", content: "bad" }),
      /outside workspace root/i,
    );
    await assert.rejects(
      handlers.readTextFile({ sessionId: "s1", path: "/etc/hosts" }),
      /outside workspace root/i,
    );
  } finally {
    handlers.disposeAll();
    await rm(workspace, { recursive: true, force: true });
  }
});
