## Problem / Why

<!-- Concise summary of what changed and why. Link the related issue if applicable. -->

## Verification

- [ ] `bun run check` passes locally
- [ ] `bunx --bun wrangler deploy --dry-run` passes (if applicable)
- [ ] Recorded UX walkthrough proof video attached via `gh pr edit --attach` / `gh pr comment --attach` (required for UX-impacting PRs, or N/A)

## AI & Statutory Provenance

- **AI assistance:** [ ] None | [ ] Assisted (`<tool>`) — I read, tested, and can explain every line of this diff
- **Compliance packs (if applicable):** primary `.gov` `sourceUrls` cited, `status: 'experimental'` until director/counsel review, and `tests/unit/compliance.test.ts` passes

## Checklist

- [ ] One clear concern per PR
- [ ] Additive D1 SQL migrations only (`0003+`, `IF NOT EXISTS`) verified by `tests/unit/migrations.test.ts` (if applicable)
- [ ] Tenant isolation (`ScopedDb` / `organizationId`) and role boundaries verified (if applicable)
- [ ] Zero real center, child, family PII, or secrets committed
