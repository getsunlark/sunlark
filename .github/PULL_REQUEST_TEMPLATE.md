## What changed

<!-- One concise bullet per behavioral or architectural change. -->

-

## Why

<!-- What problem does this solve? What was broken or missing? -->

## How to verify

- [ ] `bun run check` passes locally (`check:api-auth`, `typecheck`, `test:unit`, `build`, `check:client-bundle`)
- [ ] `bunx wrangler deploy --dry-run` succeeds cleanly

## Risks

<!-- What could go wrong? Migration impact? State compliance edge cases? -->

## Checklist

- [ ] One clear concern per PR (unrelated changes split out)
- [ ] Additive D1 SQL migrations only (`0003+`, `IF NOT EXISTS`), verified by `tests/unit/migrations.test.ts`
- [ ] Tenant isolation (`ScopedDb` / `organizationId`) and role boundaries verified
- [ ] Zero real center, child, family PII, or secrets committed
