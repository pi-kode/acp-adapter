import { createHash } from "node:crypto";
import {
  getCurrentSystemPrompt,
  type AssistantMessage,
  type ImageContent,
  type Message,
  type TextContent,
  type ToolResultMessage,
  type TranscriptContext,
  type UserMessage,
} from "@earendil-works/pi-ai";
import type { AcpContentBlock } from "../protocol/acp-types.ts";

export interface TranscriptContinuationState {
  /** Ordered fingerprints of non-system messages already delivered to the ACP session. */
  sentFingerprints: string[];
  /** Last system prompt delivered (either via session/new _meta or inline prompt). */
  lastSystemPrompt: string;
}

export interface BuiltAcpPrompt {
  /** Whether the existing ACP session can be reused (true) or must be reset (false). */
  canContinueSession: boolean;
  /** Content blocks to send in `session/prompt`. */
  blocks: AcpContentBlock[];
  /** Updated continuation state to store once the prompt succeeds. */
  nextState: TranscriptContinuationState;
  /** Current rendered system prompt (for `session/new` _meta hooks). */
  systemPrompt: string;
}

export interface BuildAcpPromptOptions {
  /** Whether the ACP agent supports `image` content blocks in `session/prompt`. */
  supportsImages: boolean;
  /** Whether to include Pi's system prompt inline when native session/new injection is not used. */
  includeInlineSystemPrompt: boolean;
  /** Existing continuation state for the active ACP session, if any. */
  previousState?: TranscriptContinuationState;
}

function hashText(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 16);
}

function extractUserText(message: UserMessage): string {
  if (typeof message.content === "string") return message.content;
  const parts: string[] = [];
  for (const block of message.content) {
    if (block.type === "text") {
      parts.push(block.text);
    } else if (block.type === "image") {
      parts.push(`[image:${block.mimeType}]`);
    }
  }
  return parts.join("\n");
}

function extractAssistantText(message: AssistantMessage): string {
  const parts: string[] = [];
  for (const block of message.content) {
    if (block.type === "text" && block.text) {
      parts.push(block.text);
    } else if (block.type === "toolCall") {
      parts.push(`[tool_call ${block.name}: ${JSON.stringify(block.arguments)}]`);
    }
  }
  return parts.join("\n");
}

function extractToolResultText(message: ToolResultMessage): string {
  const parts: string[] = [];
  for (const block of message.content) {
    if (block.type === "text" && block.text) {
      parts.push(block.text);
    } else if (block.type === "image") {
      parts.push(`[image:${block.mimeType}]`);
    }
  }
  const status = message.isError ? "error" : "ok";
  return `[tool_result ${message.toolName} (${status})]\n${parts.join("\n")}`;
}

export function fingerprintMessage(message: Message): string {
  if (message.role === "user") {
    if (typeof message.content === "string") {
      return `u:${hashText(message.content)}`;
    }
    const serialized = message.content
      .map((block) =>
        block.type === "text"
          ? `t:${block.text}`
          : `i:${block.mimeType}:${hashText(block.data)}`,
      )
      .join("|");
    return `u:${hashText(serialized)}`;
  }
  if (message.role === "assistant") {
    return `a:${hashText(extractAssistantText(message))}`;
  }
  if (message.role === "toolResult") {
    return `r:${message.toolCallId}:${hashText(extractToolResultText(message))}`;
  }
  return `s:${message.timestamp}`;
}

function userMessageToBlocks(message: UserMessage, supportsImages: boolean): AcpContentBlock[] {
  if (typeof message.content === "string") {
    return message.content ? [{ type: "text", text: message.content }] : [];
  }

  const blocks: AcpContentBlock[] = [];
  for (const item of message.content as readonly (TextContent | ImageContent)[]) {
    if (item.type === "text") {
      if (item.text) blocks.push({ type: "text", text: item.text });
    } else if (item.type === "image") {
      if (supportsImages) {
        blocks.push({
          type: "image",
          data: item.data,
          mimeType: item.mimeType,
        });
      } else {
        blocks.push({
          type: "text",
          text: `[Attached image (${item.mimeType}) omitted because this ACP agent does not advertise image prompt support.]`,
        });
      }
    }
  }
  return blocks;
}

function formatHistoricalMessage(message: Exclude<Message, { role: "system" }>): string {
  if (message.role === "user") {
    return `User:\n${extractUserText(message)}`;
  }
  if (message.role === "assistant") {
    return `Assistant:\n${extractAssistantText(message)}`;
  }
  return extractToolResultText(message);
}

/**
 * Convert a Pi `TranscriptContext` into ACP `session/prompt` content blocks.
 *
 * - If `previousState` is a strict prefix of the current non-system transcript,
 *   we keep the stateful ACP session alive and send ONLY the new delta messages.
 * - If the transcript diverged (branch, rewind, compaction, or first turn),
 *   we request a fresh ACP session and replay prior conversation history compactly.
 */
export function buildAcpPrompt(
  context: TranscriptContext,
  options: BuildAcpPromptOptions,
): BuiltAcpPrompt {
  const systemPrompt = getCurrentSystemPrompt(context.messages).trim();
  const nonSystem = context.messages.filter(
    (msg): msg is Exclude<Message, { role: "system" }> => msg.role !== "system",
  );
  const fingerprints = nonSystem.map(fingerprintMessage);

  const prev = options.previousState;
  const canContinue =
    prev !== undefined &&
    prev.sentFingerprints.length > 0 &&
    prev.sentFingerprints.length < fingerprints.length &&
    prev.sentFingerprints.every((fp, idx) => fingerprints[idx] === fp);

  const blocks: AcpContentBlock[] = [];

  if (canContinue && prev) {
    if (
      options.includeInlineSystemPrompt &&
      systemPrompt &&
      systemPrompt !== prev.lastSystemPrompt
    ) {
      blocks.push({
        type: "text",
        text: `[Updated Pi session instructions]\n${systemPrompt}`,
      });
    }

    const delta = nonSystem.slice(prev.sentFingerprints.length);
    for (const msg of delta) {
      if (msg.role === "user") {
        blocks.push(...userMessageToBlocks(msg, options.supportsImages));
      } else {
        const formatted = formatHistoricalMessage(msg).trim();
        if (formatted) blocks.push({ type: "text", text: formatted });
      }
    }
  } else {
    if (options.includeInlineSystemPrompt && systemPrompt) {
      blocks.push({
        type: "text",
        text: `<pi_system_instructions>\n${systemPrompt}\n</pi_system_instructions>`,
      });
    }

    // Separate prior context from the final user message (if present) so images
    // on the latest user turn are sent as native ACP image blocks.
    const last = nonSystem.at(-1);
    const history = last?.role === "user" ? nonSystem.slice(0, -1) : nonSystem;

    if (history.length > 0) {
      const historyLines = history.map(formatHistoricalMessage).filter((text) => text.trim().length > 0);
      if (historyLines.length > 0) {
        blocks.push({
          type: "text",
          text: `<conversation_history>\n${historyLines.join("\n\n---\n\n")}\n</conversation_history>`,
        });
      }
    }

    if (last?.role === "user") {
      blocks.push(...userMessageToBlocks(last, options.supportsImages));
    }
  }

  if (blocks.length === 0) {
    blocks.push({ type: "text", text: "Continue." });
  }

  return {
    canContinueSession: canContinue,
    blocks,
    nextState: {
      sentFingerprints: fingerprints,
      lastSystemPrompt: systemPrompt,
    },
    systemPrompt,
  };
}

/**
 * Record the assistant's reply fingerprint into continuation state so the next
 * user turn matches the exact Pi transcript prefix.
 */
export function appendAssistantFingerprint(
  state: TranscriptContinuationState,
  assistantMessage: AssistantMessage,
): TranscriptContinuationState {
  return {
    sentFingerprints: [...state.sentFingerprints, fingerprintMessage(assistantMessage)],
    lastSystemPrompt: state.lastSystemPrompt,
  };
}
