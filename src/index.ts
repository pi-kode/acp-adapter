import {
  getAgentDir,
  type ExtensionAPI,
  type ExtensionContext,
  type ExtensionUIContext,
  type ProviderConfig,
} from "@earendil-works/pi-coding-agent";
import { createAntigravityAdapter, ANTIGRAVITY_PROVIDER_ID } from "./adapters/antigravity.ts";
import { createCustomAcpAdapter, applyAdapterConfigOverride } from "./adapters/custom.ts";
import { createQwenAdapter, QWEN_PROVIDER_ID } from "./adapters/qwen.ts";
import { AcpAdapterRegistry, resolveExecutable } from "./adapters/registry.ts";
import { AcpSessionPool } from "./bridge/session-pool.ts";
import { createAcpStreamSimple } from "./bridge/stream.ts";
import { registerAcpCommands } from "./commands.ts";
import { loadAcpConfig, parseAcpConfig, ACP_CONFIG_FILENAME } from "./config.ts";
import {
  acpApiName,
  acpBaseUrl,
  createRefreshModelsHook,
  extractModelsFromSession,
  probeAdapterModels,
  toProviderModelConfig,
} from "./models.ts";
import {
  ACP_EXTENSION_EVENT,
  DEFAULT_MODEL_ID,
  isValidProviderId,
  type AcpAdapterConfigEntry,
  type AcpAdapterDefinition,
  type AcpAdapterRegistrationEvent,
  type AcpExtensionConfig,
  type AcpModelDescriptor,
  type AcpPermissionPolicy,
} from "./types.ts";

export {
  ACP_CONFIG_FILENAME,
  ACP_EXTENSION_EVENT,
  ANTIGRAVITY_PROVIDER_ID,
  DEFAULT_MODEL_ID,
  QWEN_PROVIDER_ID,
  AcpAdapterRegistry,
  AcpSessionPool,
  applyAdapterConfigOverride,
  createAntigravityAdapter,
  createCustomAcpAdapter,
  createQwenAdapter,
  extractModelsFromSession,
  isValidProviderId,
  loadAcpConfig,
  parseAcpConfig,
  probeAdapterModels,
  resolveExecutable,
};

export type {
  AcpAdapterConfigEntry,
  AcpAdapterDefinition,
  AcpAdapterRegistrationEvent,
  AcpExtensionConfig,
  AcpModelDescriptor,
  AcpPermissionPolicy,
};

export { AcpClient, isAuthRequiredError } from "./protocol/client.ts";
export { JsonRpcError, JsonRpcTransport } from "./protocol/jsonrpc.ts";
export * from "./protocol/acp-types.ts";

export interface AcpAdapterExtensionOptions {
  /** Override built-in adapter definitions (useful for custom bundles or tests). */
  adapters?: readonly AcpAdapterDefinition[];
  /** Override config loading instead of reading `~/.pi/agent/acp-adapters.json`. */
  config?: AcpExtensionConfig;
  /** Override probe function used by `refreshModels` (useful in tests). */
  probeFn?: typeof probeAdapterModels;
}

const DEFAULT_FALLBACK_POLICY: AcpPermissionPolicy = "ask";

/**
 * Create the Pi ACP adapter extension with optional programmatic overrides.
 */
export function createAcpAdapterExtension(
  options: AcpAdapterExtensionOptions = {},
): (pi: ExtensionAPI) => Promise<void> {
  return async function acpAdapterExtension(pi: ExtensionAPI): Promise<void> {
    const config = options.config ?? (await loadAcpConfig(getAgentDir()));
    const registry = new AcpAdapterRegistry(options.adapters);
    registry.applyConfig(config);

    const policyOverrides = new Map<string, AcpPermissionPolicy>();
    const lifetime = new AbortController();

    let currentCwd = process.cwd();
    let currentSessionId = "default";
    let currentUI: ExtensionUIContext | undefined;

    const getPolicy = (adapter: AcpAdapterDefinition): AcpPermissionPolicy =>
      policyOverrides.get(adapter.id) ??
      adapter.defaultPermissionPolicy ??
      config.defaultPermissionPolicy ??
      DEFAULT_FALLBACK_POLICY;

    const setPolicy = (adapterId: string, policy: AcpPermissionPolicy): void => {
      policyOverrides.set(adapterId, policy);
    };

    const pool = new AcpSessionPool({
      idleTimeoutMs: config.idleTimeoutMs,
      getPolicy,
      getUI: () => currentUI,
    });

    const streamRuntime = {
      pool,
      getCwd: () => currentCwd,
      getSessionId: () => currentSessionId,
      getUI: () => currentUI,
      showToolActivity: () => config.showToolActivity !== false,
    };

    const registeredWithPi = new Set<string>();

    const buildProviderConfig = (adapter: AcpAdapterDefinition): ProviderConfig => ({
      name: adapter.name,
      baseUrl: acpBaseUrl(adapter.id),
      api: acpApiName(adapter.id),
      // ACP adapters authenticate through the local subscription CLI rather than raw API keys.
      // Providing a non-secret placeholder marks the provider synchronously configured in Pi.
      apiKey: "acp-local-cli",
      models: adapter.defaultModels.map((desc) => toProviderModelConfig(adapter, desc)),
      refreshModels: createRefreshModelsHook(adapter, () => currentCwd, {
        probeFn: options.probeFn,
      }),
      streamSimple: createAcpStreamSimple(adapter, streamRuntime),
    });

    const syncAdapterToPi = (adapter: AcpAdapterDefinition, hideWhenUnavailable: boolean): void => {
      if (hideWhenUnavailable && !resolveExecutable(adapter.command)) {
        return;
      }
      pi.registerProvider(adapter.id, buildProviderConfig(adapter));
      registeredWithPi.add(adapter.id);
    };

    for (const info of registry.listInfo()) {
      syncAdapterToPi(info.adapter, info.hideWhenUnavailable);
    }

    // Inter-extension entrypoint: other Pi extensions can register additional ACP adapters
    // by emitting on `pi-kode:acp-adapter:v1` or listening for the announced registration handle.
    const registrationHandle: AcpAdapterRegistrationEvent = {
      register(adapter: AcpAdapterDefinition) {
        const override = config.adapters?.[adapter.id];
        if (override?.enabled === false) return;
        const effective = override ? applyAdapterConfigOverride(adapter, override) : adapter;
        const hideWhenUnavailable = override?.hideWhenUnavailable ?? config.hideUnavailable === true;
        registry.register(effective, "extension", hideWhenUnavailable);
        syncAdapterToPi(effective, hideWhenUnavailable);
      },
      unregister(adapterId: string) {
        registry.unregister(adapterId);
        if (registeredWithPi.delete(adapterId)) {
          pi.unregisterProvider(adapterId);
        }
        void pool.reset(adapterId);
      },
      list() {
        return registry.ids();
      },
    };

    pi.events.on(ACP_EXTENSION_EVENT, (payload) => {
      if (typeof payload !== "object" || payload === null) return;
      const incoming = payload as {
        adapter?: AcpAdapterDefinition;
        accept?: (api: AcpAdapterRegistrationEvent) => void;
      };
      if (incoming.adapter) {
        registrationHandle.register(incoming.adapter);
      }
      if (typeof incoming.accept === "function") {
        incoming.accept(registrationHandle);
      }
    });

    // Announce availability so extensions loaded before us can also attach adapters.
    pi.events.emit(ACP_EXTENSION_EVENT, {
      ready: true,
      api: registrationHandle,
    });

    registerAcpCommands(pi, {
      registry,
      pool,
      getPolicy,
      setPolicy,
      lifetimeSignal: lifetime.signal,
    });

    const syncContext = (ctx: ExtensionContext) => {
      if (ctx.cwd) currentCwd = ctx.cwd;
      currentSessionId = ctx.sessionManager.getSessionId() || "default";
      currentUI = ctx.hasUI ? ctx.ui : undefined;
    };

    pi.on("session_start", (_event, ctx) => {
      syncContext(ctx);
    });

    pi.on("session_before_switch", (_event, ctx) => {
      syncContext(ctx);
    });

    pi.on("session_tree", (_event, ctx) => {
      syncContext(ctx);
    });

    pi.on("session_compact", (_event, ctx) => {
      syncContext(ctx);
    });

    pi.on("session_shutdown", async () => {
      lifetime.abort();
      currentUI = undefined;
      await pool.closeAll();
    });
  };
}

export default createAcpAdapterExtension();
