import type { ThinkingLevel } from "@earendil-works/pi-ai";
import {
  flattenConfigSelectOptions,
  type AcpSessionConfigOption,
} from "../protocol/acp-types.ts";
import { isAuthRequiredError, type AcpClient, type AcpSessionSnapshot } from "../protocol/client.ts";
import {
  DEFAULT_MODEL_ID,
  type AcpAdapterDefinition,
  type AcpDiscoveredModelInput,
  type AcpModelDescriptor,
} from "../types.ts";

export const QWEN_PROVIDER_ID = "qwen-acp";

const QWEN_DISCOVERED_DEFAULTS: Omit<AcpModelDescriptor, "id" | "name"> = {
  reasoning: true,
  input: ["text", "image"],
  contextWindow: 262_144,
  maxTokens: 65_536,
};

const QWEN_DEFAULT_MODELS: readonly AcpModelDescriptor[] = [
  {
    id: DEFAULT_MODEL_ID,
    name: "Qwen Code Default (Subscription)",
    reasoning: true,
    input: ["text", "image"],
    contextWindow: 262_144,
    maxTokens: 65_536,
  },
];

const QWEN_THINKING_PREFERENCES: Record<ThinkingLevel, readonly string[]> = {
  minimal: ["minimal", "low", "off"],
  low: ["low", "minimal", "medium"],
  medium: ["medium", "default", "high", "low"],
  high: ["high", "medium", "max"],
  xhigh: ["xhigh", "max", "high"],
  max: ["max", "xhigh", "high"],
};

function findModelOption(configOptions: readonly AcpSessionConfigOption[]): AcpSessionConfigOption | undefined {
  return configOptions.find(
    (opt) => opt.category?.toLowerCase() === "model" || opt.id.toLowerCase() === "model",
  );
}

function findThinkingOption(configOptions: readonly AcpSessionConfigOption[]): AcpSessionConfigOption | undefined {
  return configOptions.find((opt) => {
    const category = opt.category?.toLowerCase();
    const id = opt.id.toLowerCase();
    return (
      category === "thought_level" ||
      category === "reasoning" ||
      id === "thought_level" ||
      id === "thinking" ||
      id === "reasoning" ||
      id === "effort"
    );
  });
}

/**
 * Qwen Code (`qwen --acp`) ACP adapter.
 *
 * Uses the user's local Qwen Code CLI subscription / OAuth session via ACP
 * without reading or replaying Qwen OAuth tokens directly inside Pi.
 */
export function createQwenAdapter(overrides: Partial<AcpAdapterDefinition> = {}): AcpAdapterDefinition {
  return {
    id: QWEN_PROVIDER_ID,
    name: "Qwen Code (ACP)",
    description: "Qwen Code subscription via `qwen --acp` (Agent Client Protocol)",
    command: "qwen",
    args: ["--acp"],
    installHint:
      "Install Qwen Code CLI (`npm install -g @qwen-code/qwen-code`) or configure `command: \"npx\", args: [\"-y\", \"@qwen-code/qwen-code\", \"--acp\"]` in ~/.pi/agent/acp-adapters.json.",
    loginHint: "Run `qwen` in your terminal and complete Qwen OAuth / subscription login.",
    preferredAuthMethods: ["qwen-oauth"],
    clientCapabilities: {
      fs: { readTextFile: false, writeTextFile: false },
      terminal: false,
    },
    defaultPermissionPolicy: "ask",
    forwardSystemPrompt: true,
    defaultModels: QWEN_DEFAULT_MODELS,
    discoveredModelDefaults: QWEN_DISCOVERED_DEFAULTS,

    async selectModel(
      client: AcpClient,
      session: AcpSessionSnapshot,
      modelId: string,
      signal?: AbortSignal,
    ): Promise<boolean> {
      if (!modelId || modelId === DEFAULT_MODEL_ID) return false;

      // Keep model switches session-scoped when Qwen ACP supports non-persisting metadata.
      const sessionScopedMeta = { persistDefault: false };
      const modelOption = findModelOption(session.configOptions);

      if (modelOption) {
        if (modelOption.currentValue === modelId) return false;
        const updated = await client.setConfigOption(
          session.sessionId,
          modelOption.id,
          modelId,
          sessionScopedMeta,
          signal,
        );
        if (updated) {
          session.configOptions = updated;
        } else {
          modelOption.currentValue = modelId;
        }
        return true;
      }

      if (session.models?.currentModelId === modelId) return false;
      await client.setModel(session.sessionId, modelId, sessionScopedMeta, signal);
      if (session.models) {
        session.models.currentModelId = modelId;
      }
      return true;
    },

    async selectThinkingLevel(
      client: AcpClient,
      session: AcpSessionSnapshot,
      level: ThinkingLevel,
      signal?: AbortSignal,
    ): Promise<boolean> {
      const option = findThinkingOption(session.configOptions);
      if (!option) return false;

      const choices = flattenConfigSelectOptions(option.options);
      const preferences = QWEN_THINKING_PREFERENCES[level] ?? [];
      let matched: string | undefined;
      for (const candidate of preferences) {
        const hit = choices.find(
          (item) => item.value.toLowerCase() === candidate || item.name.toLowerCase() === candidate,
        );
        if (hit) {
          matched = hit.value;
          break;
        }
      }
      if (!matched || matched === option.currentValue) return false;

      const updated = await client.setConfigOption(session.sessionId, option.id, matched, undefined, signal);
      if (updated) {
        session.configOptions = updated;
      } else {
        option.currentValue = matched;
      }
      return true;
    },

    normalizeDiscoveredModel(
      raw: AcpDiscoveredModelInput,
      defaults: Omit<AcpModelDescriptor, "id" | "name">,
    ): AcpModelDescriptor {
      const lower = `${raw.id} ${raw.name}`.toLowerCase();
      const supportsImage = lower.includes("vl") || lower.includes("vision") || lower.includes("omni") || defaults.input.includes("image");
      return {
        id: raw.id,
        name: raw.name || raw.id,
        reasoning: defaults.reasoning,
        input: supportsImage ? ["text", "image"] : ["text"],
        contextWindow: defaults.contextWindow,
        maxTokens: defaults.maxTokens,
      };
    },

    formatError(error: Error): string | undefined {
      if (isAuthRequiredError(error)) {
        return "Qwen Code ACP requires authentication. Run `qwen` in your terminal to sign in with your Qwen subscription.";
      }
      if (error.message.includes("not found on PATH")) {
        return "Qwen Code CLI (`qwen`) was not found on PATH. Install with `npm install -g @qwen-code/qwen-code` or set `adapters.qwen-acp.command` in ~/.pi/agent/acp-adapters.json.";
      }
      return undefined;
    },

    ...overrides,
  };
}
