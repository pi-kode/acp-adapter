#!/usr/bin/env node
/**
 * Configurable mock ACP v1 stdio server for integration tests.
 * Controlled via environment variables:
 *   MOCK_ACP_MODE=antigravity | qwen | legacy-models
 *   MOCK_ACP_REQUIRE_AUTH=1
 *   MOCK_ACP_REQUEST_PERMISSION=1
 *   MOCK_ACP_USE_FS=1
 *   MOCK_ACP_USE_TERMINAL=1
 *   MOCK_ACP_DELAY_MS=0
 */

const mode = process.env.MOCK_ACP_MODE || "antigravity";
const requireAuth = process.env.MOCK_ACP_REQUIRE_AUTH === "1";
const requestPermission = process.env.MOCK_ACP_REQUEST_PERMISSION === "1";
const useFs = process.env.MOCK_ACP_USE_FS === "1";
const useTerminal = process.env.MOCK_ACP_USE_TERMINAL === "1";
const delayMs = Number(process.env.MOCK_ACP_DELAY_MS || "0");

let authenticated = !requireAuth;
let nextSessionNum = 1;
let nextClientReqId = 1000;
const pendingClientReqs = new Map();
const sessions = new Map();
const cancelledSessions = new Set();

function send(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

function requestClient(method, params) {
  const id = nextClientReqId++;
  return new Promise((resolve, reject) => {
    pendingClientReqs.set(id, { resolve, reject });
    send({ jsonrpc: "2.0", id, method, params });
  });
}

function makeConfigOptions(currentModel, currentEffort) {
  if (mode === "legacy-models") return undefined;
  if (mode === "qwen") {
    return [
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: currentModel,
        options: [
          { value: "coder-model", name: "Qwen Coder (OAuth)" },
          { value: "qwen3-coder-plus", name: "Qwen3 Coder Plus" },
        ],
      },
      {
        id: "thinking",
        name: "Thinking",
        category: "thought_level",
        type: "select",
        currentValue: currentEffort,
        options: [
          { value: "off", name: "Off" },
          { value: "low", name: "Low" },
          { value: "high", name: "High" },
        ],
      },
    ];
  }
  return [
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: currentModel,
      options: [
        {
          group: "gemini",
          name: "Gemini",
          options: [
            { value: "gemini-neon", name: "Gemini Neon" },
            { value: "gemini-hydrogen", name: "Gemini Hydrogen" },
          ],
        },
      ],
    },
    {
      id: "effort",
      name: "Reasoning Effort",
      category: "thought_level",
      type: "select",
      currentValue: currentEffort,
      options: [
        { value: "none", name: "None" },
        { value: "low", name: "Low" },
        { value: "medium", name: "Medium" },
        { value: "high", name: "High" },
        { value: "xhigh", name: "Extra" },
      ],
    },
  ];
}

async function handleRequest(req) {
  const { id, method, params = {} } = req;

  if (method === "initialize") {
    send({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: `Mock ${mode} ACP`, version: "1.0.0" },
        agentCapabilities: {
          loadSession: true,
          promptCapabilities: { image: true, audio: false, embeddedContext: true },
          sessionCapabilities: { close: {} },
          ...(mode === "antigravity"
            ? { _meta: { antigravity: { systemPrompt: { append: true }, turnUsage: true } } }
            : {}),
        },
        authMethods: [
          {
            id: mode === "qwen" ? "qwen-oauth" : "oauth-personal",
            name: mode === "qwen" ? "Qwen OAuth" : "Continue with Google",
          },
        ],
      },
    });
    return;
  }

  if (method === "authenticate") {
    authenticated = true;
    send({ jsonrpc: "2.0", id, result: {} });
    return;
  }

  if (method === "session/new") {
    if (!authenticated) {
      send({
        jsonrpc: "2.0",
        id,
        error: { code: -32000, message: "Authentication required (AUTH_REQUIRED)" },
      });
      return;
    }
    const sessionId = `sess_${nextSessionNum++}`;
    const currentModel = mode === "qwen" ? "coder-model" : "gemini-neon";
    const currentEffort = mode === "qwen" ? "low" : "medium";
    const configOptions = makeConfigOptions(currentModel, currentEffort);
    sessions.set(sessionId, {
      sessionId,
      cwd: params.cwd,
      meta: params._meta,
      model: currentModel,
      effort: currentEffort,
      turns: [],
      setModelMetas: [],
    });

    const result = { sessionId };
    if (configOptions) {
      result.configOptions = configOptions;
    } else {
      result.models = {
        currentModelId: currentModel,
        availableModels: [
          { modelId: "qwen3-coder-plus", name: "Qwen3 Coder Plus" },
          { modelId: "qwen3-vl-plus", name: "Qwen3 VL Plus" },
        ],
      };
    }
    send({ jsonrpc: "2.0", id, result });
    return;
  }

  if (method === "session/set_config_option") {
    const sess = sessions.get(params.sessionId);
    if (!sess) {
      send({ jsonrpc: "2.0", id, error: { code: -32602, message: "Unknown session" } });
      return;
    }
    if (params.configId === "model") {
      sess.model = params.value;
      if (params._meta) sess.setModelMetas.push(params._meta);
    } else {
      sess.effort = params.value;
    }
    send({
      jsonrpc: "2.0",
      id,
      result: { configOptions: makeConfigOptions(sess.model, sess.effort) },
    });
    return;
  }

  if (method === "session/set_model") {
    const sess = sessions.get(params.sessionId);
    if (!sess) {
      send({ jsonrpc: "2.0", id, error: { code: -32602, message: "Unknown session" } });
      return;
    }
    sess.model = params.modelId;
    if (params._meta) sess.setModelMetas.push(params._meta);
    send({ jsonrpc: "2.0", id, result: {} });
    return;
  }

  if (method === "session/close") {
    sessions.delete(params.sessionId);
    send({ jsonrpc: "2.0", id, result: {} });
    return;
  }

  if (method === "session/prompt") {
    const sess = sessions.get(params.sessionId);
    if (!sess) {
      send({ jsonrpc: "2.0", id, error: { code: -32602, message: "Unknown session" } });
      return;
    }
    cancelledSessions.delete(sess.sessionId);
    const promptText = (params.prompt || [])
      .map((b) => (b.type === "text" ? b.text : `[${b.type}]`))
      .join("\n");
    sess.turns.push(promptText);

    // Emit thinking chunk
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sess.sessionId,
        update: {
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: `Thinking on ${sess.model} (${sess.effort})` },
        },
      },
    });

    // Emit tool call activity
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sess.sessionId,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tc_1",
          title: "Inspect workspace",
          status: "in_progress",
        },
      },
    });

    let permOutcome = "none";
    if (requestPermission) {
      const permRes = await requestClient("session/request_permission", {
        sessionId: sess.sessionId,
        toolCall: { toolCallId: "tc_1", title: "Write output.txt", kind: "edit" },
        options: [
          { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
          { optionId: "allow-always", name: "Allow always", kind: "allow_always" },
          { optionId: "reject-once", name: "Reject", kind: "reject_once" },
        ],
      });
      permOutcome =
        permRes?.outcome?.outcome === "selected" ? permRes.outcome.optionId : permRes?.outcome?.outcome || "cancelled";
    }

    let fsSummary = "";
    if (useFs) {
      await requestClient("fs/write_text_file", {
        sessionId: sess.sessionId,
        path: "hello.txt",
        content: "line1\nline2\nline3",
      });
      const readRes = await requestClient("fs/read_text_file", {
        sessionId: sess.sessionId,
        path: "hello.txt",
        line: 2,
        limit: 1,
      });
      fsSummary = `|fs:${readRes.content}`;
    }

    let termSummary = "";
    if (useTerminal) {
      const created = await requestClient("terminal/create", {
        sessionId: sess.sessionId,
        command: process.execPath,
        args: ["-e", "console.log('term-ok')"],
      });
      const exit = await requestClient("terminal/wait_for_exit", {
        sessionId: sess.sessionId,
        terminalId: created.terminalId,
      });
      const out = await requestClient("terminal/output", {
        sessionId: sess.sessionId,
        terminalId: created.terminalId,
      });
      await requestClient("terminal/release", {
        sessionId: sess.sessionId,
        terminalId: created.terminalId,
      });
      termSummary = `|term:${out.output.trim()}:${exit.exitCode}`;
    }

    if (delayMs > 0) {
      await new Promise((r) => setTimeout(r, delayMs));
    }

    if (cancelledSessions.has(sess.sessionId)) {
      send({ jsonrpc: "2.0", id, result: { stopReason: "cancelled" } });
      return;
    }

    const sysAppend = sess.meta?.antigravity?.systemPrompt?.append ? "|sysmeta" : "";
    const metaInfo = sess.setModelMetas.length ? `|modelmeta:${JSON.stringify(sess.setModelMetas.at(-1))}` : "";
    const reply = `turn=${sess.turns.length}|model=${sess.model}|effort=${sess.effort}|perm=${permOutcome}${sysAppend}${metaInfo}${fsSummary}${termSummary}|echo=${promptText}`;

    const mid = Math.max(1, Math.floor(reply.length / 2));
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sess.sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: reply.slice(0, mid) },
        },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sess.sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: reply.slice(mid) },
        },
      },
    });

    const result =
      mode === "antigravity"
        ? {
            stopReason: "end_turn",
            _meta: {
              antigravity: {
                turnUsage: { inputTokens: 120, outputTokens: 45, thoughtTokens: 15, totalTokens: 165 },
              },
            },
          }
        : {
            stopReason: "end_turn",
            usage: { inputTokens: 80, outputTokens: 30, totalTokens: 110 },
          };

    send({ jsonrpc: "2.0", id, result });
    return;
  }

  send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } });
}

let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  const lines = buf.split("\n");
  buf = lines.pop() ?? "";
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      continue;
    }
    if (msg.method && msg.id === undefined) {
      if (msg.method === "session/cancel" && msg.params?.sessionId) {
        cancelledSessions.add(msg.params.sessionId);
      }
      continue;
    }
    if (msg.id !== undefined && !msg.method) {
      const pending = pendingClientReqs.get(msg.id);
      if (pending) {
        pendingClientReqs.delete(msg.id);
        if (msg.error) pending.reject(new Error(msg.error.message));
        else pending.resolve(msg.result);
      }
      continue;
    }
    if (msg.method && msg.id !== undefined) {
      void handleRequest(msg);
    }
  }
});
