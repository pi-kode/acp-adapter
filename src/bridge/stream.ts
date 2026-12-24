import {
  createAssistantMessageEventStream,
  type Api,
  type AssistantMessage,
  type AssistantMessageEventStream,
  type Model,
  type SimpleStreamOptions,
  type StopReason,
  type TextContent,
  type ThinkingContent,
  type TranscriptContext,
  type Usage,
} from "@earendil-works/pi-ai";
import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import type {
  AcpContentBlock,
  AcpPromptResult,
  AcpSessionUpdatePayload,
  AcpStopReason,
  AcpUsagePayload,
} from "../protocol/acp-types.ts";
import { isAuthRequiredError } from "../protocol/client.ts";
import type { AcpAdapterDefinition } from "../types.ts";
import type { AcpSessionPool } from "./session-pool.ts";
import { appendAssistantFingerprint, buildAcpPrompt } from "./transcript.ts";

export interface StreamBridgeRuntime {
  pool: AcpSessionPool;
  getCwd: () => string;
  getSessionId: () => string;
  getUI: () => ExtensionUIContext | undefined;
  showToolActivity: () => boolean;
}

function emptyUsage(): Usage {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      total: 0,
    },
  };
}

function numericField(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

export function normalizeAcpUsage(raw: AcpUsagePayload | undefined): Usage {
  if (!raw) return emptyUsage();
  const input = numericField(raw.inputTokens) ?? numericField(raw.input_tokens) ?? numericField(raw.input) ?? 0;
  const output = numericField(raw.outputTokens) ?? numericField(raw.output_tokens) ?? numericField(raw.output) ?? 0;
  const cacheRead =
    numericField(raw.cachedReadTokens) ?? numericField(raw.cache_read_tokens) ?? numericField(raw.cacheRead) ?? 0;
  const cacheWrite =
    numericField(raw.cachedWriteTokens) ?? numericField(raw.cache_write_tokens) ?? numericField(raw.cacheWrite) ?? 0;
  const reasoning =
    numericField(raw.thoughtTokens) ?? numericField(raw.reasoning_tokens) ?? numericField(raw.reasoning);
  const totalTokens =
    numericField(raw.totalTokens) ??
    numericField(raw.total_tokens) ??
    input + output + cacheRead + cacheWrite;

  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    ...(reasoning !== undefined ? { reasoning } : {}),
    totalTokens,
    cost: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      total: 0,
    },
  };
}

function extractGenericUsage(
  result: AcpPromptResult,
  updates: readonly AcpSessionUpdatePayload[],
): AcpUsagePayload | undefined {
  if (result.usage) return result.usage;
  for (let i = updates.length - 1; i >= 0; i--) {
    if (updates[i].usage) return updates[i].usage;
  }
  return undefined;
}

function mapStopReason(stopReason: AcpStopReason | undefined): Extract<StopReason, "stop" | "length"> {
  if (stopReason === "max_tokens" || stopReason === "max_turn_requests") {
    return "length";
  }
  return "stop";
}

function getUpdateType(update: AcpSessionUpdatePayload): string {
  if (typeof update.sessionUpdate === "string") return update.sessionUpdate;
  if (typeof update.kind === "string") return update.kind;
  return "";
}

function extractTextFromUpdate(update: AcpSessionUpdatePayload): string {
  const content = update.content;
  if (!content || typeof content !== "object") return "";
  if ("text" in content && typeof content.text === "string") return content.text;
  if ("thought" in content && typeof content.thought === "string") return content.thought;
  if ("type" in content && content.type === "resource_link" && "uri" in content && typeof content.uri === "string") {
    const name = "name" in content && typeof content.name === "string" ? content.name : content.uri;
    return `[${name}](${content.uri})`;
  }
  if ("type" in content && content.type === "resource" && "resource" in content) {
    const res = content.resource as { text?: string; uri?: string } | undefined;
    if (res?.text) return res.text;
    if (res?.uri) return `[resource: ${res.uri}]`;
  }
  return "";
}

function formatErrorMessage(adapter: AcpAdapterDefinition, error: unknown, stderr: string): string {
  const err = error instanceof Error ? error : new Error(String(error));
  const custom = adapter.formatError?.(err, stderr);
  if (custom) return custom;
  if (isAuthRequiredError(err)) {
    return `${adapter.name} requires authentication. ${adapter.loginHint}`;
  }
  if (err.message.includes("not found on PATH")) {
    return `Cannot start ${adapter.name}: ${err.message} ${adapter.installHint}`;
  }
  return `${adapter.name} error: ${err.message}`;
}

/**
 * Create a Pi `streamSimple` handler backed by an ACP adapter and session pool.
 */
export function createAcpStreamSimple(
  adapter: AcpAdapterDefinition,
  runtime: StreamBridgeRuntime,
): (model: Model<Api>, context: TranscriptContext, options?: SimpleStreamOptions) => AssistantMessageEventStream {
  return (model, context, options) => {
    const stream = createAssistantMessageEventStream();
    const signal = options?.signal;

    const partial: AssistantMessage = {
      role: "assistant",
      content: [],
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage: emptyUsage(),
      stopReason: "stop",
      timestamp: Date.now(),
    };

    let started = false;
    let activeBlockType: "text" | "thinking" | null = null;
    let activeBlockIndex = -1;
    let lastStderr = "";
    let workingMessageTouched = false;

    const ensureStarted = () => {
      if (started) return;
      started = true;
      stream.push({ type: "start", partial });
    };

    const closeActiveBlock = () => {
      if (activeBlockType === "text" && activeBlockIndex >= 0) {
        const block = partial.content[activeBlockIndex] as TextContent;
        stream.push({
          type: "text_end",
          contentIndex: activeBlockIndex,
          content: block.text,
          partial,
        });
      } else if (activeBlockType === "thinking" && activeBlockIndex >= 0) {
        const block = partial.content[activeBlockIndex] as ThinkingContent;
        stream.push({
          type: "thinking_end",
          contentIndex: activeBlockIndex,
          content: block.thinking,
          partial,
        });
      }
      activeBlockType = null;
      activeBlockIndex = -1;
    };

    const appendDelta = (kind: "text" | "thinking", delta: string) => {
      if (!delta) return;
      ensureStarted();
      if (activeBlockType !== kind) {
        closeActiveBlock();
        activeBlockIndex = partial.content.length;
        activeBlockType = kind;
        if (kind === "text") {
          partial.content.push({ type: "text", text: "" });
          stream.push({ type: "text_start", contentIndex: activeBlockIndex, partial });
        } else {
          partial.content.push({ type: "thinking", thinking: "" });
          stream.push({ type: "thinking_start", contentIndex: activeBlockIndex, partial });
        }
      }
      if (kind === "text") {
        (partial.content[activeBlockIndex] as TextContent).text += delta;
        stream.push({ type: "text_delta", contentIndex: activeBlockIndex, delta, partial });
      } else {
        (partial.content[activeBlockIndex] as ThinkingContent).thinking += delta;
        stream.push({ type: "thinking_delta", contentIndex: activeBlockIndex, delta, partial });
      }
    };

    const run = async () => {
      const ui = runtime.getUI();
      try {
        if (signal?.aborted) {
          throw new DOMException("The operation was aborted", "AbortError");
        }

        const cwd = runtime.getCwd();
        const piSessionId = options?.sessionId ?? runtime.getSessionId();
        const existing = runtime.pool.getActive(adapter.id, piSessionId, cwd);

        const initialPromptCheck = buildAcpPrompt(context, {
          supportsImages: existing?.client.agentCapabilities?.promptCapabilities?.image !== false,
          includeInlineSystemPrompt:
            adapter.forwardSystemPrompt !== false && !(existing?.systemPromptInjectedNatively ?? false),
          previousState: existing?.continuation,
        });

        let entry = existing;
        let promptBuild = initialPromptCheck;

        if (!entry || !initialPromptCheck.canContinueSession) {
          entry = await runtime.pool.createSession(adapter, {
            piSessionId,
            cwd,
            modelId: model.id,
            systemPrompt: initialPromptCheck.systemPrompt,
            signal,
          });
          // Re-build prompt knowing the newly negotiated agent capabilities & native systemPrompt status.
          promptBuild = buildAcpPrompt(context, {
            supportsImages: entry.client.agentCapabilities?.promptCapabilities?.image !== false,
            includeInlineSystemPrompt:
              adapter.forwardSystemPrompt !== false && !entry.systemPromptInjectedNatively,
            previousState: undefined,
          });
        }

        lastStderr = entry.client.lastStderr;

        await runtime.pool.configureTurn(adapter, entry, {
          modelId: model.id,
          reasoning: options?.reasoning,
          signal,
        });

        const promptMeta = adapter.buildPromptMeta?.({
          cwd,
          modelId: model.id,
          reasoning: options?.reasoning,
          agentCapabilities: entry.client.agentCapabilities,
        });

        let payload: {
          sessionId: string;
          prompt: AcpContentBlock[];
          meta?: Record<string, unknown>;
        } = {
          sessionId: entry.session.sessionId,
          prompt: promptBuild.blocks,
          ...(promptMeta ? { meta: promptMeta } : {}),
        };

        if (options?.onPayload) {
          const replacement = await options.onPayload(payload, model);
          if (replacement && typeof replacement === "object" && "prompt" in replacement) {
            payload = replacement as typeof payload;
          }
        }

        if (options?.onResponse) {
          await options.onResponse(
            {
              status: 200,
              headers: { "x-acp-session-id": entry.session.sessionId },
            },
            model,
          );
        }

        ensureStarted();

        const updates: AcpSessionUpdatePayload[] = [];
        const result = await entry.client.prompt(
          payload,
          (update) => {
            updates.push(update);
            void options?.onProviderStreamEvent?.(update, model);

            const updateType = getUpdateType(update);
            if (updateType === "agent_thought_chunk") {
              appendDelta("thinking", extractTextFromUpdate(update));
              return;
            }
            if (updateType === "agent_message_chunk") {
              appendDelta("text", extractTextFromUpdate(update));
              return;
            }
            if (updateType === "config_option_update" && Array.isArray(update.configOptions)) {
              entry.session.configOptions = update.configOptions;
              return;
            }
            if ((updateType === "tool_call" || updateType === "tool_call_update") && ui && runtime.showToolActivity()) {
              const title = update.title?.trim() || update.toolCallId || "tool";
              const status = update.status ? ` (${update.status})` : "";
              ui.setWorkingMessage(`${adapter.name}: ${title}${status}`);
              workingMessageTouched = true;
            }
          },
          signal,
        );

        lastStderr = entry.client.lastStderr;
        closeActiveBlock();

        const rawUsage = adapter.extractUsage?.(result, updates) ?? extractGenericUsage(result, updates);
        partial.usage = normalizeAcpUsage(rawUsage);
        partial.rawStopReason = result.stopReason;

        if (result.stopReason === "cancelled" || signal?.aborted) {
          partial.stopReason = "aborted";
          partial.errorMessage = "Request was aborted";
          stream.push({ type: "error", reason: "aborted", error: partial });
          stream.end();
          return;
        }

        if (result.stopReason === "refusal" && partial.content.length === 0) {
          appendDelta("text", "The ACP agent declined to fulfill this request.");
          closeActiveBlock();
        }

        const reason = mapStopReason(result.stopReason);
        partial.stopReason = reason;
        partial.endTurn = result.stopReason === "end_turn";

        // Update continuation tracking only on successful completion so failed/aborted turns reset cleanly.
        entry.continuation = appendAssistantFingerprint(promptBuild.nextState, partial);
        entry.lastUsedAt = Date.now();

        stream.push({ type: "done", reason, message: partial });
        stream.end();
      } catch (error) {
        closeActiveBlock();
        const isAbort =
          signal?.aborted ||
          (error instanceof Error && (error.name === "AbortError" || error.message.includes("aborted")));

        if (isAbort) {
          partial.stopReason = "aborted";
          partial.errorMessage = "Request was aborted";
          stream.push({ type: "error", reason: "aborted", error: partial });
        } else {
          partial.stopReason = "error";
          partial.errorMessage = formatErrorMessage(adapter, error, lastStderr);
          stream.push({ type: "error", reason: "error", error: partial });
        }
        stream.end();
      } finally {
        if (workingMessageTouched && ui) {
          ui.setWorkingMessage();
        }
      }
    };

    void run();
    return stream;
  };
}
