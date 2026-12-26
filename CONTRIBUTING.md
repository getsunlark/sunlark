# Contributing to Sunlark

Thank you for helping build open, dependable software for independent childcare centers, teachers, and families!

## Code, AI Policy & Licensing

All contributions to Sunlark are licensed under the **GNU Affero General Public License v3.0 (AGPL-3.0)** (see [LICENSE](./LICENSE)). No separate Contributor License Agreement (CLA) is required—by submitting a pull request, you confirm that you have the right to contribute your changes (including any permitted AI-assisted snippets) and license them under AGPL-3.0.

**AI-assisted contributions are welcome** under [AI_POLICY.md](./AI_POLICY.md). Please ensure you understand every line you submit, explain your changes in your own words, and cite official `.gov` sources for any childcare licensing rules. (Non-native English speakers are warmly welcome to use quote-blocked AI translation alongside their native text.)

If you are coding with an AI agent or adding a new state compliance pack, check [AGENTS.md](./AGENTS.md), [`.agents/skills/`](./.agents/skills/), and [Adding a State Compliance Pack](./docs/adding-a-state.md).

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

## If You Are Stuck or Submitting a Docs-Only PR

- **Docs-only fixes:** For small typo or documentation improvements, you only need to run `bun run check:governance` (or tell us in the PR if you edited directly on GitHub and could not run Bun locally).
- **Non-coding directors & licensing feedback:** You do not need to write code or run Wrangler to request or correct a state's childcare licensing rules—open a **State Pack Request** issue and share your state agency and rules in plain English.
- **Stuck on local setup?** Open a draft PR or issue noting what failed locally so a maintainer can help you get across the finish line.

## Reporting Security Issues

Do **not** open a public GitHub issue for security vulnerabilities, authentication bypasses, tenant isolation flaws, or child-data exposure. Follow [SECURITY.md](./SECURITY.md) instead.
