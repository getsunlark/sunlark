# Sunlark

**The canonical agent & engineering guide is [`AGENTS.md`](./AGENTS.md)** — stack details, Cloudflare `getWorkerEnv` pattern, additive D1 SQL migration rules, `ScopedDb` tenant isolation, HTTP timeouts, and Bun commands all live there. Read it first.

## Quick Guardrails
- Package manager / tests / CLI: **Bun** (`bun run check` runs `check:api-auth`, `typecheck`, `test:unit`, `build`, and `check:client-bundle`).
- Runtime bindings: always call `getWorkerEnv(locals)` from `@/lib/cf-env` (never `locals.runtime.env`).
- D1 migrations (`0003+`): additive hand-authored SQL only (never run `drizzle-kit generate` against `_journal.json`). Verified sequentially in `tests/unit/migrations.test.ts`.
- Outbound HTTP: always use `fetchWithTimeout()` from `@/lib/http`.
- UX-impacting PRs: record and attach an MP4 proof video via [`recording-sunlark-walkthroughs`](./.agents/skills/recording-sunlark-walkthroughs/SKILL.md) (`gh pr edit --attach` / `gh pr comment --attach`).
- Customer data: zero real center/child/family PII or secrets in code, tests, screenshots, or PRs.
