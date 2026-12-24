import {
  getModelType,
  type AnyModel,
  type Api,
  type Model,
  type RefreshModelsContext,
} from "@earendil-works/pi-ai";
import type { ProviderModelConfig } from "@earendil-works/pi-coding-agent";
import { resolveExecutable } from "./adapters/registry.ts";
import { flattenConfigSelectOptions } from "./protocol/acp-types.ts";
import { AcpClient, isAuthRequiredError, type AcpSessionSnapshot } from "./protocol/client.ts";
import {
  DEFAULT_MODEL_ID,
  type AcpAdapterDefinition,
  type AcpDiscoveredModelInput,
  type AcpModelDescriptor,
} from "./types.ts";

const FALLBACK_MODEL_DEFAULTS: Omit<AcpModelDescriptor, "id" | "name"> = {
  reasoning: true,
  input: ["text", "image"],
  contextWindow: 200_000,
  maxTokens: 32_768,
};

export function acpApiName(adapterId: string): Api {
  return `acp-${adapterId}` as Api;
}

export function acpBaseUrl(adapterId: string): string {
  return `acp://${adapterId}`;
}

export function toProviderModelConfig(
  adapter: AcpAdapterDefinition,
  descriptor: AcpModelDescriptor,
): ProviderModelConfig {
  return {
    id: descriptor.id,
    name: descriptor.name,
    api: acpApiName(adapter.id),
    baseUrl: acpBaseUrl(adapter.id),
    reasoning: descriptor.reasoning,
    input: [...descriptor.input],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: descriptor.contextWindow,
    maxTokens: descriptor.maxTokens,
  };
}

export function toPersistedModel(
  adapter: AcpAdapterDefinition,
  descriptor: AcpModelDescriptor,
): Model<Api> {
  return {
    id: descriptor.id,
    name: descriptor.name,
    api: acpApiName(adapter.id),
    provider: adapter.id,
    baseUrl: acpBaseUrl(adapter.id),
    reasoning: descriptor.reasoning,
    input: [...descriptor.input],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: descriptor.contextWindow,
    maxTokens: descriptor.maxTokens,
  };
}

/**
 * Extract model descriptors from an ACP `session/new` snapshot, supporting both
 * modern `configOptions` (`category === "model"`) and legacy `models.availableModels`.
 */
export function extractModelsFromSession(
  adapter: AcpAdapterDefinition,
  session: AcpSessionSnapshot,
): AcpModelDescriptor[] {
  const defaults = adapter.discoveredModelDefaults ?? FALLBACK_MODEL_DEFAULTS;
  const discovered: AcpDiscoveredModelInput[] = [];

  const modelOption = session.configOptions.find(
    (opt) => opt.category?.toLowerCase() === "model" || opt.id.toLowerCase() === "model",
  );
  if (modelOption) {
    for (const option of flattenConfigSelectOptions(modelOption.options)) {
      discovered.push({
        id: option.value,
        name: option.name || option.value,
        description: option.description,
        meta: option._meta,
      });
    }
  }

  if (discovered.length === 0 && session.models?.availableModels?.length) {
    for (const item of session.models.availableModels) {
      if (item && typeof item.modelId === "string" && item.modelId.trim()) {
        discovered.push({
          id: item.modelId.trim(),
          name: item.name?.trim() || item.modelId.trim(),
          description: item.description,
          meta: item._meta,
        });
      }
    }
  }

  const byId = new Map<string, AcpModelDescriptor>();
  // Keep static default entry ("default") first so users can always pick the CLI default.
  for (const fallback of adapter.defaultModels) {
    if (fallback.id === DEFAULT_MODEL_ID || discovered.length === 0) {
      byId.set(fallback.id, fallback);
    }
  }

  for (const raw of discovered) {
    const id = raw.id.trim();
    if (!id || byId.has(id)) continue;
    const normalized = adapter.normalizeDiscoveredModel
      ? adapter.normalizeDiscoveredModel(raw, defaults)
      : {
          id,
          name: raw.name || id,
          reasoning: defaults.reasoning,
          input: defaults.input,
          contextWindow: defaults.contextWindow,
          maxTokens: defaults.maxTokens,
        };
    byId.set(id, normalized);
  }

  return [...byId.values()];
}

function restorePersistedModel(
  adapter: AcpAdapterDefinition,
  model: AnyModel,
): ProviderModelConfig | undefined {
  if (getModelType(model) !== "chat") return undefined;
  const chat = model as Model<Api>;
  if (!chat.id) return undefined;
  return {
    id: chat.id,
    name: chat.name || chat.id,
    api: acpApiName(adapter.id),
    baseUrl: acpBaseUrl(adapter.id),
    reasoning: chat.reasoning === true,
    input: Array.isArray(chat.input) && chat.input.includes("image") ? ["text", "image"] : ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: chat.contextWindow > 0 ? chat.contextWindow : 200_000,
    maxTokens: chat.maxTokens > 0 ? chat.maxTokens : 32_768,
  };
}

/**
 * Probe an ACP server over stdio (`initialize` -> `session/new` -> close) to discover
 * the live model list exposed by the user's subscription.
 */
export async function probeAdapterModels(
  adapter: AcpAdapterDefinition,
  cwd: string,
  signal?: AbortSignal,
): Promise<{
  models: AcpModelDescriptor[];
  agentInfo?: { name: string; version: string };
  protocolVersion?: number;
}> {
  const client = new AcpClient({
    command: adapter.command,
    args: adapter.args,
    cwd,
    env: adapter.env,
    clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    initTimeoutMs: 15_000,
    sessionTimeoutMs: 25_000,
  });

  try {
    const init = await client.connect(signal);
    let session: AcpSessionSnapshot;
    try {
      session = await client.newSession({ cwd, mcpServers: [] }, signal);
    } catch (err) {
      if (isAuthRequiredError(err)) {
        const advertised = new Set(client.authMethods.map((m) => m.id));
        const preferred = (adapter.preferredAuthMethods ?? []).find((id) => advertised.has(id));
        if (preferred) {
          await client.authenticate(preferred, signal);
          session = await client.newSession({ cwd, mcpServers: [] }, signal);
        } else {
          throw err;
        }
      } else {
        throw err;
      }
    }

    const models = extractModelsFromSession(adapter, session);
    await client.closeSession(session.sessionId);
    return {
      models,
      agentInfo: init.agentInfo ? { name: init.agentInfo.name, version: init.agentInfo.version } : undefined,
      protocolVersion: init.protocolVersion,
    };
  } finally {
    await client.close();
  }
}

/**
 * Build the Pi `refreshModels` hook for an ACP adapter.
 *
 * - Offline phase (`allowNetwork: false`): restores persisted models or falls back to `defaultModels`.
 * - Online phase (`allowNetwork: true`): probes the ACP server only when the CLI binary is present
 *   and either `force === true` or no persisted catalog exists yet, persisting discoveries for fast offline startups.
 */
export function createRefreshModelsHook(
  adapter: AcpAdapterDefinition,
  getCwd: () => string,
  options: { probeFn?: typeof probeAdapterModels } = {},
): (context: RefreshModelsContext) => Promise<ProviderModelConfig[]> {
  const probe = options.probeFn ?? probeAdapterModels;

  return async (context) => {
    const restored = (context.stored?.models ?? [])
      .map((item) => restorePersistedModel(adapter, item))
      .filter((item): item is ProviderModelConfig => item !== undefined);

    const fallback = adapter.defaultModels.map((desc) => toProviderModelConfig(adapter, desc));
    const baseline = restored.length > 0 ? restored : fallback;

    if (!context.allowNetwork) {
      return baseline;
    }

    if (!resolveExecutable(adapter.command)) {
      if (context.force) {
        throw new Error(`ACP command "${adapter.command}" not found on PATH. ${adapter.installHint}`);
      }
      return baseline;
    }

    if (!context.force && restored.length > 0) {
      return restored;
    }

    try {
      const result = await probe(adapter, getCwd(), context.signal);
      context.signal.throwIfAborted();
      const persisted = result.models.map((desc) => toPersistedModel(adapter, desc));
      await context.publish({
        persist: {
          models: persisted,
          checkedAt: Date.now(),
        },
      });
      return result.models.map((desc) => toProviderModelConfig(adapter, desc));
    } catch (err) {
      if (context.force) {
        throw err;
      }
      // During non-forced background refreshes (e.g. startup before login), keep fallback silently.
      return baseline;
    }
  };
}
