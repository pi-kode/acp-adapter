import {
  DEFAULT_MODEL_ID,
  isValidProviderId,
  type AcpAdapterConfigEntry,
  type AcpAdapterDefinition,
  type AcpModelDescriptor,
} from "../types.ts";

const GENERIC_MODEL_DEFAULTS: Omit<AcpModelDescriptor, "id" | "name"> = {
  reasoning: true,
  input: ["text", "image"],
  contextWindow: 200_000,
  maxTokens: 32_768,
};

function normalizeConfiguredModels(
  adapterName: string,
  entries: readonly Partial<AcpModelDescriptor>[] | undefined,
  fallbackModels?: readonly AcpModelDescriptor[],
): AcpModelDescriptor[] {
  if (!entries || entries.length === 0) {
    if (fallbackModels && fallbackModels.length > 0) {
      return [...fallbackModels];
    }
    return [
      {
        id: DEFAULT_MODEL_ID,
        name: `${adapterName} Default`,
        ...GENERIC_MODEL_DEFAULTS,
      },
    ];
  }

  return entries.map((item) => {
    const id = item.id?.trim() || DEFAULT_MODEL_ID;
    return {
      id,
      name: item.name?.trim() || (id === DEFAULT_MODEL_ID ? `${adapterName} Default` : id),
      reasoning: item.reasoning ?? GENERIC_MODEL_DEFAULTS.reasoning,
      input: item.input ?? GENERIC_MODEL_DEFAULTS.input,
      contextWindow: item.contextWindow ?? GENERIC_MODEL_DEFAULTS.contextWindow,
      maxTokens: item.maxTokens ?? GENERIC_MODEL_DEFAULTS.maxTokens,
    };
  });
}

/**
 * Create a brand-new ACP adapter from a JSONC config entry in `acp-adapters.json`.
 */
export function createCustomAcpAdapter(id: string, entry: AcpAdapterConfigEntry): AcpAdapterDefinition {
  if (!isValidProviderId(id)) {
    throw new Error(`Invalid custom ACP adapter ID "${id}".`);
  }
  if (!entry.command) {
    throw new Error(`Custom ACP adapter "${id}" must specify a "command" in acp-adapters.json.`);
  }
  const name = entry.name ?? `${id} (ACP)`;
  return {
    id,
    name,
    description: entry.description ?? `Custom ACP agent (${entry.command})`,
    command: entry.command,
    args: entry.args ?? [],
    env: entry.env,
    installHint: entry.installHint ?? `Ensure "${entry.command}" is installed and available on your PATH.`,
    loginHint: entry.loginHint ?? `Authenticate "${entry.command}" in your terminal before using it in Pi.`,
    preferredAuthMethods: entry.preferredAuthMethods,
    clientCapabilities: entry.clientCapabilities ?? {
      fs: { readTextFile: false, writeTextFile: false },
      terminal: false,
    },
    defaultPermissionPolicy: entry.permissionPolicy ?? "ask",
    forwardSystemPrompt: entry.forwardSystemPrompt ?? true,
    defaultModels: normalizeConfiguredModels(name, entry.models),
    discoveredModelDefaults: GENERIC_MODEL_DEFAULTS,
  };
}

/**
 * Apply user config overrides from `acp-adapters.json` on top of an existing adapter.
 */
export function applyAdapterConfigOverride(
  base: AcpAdapterDefinition,
  override: AcpAdapterConfigEntry,
): AcpAdapterDefinition {
  const name = override.name ?? base.name;
  return {
    ...base,
    name,
    description: override.description ?? base.description,
    command: override.command ?? base.command,
    args: override.args ?? base.args,
    env: base.env || override.env ? { ...base.env, ...override.env } : undefined,
    installHint: override.installHint ?? base.installHint,
    loginHint: override.loginHint ?? base.loginHint,
    preferredAuthMethods: override.preferredAuthMethods ?? base.preferredAuthMethods,
    clientCapabilities: override.clientCapabilities ?? base.clientCapabilities,
    defaultPermissionPolicy: override.permissionPolicy ?? base.defaultPermissionPolicy,
    forwardSystemPrompt: override.forwardSystemPrompt ?? base.forwardSystemPrompt,
    defaultModels: override.models
      ? normalizeConfiguredModels(name, override.models, base.defaultModels)
      : base.defaultModels,
  };
}
