/**
 * Agent Client Protocol (ACP) v1 JSON-RPC 2.0 wire types.
 *
 * Covers both stabilized ACP v1 fields (e.g. `configOptions`, `sessionUpdate`)
 * and widely deployed legacy fields (e.g. `models.availableModels`, `session/set_model`,
 * `kind` update discriminator) so adapters work across current and older ACP servers.
 */

export const ACP_PROTOCOL_VERSION = 1 as const;

export type JsonRpcId = number | string;

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id: JsonRpcId;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcNotification {
  jsonrpc: "2.0";
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcErrorObject {
  code: number;
  message: string;
  data?: unknown;
}

export interface JsonRpcSuccessResponse {
  jsonrpc: "2.0";
  id: JsonRpcId;
  result: unknown;
}

export interface JsonRpcErrorResponse {
  jsonrpc: "2.0";
  id: JsonRpcId | null;
  error: JsonRpcErrorObject;
}

export type JsonRpcResponse = JsonRpcSuccessResponse | JsonRpcErrorResponse;
export type JsonRpcMessage = JsonRpcRequest | JsonRpcNotification | JsonRpcResponse;

export const JSON_RPC_ERROR_CODES = {
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
  AUTH_REQUIRED: -32000,
  RESOURCE_NOT_FOUND: -32002,
} as const;

export interface AcpClientCapabilities {
  fs?: {
    readTextFile?: boolean;
    writeTextFile?: boolean;
  };
  terminal?: boolean;
  _meta?: Record<string, unknown>;
}

export interface AcpImplementationInfo {
  name: string;
  title?: string;
  version: string;
}

export interface AcpPromptCapabilities {
  image?: boolean;
  audio?: boolean;
  embeddedContext?: boolean;
}

export interface AcpAgentCapabilities {
  loadSession?: boolean;
  promptCapabilities?: AcpPromptCapabilities;
  mcpCapabilities?: {
    http?: boolean;
    sse?: boolean;
  };
  sessionCapabilities?: {
    resume?: Record<string, unknown>;
    close?: Record<string, unknown>;
    load?: Record<string, unknown>;
    list?: Record<string, unknown>;
    fork?: Record<string, unknown>;
    additionalDirectories?: Record<string, unknown>;
  };
  auth?: {
    logout?: Record<string, unknown>;
  };
  _meta?: Record<string, unknown>;
}

export interface AcpAuthMethod {
  id: string;
  name: string;
  description?: string;
  _meta?: Record<string, unknown>;
}

export interface AcpInitializeParams {
  protocolVersion: number;
  clientCapabilities?: AcpClientCapabilities;
  clientInfo?: AcpImplementationInfo;
  _meta?: Record<string, unknown>;
}

export interface AcpInitializeResult {
  protocolVersion: number;
  agentCapabilities?: AcpAgentCapabilities;
  agentInfo?: AcpImplementationInfo;
  authMethods?: AcpAuthMethod[];
  _meta?: Record<string, unknown>;
}

export interface AcpAuthenticateParams {
  methodId: string;
  _meta?: Record<string, unknown>;
}

export interface AcpMcpServerStdio {
  name: string;
  command: string;
  args: string[];
  env?: Array<{ name: string; value: string }>;
}

export interface AcpMcpServerHttp {
  type: "http" | "sse";
  name: string;
  url: string;
  headers?: Array<{ name: string; value: string }>;
}

export type AcpMcpServer = AcpMcpServerStdio | AcpMcpServerHttp;

export interface AcpSessionNewParams {
  cwd: string;
  mcpServers: AcpMcpServer[];
  _meta?: Record<string, unknown>;
}

export interface AcpSessionConfigSelectOption {
  value: string;
  name: string;
  description?: string;
  _meta?: Record<string, unknown>;
}

export interface AcpSessionConfigSelectGroup {
  group: string;
  name: string;
  options: AcpSessionConfigSelectOption[];
}

export interface AcpSessionConfigOption {
  id: string;
  name: string;
  description?: string;
  category?: "mode" | "model" | "thought_level" | string;
  type?: "select" | string;
  currentValue: string;
  options: Array<AcpSessionConfigSelectOption | AcpSessionConfigSelectGroup>;
  _meta?: Record<string, unknown>;
}

export interface AcpModelInfo {
  modelId: string;
  name: string;
  description?: string;
  _meta?: Record<string, unknown>;
}

export interface AcpSessionModelState {
  currentModelId: string;
  availableModels: AcpModelInfo[];
}

export interface AcpSessionModeInfo {
  id: string;
  name: string;
  description?: string;
}

export interface AcpSessionModeState {
  currentModeId: string;
  availableModes: AcpSessionModeInfo[];
}

export interface AcpSessionNewResult {
  sessionId: string;
  configOptions?: AcpSessionConfigOption[];
  models?: AcpSessionModelState;
  modes?: AcpSessionModeState | string[];
  _meta?: Record<string, unknown>;
}

export interface AcpTextContentBlock {
  type: "text";
  text: string;
  _meta?: Record<string, unknown>;
}

export interface AcpImageContentBlock {
  type: "image";
  data: string;
  mimeType: string;
  uri?: string;
  _meta?: Record<string, unknown>;
}

export interface AcpResourceLinkContentBlock {
  type: "resource_link";
  uri: string;
  name: string;
  title?: string;
  description?: string;
  mimeType?: string;
}

export interface AcpEmbeddedResourceContentBlock {
  type: "resource";
  resource: {
    uri: string;
    mimeType?: string;
    text?: string;
    blob?: string;
  };
}

export type AcpContentBlock =
  | AcpTextContentBlock
  | AcpImageContentBlock
  | AcpResourceLinkContentBlock
  | AcpEmbeddedResourceContentBlock
  | { type: string; [key: string]: unknown };

export interface AcpPromptParams {
  sessionId: string;
  prompt: AcpContentBlock[];
  _meta?: Record<string, unknown>;
}

export type AcpStopReason =
  | "end_turn"
  | "max_tokens"
  | "max_turn_requests"
  | "refusal"
  | "cancelled"
  | (string & {});

export interface AcpUsagePayload {
  inputTokens?: number;
  outputTokens?: number;
  cachedReadTokens?: number;
  cachedWriteTokens?: number;
  thoughtTokens?: number;
  totalTokens?: number;
  // Alternate snake_case / generic token keys reported by some ACP servers
  input_tokens?: number;
  output_tokens?: number;
  cache_read_tokens?: number;
  cache_write_tokens?: number;
  reasoning_tokens?: number;
  total_tokens?: number;
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  reasoning?: number;
}

export interface AcpPromptResult {
  stopReason: AcpStopReason;
  usage?: AcpUsagePayload;
  _meta?: Record<string, unknown>;
}

export interface AcpSessionUpdatePayload {
  sessionUpdate?: string;
  kind?: string;
  content?: AcpContentBlock | { thought?: string; text?: string; [key: string]: unknown };
  toolCallId?: string;
  title?: string;
  status?: "pending" | "in_progress" | "completed" | "failed" | string;
  rawInput?: Record<string, unknown>;
  rawOutput?: unknown;
  configOptions?: AcpSessionConfigOption[];
  currentModeId?: string;
  usage?: AcpUsagePayload;
  size?: number;
  used?: number;
  _meta?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface AcpSessionUpdateNotification {
  sessionId: string;
  update: AcpSessionUpdatePayload;
}

export interface AcpPermissionOption {
  optionId: string;
  name: string;
  kind: "allow_once" | "allow_always" | "reject_once" | "reject_always" | string;
}

export interface AcpRequestPermissionParams {
  sessionId: string;
  toolCall: {
    toolCallId: string;
    title?: string;
    kind?: string;
    status?: string;
    rawInput?: Record<string, unknown>;
    locations?: Array<{ path: string; line?: number }>;
  };
  options: AcpPermissionOption[];
}

export interface AcpRequestPermissionResult {
  outcome:
    | { outcome: "selected"; optionId: string }
    | { outcome: "cancelled" };
}

export interface AcpReadTextFileParams {
  sessionId: string;
  path: string;
  line?: number;
  limit?: number;
}

export interface AcpReadTextFileResult {
  content: string;
}

export interface AcpWriteTextFileParams {
  sessionId: string;
  path: string;
  content: string;
}

export interface AcpTerminalCreateParams {
  sessionId: string;
  command: string;
  args?: string[];
  cwd?: string;
  env?: Array<{ name: string; value: string }>;
  outputByteLimit?: number;
}

export interface AcpTerminalCreateResult {
  terminalId: string;
}

export interface AcpTerminalOutputParams {
  sessionId: string;
  terminalId: string;
}

export interface AcpTerminalOutputResult {
  output: string;
  truncated: boolean;
  exitStatus?: {
    exitCode: number | null;
    signal: string | null;
  };
}

export interface AcpTerminalWaitForExitParams {
  sessionId: string;
  terminalId: string;
}

export interface AcpTerminalWaitForExitResult {
  exitCode: number | null;
  signal: string | null;
}

export interface AcpTerminalIdParams {
  sessionId: string;
  terminalId: string;
}

/** Flatten flat or grouped ACP select options into a single list. */
export function flattenConfigSelectOptions(
  options: readonly (AcpSessionConfigSelectOption | AcpSessionConfigSelectGroup)[],
): AcpSessionConfigSelectOption[] {
  const flat: AcpSessionConfigSelectOption[] = [];
  for (const item of options) {
    if ("options" in item && Array.isArray(item.options)) {
      for (const nested of item.options) {
        if (nested && typeof nested.value === "string") {
          flat.push(nested);
        }
      }
    } else if ("value" in item && typeof item.value === "string") {
      flat.push(item);
    }
  }
  return flat;
}
