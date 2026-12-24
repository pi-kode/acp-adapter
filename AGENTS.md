# AGENTS.md

Standalone `pi` extension providing extensible Agent Client Protocol (ACP) provider adapters (starting with Antigravity `agy acp` and Qwen Code `qwen --acp`).

## Setup commands

- Install deps: `npm install --no-package-lock --ignore-scripts`
- Build:        none — TypeScript runs directly via Node 22+ type stripping and `pi`'s extension loader
- Test:         `npm test` (`node --experimental-strip-types --test test/*.test.ts`)
- Typecheck:    `npm run typecheck` (`tsc --noEmit`)

## Code style

- TypeScript strict mode (`tsconfig.json`), ESM syntax, explicit `.ts` extensions on relative imports
- Keep runtime dependencies at zero (Node 22+ built-ins + `@earendil-works/pi-ai` / `@earendil-works/pi-coding-agent` peer dependencies)
- Never read or replay raw subscription tokens; all provider requests must go through the official ACP stdio server
- Keep permission handling and workspace `fs/*` containment fail-closed
- Both `npm test` and `npm run typecheck` must pass with zero errors before opening a PR or releasing
