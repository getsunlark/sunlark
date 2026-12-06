---
name: add-state-compliance-pack
description: Add or update a state childcare licensing compliance pack with verified .gov statutory provenance, schema registration, and unit tests.
---

# Add a State Compliance Pack

> **Informational baseline, not legal advice.** Never submit unverified AI-generated ratios, drill frequencies, or immunization windows. Every state pack requires primary `.gov` / official administrative-code `https://` URLs in `provenance.sourceUrls`.

## Workflow

1. **Schema (`src/lib/compliance/schema.ts`):**
   - Add the new kebab/snake preset ID (e.g. `'california_ccld'`) to `CompliancePresetIdSchema`.
   - Do **not** alter `ClassroomIdSchema` (`Infants`, `Toddlers`, `Preschool`, `School-Age`) or `defaultClassrooms` length (`4`).

2. **Pack File (`src/lib/compliance/packs/<state>-<agency>.ts`):**
   - Export `<STATE>_<AGENCY>_PACK: CompliancePack`.
   - Set `ratioBands` strictly ascending by `maxAgeMonths` and ending with `maxAgeMonths: 999`.
   - Include exactly the 4 `defaultClassrooms` IDs: `Infants`, `Toddlers`, `Preschool`, `School-Age`.
   - Populate `provenance`:
     - Default new state packs to `status: 'experimental'`.
     - Provide `sourceUrls` with official `https://` `.gov` / statutory URLs (required for all packs except `generic_us`).
     - Set `lastReviewedAt: 'YYYY-MM-DD'` (required whenever `status` is `'operator_reviewed'` or `'maintainer_verified'`).
     - Include a `notes` string stating `"Informational baseline — not legal advice..."`.

3. **Registry & Barrel Export:**
   - Import and append the pack to `RAW_PACKS` in `src/lib/compliance/registry.ts` (parsed at load time by `CompliancePackSchema.parse` to build `COMPLIANCE_PACKS` and `COMPLIANCE_PACK_MAP`).
   - Re-export the pack constant from `src/lib/compliance/index.ts`.

4. **Client-Bundle Constraint:**
   - `COMPLIANCE_PACK_MAP` and `COMPLIANCE_PACKS` are imported into client scripts (e.g. `src/pages/settings.astro`). Keep everything under `src/lib/compliance/` pure TypeScript/Zod—never import `src/db`, `cloudflare:workers`, Node APIs, or secrets.

5. **State-Specific UI Branches:**
   - Search for `isOhio` across `src/` if the new state needs custom portals or labels (otherwise generic pack fields drive Settings, Dashboard, Staff, and Attendance).

6. **Unit Tests (`tests/unit/compliance.test.ts`):**
   - Verify membership in `COMPLIANCE_PACKS` / `COMPLIANCE_PACK_MAP`, `getCompliancePack('<id>', '<STATE>')`, boundary ages in `getRatioForAgeMonths`, `computeComplianceReadiness`, and `provenance` validation.
   - Use `'ZZ'` (never a real state code like `'CA'`) for unknown-state fallback tests so future state packs do not break existing tests.

7. **Verify:**
   ```bash
   bun test tests/unit/compliance.test.ts
   bun run check
   ```
