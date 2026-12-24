# @pi-kode/acp-adapter

An extensible **Agent Client Protocol (ACP)** provider adapter extension for **Earendil Pi (1.5.2+)**.

Use subscriptions from AI coding CLIs that do not allow direct OAuth/subscription API replay inside Pi—starting with **Google Antigravity (`agy acp`)** and **Qwen Code (`qwen --acp`)**—through their official local ACP stdio servers, with a clean adapter architecture for adding any future ACP agent.

## Built-in Providers

| Provider ID | Display Name | CLI Command | Subscription Auth |
| --- | --- | --- | --- |
| `antigravity-acp` | Antigravity (ACP) | `agy acp` | `agy acp --login` (or `agy`) |
| `qwen-acp` | Qwen Code (ACP) | `qwen --acp` | `qwen` (Qwen OAuth / subscription login) |

No raw subscription OAuth tokens are ever read from disk, copied, or sent to third-party endpoints—all model calls stay inside the official local ACP CLI server.

## Capabilities

- **Native Pi provider integration** — Registers each ACP adapter via `pi.registerProvider(...)` so models appear directly in `/model` and compose with Pi's `models.json` `modelOverrides`.
- **Stateful ACP sessions & seamless mid-session switching** — Reuses active ACP sessions across turns (sending only new delta messages) and automatically replays conversation history when branching, rewinding, compacting, or switching from another Pi provider mid-conversation.
- **Live model & thinking-level mapping** — Discovers models exposed by your subscription via ACP `session/new` (`configOptions` category `"model"` and legacy `models.availableModels`), persists catalogs offline through Pi's model store, and maps Pi's `/thinking` levels to ACP effort/thought config options.
- **Streaming thoughts, text, usage, and tool activity** — Streams `agent_thought_chunk` and `agent_message_chunk` into Pi's `AssistantMessageEventStream`, surfaces ACP tool activity in Pi's working indicator, extracts token usage (including Antigravity `turnUsage`), and forwards Pi aborts to `session/cancel`.
- **Interactive permission mediation** — Handles `session/request_permission` fail-closed via Pi's interactive selector (`ask` by default), with configurable `allow-reads`, `auto-approve`, `auto-reject` policies and session-scoped `allow_always` / `reject_always` memory.
- **Optional workspace-contained client tools** — If enabled in adapter config (`clientCapabilities`), safely serves `fs/read_text_file`, `fs/write_text_file` (with symlink canonicalization inside the workspace root), and `terminal/*` (bounded buffers, clean disposal on shutdown).
- **Three-tier extensibility** — Add future ACP agents via `~/.pi/agent/acp-adapters.json` (zero code), via Pi's `pi-kode:acp-adapter:v1` event bus from another extension, or by implementing `AcpAdapterDefinition` in TypeScript.

## Prerequisites

1. **Earendil Pi** `1.5.2+` and **Node.js** `>= 22`.
2. Install and sign in to whichever CLI subscription(s) you want to use:
   - **Antigravity**: install `agy` and run `agy acp --login` (or `agy`).
   - **Qwen Code**: install `npm install -g @qwen-code/qwen-code` and run `qwen` to complete login.

## Install

Install from npm:

```sh
pi install npm:@pi-kode/acp-adapter
```

Or install locally from a checkout:

```sh
pi install ./acp-adapter
```

Or try in a one-off session:

```sh
pi -e ./acp-adapter
```

Then run `/acp refresh` to discover the live models available to your subscription(s), and choose a model with `/model`.

## Commands

```text
/acp status                                      Show registered ACP adapters, CLI status, models, sessions & policies
/acp refresh [adapter-id]                        Discover live subscription models from ACP server(s)
/acp reset [adapter-id]                          Close active ACP subprocesses and start fresh sessions
/acp policy [adapter-id] [policy]                View or change runtime permission policy (ask|allow-reads|auto-approve|auto-reject)
/acp login [adapter-id]                          Show CLI login instructions for an adapter
```

## Configuration (`~/.pi/agent/acp-adapters.json`)

Optional JSONC file (`//` comments and trailing commas supported) to customize built-in adapters or declare brand-new ACP agents without writing code:

```jsonc
{
  // Global default permission policy: "ask" | "allow-reads" | "auto-approve" | "auto-reject"
  "defaultPermissionPolicy": "ask",
  // Set true to hide adapters from /model if their CLI binary is not on PATH
  "hideUnavailable": false,
  // Show live ACP tool call progress in Pi's working indicator
  "showToolActivity": true,
  // Close idle ACP subprocesses after 15 minutes (0 disables)
  "idleTimeoutMs": 900000,

  "adapters": {
    // Customize built-in Antigravity adapter
    "antigravity-acp": {
      "args": ["acp", "--sandbox"],
      "permissionPolicy": "allow-reads"
    },

    // Example: run Qwen Code via npx if not installed globally
    "qwen-acp": {
      "command": "npx",
      "args": ["-y", "@qwen-code/qwen-code", "--acp"]
    },

    // Example: add any future ACP-compatible CLI agent
    "goose-acp": {
      "name": "Goose (ACP)",
      "command": "goose",
      "args": ["acp"],
      "permissionPolicy": "ask"
    }
  }
}
```

Set `"enabled": false` under `adapters.<id>` to disable a built-in adapter.

## Extending Programmatically (For Future ACP Adapters)

### 1. From another Pi extension via EventBus

Any Pi extension can register a custom `AcpAdapterDefinition` without modifying this package:

```ts
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { ACP_EXTENSION_EVENT, type AcpAdapterDefinition } from "@pi-kode/acp-adapter";

const myAgentAdapter: AcpAdapterDefinition = {
  id: "my-agent-acp",
  name: "My Agent (ACP)",
  description: "My Agent subscription via ACP",
  command: "my-agent",
  args: ["acp"],
  installHint: "Install my-agent CLI.",
  loginHint: "Run `my-agent login` in your terminal.",
  defaultModels: [
    {
      id: "default",
      name: "My Agent Default",
      reasoning: true,
      input: ["text", "image"],
      contextWindow: 200_000,
      maxTokens: 32_768,
    },
  ],
};

export default function (pi: ExtensionAPI) {
  pi.events.emit(ACP_EXTENSION_EVENT, { adapter: myAgentAdapter });
}
```

### 2. Adding a built-in adapter to `@pi-kode/acp-adapter`

See [CONTRIBUTING.md](./CONTRIBUTING.md) for the step-by-step adapter authoring guide, architecture overview, and test instructions.
