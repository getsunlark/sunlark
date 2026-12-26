# Sunlark — Agent & Engineering Guide

Canonical engineering guide for **Sunlark** (open-source childcare operations, compliance, billing, and family engagement on Cloudflare Workers + D1 + R2, AGPL-3.0).

Before opening any PR, read [`AI_POLICY.md`](./AI_POLICY.md) (human-in-the-loop accountability + Childcare Statutory Accuracy Rule). Reusable task playbooks live in [`.agents/skills/`](./.agents/skills/):
- [`add-state-compliance-pack`](./.agents/skills/add-state-compliance-pack/SKILL.md) — adding/updating state packs with `.gov` `provenance`
- [`add-d1-migration`](./.agents/skills/add-d1-migration/SKILL.md) — additive hand-authored `0003+` SQL migrations
- [`security-tenant-review`](./.agents/skills/security-tenant-review/SKILL.md) — multi-tenant `ScopedDb`, Kiosk isolation, and Worker safety
- [`recording-sunlark-walkthroughs`](./.agents/skills/recording-sunlark-walkthroughs/SKILL.md) — required MP4 proof walkthrough videos for UX-impacting PRs

## Stack & Runtime
- **Runtime / Package Manager / Test Runner:** Bun (`bun install`, `bun test`, `bunx --bun astro ...`) targeting Cloudflare Workers (`workerd` via `@astrojs/cloudflare` v14).
- **Web Framework:** Astro 7 (`output: 'server'`, Tailwind CSS v4).
- **Database & Storage:** Cloudflare D1 (SQLite via Drizzle ORM) + Cloudflare R2 (`DOCS_BUCKET`, AES-256-GCM encrypted at rest via `src/lib/vault.ts`).
- **Auth & Validation:** Better Auth (`src/lib/auth.ts`) + Zod v4 (`src/lib/compliance/schema.ts`, `src/db/hiring-schema.ts`).

---

## Critical Rules

### 1. Cloudflare Bindings (`getWorkerEnv`)
- **NEVER access `locals.runtime.env` or `Astro.locals.runtime`.** Astro 7 / `@astrojs/cloudflare` v14 removed `locals.runtime`.
- Always import `getWorkerEnv` from `@/lib/cf-env` (which resolves `locals?.env ?? locals?.runtime?.env ?? env` from `'cloudflare:workers'`). This keeps production Workers clean while letting unit tests inject mock bindings on `locals.env`.

### 2. D1 Database Migrations — Additive Hand-Authored SQL Only (`0003+`)
- `migrations/meta/_journal.json` stops at `0002`; migrations `0003` and newer are hand-authored additive SQL files.
- **Do NOT run `drizzle-kit generate`** against this repo — it will diff against an incomplete journal and emit destructive or duplicate DDL.
- Keep all schema definitions in `src/db/schema.ts` / `src/db/hiring-schema.ts` in sync with additive SQL files (`CREATE TABLE IF NOT EXISTS`, `CREATE INDEX IF NOT EXISTS`, nullable `ALTER TABLE ... ADD COLUMN`).
- Never modify already-merged migration filenames or contents.
- Every migration change must pass `tests/unit/migrations.test.ts` (real in-memory SQLite sequential replay from `0000` + `IF NOT EXISTS` enforcement).

### 3. Multi-Tenant & Role Isolation (`ScopedDb` + Kiosk Zero-Trust)
- Every tenant-scoped database query or mutation **must** enforce `organizationId` via `createScopedDb(env.DB, scope)` or explicit `eq(table.organizationId, locals.organization.id)`. Never trust client-supplied `organizationId`.
- Maintain strict role boundaries (`owner`, `admin`, `staff`, `parent`, `kiosk`):
  - Kiosk routes (`/kiosk`, `/api/kiosk/action`) authenticate only via revocable device token (`verifyKioskRequest`) and must never leak Better Auth user sessions or director pages.
  - Child-safety endpoints under `/api/attendance/*` are exempt from billing `read_only` locks (`SAFETY_EXEMPT_PREFIXES` in `src/lib/entitlements.ts`).
- Every new route under `src/pages/api/` is scanned by `bun run check:api-auth` (`PUBLIC_API_ALLOWLIST` lives in `scripts/check-api-auth.ts`). Note: `check:api-auth` and `check:client-bundle` are **lexical regression guardrails**, not full semantic security proofs—manually verify `createScopedDb`, `organizationId` scoping, and role checks on every route.

### 4. Explicit Outbound HTTP Timeouts
- **NEVER call raw `fetch(...)` for external services without an explicit timeout.**
- Use `fetchWithTimeout()` from `@/lib/http` (`15_000`–`20_000` ms) so Resend, Twilio, Stripe, or external webhooks never hang a Worker request.

### 5. Deterministic Timezones (`TZ=UTC`) & State Compliance Packs
- Workers execute in UTC. Convert dates using center-configured `tenant_settings.timezone` (`America/New_York` default) via `src/lib/rules.ts`.
- Run all unit tests under `TZ=UTC` (already enforced by `bunfig.toml` + `tests/setup-bun.ts` and `package.json`).
- Keep state rules declarative in `src/lib/compliance/packs/*.ts` validated through `CompliancePackSchema` (`zod` v4 `z.partialRecord` for classroom overrides).

---

## Essential Commands

```bash
bun install                     # Install dependencies & verify bun.lock
bun run check                   # Full CI gate: governance + api-auth + typecheck + unit tests + build + client-bundle
bun run check:governance        # Validate .agents/skills/*/SKILL.md, YAML configs, doc line caps, and stale tooling drift
bun run check:api-auth          # Lexical scan of all src/pages/api routes (see PUBLIC_API_ALLOWLIST in scripts/check-api-auth.ts)
bun run typecheck               # astro check + tsc --noEmit
bun run test:unit               # TZ=UTC bun test tests/unit (includes real SQLite migration test)
bun run build                   # Production Worker + client assets build
bun run check:client-bundle     # Lexical scan ensuring no server-only imports or secrets leaked into dist/client
bunx wrangler deploy --dry-run  # Verify Worker entrypoint and bindings without deploying
bun run dev                     # Local Astro/workerd dev server
bun run db:migrate:local        # Apply D1 migrations locally
```

---

## Git & PR Workflow
- Work on focused branches off `main`; never commit secrets, `.env` / `.dev.vars`, or real center/child PII.
- Run `bun run check` before opening or updating a PR.
- For any PR that adds or changes user-facing UI/UX, record a headless MP4 proof walkthrough per [`recording-sunlark-walkthroughs`](./.agents/skills/recording-sunlark-walkthroughs/SKILL.md) and attach it via `gh pr edit --attach` or `gh pr comment --attach` with a claim block.
- Keep Dependabot configuration in lockstep (group `github-actions` across all update types so multi-path actions like `github/codeql-action` never split versions).
