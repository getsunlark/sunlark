# Contributing to Sunlark

Thank you for helping build open, dependable software for independent childcare centers, teachers, and families!

## Code & Licensing

All contributions to Sunlark are licensed under the **GNU Affero General Public License v3.0 (AGPL-3.0)** (see [LICENSE](./LICENSE)). By submitting a pull request, you agree that your contribution will be licensed under AGPL-3.0.

## Local Development Setup

See [`AGENTS.md`](./AGENTS.md) for the full set of engineering and compliance rules.

```bash
bun install
bun run db:migrate:local
bun run dev
```

To populate a realistic demo center (*Sunlark Early Learning*, Columbus, OH) against a running local server (`http://localhost:8795` or `ERP_URL=...`):

```bash
bun run build
bunx wrangler dev --port 8795
# In a second terminal:
bun run bootstrap:demo
```

## Before Opening a Pull Request

Please verify all checks pass locally:

```bash
bun run check
bunx wrangler deploy --dry-run
```

If you modify API routes, database schema, authentication, or UI workflows:

1. **Tenant isolation:** Every database read and write on tenant tables must filter by `organizationId`. Never trust client-supplied `organizationId` values.
2. **Role-based access control:** Verify `owner`, `admin`, `staff`, `parent`, and `kiosk` boundaries in `src/middleware.ts` and route handlers.
3. **Zero customer PII:** Never commit real center names, addresses, license numbers, family records, or live infrastructure IDs/secrets in code, tests, fixtures, or screenshots.
4. **Additive D1 Migrations (`0003+`):** `migrations/meta/_journal.json` stops at `0002`; do **not** run `drizzle-kit generate`. Write additive idempotent SQL files (`CREATE TABLE IF NOT EXISTS`, `CREATE INDEX IF NOT EXISTS`), keep `src/db/schema.ts` in sync, never rename/edit merged migrations, and verify via `tests/unit/migrations.test.ts`.
5. **Cloudflare Runtime & Timeouts:** Always resolve bindings via `getWorkerEnv(locals)` from `@/lib/cf-env` (never `locals.runtime.env`), and wrap outbound `fetch()` calls with `fetchWithTimeout()` from `@/lib/http`.

## Reporting Security Issues

Do **not** open a public GitHub issue for security vulnerabilities, authentication bypasses, tenant isolation flaws, or child-data exposure. Follow [SECURITY.md](./SECURITY.md) instead.
