import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import type {
  AcpReadTextFileParams,
  AcpReadTextFileResult,
  AcpTerminalCreateParams,
  AcpTerminalCreateResult,
  AcpTerminalIdParams,
  AcpTerminalOutputParams,
  AcpTerminalOutputResult,
  AcpTerminalWaitForExitParams,
  AcpTerminalWaitForExitResult,
  AcpWriteTextFileParams,
} from "../protocol/acp-types.ts";
import type { AcpClientHandlers } from "../protocol/client.ts";

const DEFAULT_TERMINAL_OUTPUT_LIMIT = 256 * 1024; // 256 KiB
const MAX_TERMINAL_OUTPUT_LIMIT = 4 * 1024 * 1024; // 4 MiB

interface ManagedTerminal {
  id: string;
  child: ChildProcess;
  output: string;
  truncated: boolean;
  maxBytes: number;
  exited: boolean;
  exitCode: number | null;
  signal: string | null;
  exitPromise: Promise<{ exitCode: number | null; signal: string | null }>;
}

/**
 * Resolve a target path and ensure it stays strictly inside `workspaceRoot`
 * after symlink canonicalization (fail-closed against path traversal).
 */
async function resolveContainedPath(workspaceRoot: string, targetPath: string, allowMissingLeaf: boolean): Promise<string> {
  const rootReal = await realpath(workspaceRoot);
  const candidate = isAbsolute(targetPath) ? resolve(targetPath) : resolve(rootReal, targetPath);

  let resolvedReal: string;
  try {
    resolvedReal = await realpath(candidate);
  } catch (err) {
    if (!allowMissingLeaf || (err as NodeJS.ErrnoException).code !== "ENOENT") {
      throw err;
    }
    // Walk up until we find an existing ancestor to canonicalize.
    let ancestor = dirname(candidate);
    const tail: string[] = [candidate.slice(ancestor.length).replace(/^[/\\]+/, "")];
    while (true) {
      try {
        const ancestorReal = await realpath(ancestor);
        resolvedReal = resolve(ancestorReal, ...tail.reverse());
        break;
      } catch (ancestorErr) {
        const parent = dirname(ancestor);
        if (parent === ancestor || (ancestorErr as NodeJS.ErrnoException).code !== "ENOENT") {
          throw ancestorErr;
        }
        tail.push(ancestor.slice(parent.length).replace(/^[/\\]+/, ""));
        ancestor = parent;
      }
    }
  }

  const rel = relative(rootReal, resolvedReal);
  if (rel.startsWith("..") || isAbsolute(rel)) {
    throw new Error(`Access denied: path resolves outside workspace root.`);
  }
  return resolvedReal;
}

/**
 * Safe, workspace-contained ACP client handlers for optional `fs/*` and `terminal/*`
 * capabilities when an adapter or user enables them in `clientCapabilities`.
 */
export class AcpWorkspaceHandlers {
  private readonly workspaceRoot: string;
  private readonly terminals = new Map<string, ManagedTerminal>();

  constructor(workspaceRoot: string) {
    this.workspaceRoot = resolve(workspaceRoot);
  }

  toClientHandlers(capabilities?: {
    fs?: { readTextFile?: boolean; writeTextFile?: boolean };
    terminal?: boolean;
  }): Partial<AcpClientHandlers> {
    const handlers: Partial<AcpClientHandlers> = {};
    if (capabilities?.fs?.readTextFile) {
      handlers.readTextFile = (params) => this.readTextFile(params);
    }
    if (capabilities?.fs?.writeTextFile) {
      handlers.writeTextFile = (params) => this.writeTextFile(params);
    }
    if (capabilities?.terminal) {
      handlers.terminalCreate = (params) => this.terminalCreate(params);
      handlers.terminalOutput = (params) => this.terminalOutput(params);
      handlers.terminalWaitForExit = (params) => this.terminalWaitForExit(params);
      handlers.terminalKill = (params) => this.terminalKill(params);
      handlers.terminalRelease = (params) => this.terminalRelease(params);
    }
    return handlers;
  }

  async readTextFile(params: AcpReadTextFileParams): Promise<AcpReadTextFileResult> {
    const target = await resolveContainedPath(this.workspaceRoot, params.path, false);
    const raw = await readFile(target, "utf8");
    if (params.line === undefined && params.limit === undefined) {
      return { content: raw };
    }
    const lines = raw.split(/\r?\n/);
    const startIdx = Math.max(0, (params.line ?? 1) - 1);
    const slice = params.limit !== undefined ? lines.slice(startIdx, startIdx + Math.max(0, params.limit)) : lines.slice(startIdx);
    return { content: slice.join("\n") };
  }

  async writeTextFile(params: AcpWriteTextFileParams): Promise<void> {
    const target = await resolveContainedPath(this.workspaceRoot, params.path, true);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, params.content, "utf8");
  }

  async terminalCreate(params: AcpTerminalCreateParams): Promise<AcpTerminalCreateResult> {
    const cwd = params.cwd
      ? await resolveContainedPath(this.workspaceRoot, params.cwd, false)
      : this.workspaceRoot;

    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const pair of params.env ?? []) {
      env[pair.name] = pair.value;
    }

    const maxBytes = Math.min(
      MAX_TERMINAL_OUTPUT_LIMIT,
      Math.max(1024, params.outputByteLimit ?? DEFAULT_TERMINAL_OUTPUT_LIMIT),
    );

    const child = spawn(params.command, params.args ?? [], {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const id = `term_${randomUUID().slice(0, 12)}`;
    let resolveExit!: (status: { exitCode: number | null; signal: string | null }) => void;
    const exitPromise = new Promise<{ exitCode: number | null; signal: string | null }>((resolve) => {
      resolveExit = resolve;
    });

    const terminal: ManagedTerminal = {
      id,
      child,
      output: "",
      truncated: false,
      maxBytes,
      exited: false,
      exitCode: null,
      signal: null,
      exitPromise,
    };

    const appendOutput = (chunk: Buffer | string) => {
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      const combined = terminal.output + text;
      if (Buffer.byteLength(combined, "utf8") > terminal.maxBytes) {
        terminal.output = combined.slice(-terminal.maxBytes);
        terminal.truncated = true;
      } else {
        terminal.output = combined;
      }
    };

    child.stdout?.on("data", appendOutput);
    child.stderr?.on("data", appendOutput);

    child.once("error", (err) => {
      appendOutput(`\n[terminal error: ${err.message}]\n`);
      if (!terminal.exited) {
        terminal.exited = true;
        terminal.exitCode = 1;
        resolveExit({ exitCode: 1, signal: null });
      }
    });

    child.once("exit", (code, sig) => {
      if (!terminal.exited) {
        terminal.exited = true;
        terminal.exitCode = code;
        terminal.signal = sig;
        resolveExit({ exitCode: code, signal: sig });
      }
    });

    this.terminals.set(id, terminal);
    return { terminalId: id };
  }

  async terminalOutput(params: AcpTerminalOutputParams): Promise<AcpTerminalOutputResult> {
    const terminal = this.requireTerminal(params.terminalId);
    return {
      output: terminal.output,
      truncated: terminal.truncated,
      ...(terminal.exited
        ? { exitStatus: { exitCode: terminal.exitCode, signal: terminal.signal } }
        : {}),
    };
  }

  async terminalWaitForExit(params: AcpTerminalWaitForExitParams): Promise<AcpTerminalWaitForExitResult> {
    const terminal = this.requireTerminal(params.terminalId);
    return terminal.exitPromise;
  }

  async terminalKill(params: AcpTerminalIdParams): Promise<void> {
    const terminal = this.requireTerminal(params.terminalId);
    if (!terminal.exited && !terminal.child.killed) {
      terminal.child.kill("SIGTERM");
    }
  }

  async terminalRelease(params: AcpTerminalIdParams): Promise<void> {
    const terminal = this.terminals.get(params.terminalId);
    if (!terminal) return;
    this.terminals.delete(params.terminalId);
    if (!terminal.exited && !terminal.child.killed) {
      terminal.child.kill("SIGTERM");
    }
  }

  disposeAll(): void {
    for (const terminal of this.terminals.values()) {
      if (!terminal.exited && !terminal.child.killed) {
        try {
          terminal.child.kill("SIGKILL");
        } catch {
          // Ignore errors on already-exited processes.
        }
      }
    }
    this.terminals.clear();
  }

  private requireTerminal(terminalId: string): ManagedTerminal {
    const terminal = this.terminals.get(terminalId);
    if (!terminal) {
      throw new Error(`Unknown ACP terminal ID: ${terminalId}`);
    }
    return terminal;
  }
}
