import type { Readable, Writable } from "node:stream";
import {
  JSON_RPC_ERROR_CODES,
  type JsonRpcErrorObject,
  type JsonRpcId,
  type JsonRpcMessage,
  type JsonRpcNotification,
  type JsonRpcRequest,
  type JsonRpcResponse,
} from "./acp-types.ts";

const DEFAULT_MAX_LINE_BYTES = 16 * 1024 * 1024; // 16 MiB
const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;

export class JsonRpcError extends Error {
  readonly code: number;
  readonly data?: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = "JsonRpcError";
    this.code = code;
    this.data = data;
  }
}

export type RequestHandler = (
  params: Record<string, unknown>,
  id: JsonRpcId,
) => Promise<unknown> | unknown;

export type NotificationHandler = (params: Record<string, unknown>) => void;

export interface JsonRpcRequestOptions {
  signal?: AbortSignal;
  /** Request timeout in milliseconds. Pass 0 to disable timeout (e.g. long prompt turns). */
  timeoutMs?: number;
}

export interface JsonRpcTransportOptions {
  maxLineBytes?: number;
  onNonJsonLine?: (line: string) => void;
  onProtocolError?: (error: Error) => void;
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
  cleanupAbort?: () => void;
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Bidirectional newline-delimited JSON-RPC 2.0 transport over stdio streams.
 *
 * ACP mandates line-delimited JSON messages where request IDs are strings or
 * integers (never null).
 */
export class JsonRpcTransport {
  private readonly input: Readable;
  private readonly output: Writable;
  private readonly maxLineBytes: number;
  private readonly onNonJsonLine?: (line: string) => void;
  private readonly onProtocolError?: (error: Error) => void;

  private nextId = 1;
  private closed = false;
  private closeError?: Error;
  private buffer: Buffer = Buffer.alloc(0);

  private readonly pending = new Map<JsonRpcId, PendingRequest>();
  private readonly requestHandlers = new Map<string, RequestHandler>();
  private readonly notificationHandlers = new Map<string, Set<NotificationHandler>>();
  private readonly anyNotificationHandlers = new Set<(method: string, params: Record<string, unknown>) => void>();

  private readonly onDataBound: (chunk: Buffer | string) => void;
  private readonly onEndBound: () => void;
  private readonly onErrorBound: (err: Error) => void;

  constructor(input: Readable, output: Writable, options: JsonRpcTransportOptions = {}) {
    this.input = input;
    this.output = output;
    this.maxLineBytes = options.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES;
    this.onNonJsonLine = options.onNonJsonLine;
    this.onProtocolError = options.onProtocolError;

    this.onDataBound = (chunk) => this.handleData(chunk);
    this.onEndBound = () => this.close(new Error("ACP stdio stream closed"));
    this.onErrorBound = (err) => this.close(err);

    this.input.on("data", this.onDataBound);
    this.input.on("end", this.onEndBound);
    this.input.on("error", this.onErrorBound);
  }

  get isClosed(): boolean {
    return this.closed;
  }

  onRequest(method: string, handler: RequestHandler): () => void {
    this.requestHandlers.set(method, handler);
    return () => {
      if (this.requestHandlers.get(method) === handler) {
        this.requestHandlers.delete(method);
      }
    };
  }

  onNotification(method: string, handler: NotificationHandler): () => void {
    let set = this.notificationHandlers.get(method);
    if (!set) {
      set = new Set();
      this.notificationHandlers.set(method, set);
    }
    set.add(handler);
    return () => {
      set?.delete(handler);
      if (set?.size === 0) this.notificationHandlers.delete(method);
    };
  }

  onAnyNotification(handler: (method: string, params: Record<string, unknown>) => void): () => void {
    this.anyNotificationHandlers.add(handler);
    return () => {
      this.anyNotificationHandlers.delete(handler);
    };
  }

  request<T = unknown>(
    method: string,
    params?: Record<string, unknown>,
    options: JsonRpcRequestOptions = {},
  ): Promise<T> {
    if (this.closed) {
      return Promise.reject(this.closeError ?? new Error("ACP transport is closed"));
    }
    if (options.signal?.aborted) {
      return Promise.reject(new DOMException("The operation was aborted", "AbortError"));
    }

    const id = this.nextId++;
    const message: JsonRpcRequest = {
      jsonrpc: "2.0",
      id,
      method,
      ...(params !== undefined ? { params } : {}),
    };

    return new Promise<T>((resolve, reject) => {
      const entry: PendingRequest = {
        resolve: resolve as (value: unknown) => void,
        reject,
      };

      const timeoutMs = options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
      if (timeoutMs > 0) {
        entry.timer = setTimeout(() => {
          this.deletePending(id);
          reject(new Error(`ACP request "${method}" timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        entry.timer.unref?.();
      }

      if (options.signal) {
        const onAbort = () => {
          this.deletePending(id);
          reject(new DOMException("The operation was aborted", "AbortError"));
        };
        options.signal.addEventListener("abort", onAbort, { once: true });
        entry.cleanupAbort = () => options.signal?.removeEventListener("abort", onAbort);
      }

      this.pending.set(id, entry);
      try {
        this.writeMessage(message);
      } catch (err) {
        this.deletePending(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  notify(method: string, params?: Record<string, unknown>): void {
    if (this.closed) return;
    const message: JsonRpcNotification = {
      jsonrpc: "2.0",
      method,
      ...(params !== undefined ? { params } : {}),
    };
    this.writeMessage(message);
  }

  close(reason?: Error): void {
    if (this.closed) return;
    this.closed = true;
    this.closeError = reason ?? new Error("ACP transport closed");

    this.input.off("data", this.onDataBound);
    this.input.off("end", this.onEndBound);
    this.input.off("error", this.onErrorBound);
    this.buffer = Buffer.alloc(0);

    for (const [id, entry] of this.pending) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.cleanupAbort?.();
      entry.reject(this.closeError);
      this.pending.delete(id);
    }
  }

  private deletePending(id: JsonRpcId): PendingRequest | undefined {
    const entry = this.pending.get(id);
    if (!entry) return undefined;
    this.pending.delete(id);
    if (entry.timer) clearTimeout(entry.timer);
    entry.cleanupAbort?.();
    return entry;
  }

  private writeMessage(message: JsonRpcMessage): void {
    if (this.closed || this.output.destroyed || !this.output.writable) {
      throw new Error("ACP stdin stream is not writable");
    }
    const line = `${JSON.stringify(message)}\n`;
    this.output.write(line, "utf8");
  }

  private handleData(chunk: Buffer | string): void {
    if (this.closed) return;
    const bytes = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
    if (this.buffer.length + bytes.length > this.maxLineBytes) {
      // Check if there's a newline within the combined buffer before failing.
      const combined = Buffer.concat([this.buffer, bytes]);
      const firstNewline = combined.indexOf(0x0a);
      if (firstNewline === -1 || firstNewline > this.maxLineBytes) {
        this.close(new Error(`ACP message exceeded maximum line size (${this.maxLineBytes} bytes)`));
        return;
      }
      this.buffer = combined;
    } else {
      this.buffer = this.buffer.length === 0 ? bytes : Buffer.concat([this.buffer, bytes]);
    }

    let offset = 0;
    while (offset < this.buffer.length) {
      const nl = this.buffer.indexOf(0x0a, offset);
      if (nl === -1) break;
      const lineBytes = this.buffer.subarray(offset, nl);
      offset = nl + 1;
      const line = lineBytes.toString("utf8").replace(/\r$/, "").trim();
      if (line.length > 0) {
        this.dispatchLine(line);
      }
    }

    this.buffer = offset < this.buffer.length ? this.buffer.subarray(offset) : Buffer.alloc(0);
  }

  private dispatchLine(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      this.onNonJsonLine?.(line);
      return;
    }

    if (!isObjectRecord(parsed) || parsed.jsonrpc !== "2.0") {
      this.onNonJsonLine?.(line);
      return;
    }

    const hasId = "id" in parsed && (typeof parsed.id === "number" || typeof parsed.id === "string");
    const hasMethod = typeof parsed.method === "string";

    if (hasMethod && hasId) {
      void this.handleIncomingRequest(parsed as unknown as JsonRpcRequest);
      return;
    }

    if (hasMethod && !hasId) {
      this.handleIncomingNotification(parsed as unknown as JsonRpcNotification);
      return;
    }

    if (hasId && ("result" in parsed || "error" in parsed)) {
      this.handleIncomingResponse(parsed as unknown as JsonRpcResponse);
      return;
    }

    this.onProtocolError?.(new Error("Received malformed JSON-RPC 2.0 frame from ACP server"));
  }

  private handleIncomingResponse(response: JsonRpcResponse): void {
    if (response.id === null) return;
    const entry = this.deletePending(response.id);
    if (!entry) return;

    if ("error" in response && response.error) {
      const err = response.error as JsonRpcErrorObject;
      entry.reject(
        new JsonRpcError(
          typeof err.code === "number" ? err.code : JSON_RPC_ERROR_CODES.INTERNAL_ERROR,
          typeof err.message === "string" ? err.message : "Unknown ACP error",
          err.data,
        ),
      );
      return;
    }

    entry.resolve((response as { result: unknown }).result);
  }

  private handleIncomingNotification(notification: JsonRpcNotification): void {
    const params = isObjectRecord(notification.params) ? notification.params : {};
    for (const handler of this.anyNotificationHandlers) {
      try {
        handler(notification.method, params);
      } catch (err) {
        this.onProtocolError?.(err instanceof Error ? err : new Error(String(err)));
      }
    }
    const specific = this.notificationHandlers.get(notification.method);
    if (!specific) return;
    for (const handler of specific) {
      try {
        handler(params);
      } catch (err) {
        this.onProtocolError?.(err instanceof Error ? err : new Error(String(err)));
      }
    }
  }

  private async handleIncomingRequest(request: JsonRpcRequest): Promise<void> {
    const handler = this.requestHandlers.get(request.method);
    if (!handler) {
      this.sendErrorResponse(
        request.id,
        JSON_RPC_ERROR_CODES.METHOD_NOT_FOUND,
        `Method not implemented by Pi ACP client: ${request.method}`,
      );
      return;
    }

    const params = isObjectRecord(request.params) ? request.params : {};
    try {
      const result = await handler(params, request.id);
      if (this.closed) return;
      this.writeMessage({
        jsonrpc: "2.0",
        id: request.id,
        result: result ?? null,
      });
    } catch (err) {
      if (this.closed) return;
      if (err instanceof JsonRpcError) {
        this.sendErrorResponse(request.id, err.code, err.message, err.data);
      } else {
        const message = err instanceof Error ? err.message : String(err);
        this.sendErrorResponse(request.id, JSON_RPC_ERROR_CODES.INTERNAL_ERROR, message);
      }
    }
  }

  private sendErrorResponse(id: JsonRpcId, code: number, message: string, data?: unknown): void {
    try {
      this.writeMessage({
        jsonrpc: "2.0",
        id,
        error: { code, message, ...(data !== undefined ? { data } : {}) },
      });
    } catch {
      // Ignore write failures during shutdown.
    }
  }
}
