import { spawn, type ChildProcess } from "node:child_process";
import {
  ACP_PROTOCOL_VERSION,
  JSON_RPC_ERROR_CODES,
  type AcpAgentCapabilities,
  type AcpAuthMethod,
  type AcpClientCapabilities,
  type AcpContentBlock,
  type AcpImplementationInfo,
  type AcpInitializeResult,
  type AcpMcpServer,
  type AcpPromptResult,
  type AcpReadTextFileParams,
  type AcpReadTextFileResult,
  type AcpRequestPermissionParams,
  type AcpRequestPermissionResult,
  type AcpSessionConfigOption,
  type AcpSessionModeState,
  type AcpSessionModelState,
  type AcpSessionNewResult,
  type AcpSessionUpdateNotification,
  type AcpSessionUpdatePayload,
  type AcpTerminalCreateParams,
  type AcpTerminalCreateResult,
  type AcpTerminalIdParams,
  type AcpTerminalOutputParams,
  type AcpTerminalOutputResult,
  type AcpTerminalWaitForExitParams,
  type AcpTerminalWaitForExitResult,
  type AcpWriteTextFileParams,
} from "./acp-types.ts";
import { JsonRpcError, JsonRpcTransport } from "./jsonrpc.ts";

const MAX_STDERR_BYTES = 8192;
const SHUTDOWN_GRACE_MS = 2000;
const DEFAULT_INIT_TIMEOUT_MS = 30_000;
const DEFAULT_SESSION_TIMEOUT_MS = 60_000;

export interface AcpClientHandlers {
  requestPermission?: (params: AcpRequestPermissionParams) => Promise<AcpRequestPermissionResult>;
  readTextFile?: (params: AcpReadTextFileParams) => Promise<AcpReadTextFileResult>;
  writeTextFile?: (params: AcpWriteTextFileParams) => Promise<void>;
  terminalCreate?: (params: AcpTerminalCreateParams) => Promise<AcpTerminalCreateResult>;
  terminalOutput?: (params: AcpTerminalOutputParams) => Promise<AcpTerminalOutputResult>;
  terminalWaitForExit?: (params: AcpTerminalWaitForExitParams) => Promise<AcpTerminalWaitForExitResult>;
  terminalKill?: (params: AcpTerminalIdParams) => Promise<void>;
  terminalRelease?: (params: AcpTerminalIdParams) => Promise<void>;
}

export interface AcpClientOptions {
  command: string;
  args: readonly string[];
  cwd: string;
  env?: Record<string, string>;
  clientInfo?: AcpImplementationInfo;
  clientCapabilities?: AcpClientCapabilities;
  handlers?: AcpClientHandlers;
  initTimeoutMs?: number;
  sessionTimeoutMs?: number;
  onStderr?: (chunk: string) => void;
  onExit?: (info: { code: number | null; signal: NodeJS.Signals | null; stderr: string }) => void;
}

export interface AcpSessionSnapshot {
  sessionId: string;
  configOptions: AcpSessionConfigOption[];
  models?: AcpSessionModelState;
  modes?: AcpSessionModeState | string[];
  meta?: Record<string, unknown>;
}

/**
 * High-level ACP stdio client wrapping one agent child process.
 */
export class AcpClient {
  private readonly options: AcpClientOptions;
  private child?: ChildProcess;
  private transport?: JsonRpcTransport;
  private stderrTail = "";
  private closed = false;

  private initializeResult?: AcpInitializeResult;
  private readonly sessionUpdateListeners = new Map<string, Set<(update: AcpSessionUpdatePayload) => void>>();

  constructor(options: AcpClientOptions) {
    this.options = options;
  }

  get isConnected(): boolean {
    return !this.closed && this.child !== undefined && this.child.exitCode === null && !this.transport?.isClosed;
  }

  get agentCapabilities(): AcpAgentCapabilities | undefined {
    return this.initializeResult?.agentCapabilities;
  }

  get agentInfo(): AcpImplementationInfo | undefined {
    return this.initializeResult?.agentInfo;
  }

  get authMethods(): readonly AcpAuthMethod[] {
    return this.initializeResult?.authMethods ?? [];
  }

  get protocolVersion(): number | undefined {
    return this.initializeResult?.protocolVersion;
  }

  get lastStderr(): string {
    return this.stderrTail.trim();
  }

  /**
   * Spawn the ACP subprocess (if not already running) and complete the `initialize` handshake.
   */
  async connect(signal?: AbortSignal): Promise<AcpInitializeResult> {
    if (this.initializeResult && this.isConnected) {
      return this.initializeResult;
    }

    this.closed = false;
    this.stderrTail = "";

    const mergedEnv: NodeJS.ProcessEnv = {
      ...process.env,
      ...this.options.env,
    };

    const child = spawn(this.options.command, [...this.options.args], {
      cwd: this.options.cwd,
      env: mergedEnv,
      stdio: ["pipe", "pipe", "pipe"],
    });

    this.child = child;

    if (!child.stdin || !child.stdout || !child.stderr) {
      child.kill("SIGKILL");
      throw new Error(`ACP subprocess "${this.options.command}" did not expose stdio pipes.`);
    }

    child.stderr.on("data", (chunk: Buffer | string) => {
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      this.stderrTail = (this.stderrTail + text).slice(-MAX_STDERR_BYTES);
      this.options.onStderr?.(text);
    });

    const spawnErrorPromise = new Promise<never>((_, reject) => {
      child.once("error", (err) => {
        const enoent = (err as NodeJS.ErrnoException).code === "ENOENT";
        const message = enoent
          ? `ACP command "${this.options.command}" not found on PATH.`
          : `Failed to start ACP command "${this.options.command}": ${err.message}`;
        reject(new Error(message));
      });
    });

    const transport = new JsonRpcTransport(child.stdout, child.stdin);
    this.transport = transport;
    this.bindClientHandlers(transport);

    transport.onNotification("session/update", (params) => {
      const notification = params as unknown as AcpSessionUpdateNotification;
      if (!notification || typeof notification.sessionId !== "string" || !notification.update) return;
      const listeners = this.sessionUpdateListeners.get(notification.sessionId);
      if (!listeners) return;
      for (const listener of listeners) {
        listener(notification.update);
      }
    });

    child.once("exit", (code, exitSignal) => {
      const detail = this.lastStderr
        ? ` (${this.lastStderr.split("\n").slice(-3).join(" | ")})`
        : "";
      const err = new Error(
        `ACP process "${this.options.command}" exited (code=${code ?? "null"}, signal=${exitSignal ?? "null"})${detail}`,
      );
      transport.close(err);
      this.options.onExit?.({ code, signal: exitSignal, stderr: this.lastStderr });
    });

    const initParams = {
      protocolVersion: ACP_PROTOCOL_VERSION,
      clientCapabilities: this.options.clientCapabilities ?? {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
      },
      clientInfo: this.options.clientInfo ?? {
        name: "pi-acp-adapter",
        title: "Pi ACP Adapter",
        version: "0.1.0",
      },
    };

    try {
      const result = await Promise.race([
        transport.request<AcpInitializeResult>("initialize", initParams, {
          signal,
          timeoutMs: this.options.initTimeoutMs ?? DEFAULT_INIT_TIMEOUT_MS,
        }),
        spawnErrorPromise,
      ]);
      this.initializeResult = result;
      return result;
    } catch (err) {
      await this.close();
      throw err;
    }
  }

  async authenticate(methodId: string, signal?: AbortSignal): Promise<void> {
    const transport = this.requireTransport();
    await transport.request(
      "authenticate",
      { methodId },
      { signal, timeoutMs: this.options.initTimeoutMs ?? DEFAULT_INIT_TIMEOUT_MS },
    );
  }

  async newSession(
    params: { cwd: string; mcpServers?: AcpMcpServer[]; meta?: Record<string, unknown> },
    signal?: AbortSignal,
  ): Promise<AcpSessionSnapshot> {
    const transport = this.requireTransport();
    const requestParams: Record<string, unknown> = {
      cwd: params.cwd,
      mcpServers: params.mcpServers ?? [],
    };
    if (params.meta && Object.keys(params.meta).length > 0) {
      requestParams._meta = params.meta;
    }

    const raw = await transport.request<AcpSessionNewResult>("session/new", requestParams, {
      signal,
      timeoutMs: this.options.sessionTimeoutMs ?? DEFAULT_SESSION_TIMEOUT_MS,
    });

    if (!raw || typeof raw.sessionId !== "string" || !raw.sessionId) {
      throw new Error("ACP server returned invalid session/new response (missing sessionId).");
    }

    return {
      sessionId: raw.sessionId,
      configOptions: Array.isArray(raw.configOptions) ? raw.configOptions : [],
      models: raw.models,
      modes: raw.modes,
      meta: raw._meta,
    };
  }

  async setConfigOption(
    sessionId: string,
    configId: string,
    value: string,
    meta?: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<AcpSessionConfigOption[] | undefined> {
    const transport = this.requireTransport();
    const params: Record<string, unknown> = { sessionId, configId, value };
    if (meta && Object.keys(meta).length > 0) params._meta = meta;
    const result = await transport.request<{ configOptions?: AcpSessionConfigOption[] }>(
      "session/set_config_option",
      params,
      { signal, timeoutMs: this.options.initTimeoutMs ?? DEFAULT_INIT_TIMEOUT_MS },
    );
    return Array.isArray(result?.configOptions) ? result.configOptions : undefined;
  }

  async setModel(
    sessionId: string,
    modelId: string,
    meta?: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<void> {
    const transport = this.requireTransport();
    const params: Record<string, unknown> = { sessionId, modelId };
    if (meta && Object.keys(meta).length > 0) params._meta = meta;
    await transport.request("session/set_model", params, {
      signal,
      timeoutMs: this.options.initTimeoutMs ?? DEFAULT_INIT_TIMEOUT_MS,
    });
  }

  async setMode(sessionId: string, modeId: string, signal?: AbortSignal): Promise<void> {
    const transport = this.requireTransport();
    await transport.request(
      "session/set_mode",
      { sessionId, modeId },
      { signal, timeoutMs: this.options.initTimeoutMs ?? DEFAULT_INIT_TIMEOUT_MS },
    );
  }

  cancel(sessionId: string): void {
    if (!this.transport || this.transport.isClosed) return;
    try {
      this.transport.notify("session/cancel", { sessionId });
    } catch {
      // Ignore write failures if the subprocess already exited.
    }
  }

  async closeSession(sessionId: string): Promise<void> {
    if (!this.transport || this.transport.isClosed) return;
    const caps = this.initializeResult?.agentCapabilities;
    const sessionCaps = caps?.sessionCapabilities ?? (caps as Record<string, unknown> | undefined)?.session_capabilities;
    if (!sessionCaps || typeof sessionCaps !== "object" || !("close" in sessionCaps)) {
      return;
    }
    try {
      await this.transport.request("session/close", { sessionId }, { timeoutMs: 3000 });
    } catch {
      // Best-effort session cleanup.
    }
  }

  onSessionUpdate(sessionId: string, listener: (update: AcpSessionUpdatePayload) => void): () => void {
    let set = this.sessionUpdateListeners.get(sessionId);
    if (!set) {
      set = new Set();
      this.sessionUpdateListeners.set(sessionId, set);
    }
    set.add(listener);
    return () => {
      set?.delete(listener);
      if (set?.size === 0) this.sessionUpdateListeners.delete(sessionId);
    };
  }

  /**
   * Send `session/prompt` and stream `session/update` notifications until the turn finishes.
   * Aborting `signal` sends `session/cancel` to the ACP server.
   */
  async prompt(
    params: {
      sessionId: string;
      prompt: AcpContentBlock[];
      meta?: Record<string, unknown>;
    },
    onUpdate: (update: AcpSessionUpdatePayload) => void,
    signal?: AbortSignal,
  ): Promise<AcpPromptResult> {
    const transport = this.requireTransport();
    const unsubscribe = this.onSessionUpdate(params.sessionId, onUpdate);

    const onAbort = () => {
      this.cancel(params.sessionId);
    };
    if (signal) {
      if (signal.aborted) {
        unsubscribe();
        throw new DOMException("The operation was aborted", "AbortError");
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }

    const requestParams: Record<string, unknown> = {
      sessionId: params.sessionId,
      prompt: params.prompt,
    };
    if (params.meta && Object.keys(params.meta).length > 0) {
      requestParams._meta = params.meta;
    }

    try {
      // Prompt turns may take minutes (agent tool execution); disable fixed RPC timeout and rely on AbortSignal.
      const result = await transport.request<AcpPromptResult>("session/prompt", requestParams, {
        signal,
        timeoutMs: 0,
      });
      return result ?? { stopReason: "end_turn" };
    } finally {
      signal?.removeEventListener("abort", onAbort);
      unsubscribe();
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.sessionUpdateListeners.clear();

    const transport = this.transport;
    const child = this.child;
    this.transport = undefined;
    this.child = undefined;
    this.initializeResult = undefined;

    transport?.close(new Error("ACP client closed"));

    if (!child || child.exitCode !== null || child.killed) {
      return;
    }

    try {
      child.stdin?.end();
    } catch {
      // Ignore stdin close errors.
    }

    await new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(killTimer);
        resolve();
      };
      child.once("exit", finish);
      const killTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // Process may have exited between checks.
        }
        finish();
      }, SHUTDOWN_GRACE_MS);
      killTimer.unref?.();
      try {
        child.kill("SIGTERM");
      } catch {
        finish();
      }
    });
  }

  private requireTransport(): JsonRpcTransport {
    if (!this.transport || this.transport.isClosed) {
      throw new Error(`ACP client for "${this.options.command}" is not connected.`);
    }
    return this.transport;
  }

  private bindClientHandlers(transport: JsonRpcTransport): void {
    const handlers = this.options.handlers ?? {};

    transport.onRequest("session/request_permission", async (params) => {
      if (!handlers.requestPermission) {
        return { outcome: { outcome: "cancelled" } } satisfies AcpRequestPermissionResult;
      }
      return handlers.requestPermission(params as unknown as AcpRequestPermissionParams);
    });

    if (handlers.readTextFile) {
      const readTextFile = handlers.readTextFile;
      transport.onRequest("fs/read_text_file", async (params) =>
        readTextFile(params as unknown as AcpReadTextFileParams),
      );
    }

    if (handlers.writeTextFile) {
      const writeTextFile = handlers.writeTextFile;
      transport.onRequest("fs/write_text_file", async (params) => {
        await writeTextFile(params as unknown as AcpWriteTextFileParams);
        return {};
      });
    }

    if (handlers.terminalCreate) {
      const terminalCreate = handlers.terminalCreate;
      transport.onRequest("terminal/create", async (params) =>
        terminalCreate(params as unknown as AcpTerminalCreateParams),
      );
    }

    if (handlers.terminalOutput) {
      const terminalOutput = handlers.terminalOutput;
      transport.onRequest("terminal/output", async (params) =>
        terminalOutput(params as unknown as AcpTerminalOutputParams),
      );
    }

    if (handlers.terminalWaitForExit) {
      const terminalWaitForExit = handlers.terminalWaitForExit;
      transport.onRequest("terminal/wait_for_exit", async (params) =>
        terminalWaitForExit(params as unknown as AcpTerminalWaitForExitParams),
      );
    }

    if (handlers.terminalKill) {
      const terminalKill = handlers.terminalKill;
      transport.onRequest("terminal/kill", async (params) => {
        await terminalKill(params as unknown as AcpTerminalIdParams);
        return {};
      });
    }

    if (handlers.terminalRelease) {
      const terminalRelease = handlers.terminalRelease;
      transport.onRequest("terminal/release", async (params) => {
        await terminalRelease(params as unknown as AcpTerminalIdParams);
        return {};
      });
    }
  }
}

export function isAuthRequiredError(error: unknown): boolean {
  if (error instanceof JsonRpcError && error.code === JSON_RPC_ERROR_CODES.AUTH_REQUIRED) {
    return true;
  }
  const message = error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();
  return (
    message.includes("auth_required") ||
    message.includes("authentication required") ||
    message.includes("not authenticated") ||
    message.includes("not logged in") ||
    message.includes("please log in")
  );
}
