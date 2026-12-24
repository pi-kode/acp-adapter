import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import type {
  AcpPermissionOption,
  AcpRequestPermissionParams,
  AcpRequestPermissionResult,
} from "../protocol/acp-types.ts";
import type { AcpPermissionPolicy } from "../types.ts";

const READ_ONLY_KINDS = new Set([
  "read",
  "search",
  "grep",
  "glob",
  "find",
  "list",
  "fetch",
  "think",
  "inspect",
]);

function isReadOnlyToolCall(params: AcpRequestPermissionParams): boolean {
  const kind = params.toolCall.kind?.toLowerCase() ?? "";
  if (READ_ONLY_KINDS.has(kind)) return true;
  const title = params.toolCall.title?.toLowerCase() ?? "";
  return (
    kind === "" &&
    (title.startsWith("read ") ||
      title.startsWith("list ") ||
      title.startsWith("search ") ||
      title.startsWith("grep ") ||
      title.startsWith("find "))
  );
}

function findOptionByKind(
  options: readonly AcpPermissionOption[],
  preferredKinds: readonly string[],
): AcpPermissionOption | undefined {
  for (const kind of preferredKinds) {
    const match = options.find((opt) => opt.kind === kind);
    if (match) return match;
  }
  return undefined;
}

export interface PermissionBridgeContext {
  adapterId: string;
  adapterName: string;
  getPolicy: () => AcpPermissionPolicy;
  getUI: () => ExtensionUIContext | undefined;
}

/**
 * Mediates ACP `session/request_permission` calls according to the active policy
 * and interactive Pi UI, with session-scoped allow-always / reject-always memory.
 */
export class AcpPermissionMediator {
  private readonly sessionDecisions = new Map<string, "allow" | "reject">();

  clearSession(sessionId?: string): void {
    if (!sessionId) {
      this.sessionDecisions.clear();
      return;
    }
    const prefix = `${sessionId}:`;
    for (const key of this.sessionDecisions.keys()) {
      if (key.startsWith(prefix)) this.sessionDecisions.delete(key);
    }
  }

  async handleRequest(
    params: AcpRequestPermissionParams,
    ctx: PermissionBridgeContext,
  ): Promise<AcpRequestPermissionResult> {
    const options = Array.isArray(params.options) ? params.options : [];
    if (options.length === 0) {
      return { outcome: { outcome: "cancelled" } };
    }

    const policy = ctx.getPolicy();

    if (policy === "auto-approve") {
      const allow = findOptionByKind(options, ["allow_once", "allow_always"]) ?? options[0];
      return { outcome: { outcome: "selected", optionId: allow.optionId } };
    }

    if (policy === "auto-reject") {
      const reject = findOptionByKind(options, ["reject_once", "reject_always"]);
      return reject
        ? { outcome: { outcome: "selected", optionId: reject.optionId } }
        : { outcome: { outcome: "cancelled" } };
    }

    if (policy === "allow-reads" && isReadOnlyToolCall(params)) {
      const allow = findOptionByKind(options, ["allow_once", "allow_always"]);
      if (allow) return { outcome: { outcome: "selected", optionId: allow.optionId } };
    }

    const decisionKey = `${params.sessionId}:${params.toolCall.kind ?? params.toolCall.title ?? "tool"}`;
    const remembered = this.sessionDecisions.get(decisionKey);
    if (remembered === "allow") {
      const allow = findOptionByKind(options, ["allow_once", "allow_always"]);
      if (allow) return { outcome: { outcome: "selected", optionId: allow.optionId } };
    } else if (remembered === "reject") {
      const reject = findOptionByKind(options, ["reject_once", "reject_always"]);
      return reject
        ? { outcome: { outcome: "selected", optionId: reject.optionId } }
        : { outcome: { outcome: "cancelled" } };
    }

    const ui = ctx.getUI();
    if (!ui) {
      // Non-interactive / headless mode: fail closed unless policy explicitly auto-approved.
      return { outcome: { outcome: "cancelled" } };
    }

    const label = params.toolCall.title?.trim() || params.toolCall.kind || params.toolCall.toolCallId;
    const location = params.toolCall.locations?.[0]?.path;
    const title = location
      ? `${ctx.adapterName} requests permission: ${label} (${location})`
      : `${ctx.adapterName} requests permission: ${label}`;

    const labels = options.map((opt) => opt.name || opt.kind);
    const cancelLabel = "Cancel";
    const selected = await ui.select(title, [...labels, cancelLabel]);

    if (!selected || selected === cancelLabel) {
      return { outcome: { outcome: "cancelled" } };
    }

    const chosenIndex = labels.indexOf(selected);
    const chosen = chosenIndex >= 0 ? options[chosenIndex] : undefined;
    if (!chosen) {
      return { outcome: { outcome: "cancelled" } };
    }

    if (chosen.kind === "allow_always") {
      this.sessionDecisions.set(decisionKey, "allow");
    } else if (chosen.kind === "reject_always") {
      this.sessionDecisions.set(decisionKey, "reject");
    }

    return { outcome: { outcome: "selected", optionId: chosen.optionId } };
  }
}
