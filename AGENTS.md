# AGENTS.md

Monorepo package build order: `core` -> `sdk` / `runtime` -> `agent-driver-adapter` -> `host`.
Run `pnpm check`, `pnpm test:contracts`, and `pnpm -C <pkg> build && pnpm -C <pkg> test:run` to verify changes.
Inspect package TypeScript exports (`src/index.ts`) and runnable examples directly. Preserve unrelated workspace changes.
