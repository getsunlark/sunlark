# Adding a State Compliance Pack

> **Informational Baseline — Not Legal Advice:** Sunlark compliance packs, ratios, drill cadences, and readiness scores are an **informational baseline, not legal advice**. Per [AI_POLICY.md](../AI_POLICY.md), never submit unverified AI-generated ratios, drills, or immunization windows—every state pack must cite primary `.gov` / official state administrative code `sourceUrls` in `provenance`.

Sunlark uses declarative **Compliance Packs** under `src/lib/compliance/` to configure state licensing ratios, drill cadences, health/immunization windows, workforce registry labels, quality programs, and subsidy integrations. Built-in presets cover **Ohio (`ohio_dcy`)**, **Pennsylvania (`pennsylvania_dhs`)**, **Texas (`texas_hhsc`)**, and **Generic / Custom US (`generic_us`)**, and every center can also customize classroom ratios in Settings (`classroom_ratios_json`).

Adding support for another state takes three steps. (AI agents can also follow [`.agents/skills/add-state-compliance-pack/SKILL.md`](../.agents/skills/add-state-compliance-pack/SKILL.md).)

---

## Step 1: Create the State Pack

1. Add your preset ID (for example, `'california_ccld'`) to `CompliancePresetIdSchema` in `src/lib/compliance/schema.ts`.
2. Create `src/lib/compliance/packs/<state>-<agency>.ts` exporting a `CompliancePack` object:

```ts
import type { CompliancePack } from '../schema';

export const CALIFORNIA_CCLD_PACK: CompliancePack = {
  id: 'california_ccld',
  stateCode: 'CA',
  stateName: 'California',
  defaultTimezone: 'America/Los_Angeles',
  agencyName: 'California Department of Social Services (CCLD)',
  agencyShortName: 'CA CDSS CCLD',
  statuteCode: 'Title 22, Div. 12',
  citations: {
    ratios: '22 CCR § 101216.3',
    cpr: '22 CCR § 101215.1',
    drills: '22 CCR § 101223',
    immunizations: '22 CCR § 101220.1',
    healthPlans: '22 CCR § 101226',
    emergencyBinder: '22 CCR § 101174',
  },
  forms: {
    enrollment: 'LIC 700 Identification & Emergency',
    medicalStatement: 'LIC 701 Physician Report',
    healthCarePlan: 'Individual Health Care Plan',
    incident: 'LIC 624 Unusual Incident Report',
    emergencyCard: 'LIC 700 Emergency Card',
  },
  // Must be strictly ascending by maxAgeMonths and end at 999
  ratioBands: [
    { maxAgeMonths: 24, maxChildrenPerStaff: 4, maxGroupSize: 12, band: 'Infants 0–24m (1:4)' },
    { maxAgeMonths: 60, maxChildrenPerStaff: 12, maxGroupSize: 24, band: 'Preschool 2–5y (1:12)' },
    { maxAgeMonths: 999, maxChildrenPerStaff: 14, maxGroupSize: 28, band: 'School-Age (1:14)' },
  ],
  // Must contain exactly these 4 classroom IDs
  defaultClassrooms: [
    { id: 'Infants', ageGroup: 'infant', ratio: 4, maxGroup: 12, label: 'Infants (0–24m)', tint: '#f3eaf9' },
    { id: 'Toddlers', ageGroup: 'toddler', ratio: 6, maxGroup: 12, label: 'Toddlers (18–36m)', tint: '#fff2cf' },
    { id: 'Preschool', ageGroup: 'preschool', ratio: 12, maxGroup: 24, label: 'Preschool (2–5y)', tint: '#e8f4e9' },
    { id: 'School-Age', ageGroup: 'school_age', ratio: 14, maxGroup: 28, label: 'School-Age (K–12y)', tint: '#e8f0fb' },
  ],
  drills: {
    fire: { frequency: 'monthly', label: 'Monthly Fire' },
    tornado: { frequency: 'none', label: 'Severe Weather' }, // or quarterly / semi_annual / annual (+ optional activeMonths)
    lockdown: { frequency: 'semi_annual', label: 'Semi-Annual Lockdown' },
  },
  childHealth: {
    immunizationGraceDays: 30,
    medicalRenewalMonths: 12,
    medicalSchoolAgeExempt: false,
  },
  staff: {
    cprWarningDays: 30,
    registryLabel: 'CA Workforce Registry ID',
    registryFullName: 'California ECE Workforce Registry',
    backgroundCheckLabel: 'Guardian / DOJ / FBI Clearance',
  },
  qualityProgram: {
    enabled: false, // Set false when no state QRIS screening row is required
    name: '',
    shortName: '',
    screeningLabel: '',
  },
  subsidy: {
    programName: 'California Child Care Subsidy',
    portalName: null,
    portalUrl: null,
    kinderConnectEnabled: false,
  },
  provenance: {
    status: 'experimental',
    sourceUrls: [
      'https://www.cdss.ca.gov/inforesources/child-care-licensing',
    ],
    lastReviewedAt: '2026-12-06',
    notes: 'Informational baseline — not legal advice; verify current CA CDSS Title 22 rules.',
  },
};
```

See `src/lib/compliance/packs/pennsylvania-dhs.ts` and `src/lib/compliance/packs/generic-us.ts` for complete reference packs.

---

## Step 2: Register the Pack

1. In `src/lib/compliance/registry.ts`, import your pack and add it to `RAW_PACKS`.
   - At module load, `COMPLIANCE_PACKS` runs `CompliancePackSchema.parse()` on every pack (enforcing strictly ascending `ratioBands` ending at `999` and unique classroom IDs) and builds `COMPLIANCE_PACK_MAP`.
   - Registered packs automatically surface in center Onboarding, Settings (`resolveTenantCompliance`), and readiness scoring (`computeComplianceReadiness`).
2. Re-export the pack constant from `src/lib/compliance/index.ts`.

---

## Step 3: Add Unit Tests & Verify

1. Add assertions in `tests/unit/compliance.test.ts` covering:
   - Schema validation and `COMPLIANCE_PACKS` / `COMPLIANCE_PACK_MAP` membership
   - `provenance` validation (`status`, `https://` `sourceUrls`, and `lastReviewedAt` rules)
   - `getCompliancePack('<preset_id>', '<STATE>')` resolution (keep unknown-state fallback assertions on `'ZZ'` so new real state codes never break existing tests)
   - `getRatioForAgeMonths(ageMonths, pack)` boundary ages
   - `computeComplianceReadiness(input, pack)` drill frequencies and `qualityProgram.enabled` behavior
2. Run targeted compliance unit tests and the full repository check before opening a PR:

```bash
bun test tests/unit/compliance.test.ts
bun run check
```

---

## Common Gotchas

- **Exact 4 `defaultClassrooms` IDs:** Every pack must define exactly `Infants`, `Toddlers`, `Preschool`, and `School-Age` in `defaultClassrooms`, and `ratioBands` must be strictly ascending by `maxAgeMonths` ending at `999`.
- **Client-bundled `COMPLIANCE_PACK_MAP`:** `src/pages/settings.astro` imports `COMPLIANCE_PACK_MAP` into browser JS, so keep `src/lib/compliance/*` free of server-only, Drizzle/D1, Node, or env imports (`bun run check:client-bundle` enforces this).
- **Use `'ZZ'` for unknown-state fallback tests:** Never assert `getCompliancePack(null, 'CA')` falls back to `generic_us`, or adding California later will break the test.
- **Ohio `isOhio` UI branches:** Several pages (`src/pages/attendance.astro`, `src/pages/staff.astro`, `src/components/HiringPipelinePanel.astro`) check `const isOhio = pack.id === 'ohio_dcy'` for Ohio-specific labels and KinderConnect exports; audit those branches if your state needs custom portal UI.
