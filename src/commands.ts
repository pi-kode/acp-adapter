import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { resolveExecutable, type AcpAdapterRegistry } from "./adapters/registry.ts";
import type { AcpSessionPool } from "./bridge/session-pool.ts";
import {
  isValidProviderId,
  type AcpAdapterDefinition,
  type AcpPermissionPolicy,
} from "./types.ts";

const VALID_POLICIES: readonly AcpPermissionPolicy[] = [
  "ask",
  "allow-reads",
  "auto-approve",
  "auto-reject",
];

const REFRESH_TIMEOUT_MS = 35_000;

export interface AcpCommandContext {
  registry: AcpAdapterRegistry;
  pool: AcpSessionPool;
  getPolicy: (adapter: AcpAdapterDefinition) => AcpPermissionPolicy;
  setPolicy: (adapterId: string, policy: AcpPermissionPolicy) => void;
  lifetimeSignal: AbortSignal;
}

function formatStatusLines(cmdCtx: AcpCommandContext, ctx: ExtensionCommandContext): string[] {
  const infos = cmdCtx.registry.listInfo();
  if (infos.length === 0) {
    return ["No ACP adapters are currently registered."];
  }

  const activeByAdapter = new Map<string, number>();
  for (const active of cmdCtx.pool.listActive()) {
    activeByAdapter.set(active.adapterId, (activeByAdapter.get(active.adapterId) ?? 0) + 1);
  }

  const lines: string[] = ["ACP Adapters:"];
  for (const info of infos) {
    const { adapter } = info;
    const resolved = resolveExecutable(adapter.command);
    const cliStatus = resolved ? `ready (${resolved})` : `missing ("${adapter.command}" not on PATH)`;
    const modelCount = ctx.modelRegistry.getProvider(adapter.id)?.getModels().length ?? adapter.defaultModels.length;
    const sessions = activeByAdapter.get(adapter.id) ?? 0;
    const policy = cmdCtx.getPolicy(adapter);

    lines.push(
      `• ${adapter.id} [${info.source}] — ${adapter.name}`,
      `  CLI: ${adapter.command} ${adapter.args.join(" ")} | ${cliStatus}`,
      `  Models: ${modelCount} | Active sessions: ${sessions} | Policy: ${policy}`,
    );
    if (!resolved) {
      lines.push(`  Install: ${adapter.installHint}`);
    }
  }
  return lines;
}

async function handleRefresh(
  targetId: string | undefined,
  cmdCtx: AcpCommandContext,
  ctx: ExtensionCommandContext,
): Promise<void> {
  if (targetId && !isValidProviderId(targetId)) {
    ctx.ui.notify("Usage: /acp refresh [adapter-id]", "warning");
    return;
  }

  const targets = targetId ? [cmdCtx.registry.get(targetId)].filter(Boolean) as AcpAdapterDefinition[] : cmdCtx.registry.list();
  if (targets.length === 0) {
    ctx.ui.notify(
      targetId
        ? `Unknown ACP adapter "${targetId}". Run /acp status to see registered adapters.`
        : "No ACP adapters are registered.",
      "warning",
    );
    return;
  }

  await ctx.waitForIdle();
  const signal = AbortSignal.any([cmdCtx.lifetimeSignal, AbortSignal.timeout(REFRESH_TIMEOUT_MS)]);
  const providerIds = targets.map((a) => a.id);
  const result = await ctx.modelRegistry.refresh({
    providers: providerIds,
    allowNetwork: true,
    force: true,
    signal,
  });

  const lines: string[] = [];
  for (const adapter of targets) {
    const err = result.errors.get(adapter.id);
    if (err) {
      lines.push(`${adapter.id}: refresh failed (${err.message})`);
    } else if (result.aborted) {
      lines.push(`${adapter.id}: refresh interrupted`);
    } else {
      const count = ctx.modelRegistry.getProvider(adapter.id)?.getModels().length ?? 0;
      lines.push(`${adapter.id}: discovered ${count} chat model(s). Select with /model.`);
    }
  }
  ctx.ui.notify(lines.join("\n"), result.errors.size > 0 ? "warning" : "info");
}

async function handlePolicy(
  args: string[],
  cmdCtx: AcpCommandContext,
  ctx: ExtensionCommandContext,
): Promise<void> {
  let adapterId = args[0];
  let policyArg = args[1] as AcpPermissionPolicy | undefined;

  if (!adapterId) {
    if (!ctx.hasUI) {
      ctx.ui.notify("Usage: /acp policy <adapter-id> <ask|allow-reads|auto-approve|auto-reject>", "warning");
      return;
    }
    const ids = cmdCtx.registry.ids();
    if (ids.length === 0) {
      ctx.ui.notify("No ACP adapters are registered.", "warning");
      return;
    }
    const picked = await ctx.ui.select("Select ACP adapter to configure permission policy", ids);
    if (!picked) return;
    adapterId = picked;
  }

  const adapter = cmdCtx.registry.get(adapterId);
  if (!adapter) {
    ctx.ui.notify(`Unknown ACP adapter "${adapterId}".`, "warning");
    return;
  }

  if (!policyArg) {
    if (!ctx.hasUI) {
      ctx.ui.notify(`${adapter.id} permission policy: ${cmdCtx.getPolicy(adapter)}`, "info");
      return;
    }
    const current = cmdCtx.getPolicy(adapter);
    const picked = await ctx.ui.select(
      `Permission policy for ${adapter.name} (current: ${current})`,
      [...VALID_POLICIES],
    );
    if (!picked) return;
    policyArg = picked as AcpPermissionPolicy;
  }

  if (!VALID_POLICIES.includes(policyArg)) {
    ctx.ui.notify(`Invalid policy "${policyArg}". Choose: ${VALID_POLICIES.join(", ")}.`, "warning");
    return;
  }

  cmdCtx.setPolicy(adapter.id, policyArg);
  ctx.ui.notify(`${adapter.name} permission policy set to "${policyArg}" for this Pi session.`, "info");
}

function handleLoginHint(
  targetId: string | undefined,
  cmdCtx: AcpCommandContext,
  ctx: ExtensionCommandContext,
): void {
  const targets = targetId
    ? [cmdCtx.registry.get(targetId)].filter(Boolean) as AcpAdapterDefinition[]
    : cmdCtx.registry.list();
  if (targets.length === 0) {
    ctx.ui.notify(`Unknown ACP adapter "${targetId ?? ""}".`, "warning");
    return;
  }
  const lines = targets.map((adapter) => `• ${adapter.name} (${adapter.id}): ${adapter.loginHint}`);
  ctx.ui.notify(lines.join("\n"), "info");
}

export function registerAcpCommands(pi: ExtensionAPI, cmdCtx: AcpCommandContext): void {
  const subcommands = ["status", "refresh", "reset", "policy", "login"] as const;

  pi.registerCommand("acp", {
    description: "Inspect and manage ACP subscription adapters (status, refresh, reset, policy, login)",
    getArgumentCompletions(prefix) {
      const parts = prefix.trimStart().split(/\s+/);
      if (parts.length <= 1) {
        const needle = parts[0] ?? "";
        return subcommands
          .filter((cmd) => cmd.startsWith(needle))
          .map((cmd) => ({ value: cmd, label: cmd }));
      }
      const sub = parts[0];
      const second = parts[1] ?? "";
      if (parts.length === 2 && (sub === "refresh" || sub === "reset" || sub === "policy" || sub === "login")) {
        return cmdCtx.registry
          .ids()
          .filter((id) => id.startsWith(second))
          .map((id) => ({ value: `${sub} ${id}`, label: id }));
      }
      if (parts.length === 3 && sub === "policy") {
        const third = parts[2] ?? "";
        return VALID_POLICIES.filter((p) => p.startsWith(third)).map((p) => ({
          value: `policy ${second} ${p}`,
          label: p,
        }));
      }
      return null;
    },
    async handler(rawArgs, ctx) {
      const tokens = rawArgs.trim().split(/\s+/).filter(Boolean);
      const sub = (tokens[0] ?? "status").toLowerCase();

      switch (sub) {
        case "status": {
          ctx.ui.notify(formatStatusLines(cmdCtx, ctx).join("\n"), "info");
          return;
        }
        case "refresh": {
          await handleRefresh(tokens[1], cmdCtx, ctx);
          return;
        }
        case "reset": {
          const target = tokens[1];
          if (target && !cmdCtx.registry.get(target)) {
            ctx.ui.notify(`Unknown ACP adapter "${target}".`, "warning");
            return;
          }
          await ctx.waitForIdle();
          const closed = await cmdCtx.pool.reset(target);
          ctx.ui.notify(
            target
              ? `Reset ${closed} active ACP session(s) for ${target}.`
              : `Reset ${closed} active ACP session(s).`,
            "info",
          );
          return;
        }
        case "policy": {
          await handlePolicy(tokens.slice(1), cmdCtx, ctx);
          return;
        }
        case "login": {
          handleLoginHint(tokens[1], cmdCtx, ctx);
          return;
        }
        default: {
          ctx.ui.notify(
            "Usage: /acp <status | refresh [id] | reset [id] | policy [id] [policy] | login [id]>",
            "warning",
          );
        }
      }
    },
  });
}
