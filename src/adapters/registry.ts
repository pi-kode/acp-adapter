import { accessSync, constants } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";
import {
  isValidProviderId,
  type AcpAdapterDefinition,
  type AcpExtensionConfig,
} from "../types.ts";
import { createAntigravityAdapter } from "./antigravity.ts";
import { applyAdapterConfigOverride, createCustomAcpAdapter } from "./custom.ts";
import { createQwenAdapter } from "./qwen.ts";

/**
 * Resolve a CLI command on PATH (or as an absolute/relative path) without spawning a shell.
 */
export function resolveExecutable(command: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (!command.trim()) return undefined;

  const isExecutable = (candidate: string): boolean => {
    try {
      accessSync(candidate, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  };

  if (isAbsolute(command) || command.includes("/") || command.includes("\\")) {
    return isExecutable(command) ? command : undefined;
  }

  const pathEnv = env.PATH ?? env.Path ?? "";
  const extensions =
    process.platform === "win32"
      ? (env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean)
      : [""];

  for (const dir of pathEnv.split(delimiter)) {
    if (!dir) continue;
    for (const ext of extensions) {
      const candidate = join(dir, `${command}${ext}`);
      if (isExecutable(candidate)) return candidate;
    }
  }
  return undefined;
}

export interface RegisteredAdapterInfo {
  adapter: AcpAdapterDefinition;
  source: "builtin" | "config" | "extension";
  hideWhenUnavailable: boolean;
}

/**
 * Extensible registry holding built-in (Antigravity, Qwen Code), config-defined,
 * and programmatically registered ACP adapters.
 */
export class AcpAdapterRegistry {
  private readonly entries = new Map<string, RegisteredAdapterInfo>();

  constructor(initialAdapters?: readonly AcpAdapterDefinition[]) {
    const builtins = initialAdapters ?? [createAntigravityAdapter(), createQwenAdapter()];
    for (const adapter of builtins) {
      this.register(adapter, "builtin");
    }
  }

  register(
    adapter: AcpAdapterDefinition,
    source: RegisteredAdapterInfo["source"] = "extension",
    hideWhenUnavailable = false,
  ): void {
    if (!isValidProviderId(adapter.id)) {
      throw new Error(`Invalid ACP adapter ID "${adapter.id}": must match [a-z0-9][a-z0-9._-]{0,99}.`);
    }
    if (!adapter.command.trim()) {
      throw new Error(`ACP adapter "${adapter.id}" must specify a non-empty command.`);
    }
    if (!adapter.defaultModels.length) {
      throw new Error(`ACP adapter "${adapter.id}" must define at least one default model.`);
    }
    this.entries.set(adapter.id, { adapter, source, hideWhenUnavailable });
  }

  unregister(id: string): boolean {
    return this.entries.delete(id);
  }

  get(id: string): AcpAdapterDefinition | undefined {
    return this.entries.get(id)?.adapter;
  }

  getInfo(id: string): RegisteredAdapterInfo | undefined {
    return this.entries.get(id);
  }

  list(): AcpAdapterDefinition[] {
    return [...this.entries.values()].map((entry) => entry.adapter);
  }

  listInfo(): RegisteredAdapterInfo[] {
    return [...this.entries.values()];
  }

  ids(): string[] {
    return [...this.entries.keys()];
  }

  /**
   * Apply `~/.pi/agent/acp-adapters.json` overrides and register any custom adapters.
   */
  applyConfig(config: AcpExtensionConfig): void {
    const globalHide = config.hideUnavailable === true;
    const globalPolicy = config.defaultPermissionPolicy;

    if (globalPolicy || globalHide) {
      for (const [id, info] of this.entries) {
        const updatedAdapter: AcpAdapterDefinition = globalPolicy
          ? { ...info.adapter, defaultPermissionPolicy: globalPolicy }
          : info.adapter;
        this.entries.set(id, {
          ...info,
          adapter: updatedAdapter,
          hideWhenUnavailable: info.hideWhenUnavailable || globalHide,
        });
      }
    }

    if (!config.adapters) return;

    for (const [id, entry] of Object.entries(config.adapters)) {
      const existing = this.entries.get(id);
      if (entry.enabled === false) {
        this.entries.delete(id);
        continue;
      }

      if (existing) {
        const merged = applyAdapterConfigOverride(existing.adapter, entry);
        this.entries.set(id, {
          adapter: merged,
          source: existing.source,
          hideWhenUnavailable: entry.hideWhenUnavailable ?? existing.hideWhenUnavailable,
        });
      } else {
        const custom = createCustomAcpAdapter(id, {
          ...entry,
          permissionPolicy: entry.permissionPolicy ?? globalPolicy,
        });
        this.register(custom, "config", entry.hideWhenUnavailable ?? globalHide);
      }
    }
  }
}
