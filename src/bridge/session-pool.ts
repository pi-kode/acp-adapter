import type { ThinkingLevel } from "@earendil-works/pi-ai";
import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import {
  flattenConfigSelectOptions,
  type AcpSessionConfigOption,
} from "../protocol/acp-types.ts";
import {
  AcpClient,
  isAuthRequiredError,
  type AcpSessionSnapshot,
} from "../protocol/client.ts";
import {
  DEFAULT_MODEL_ID,
  type AcpAdapterDefinition,
  type AcpPermissionPolicy,
} from "../types.ts";
import { AcpPermissionMediator } from "./permissions.ts";
import type { TranscriptContinuationState } from "./transcript.ts";
import { AcpWorkspaceHandlers } from "./workspace-handlers.ts";

const DEFAULT_IDLE_TIMEOUT_MS = 15 * 60 * 1000; // 15 minutes

export interface ActiveAcpSession {
  key: string;
  adapterId: string;
  piSessionId: string;
  cwd: string;
  client: AcpClient;
  session: AcpSessionSnapshot;
  workspaceHandlers: AcpWorkspaceHandlers;
  continuation?: TranscriptContinuationState;
  systemPromptInjectedNatively: boolean;
  lastUsedAt: number;
}

export interface AcpSessionPoolOptions {
  idleTimeoutMs?: number;
  getPolicy: (adapter: AcpAdapterDefinition) => AcpPermissionPolicy;
  getUI: () => ExtensionUIContext | undefined;
}

function findModelConfigOption(configOptions: readonly AcpSessionConfigOption[]): AcpSessionConfigOption | undefined {
  return configOptions.find(
    (opt) => opt.category?.toLowerCase() === "model" || opt.id.toLowerCase() === "model",
  );
}

function findThinkingConfigOption(configOptions: readonly AcpSessionConfigOption[]): AcpSessionConfigOption | undefined {
  return configOptions.find((opt) => {
    const cat = opt.category?.toLowerCase();
    const id = opt.id.toLowerCase();
    return (
      cat === "thought_level" ||
      cat === "effort" ||
      cat === "reasoning" ||
      id === "thought_level" ||
      id === "effort" ||
      id === "thinking" ||
      id === "reasoning"
    );
  });
}

async function defaultSelectModel(
  client: AcpClient,
  session: AcpSessionSnapshot,
  modelId: string,
  signal?: AbortSignal,
): Promise<boolean> {
  if (!modelId || modelId === DEFAULT_MODEL_ID) return false;

  const modelOption = findModelConfigOption(session.configOptions);
  if (modelOption) {
    if (modelOption.currentValue === modelId) return false;
    const updated = await client.setConfigOption(session.sessionId, modelOption.id, modelId, undefined, signal);
    if (updated) {
      session.configOptions = updated;
    } else {
      modelOption.currentValue = modelId;
    }
    return true;
  }

  if (session.models) {
    if (session.models.currentModelId === modelId) return false;
    await client.setModel(session.sessionId, modelId, undefined, signal);
    session.models.currentModelId = modelId;
    return true;
  }

  // Some ACP servers accept session/set_model even if session/new omitted models.
  try {
    await client.setModel(session.sessionId, modelId, undefined, signal);
    return true;
  } catch {
    return false;
  }
}

const GENERIC_THINKING_PREFERENCES: Record<ThinkingLevel, readonly string[]> = {
  minimal: ["minimal", "low", "none"],
  low: ["low", "minimal", "medium"],
  medium: ["medium", "default", "high", "low"],
  high: ["high", "medium", "max"],
  xhigh: ["xhigh", "extra", "max", "high"],
  max: ["max", "xhigh", "extra", "high"],
};

async function defaultSelectThinkingLevel(
  client: AcpClient,
  session: AcpSessionSnapshot,
  level: ThinkingLevel,
  signal?: AbortSignal,
): Promise<boolean> {
  const option = findThinkingConfigOption(session.configOptions);
  if (!option) return false;

  const choices = flattenConfigSelectOptions(option.options);
  for (const candidate of GENERIC_THINKING_PREFERENCES[level] ?? []) {
    const hit = choices.find(
      (choice) => choice.value.toLowerCase() === candidate || choice.name.toLowerCase() === candidate,
    );
    if (hit) {
      if (hit.value === option.currentValue) return false;
      const updated = await client.setConfigOption(session.sessionId, option.id, hit.value, undefined, signal);
      if (updated) {
        session.configOptions = updated;
      } else {
        option.currentValue = hit.value;
      }
      return true;
    }
  }
  return false;
}

/**
 * Manages live ACP subprocesses and stateful sessions keyed by `(adapterId, piSessionId, cwd)`.
 */
export class AcpSessionPool {
  private readonly options: AcpSessionPoolOptions;
  private readonly sessions = new Map<string, ActiveAcpSession>();
  private readonly permissions = new AcpPermissionMediator();
  private readonly idleTimer?: ReturnType<typeof setInterval>;

  constructor(options: AcpSessionPoolOptions) {
    this.options = options;
    const idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    if (idleTimeoutMs > 0) {
      const interval = Math.min(60_000, Math.max(5_000, Math.floor(idleTimeoutMs / 3)));
      this.idleTimer = setInterval(() => {
        void this.reapIdle(idleTimeoutMs);
      }, interval);
      this.idleTimer.unref?.();
    }
  }

  static makeKey(adapterId: string, piSessionId: string, cwd: string): string {
    return `${adapterId}\0${piSessionId}\0${cwd}`;
  }

  getActive(adapterId: string, piSessionId: string, cwd: string): ActiveAcpSession | undefined {
    const key = AcpSessionPool.makeKey(adapterId, piSessionId, cwd);
    const entry = this.sessions.get(key);
    if (!entry) return undefined;
    if (!entry.client.isConnected) {
      void this.disposeEntry(entry);
      this.sessions.delete(key);
      return undefined;
    }
    return entry;
  }

  listActive(): readonly ActiveAcpSession[] {
    return [...this.sessions.values()].filter((entry) => entry.client.isConnected);
  }

  /**
   * Create (or recreate) an ACP session for `(adapter, piSessionId, cwd)`.
   */
  async createSession(
    adapter: AcpAdapterDefinition,
    params: {
      piSessionId: string;
      cwd: string;
      modelId: string;
      systemPrompt: string;
      signal?: AbortSignal;
    },
  ): Promise<ActiveAcpSession> {
    const key = AcpSessionPool.makeKey(adapter.id, params.piSessionId, params.cwd);
    const existing = this.sessions.get(key);
    if (existing) {
      this.sessions.delete(key);
      await this.disposeEntry(existing);
    }

    const workspaceHandlers = new AcpWorkspaceHandlers(params.cwd);
    const client = new AcpClient({
      command: adapter.command,
      args: adapter.args,
      cwd: params.cwd,
      env: adapter.env,
      clientCapabilities: adapter.clientCapabilities,
      handlers: {
        requestPermission: (req) =>
          this.permissions.handleRequest(req, {
            adapterId: adapter.id,
            adapterName: adapter.name,
            getPolicy: () => this.options.getPolicy(adapter),
            getUI: this.options.getUI,
          }),
        ...workspaceHandlers.toClientHandlers(adapter.clientCapabilities),
      },
      onExit: () => {
        workspaceHandlers.disposeAll();
        const current = this.sessions.get(key);
        if (current?.client === client) {
          this.sessions.delete(key);
        }
      },
    });

    try {
      const initResult = await client.connect(params.signal);
      const sessionMeta = adapter.buildSessionNewMeta?.({
        cwd: params.cwd,
        systemPrompt: params.systemPrompt,
        agentCapabilities: initResult.agentCapabilities,
        modelId: params.modelId,
      });

      const session = await this.openSessionWithAuthFallback(
        client,
        adapter,
        params.cwd,
        sessionMeta,
        params.signal,
      );

      const entry: ActiveAcpSession = {
        key,
        adapterId: adapter.id,
        piSessionId: params.piSessionId,
        cwd: params.cwd,
        client,
        session,
        workspaceHandlers,
        systemPromptInjectedNatively: sessionMeta !== undefined,
        lastUsedAt: Date.now(),
      };

      this.sessions.set(key, entry);
      return entry;
    } catch (err) {
      workspaceHandlers.disposeAll();
      await client.close();
      throw err;
    }
  }

  /**
   * Apply model and thinking-level selections on an active ACP session.
   */
  async configureTurn(
    adapter: AcpAdapterDefinition,
    entry: ActiveAcpSession,
    options: {
      modelId: string;
      reasoning?: ThinkingLevel;
      signal?: AbortSignal;
    },
  ): Promise<void> {
    entry.lastUsedAt = Date.now();

    if (options.modelId && options.modelId !== DEFAULT_MODEL_ID) {
      if (adapter.selectModel) {
        await adapter.selectModel(entry.client, entry.session, options.modelId, options.signal);
      } else {
        await defaultSelectModel(entry.client, entry.session, options.modelId, options.signal);
      }
    }

    if (options.reasoning) {
      try {
        if (adapter.selectThinkingLevel) {
          await adapter.selectThinkingLevel(entry.client, entry.session, options.reasoning, options.signal);
        } else {
          await defaultSelectThinkingLevel(entry.client, entry.session, options.reasoning, options.signal);
        }
      } catch {
        // Best-effort thinking level sync: never fail a prompt because an agent
        // does not expose a mutable thought_level config option.
      }
    }
  }

  /**
   * Reset active sessions for a specific adapter or for all adapters.
   */
  async reset(adapterId?: string): Promise<number> {
    const targets: ActiveAcpSession[] = [];
    for (const [key, entry] of this.sessions) {
      if (!adapterId || entry.adapterId === adapterId) {
        targets.push(entry);
        this.sessions.delete(key);
      }
    }
    await Promise.all(targets.map((entry) => this.disposeEntry(entry)));
    return targets.length;
  }

  async closeAll(): Promise<void> {
    if (this.idleTimer) clearInterval(this.idleTimer);
    await this.reset();
    this.permissions.clearSession();
  }

  private async openSessionWithAuthFallback(
    client: AcpClient,
    adapter: AcpAdapterDefinition,
    cwd: string,
    meta: Record<string, unknown> | undefined,
    signal?: AbortSignal,
  ): Promise<AcpSessionSnapshot> {
    try {
      return await client.newSession({ cwd, mcpServers: [], meta }, signal);
    } catch (firstErr) {
      if (!isAuthRequiredError(firstErr)) throw firstErr;

      // Attempt non-interactive `authenticate` if the server advertised a preferred method.
      const advertised = new Set(client.authMethods.map((m) => m.id));
      const preferred = (adapter.preferredAuthMethods ?? []).find((id) => advertised.has(id));
      if (!preferred) throw firstErr;

      await client.authenticate(preferred, signal);
      return await client.newSession({ cwd, mcpServers: [], meta }, signal);
    }
  }

  private async reapIdle(idleTimeoutMs: number): Promise<void> {
    const cutoff = Date.now() - idleTimeoutMs;
    const stale: ActiveAcpSession[] = [];
    for (const [key, entry] of this.sessions) {
      if (entry.lastUsedAt < cutoff || !entry.client.isConnected) {
        stale.push(entry);
        this.sessions.delete(key);
      }
    }
    await Promise.all(stale.map((entry) => this.disposeEntry(entry)));
  }

  private async disposeEntry(entry: ActiveAcpSession): Promise<void> {
    this.permissions.clearSession(entry.session.sessionId);
    entry.workspaceHandlers.disposeAll();
    try {
      await entry.client.closeSession(entry.session.sessionId);
    } catch {
      // Ignore best-effort closeSession errors.
    }
    await entry.client.close();
  }
}
