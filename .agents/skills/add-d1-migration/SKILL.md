---
name: add-d1-migration
description: Author additive, idempotent Cloudflare D1 SQLite migrations (0003+) and keep Drizzle schemas and migration tests in sync.
---

# Add a Cloudflare D1 Migration (`0003+`)

## Critical Rule

`migrations/meta/_journal.json` stops at `0002_vault_and_hiring`. Migrations `0003` and newer are **hand-authored additive SQL files**.

- **Never run `drizzle-kit generate`** against this repo—it diffs against the incomplete `_journal.json` and emits destructive or duplicate DDL.
- **Never rename or edit** already-merged migration files.

## Workflow

1. **Choose the next sequence number:**
   - Check `migrations/` and create `migrations/NNNN_<descriptive_snake_name>.sql` (next four-digit prefix, e.g. `0010_...sql`).

2. **Write idempotent additive SQLite DDL only:**
   - Always use `CREATE TABLE IF NOT EXISTS ...`.
   - Always use `CREATE INDEX IF NOT EXISTS ...` or `CREATE UNIQUE INDEX IF NOT EXISTS ...` (bare `CREATE TABLE` or `CREATE INDEX` fails `tests/unit/migrations.test.ts` for `0003+`).
   - For new columns on existing tables, use nullable `ALTER TABLE <table> ADD COLUMN <col> <type>;` (or include an explicit `DEFAULT`).
   - Scope tenant-owned tables with an `organization_id TEXT NOT NULL` column and index.

3. **Keep Drizzle schemas in sync:**
   - Update `src/db/schema.ts` (and `src/db/hiring-schema.ts` if hiring-related) to match exact table/column names, types, and nullability.
   - If the table holds tenant or family data, register its `ManagedTableName` and role policy in `src/db/scoped.ts`.

4. **Verify sequentially on real SQLite and local D1:**
   ```bash
   bun test tests/unit/migrations.test.ts
   bun run db:migrate:local
   bun run check
   ```
   `tests/unit/migrations.test.ts` replays every SQL file from `0000_initial.sql` through the latest file inside an in-memory `bun:sqlite` database with `PRAGMA foreign_keys = ON;` and asserts `IF NOT EXISTS` on all `0003+` `CREATE` statements.
