import assert from "node:assert/strict";
import { test } from "node:test";
import { normalizeContext, type AssistantMessage } from "@earendil-works/pi-ai";
import { appendAssistantFingerprint, buildAcpPrompt } from "../src/bridge/transcript.ts";

function assistantReply(text: string): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    api: "acp-antigravity-acp",
    provider: "antigravity-acp",
    model: "default",
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: Date.now(),
  };
}

test("buildAcpPrompt sends delta-only on continuation and replays history on branch/rewind", () => {
  const turn1Ctx = normalizeContext({
    systemPrompt: "Be concise.",
    messages: [{ role: "user", content: "First question", timestamp: 1 }],
  });

  const first = buildAcpPrompt(turn1Ctx, {
    supportsImages: true,
    includeInlineSystemPrompt: true,
  });
  assert.equal(first.canContinueSession, false);
  assert.equal(first.blocks.length, 2);
  assert.ok((first.blocks[0] as { text: string }).text.includes("Be concise."));
  assert.equal((first.blocks[1] as { text: string }).text, "First question");

  const afterTurn1 = appendAssistantFingerprint(first.nextState, assistantReply("First answer"));

  // Turn 2 continues the exact same prefix -> delta-only!
  const turn2Ctx = normalizeContext({
    systemPrompt: "Be concise.",
    messages: [
      { role: "user", content: "First question", timestamp: 1 },
      assistantReply("First answer"),
      { role: "user", content: "Follow-up question", timestamp: 2 },
    ],
  });
  const second = buildAcpPrompt(turn2Ctx, {
    supportsImages: true,
    includeInlineSystemPrompt: true,
    previousState: afterTurn1,
  });
  assert.equal(second.canContinueSession, true);
  assert.deepEqual(second.blocks, [{ type: "text", text: "Follow-up question" }]);

  // Branched conversation (edited first user message) -> cannot continue, replays history!
  const branchedCtx = normalizeContext({
    systemPrompt: "Be concise.",
    messages: [
      { role: "user", content: "Different first question", timestamp: 1 },
      assistantReply("Other answer"),
      { role: "user", content: "New follow-up", timestamp: 3 },
    ],
  });
  const branched = buildAcpPrompt(branchedCtx, {
    supportsImages: true,
    includeInlineSystemPrompt: false,
    previousState: afterTurn1,
  });
  assert.equal(branched.canContinueSession, false);
  assert.equal(branched.blocks.length, 2);
  assert.ok((branched.blocks[0] as { text: string }).text.includes("<conversation_history>"));
  assert.ok((branched.blocks[0] as { text: string }).text.includes("Different first question"));
  assert.equal((branched.blocks[1] as { text: string }).text, "New follow-up");
});

test("buildAcpPrompt preserves image blocks when supported and annotates omission otherwise", () => {
  const ctx = normalizeContext({
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: "Describe this" },
          { type: "image", data: "Zm9v", mimeType: "image/png" },
        ],
        timestamp: 1,
      },
    ],
  });

  const withImages = buildAcpPrompt(ctx, { supportsImages: true, includeInlineSystemPrompt: false });
  assert.equal(withImages.blocks.length, 2);
  assert.deepEqual(withImages.blocks[1], { type: "image", data: "Zm9v", mimeType: "image/png" });

  const withoutImages = buildAcpPrompt(ctx, { supportsImages: false, includeInlineSystemPrompt: false });
  assert.equal(withoutImages.blocks.length, 2);
  assert.equal(withoutImages.blocks[1].type, "text");
  assert.ok((withoutImages.blocks[1] as { text: string }).text.includes("image/png"));
});
