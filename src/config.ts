import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  isValidProviderId,
  type AcpAdapterConfigEntry,
  type AcpExtensionConfig,
  type AcpModelDescriptor,
  type AcpPermissionPolicy,
} from "./types.ts";

export const ACP_CONFIG_FILENAME = "acp-adapters.json";

const VALID_POLICIES = new Set<AcpPermissionPolicy>(["ask", "allow-reads", "auto-approve", "auto-reject"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Strip `//` line comments, `/* ... *\/` block comments, and trailing commas
 * outside JSON string literals (matching Pi's JSONC config style).
 */
export function stripJsonc(text: string): string {
  let out = "";
  let inString = false;
  let escaped = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const next = text[i + 1];

    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === "\"") {
        inString = false;
      }
      continue;
    }

    if (ch === "\"") {
      inString = true;
      out += ch;
      continue;
    }

    if (ch === "/" && next === "/") {
      i += 2;
      while (i < text.length && text[i] !== "\n") i++;
      if (i < text.length) out += "\n";
      continue;
    }

    if (ch === "/" && next === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++;
      i++; // advance past '/'
      continue;
    }

    out += ch;
  }

  // Strip trailing commas before '}' or ']' outside strings.
  let cleaned = "";
  inString = false;
  escaped = false;
  for (let i = 0; i < out.length; i++) {
    const ch = out[i];
    if (inString) {
      cleaned += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === "\"") inString = false;
      continue;
    }
    if (ch === "\"") {
      inString = true;
      cleaned += ch;
      continue;
    }
    if (ch === ",") {
      let j = i + 1;
      while (j < out.length && /\s/.test(out[j])) j++;
      if (out[j] === "}" || out[j] === "]") {
        continue;
      }
    }
    cleaned += ch;
  }
  return cleaned;
}

function parsePermissionPolicy(value: unknown, field: string): AcpPermissionPolicy {
  if (typeof value !== "string" || !VALID_POLICIES.has(value as AcpPermissionPolicy)) {
    throw new Error(`Invalid ${field}: expected one of "ask", "allow-reads", "auto-approve", "auto-reject".`);
  }
  return value as AcpPermissionPolicy;
}

function parseStringArray(value: unknown, field: string): string[] {
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) {
    throw new Error(`Invalid ${field}: expected an array of strings.`);
  }
  return [...value];
}

function parseStringRecord(value: unknown, field: string): Record<string, string> {
  if (!isRecord(value)) {
    throw new Error(`Invalid ${field}: expected a JSON object of string values.`);
  }
  const result: Record<string, string> = {};
  for (const [k, v] of Object.entries(value)) {
    if (typeof v !== "string") {
      throw new Error(`Invalid ${field}.${k}: expected a string value.`);
    }
    result[k] = v;
  }
  return result;
}

function parseModels(value: unknown, adapterId: string): Partial<AcpModelDescriptor>[] {
  if (!Array.isArray(value)) {
    throw new Error(`Invalid adapters.${adapterId}.models: expected an array.`);
  }
  const models: Partial<AcpModelDescriptor>[] = [];
  for (const entry of value) {
    if (!isRecord(entry) || typeof entry.id !== "string" || !entry.id.trim()) {
      throw new Error(`Invalid model in adapters.${adapterId}.models: each model must have a non-empty string "id".`);
    }
    const model: Partial<AcpModelDescriptor> = { id: entry.id.trim() };
    if (typeof entry.name === "string" && entry.name.trim()) model.name = entry.name.trim();
    if (typeof entry.reasoning === "boolean") model.reasoning = entry.reasoning;
    if (Array.isArray(entry.input)) {
      const modalities = entry.input.filter((m): m is "text" | "image" => m === "text" || m === "image");
      if (modalities.length > 0) model.input = [...new Set(modalities)];
    }
    if (typeof entry.contextWindow === "number" && Number.isInteger(entry.contextWindow) && entry.contextWindow > 0) {
      model.contextWindow = entry.contextWindow;
    }
    if (typeof entry.maxTokens === "number" && Number.isInteger(entry.maxTokens) && entry.maxTokens > 0) {
      model.maxTokens = entry.maxTokens;
    }
    models.push(model);
  }
  return models;
}

function parseAdapterEntry(id: string, raw: unknown): AcpAdapterConfigEntry {
  if (!isValidProviderId(id)) {
    throw new Error(`Invalid ACP adapter ID "${id}": must match [a-z0-9][a-z0-9._-]{0,99}.`);
  }
  if (!isRecord(raw)) {
    throw new Error(`Invalid adapters.${id}: expected an object.`);
  }

  const entry: AcpAdapterConfigEntry = {};
  if (raw.enabled !== undefined) {
    if (typeof raw.enabled !== "boolean") throw new Error(`Invalid adapters.${id}.enabled: expected boolean.`);
    entry.enabled = raw.enabled;
  }
  if (raw.hideWhenUnavailable !== undefined) {
    if (typeof raw.hideWhenUnavailable !== "boolean") {
      throw new Error(`Invalid adapters.${id}.hideWhenUnavailable: expected boolean.`);
    }
    entry.hideWhenUnavailable = raw.hideWhenUnavailable;
  }
  if (raw.name !== undefined) {
    if (typeof raw.name !== "string" || !raw.name.trim()) {
      throw new Error(`Invalid adapters.${id}.name: expected non-empty string.`);
    }
    entry.name = raw.name.trim();
  }
  if (raw.description !== undefined) {
    if (typeof raw.description !== "string") {
      throw new Error(`Invalid adapters.${id}.description: expected string.`);
    }
    entry.description = raw.description.trim();
  }
  if (raw.command !== undefined) {
    if (typeof raw.command !== "string" || !raw.command.trim()) {
      throw new Error(`Invalid adapters.${id}.command: expected non-empty string.`);
    }
    entry.command = raw.command.trim();
  }
  if (raw.args !== undefined) {
    entry.args = parseStringArray(raw.args, `adapters.${id}.args`);
  }
  if (raw.env !== undefined) {
    entry.env = parseStringRecord(raw.env, `adapters.${id}.env`);
  }
  if (raw.installHint !== undefined) {
    if (typeof raw.installHint !== "string") throw new Error(`Invalid adapters.${id}.installHint: expected string.`);
    entry.installHint = raw.installHint;
  }
  if (raw.loginHint !== undefined) {
    if (typeof raw.loginHint !== "string") throw new Error(`Invalid adapters.${id}.loginHint: expected string.`);
    entry.loginHint = raw.loginHint;
  }
  if (raw.preferredAuthMethods !== undefined) {
    entry.preferredAuthMethods = parseStringArray(raw.preferredAuthMethods, `adapters.${id}.preferredAuthMethods`);
  }
  if (raw.permissionPolicy !== undefined) {
    entry.permissionPolicy = parsePermissionPolicy(raw.permissionPolicy, `adapters.${id}.permissionPolicy`);
  }
  if (raw.forwardSystemPrompt !== undefined) {
    if (typeof raw.forwardSystemPrompt !== "boolean") {
      throw new Error(`Invalid adapters.${id}.forwardSystemPrompt: expected boolean.`);
    }
    entry.forwardSystemPrompt = raw.forwardSystemPrompt;
  }
  if (raw.clientCapabilities !== undefined) {
    if (!isRecord(raw.clientCapabilities)) {
      throw new Error(`Invalid adapters.${id}.clientCapabilities: expected object.`);
    }
    const caps: AcpAdapterConfigEntry["clientCapabilities"] = {};
    if (isRecord(raw.clientCapabilities.fs)) {
      caps.fs = {
        readTextFile: raw.clientCapabilities.fs.readTextFile === true,
        writeTextFile: raw.clientCapabilities.fs.writeTextFile === true,
      };
    }
    if (typeof raw.clientCapabilities.terminal === "boolean") {
      caps.terminal = raw.clientCapabilities.terminal;
    }
    entry.clientCapabilities = caps;
  }
  if (raw.models !== undefined) {
    entry.models = parseModels(raw.models, id);
  }
  return entry;
}

export function parseAcpConfig(text: string): AcpExtensionConfig {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripJsonc(text));
  } catch {
    throw new Error(`Invalid JSON syntax in ${ACP_CONFIG_FILENAME}.`);
  }
  if (!isRecord(parsed)) {
    throw new Error(`${ACP_CONFIG_FILENAME} must contain a JSON object.`);
  }

  const config: AcpExtensionConfig = {};
  if (parsed.defaultPermissionPolicy !== undefined) {
    config.defaultPermissionPolicy = parsePermissionPolicy(parsed.defaultPermissionPolicy, "defaultPermissionPolicy");
  }
  if (parsed.hideUnavailable !== undefined) {
    if (typeof parsed.hideUnavailable !== "boolean") {
      throw new Error("Invalid hideUnavailable: expected boolean.");
    }
    config.hideUnavailable = parsed.hideUnavailable;
  }
  if (parsed.showToolActivity !== undefined) {
    if (typeof parsed.showToolActivity !== "boolean") {
      throw new Error("Invalid showToolActivity: expected boolean.");
    }
    config.showToolActivity = parsed.showToolActivity;
  }
  if (parsed.idleTimeoutMs !== undefined) {
    if (typeof parsed.idleTimeoutMs !== "number" || !Number.isFinite(parsed.idleTimeoutMs) || parsed.idleTimeoutMs < 0) {
      throw new Error("Invalid idleTimeoutMs: expected a non-negative number.");
    }
    config.idleTimeoutMs = parsed.idleTimeoutMs;
  }
  if (parsed.adapters !== undefined) {
    if (!isRecord(parsed.adapters)) {
      throw new Error("Invalid adapters: expected a JSON object keyed by provider ID.");
    }
    config.adapters = {};
    for (const [id, rawEntry] of Object.entries(parsed.adapters)) {
      config.adapters[id] = parseAdapterEntry(id, rawEntry);
    }
  }
  return config;
}

export async function loadAcpConfig(agentDir: string): Promise<AcpExtensionConfig> {
  const filePath = join(agentDir, ACP_CONFIG_FILENAME);
  try {
    const content = await readFile(filePath, "utf8");
    return parseAcpConfig(content);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return {};
    }
    throw err;
  }
}
