# Contributing to Sunlark

Thank you for helping build open, dependable software for independent childcare centers, teachers, and families!

## Code & Licensing

All contributions to Sunlark are licensed under the **GNU Affero General Public License v3.0 (AGPL-3.0)** (see [LICENSE](./LICENSE)). By submitting a pull request, you agree that your contribution will be licensed under AGPL-3.0.

## Local Development Setup

```bash
npm install
npm run db:migrate:local
npm run dev
```

To populate a realistic demo center (*Sunlark Early Learning*, Columbus, OH) against a running local server (`http://localhost:8795` or `ERP_URL=...`):

```bash
npm run build
npx wrangler dev --port 8795
# In a second terminal:
npm run bootstrap:demo
```

## Before Opening a Pull Request

Please verify all checks pass locally:

```bash
npm run typecheck
TZ=UTC npm run test:unit
npm run build
```

If you modify API routes, database schema, authentication, or UI workflows:

1. **Tenant isolation:** Every database read and write on tenant tables must filter by `organizationId`. Never trust client-supplied `organizationId` values.
2. **Role-based access control:** Verify `owner`, `admin`, `staff`, `parent`, and `kiosk` boundaries in `src/middleware.ts` and route handlers.
3. **Zero customer PII:** Never commit real center names, addresses, license numbers, family records, or live infrastructure IDs/secrets in code, tests, fixtures, or screenshots.
4. **Migrations:** Generate Drizzle migrations cleanly (`migrations/`) and avoid editing previously applied migration filenames.

## Reporting Security Issues

Do **not** open a public GitHub issue for security vulnerabilities, authentication bypasses, tenant isolation flaws, or child-data exposure. Follow [SECURITY.md](./SECURITY.md) instead.
