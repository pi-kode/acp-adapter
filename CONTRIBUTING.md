# Contributing to @pi-kode/acp-adapter

Thank you for contributing! This guide covers local development, testing, and how to add new ACP provider adapters cleanly.

## Prerequisites

- **Node.js** `>= 22`
- **Earendil Pi** `1.5.2+` (for manual end-to-end verification in Pi)

## Local setup

```sh
git clone https://github.com/pi-kode/acp-adapter.git
cd acp-adapter
npm install --no-package-lock --ignore-scripts
```

Run tests and type checks:

```sh
npm test
npm run typecheck
```

Test locally in Pi:

```sh
pi -e .
```

## Architecture

- `src/protocol/acp-types.ts` — ACP v1 JSON-RPC 2.0 wire types (both stabilized `configOptions` / `sessionUpdate` and legacy `models` / `session/set_model`).
- `src/protocol/jsonrpc.ts` — Bidirectional line-delimited JSON-RPC 2.0 stdio transport with bounded line buffers, abort propagation, and clean teardown.
- `src/protocol/client.ts` — High-level `AcpClient` managing subprocess lifecycle, `initialize`, `authenticate`, `session/new`, `session/prompt`, `session/cancel`, `session/set_config_option`, `session/set_model`, and client-bound request dispatch.
- `src/types.ts` — Core `AcpAdapterDefinition` contract, config schema, and event bus types.
- `src/config.ts` — JSONC parser and validator for `~/.pi/agent/acp-adapters.json`.
- `src/adapters/` — Built-in adapters (`antigravity.ts`, `qwen.ts`), custom JSONC adapter builder (`custom.ts`), and `AcpAdapterRegistry` (`registry.ts`).
- `src/bridge/transcript.ts` — Converts Pi `TranscriptContext` to ACP content blocks with prefix-fingerprint delta continuity and history replay on branch/switch.
- `src/bridge/permissions.ts` — Fail-closed `session/request_permission` policy engine and Pi UI selector bridge.
- `src/bridge/workspace-handlers.ts` — Optional workspace-contained `fs/*` and bounded `terminal/*` handlers.
- `src/bridge/session-pool.ts` — Persistent ACP subprocess & session pool with auth fallback, turn configuration, idle reaping, and shutdown cleanup.
- `src/bridge/stream.ts` — Translates ACP `session/prompt` + `session/update` notifications into Pi's `AssistantMessageEventStream`.
- `src/models.ts` — Live ACP model discovery, normalization, and offline catalog persistence.
- `src/commands.ts` — `/acp` slash command (`status`, `refresh`, `reset`, `policy`, `login`).
- `src/index.ts` — Pi extension entrypoint, `pi-kode:acp-adapter:v1` event bus, and public TypeScript exports.

## Adding a new built-in ACP adapter

1. Create `src/adapters/<provider>.ts` exporting `create<Provider>Adapter()` returning an `AcpAdapterDefinition`.
2. Specify:
   - `id` (`<provider>-acp`), `name`, `description`
   - `command` and `args` to launch ACP stdio mode
   - `installHint`, `loginHint`, and `preferredAuthMethods`
   - `defaultModels` (always include a `"default"` model entry)
   - Optional hooks (`buildSessionNewMeta`, `selectModel`, `selectThinkingLevel`, `normalizeDiscoveredModel`, `extractUsage`, `formatError`) only where the provider has specific capabilities or quirks.
3. Add it to the default built-in list in `src/adapters/registry.ts` and export it from `src/index.ts`.
4. Add unit + mock-ACP integration tests in `test/adapters.test.ts` and update `README.md`.
5. Verify `npm test && npm run typecheck`.

## Coding & security guidelines

- **Zero runtime dependencies**: rely only on Node 22+ built-ins and Pi peer dependencies.
- **Never read or replay subscription tokens**: delegate all authentication and API calls to the official local ACP CLI subprocess.
- **Fail-closed defaults**: default permission policy is `"ask"` (cancelling in non-interactive mode); workspace `fs/*` handlers must canonicalize symlinks and reject paths outside `cwd`.
- **Clean subprocess teardown**: every spawned ACP subprocess and client terminal must be terminated on `session_shutdown` or `close()`.

## Releasing

Same as all `@pi-kode/*` packages: bump `package.json` version on `main` and push an annotated tag `vX.X.X-release` matching the version.
