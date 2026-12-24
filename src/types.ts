import type { ThinkingLevel } from "@earendil-works/pi-ai";
import type {
  AcpAgentCapabilities,
  AcpClientCapabilities,
  AcpPromptResult,
  AcpSessionUpdatePayload,
  AcpUsagePayload,
} from "./protocol/acp-types.ts";
import type { AcpClient, AcpSessionSnapshot } from "./protocol/client.ts";

/**
 * Policy governing how `session/request_permission` calls from an ACP agent are handled.
 *
 * - `"ask"`: Prompt the user interactively in Pi UI (falls back to cancelling in non-interactive mode).
 * - `"allow-reads"`: Automatically approve read-only / inspection tool calls; ask for mutations & commands.
 * - `"auto-approve"`: Automatically approve all permission requests (selects `allow_once` / `allow_always`).
 * - `"auto-reject"`: Automatically reject all permission requests (fail-closed read-only chat).
 */
export type AcpPermissionPolicy = "ask" | "allow-reads" | "auto-approve" | "auto-reject";

/** Model metadata used both for static fallbacks and normalized ACP discoveries. */
export interface AcpModelDescriptor {
  /** Model ID sent to the ACP server (`"default"` delegates to the CLI's configured default). */
  id: string;
  /** Human-readable model display name in Pi's `/model` picker. */
  name: string;
  /** Whether the model supports thinking/reasoning effort controls. */
  reasoning: boolean;
  /** Supported input modalities. */
  input: ("text" | "image")[];
  /** Context window size in tokens. */
  contextWindow: number;
  /** Maximum output tokens per turn. */
  maxTokens: number;
}

export interface AcpDiscoveredModelInput {
  id: string;
  name: string;
  description?: string;
  meta?: Record<string, unknown>;
}

export interface AcpSessionNewHookContext {
  cwd: string;
  systemPrompt: string;
  agentCapabilities?: AcpAgentCapabilities;
  modelId: string;
}

export interface AcpPromptHookContext {
  cwd: string;
  modelId: string;
  reasoning?: ThinkingLevel;
  agentCapabilities?: AcpAgentCapabilities;
}

/**
 * Declarative + programmatic contract for an ACP provider adapter.
 *
 * Future providers (Claude Code ACP, Codex ACP, Gemini CLI ACP, Goose, etc.)
 * only need to implement this interface and register it with `AcpAdapterRegistry`
 * or emit it on the `pi-kode:acp-adapter:v1` event bus.
 */
export interface AcpAdapterDefinition {
  /** Pi provider ID (e.g. `"antigravity-acp"`, `"qwen-acp"`). Matches `[a-z0-9][a-z0-9._-]{0,99}`. */
  readonly id: string;
  /** Display name shown in Pi UI and `/acp status`. */
  readonly name: string;
  /** Short description of the provider and subscription source. */
  readonly description: string;
  /** Executable command used to launch the ACP stdio server (e.g. `"agy"`, `"qwen"`). */
  readonly command: string;
  /** CLI arguments passed to launch ACP stdio mode (e.g. `["acp"]`, `["--acp"]`). */
  readonly args: readonly string[];
  /** Optional extra environment variables merged into the subprocess environment. */
  readonly env?: Record<string, string>;
  /** Actionable installation hint when `command` is not found on PATH. */
  readonly installHint: string;
  /** Actionable authentication hint when the ACP server reports `AUTH_REQUIRED`. */
  readonly loginHint: string;
  /** Ordered ACP `authMethods` IDs to attempt automatically on `AUTH_REQUIRED`. */
  readonly preferredAuthMethods?: readonly string[];
  /** Client capabilities advertised during `initialize`. Defaults to disabled fs/terminal. */
  readonly clientCapabilities?: AcpClientCapabilities;
  /** Default permission policy for `session/request_permission`. */
  readonly defaultPermissionPolicy?: AcpPermissionPolicy;
  /** Whether to include Pi's system prompt inside the initial user turn if native append isn't supported. */
  readonly forwardSystemPrompt?: boolean;
  /** Default fallback models registered before live ACP discovery runs. */
  readonly defaultModels: readonly AcpModelDescriptor[];
  /** Default capabilities applied to newly discovered models when the ACP server omits limits. */
  readonly discoveredModelDefaults?: Omit<AcpModelDescriptor, "id" | "name">;
  /** Optional hook to supply `_meta` on `session/new` (e.g. Antigravity systemPrompt append). */
  buildSessionNewMeta?(ctx: AcpSessionNewHookContext): Record<string, unknown> | undefined;
  /** Optional hook to supply `_meta` on `session/prompt`. */
  buildPromptMeta?(ctx: AcpPromptHookContext): Record<string, unknown> | undefined;
  /** Optional hook to customize model switching on an active ACP session. */
  selectModel?(
    client: AcpClient,
    session: AcpSessionSnapshot,
    modelId: string,
    signal?: AbortSignal,
  ): Promise<boolean>;
  /** Optional hook to map Pi's `ThinkingLevel` to provider-specific ACP config options. */
  selectThinkingLevel?(
    client: AcpClient,
    session: AcpSessionSnapshot,
    level: ThinkingLevel,
    signal?: AbortSignal,
  ): Promise<boolean>;
  /** Optional hook to normalize a discovered ACP model into Pi's model metadata. */
  normalizeDiscoveredModel?(
    raw: AcpDiscoveredModelInput,
    defaults: Omit<AcpModelDescriptor, "id" | "name">,
  ): AcpModelDescriptor;
  /** Optional hook to extract provider-specific token usage from prompt result or updates. */
  extractUsage?(
    result: AcpPromptResult,
    updates: readonly AcpSessionUpdatePayload[],
  ): AcpUsagePayload | undefined;
  /** Optional hook to translate provider errors into concise, sanitized user guidance. */
  formatError?(error: Error, stderr: string): string | undefined;
}

/** Per-adapter override or custom adapter entry in `~/.pi/agent/acp-adapters.json`. */
export interface AcpAdapterConfigEntry {
  enabled?: boolean;
  hideWhenUnavailable?: boolean;
  name?: string;
  description?: string;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  installHint?: string;
  loginHint?: string;
  preferredAuthMethods?: string[];
  permissionPolicy?: AcpPermissionPolicy;
  forwardSystemPrompt?: boolean;
  clientCapabilities?: AcpClientCapabilities;
  models?: Partial<AcpModelDescriptor>[];
}

/** Root schema of `~/.pi/agent/acp-adapters.json`. */
export interface AcpExtensionConfig {
  /** Global default permission policy applied unless overridden per adapter. */
  defaultPermissionPolicy?: AcpPermissionPolicy;
  /** Auto-hide adapters from Pi's provider list when their CLI binary is not found on PATH. */
  hideUnavailable?: boolean;
  /** Whether to show live ACP tool execution updates in Pi's working indicator. */
  showToolActivity?: boolean;
  /** Idle timeout in milliseconds before closing unused ACP subprocesses (0 disables). */
  idleTimeoutMs?: number;
  /** Built-in overrides and custom ACP adapters keyed by provider ID. */
  adapters?: Record<string, AcpAdapterConfigEntry>;
}

/** EventBus payload for inter-extension registration on `pi-kode:acp-adapter:v1`. */
export interface AcpAdapterRegistrationEvent {
  register(adapter: AcpAdapterDefinition): void;
  unregister?(adapterId: string): void;
  list?(): readonly string[];
}

export const ACP_EXTENSION_EVENT = "pi-kode:acp-adapter:v1" as const;
export const ACP_PROVIDER_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,99}$/;
export const DEFAULT_MODEL_ID = "default" as const;

export function isValidProviderId(id: string): boolean {
  return ACP_PROVIDER_ID_PATTERN.test(id);
}
