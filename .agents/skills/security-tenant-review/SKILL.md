---
name: security-tenant-review
description: Review Sunlark routes, database queries, and runtime boundaries for multi-tenant isolation, role enforcement, and Cloudflare Worker safety.
---

# Security & Tenant Isolation Review

Review every API route, Astro page, and helper change against Sunlark's multi-tenant invariants.

## Checklist

1. **Tenant & Family Scoping (`src/db/scoped.ts`):**
   - Route tenant queries/mutations through `createScopedDb(getWorkerEnv(locals).DB, ctx)` (or explicit `eq(table.organizationId, locals.organization.id)`).
   - Never trust client-supplied `organizationId`, `familyId`, or `role` in request bodies or query strings.
   - Enforce `familyScope` / child ownership when `role === 'parent'`.

2. **Role Matrix & Kiosk Isolation (`src/middleware.ts`, `src/db/scoped.ts`):**
   - Verify permissions across all 5 roles: `owner`, `admin`, `staff`, `parent`, `kiosk`.
   - **Director-only prefixes** (`/enrollment`, `/billing`, `/staff`, `/books`, `/settings`, `/receipts` and their `/api/*` counterparts, plus `/api/kiosk/devices`) must remain blocked for `staff` and `parent` (`receipts` has parent own-receipt checks).
   - **Kiosk strict isolation:** `/kiosk` and `/api/kiosk/*` (except `/api/kiosk/devices`, which is director-only) authenticate solely via revocable device token (`verifyKioskRequest` / `HttpOnly; SameSite=Strict` `kk_kiosk_device` cookie). They must never load Better Auth user sessions or expose billing/books/documents/HR data.

3. **Cloudflare Runtime Bindings (`src/lib/cf-env.ts`):**
   - Always resolve bindings via `getWorkerEnv(locals)`.
   - Never read `locals.runtime.env` or `Astro.locals.runtime` (removed in Astro 7 / `@astrojs/cloudflare` v14).

4. **Safety-Exempt Routes (`src/lib/entitlements.ts`):**
   - `SAFETY_EXEMPT_PREFIXES` (`/kiosk`, `/api/kiosk/`, `/emergency-binder`, `/api/tenant/export-archive`, `/attendance`, `/api/attendance/`) must remain permanently exempt from billing `read_only` locks.

5. **Outbound HTTP Timeouts (`src/lib/http.ts`):**
   - Never call raw `fetch(...)` for external services; use `fetchWithTimeout()` (`15_000`–`20_000` ms).

6. **Guardrails (Lexical Regression Checks + Full Gate):**
   - `bun run check:api-auth` scans `src/pages/api/` for auth guards or `PUBLIC_API_ALLOWLIST` (`scripts/check-api-auth.ts`).
   - `bun run check:client-bundle` scans `dist/client` for leaked server modules/secrets (run `bun run build` first).
   - Both scripts are lexical regression guardrails—not substitutes for manual `createScopedDb` and RBAC review.
   ```bash
   bun run check:api-auth
   bun run build && bun run check:client-bundle
   ```
