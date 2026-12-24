import type { ThinkingLevel } from "@earendil-works/pi-ai";
import {
  flattenConfigSelectOptions,
  type AcpPromptResult,
  type AcpSessionConfigOption,
  type AcpSessionUpdatePayload,
  type AcpUsagePayload,
} from "../protocol/acp-types.ts";
import type { AcpClient, AcpSessionSnapshot } from "../protocol/client.ts";
import { isAuthRequiredError } from "../protocol/client.ts";
import {
  DEFAULT_MODEL_ID,
  type AcpAdapterDefinition,
  type AcpDiscoveredModelInput,
  type AcpModelDescriptor,
} from "../types.ts";

export const ANTIGRAVITY_PROVIDER_ID = "antigravity-acp";

const ANTIGRAVITY_DISCOVERED_DEFAULTS: Omit<AcpModelDescriptor, "id" | "name"> = {
  reasoning: true,
  input: ["text", "image"],
  contextWindow: 1_000_000,
  maxTokens: 65_536,
};

const ANTIGRAVITY_DEFAULT_MODELS: readonly AcpModelDescriptor[] = [
  {
    id: DEFAULT_MODEL_ID,
    name: "Antigravity Default (Subscription)",
    reasoning: true,
    input: ["text", "image"],
    contextWindow: 1_000_000,
    maxTokens: 65_536,
  },
];

const EFFORT_PREFERENCES: Record<ThinkingLevel, readonly string[]> = {
  minimal: ["minimal", "low", "none"],
  low: ["low", "minimal", "medium"],
  medium: ["medium", "high", "low"],
  high: ["high", "medium", "xhigh"],
  xhigh: ["xhigh", "extra", "max", "high"],
  max: ["max", "xhigh", "extra", "high"],
};

function findEffortOption(configOptions: readonly AcpSessionConfigOption[]): AcpSessionConfigOption | undefined {
  return configOptions.find((opt) => {
    const category = opt.category?.toLowerCase();
    const id = opt.id.toLowerCase();
    return (
      category === "thought_level" ||
      category === "effort" ||
      id === "effort" ||
      id === "thought_level" ||
      id === "thinking_level" ||
      id === "reasoning"
    );
  });
}

function asUsageRecord(value: unknown): AcpUsagePayload | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  return value as AcpUsagePayload;
}

/**
 * Antigravity CLI (`agy acp`) ACP adapter.
 *
 * Uses the user's local Antigravity subscription managed by `agy` without
 * extracting or replaying OAuth tokens directly.
 */
export function createAntigravityAdapter(overrides: Partial<AcpAdapterDefinition> = {}): AcpAdapterDefinition {
  return {
    id: ANTIGRAVITY_PROVIDER_ID,
    name: "Antigravity (ACP)",
    description: "Google Antigravity subscription via `agy acp` (Agent Client Protocol)",
    command: "agy",
    args: ["acp"],
    installHint: "Install Google Antigravity CLI (`agy`) and ensure `agy` is on your PATH.",
    loginHint: "Authenticate Antigravity by running `agy acp --login` or starting `agy` in your terminal.",
    preferredAuthMethods: ["oauth-personal"],
    clientCapabilities: {
      fs: { readTextFile: false, writeTextFile: false },
      terminal: false,
    },
    defaultPermissionPolicy: "ask",
    forwardSystemPrompt: true,
    defaultModels: ANTIGRAVITY_DEFAULT_MODELS,
    discoveredModelDefaults: ANTIGRAVITY_DISCOVERED_DEFAULTS,

    buildSessionNewMeta({ systemPrompt, agentCapabilities }) {
      const trimmed = systemPrompt.trim();
      if (!trimmed) return undefined;
      const meta = agentCapabilities?._meta;
      const agyMeta =
        typeof meta === "object" && meta !== null && typeof meta.antigravity === "object" && meta.antigravity !== null
          ? (meta.antigravity as Record<string, unknown>)
          : undefined;
      const sysPromptCap =
        agyMeta && typeof agyMeta.systemPrompt === "object" && agyMeta.systemPrompt !== null
          ? (agyMeta.systemPrompt as Record<string, unknown>)
          : undefined;
      if (sysPromptCap?.append === true) {
        return {
          antigravity: {
            systemPrompt: {
              append: trimmed,
            },
          },
        };
      }
      return undefined;
    },

    async selectThinkingLevel(
      client: AcpClient,
      session: AcpSessionSnapshot,
      level: ThinkingLevel,
      signal?: AbortSignal,
    ): Promise<boolean> {
      const option = findEffortOption(session.configOptions);
      if (!option) return false;

      const choices = flattenConfigSelectOptions(option.options);
      const preferences = EFFORT_PREFERENCES[level] ?? [];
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
      const nonReasoning = lower.includes("(none)") || lower.includes("no-thinking");
      return {
        id: raw.id,
        name: raw.name || raw.id,
        reasoning: nonReasoning ? false : defaults.reasoning,
        input: defaults.input,
        contextWindow: defaults.contextWindow,
        maxTokens: defaults.maxTokens,
      };
    },

    extractUsage(result: AcpPromptResult, updates: readonly AcpSessionUpdatePayload[]): AcpUsagePayload | undefined {
      if (result.usage) return result.usage;
      const resultMeta = result._meta;
      if (resultMeta && typeof resultMeta === "object") {
        const agyMeta = resultMeta.antigravity;
        if (typeof agyMeta === "object" && agyMeta !== null && "turnUsage" in agyMeta) {
          const usage = asUsageRecord((agyMeta as Record<string, unknown>).turnUsage);
          if (usage) return usage;
        }
        if ("turnUsage" in resultMeta) {
          const usage = asUsageRecord(resultMeta.turnUsage);
          if (usage) return usage;
        }
        if ("usage" in resultMeta) {
          const usage = asUsageRecord(resultMeta.usage);
          if (usage) return usage;
        }
      }
      for (let i = updates.length - 1; i >= 0; i--) {
        const update = updates[i];
        if (update.usage) return update.usage;
        const meta = update._meta;
        if (meta && typeof meta === "object") {
          const agyMeta = meta.antigravity;
          if (typeof agyMeta === "object" && agyMeta !== null && "turnUsage" in agyMeta) {
            const usage = asUsageRecord((agyMeta as Record<string, unknown>).turnUsage);
            if (usage) return usage;
          }
        }
      }
      return undefined;
    },

    formatError(error: Error): string | undefined {
      if (isAuthRequiredError(error)) {
        return "Antigravity ACP requires authentication. Run `agy acp --login` or `agy` in your terminal to sign in.";
      }
      if (error.message.includes("not found on PATH")) {
        return "Antigravity CLI (`agy`) was not found on PATH. Install Antigravity CLI or configure `adapters.antigravity-acp.command` in ~/.pi/agent/acp-adapters.json.";
      }
      return undefined;
    },

    ...overrides,
  };
}
