import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { JSON_RPC_ERROR_CODES } from "../src/protocol/acp-types.ts";
import { JsonRpcError, JsonRpcTransport } from "../src/protocol/jsonrpc.ts";

function createPair() {
  const serverToClient = new PassThrough();
  const clientToServer = new PassThrough();
  const nonJson: string[] = [];
  const transport = new JsonRpcTransport(serverToClient, clientToServer, {
    onNonJsonLine: (line) => nonJson.push(line),
  });
  return { serverToClient, clientToServer, transport, nonJson };
}

test("JsonRpcTransport correlates requests, handles split chunks, and ignores non-JSON noise", async () => {
  const { serverToClient, clientToServer, transport, nonJson } = createPair();
  const received: string[] = [];
  clientToServer.on("data", (chunk) => received.push(chunk.toString("utf8")));

  const promise = transport.request<{ ok: boolean }>("ping", { value: 42 });

  // Wait a microtask for write
  await Promise.resolve();
  const sent = JSON.parse(received.join("").trim());
  assert.equal(sent.jsonrpc, "2.0");
  assert.equal(sent.id, 1);
  assert.equal(sent.method, "ping");
  assert.deepEqual(sent.params, { value: 42 });

  serverToClient.write("startup banner log line\n");
  serverToClient.write('{"jsonrpc":"2.0","id":1,');
  serverToClient.write('"result":{"ok":true}}\n');

  const result = await promise;
  assert.deepEqual(result, { ok: true });
  assert.deepEqual(nonJson, ["startup banner log line"]);

  transport.close();
});

test("JsonRpcTransport handles server-to-client requests and returns -32601 for unhandled methods", async () => {
  const { serverToClient, clientToServer, transport } = createPair();
  const sentLines: unknown[] = [];
  let buf = "";
  clientToServer.on("data", (chunk) => {
    buf += chunk.toString("utf8");
    const lines = buf.split("\n");
    buf = lines.pop() ?? "";
    for (const line of lines) {
      if (line.trim()) sentLines.push(JSON.parse(line));
    }
  });

  transport.onRequest("client/echo", async (params) => ({ echoed: params.msg }));

  serverToClient.write(JSON.stringify({ jsonrpc: "2.0", id: 7, method: "client/echo", params: { msg: "hi" } }) + "\n");
  serverToClient.write(JSON.stringify({ jsonrpc: "2.0", id: 8, method: "client/unknown", params: {} }) + "\n");

  await new Promise((r) => setTimeout(r, 20));

  assert.equal(sentLines.length, 2);
  const byId = new Map(sentLines.map((msg) => [(msg as { id: number }).id, msg]));
  assert.deepEqual(byId.get(7), { jsonrpc: "2.0", id: 7, result: { echoed: "hi" } });
  const errFrame = byId.get(8) as { id: number; error: { code: number } };
  assert.equal(errFrame.id, 8);
  assert.equal(errFrame.error.code, JSON_RPC_ERROR_CODES.METHOD_NOT_FOUND);

  transport.close();
});

test("JsonRpcTransport rejects pending requests on JSON-RPC error, abort, or close", async () => {
  const { serverToClient, transport } = createPair();

  const errPromise = transport.request("fail");
  serverToClient.write(
    JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32000, message: "Auth required" } }) + "\n",
  );
  await assert.rejects(errPromise, (err: unknown) => err instanceof JsonRpcError && err.code === -32000);

  const ac = new AbortController();
  const abortPromise = transport.request("slow", {}, { signal: ac.signal });
  ac.abort();
  await assert.rejects(abortPromise, { name: "AbortError" });

  const closePromise = transport.request("hanging");
  transport.close(new Error("process died"));
  await assert.rejects(closePromise, /process died/);
});
