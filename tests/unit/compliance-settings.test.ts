import { describe, expect, it } from 'bun:test';
import type { AppDb } from '@/db';
import { ledgerAccounts, tenantSettings } from '@/db/schema';
import {
  STANDARD_CHART_OF_ACCOUNTS,
  isValidIanaTimezone,
  resolveTenantComplianceDefaults,
  seedTenantDefaults,
} from '@/lib/tenant';
import { SetupSchema, resolveSetupCompliance } from '@/pages/api/tenant/setup';
import { SettingsSchema, resolveSettingsCompliancePatch } from '@/pages/api/tenant/settings';

function createMockSeedDb() {
  const inserted: Array<{ table: unknown; values: Record<string, unknown> }> = [];
  const db = {
    insert(table: unknown) {
      return {
        values(values: Record<string, unknown>) {
          inserted.push({ table, values });
          return {
            async onConflictDoNothing() {
              return undefined;
            },
          };
        },
      };
    },
  };
  return { db: db as unknown as AppDb, inserted };
}

function makeBaseSetupPayload(overrides: Record<string, unknown> = {}) {
  return {
    name: 'Bright Horizon Early Learning',
    slug: 'bright-horizon',
    legalName: 'Bright Horizon Early Learning, LLC',
    licensedCapacity: 49,
    ...overrides,
  };
}

function makeBaseSettingsPayload(overrides: Record<string, unknown> = {}) {
  return {
    legalName: 'Bright Horizon Early Learning, LLC',
    licensedCapacity: 49,
    infantWeeklyDollars: 425,
    toddlerWeeklyDollars: 375,
    preschoolWeeklyDollars: 325,
    schoolAgeWeeklyDollars: 275,
    latePickupFeeDollars: 50,
    lateStrikeMinutes: 60,
    ...overrides,
  };
}

describe('seedTenantDefaults & Compliance Defaults Resolution', () => {
  it('defaults omitted compliance fields to Ohio DCY for backwards compatibility', async () => {
    const { db, inserted } = createMockSeedDb();
    await seedTenantDefaults(db, 'org-1', { legalName: 'Sunlark Demo Center' });

    const tenantInsert = inserted.find((row) => row.table === tenantSettings);
    expect(tenantInsert).toBeDefined();
    expect(tenantInsert?.values).toMatchObject({
      organizationId: 'org-1',
      legalName: 'Sunlark Demo Center',
      compliancePreset: 'ohio_dcy',
      stateCode: 'OH',
      timezone: 'America/New_York',
    });

    const ledgerInserts = inserted.filter((row) => row.table === ledgerAccounts);
    expect(ledgerInserts).toHaveLength(STANDARD_CHART_OF_ACCOUNTS.length);
  });

  it('persists explicit preset, normalized state code, and timezone via seedTenantDefaults', async () => {
    const { db, inserted } = createMockSeedDb();
    await seedTenantDefaults(db, 'org-tx', {
      legalName: 'Lone Star Kids',
      compliancePreset: 'texas_hhsc',
      stateCode: 'tx',
    });

    const tenantInsert = inserted.find((row) => row.table === tenantSettings);
    expect(tenantInsert?.values).toMatchObject({
      organizationId: 'org-tx',
      compliancePreset: 'texas_hhsc',
      stateCode: 'TX',
      timezone: 'America/Chicago',
    });
  });

  it('supports generic_us with custom 2-letter state code and explicit timezone', async () => {
    const { db, inserted } = createMockSeedDb();
    await seedTenantDefaults(db, 'org-co', {
      legalName: 'Mile High Academy',
      compliancePreset: 'generic_us',
      stateCode: 'co',
      timezone: 'America/Denver',
    });

    const tenantInsert = inserted.find((row) => row.table === tenantSettings);
    expect(tenantInsert?.values).toMatchObject({
      organizationId: 'org-co',
      compliancePreset: 'generic_us',
      stateCode: 'CO',
      timezone: 'America/Denver',
    });
  });

  it('infers pack from stateCode when compliancePreset is omitted', () => {
    expect(resolveTenantComplianceDefaults({ stateCode: 'PA' })).toMatchObject({
      compliancePreset: 'pennsylvania_dhs',
      stateCode: 'PA',
      timezone: 'America/New_York',
    });

    expect(resolveTenantComplianceDefaults({ stateCode: 'CO' })).toMatchObject({
      compliancePreset: 'generic_us',
      stateCode: 'CO',
      timezone: 'America/New_York',
    });
  });

  it('validates IANA timezones accurately', () => {
    expect(isValidIanaTimezone('America/New_York')).toBe(true);
    expect(isValidIanaTimezone('America/Chicago')).toBe(true);
    expect(isValidIanaTimezone('America/Denver')).toBe(true);
    expect(isValidIanaTimezone('Pacific/Honolulu')).toBe(true);
    expect(isValidIanaTimezone('Mars/Olympus')).toBe(false);
    expect(isValidIanaTimezone('')).toBe(false);
  });
});

describe('Setup API Schema & Compliance Resolution', () => {
  it('accepts legacy setup payloads without compliance fields and defaults to ohio_dcy', () => {
    const parsed = SetupSchema.safeParse(makeBaseSetupPayload());
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;

    const resolved = resolveSetupCompliance(parsed.data);
    expect(resolved.compliancePreset).toBe('ohio_dcy');
    expect(resolved.stateCode).toBe('OH');
    expect(resolved.timezone).toBe('America/New_York');
    expect(resolved.metadataState).toBe('OH');
  });

  it('accepts texas_hhsc, generic_us + custom stateCode, and normalizes lowercase state codes', () => {
    const txParsed = SetupSchema.safeParse(
      makeBaseSetupPayload({
        compliancePreset: 'texas_hhsc',
        stateCode: 'tx',
      })
    );
    expect(txParsed.success).toBe(true);
    if (txParsed.success) {
      const txResolved = resolveSetupCompliance(txParsed.data);
      expect(txResolved.compliancePreset).toBe('texas_hhsc');
      expect(txResolved.stateCode).toBe('TX');
      expect(txResolved.timezone).toBe('America/Chicago');
      expect(txResolved.metadataState).toBe('TX');
    }

    const coParsed = SetupSchema.safeParse(
      makeBaseSetupPayload({
        compliancePreset: 'generic_us',
        stateCode: 'co',
        timezone: 'America/Denver',
      })
    );
    expect(coParsed.success).toBe(true);
    if (coParsed.success) {
      const coResolved = resolveSetupCompliance(coParsed.data);
      expect(coResolved.compliancePreset).toBe('generic_us');
      expect(coResolved.stateCode).toBe('CO');
      expect(coResolved.timezone).toBe('America/Denver');
      expect(coResolved.metadataState).toBe('CO');
    }
  });

  it('rejects invalid compliancePreset, malformed stateCode, and invalid IANA timezone', () => {
    expect(
      SetupSchema.safeParse(makeBaseSetupPayload({ compliancePreset: 'california_cdss' })).success
    ).toBe(false);
    expect(SetupSchema.safeParse(makeBaseSetupPayload({ stateCode: 'OHIO' })).success).toBe(false);
    expect(SetupSchema.safeParse(makeBaseSetupPayload({ stateCode: '12' })).success).toBe(false);
    expect(SetupSchema.safeParse(makeBaseSetupPayload({ timezone: 'Not/A_Zone' })).success).toBe(false);
  });
});

describe('Settings API Schema, Preservation & Classroom Ratio Overrides', () => {
  it('preserves existing compliancePreset, stateCode, timezone, and classroomRatiosJson when omitted', () => {
    const parsed = SettingsSchema.safeParse(makeBaseSettingsPayload());
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;

    const existing = {
      compliancePreset: 'texas_hhsc',
      stateCode: 'TX',
      timezone: 'America/Chicago',
      classroomRatiosJson: JSON.stringify({ Infants: { ratio: 3, maxGroup: 6 } }),
    };

    const patch = resolveSettingsCompliancePatch(parsed.data, existing);
    expect(patch).toEqual({
      compliancePreset: 'texas_hhsc',
      stateCode: 'TX',
      timezone: 'America/Chicago',
      classroomRatiosJson: JSON.stringify({ Infants: { ratio: 3, maxGroup: 6 } }),
    });
  });

  it('validates and serializes partial or full classroomRatios overrides', () => {
    const parsed = SettingsSchema.safeParse(
      makeBaseSettingsPayload({
        compliancePreset: 'pennsylvania_dhs',
        stateCode: 'PA',
        timezone: 'America/New_York',
        classroomRatios: {
          Infants: { ratio: 3, maxGroup: 6 },
          Preschool: { ratio: 8, maxGroup: 16 },
        },
      })
    );
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;

    const patch = resolveSettingsCompliancePatch(parsed.data, null);
    expect(patch).toEqual({
      compliancePreset: 'pennsylvania_dhs',
      stateCode: 'PA',
      timezone: 'America/New_York',
      classroomRatiosJson: JSON.stringify({
        Infants: { ratio: 3, maxGroup: 6 },
        Preschool: { ratio: 8, maxGroup: 16 },
      }),
    });
  });

  it('resets classroomRatiosJson to null when classroomRatios is null or resetClassroomRatios is true', () => {
    const existing = {
      compliancePreset: 'ohio_dcy',
      stateCode: 'OH',
      timezone: 'America/New_York',
      classroomRatiosJson: JSON.stringify({ Infants: { ratio: 4, maxGroup: 8 } }),
    };

    const nullParsed = SettingsSchema.safeParse(
      makeBaseSettingsPayload({ classroomRatios: null })
    );
    expect(nullParsed.success).toBe(true);
    if (nullParsed.success) {
      expect(resolveSettingsCompliancePatch(nullParsed.data, existing).classroomRatiosJson).toBeNull();
    }

    const resetFlagParsed = SettingsSchema.safeParse(
      makeBaseSettingsPayload({
        classroomRatios: { Infants: { ratio: 4, maxGroup: 8 } },
        resetClassroomRatios: true,
      })
    );
    expect(resetFlagParsed.success).toBe(true);
    if (resetFlagParsed.success) {
      expect(resolveSettingsCompliancePatch(resetFlagParsed.data, existing).classroomRatiosJson).toBeNull();
    }

    const emptyOverridesParsed = SettingsSchema.safeParse(
      makeBaseSettingsPayload({ classroomRatios: {} })
    );
    expect(emptyOverridesParsed.success).toBe(true);
    if (emptyOverridesParsed.success) {
      expect(resolveSettingsCompliancePatch(emptyOverridesParsed.data, existing).classroomRatiosJson).toBeNull();
    }
  });

  it('rejects out-of-range classroom ratio overrides, unknown classroom IDs, and bad timezones', () => {
    expect(
      SettingsSchema.safeParse(
        makeBaseSettingsPayload({ classroomRatios: { Infants: { ratio: 0, maxGroup: 8 } } })
      ).success
    ).toBe(false);

    expect(
      SettingsSchema.safeParse(
        makeBaseSettingsPayload({ classroomRatios: { Infants: { ratio: 36, maxGroup: 8 } } })
      ).success
    ).toBe(false);

    expect(
      SettingsSchema.safeParse(
        makeBaseSettingsPayload({ classroomRatios: { Infants: { ratio: 4, maxGroup: 71 } } })
      ).success
    ).toBe(false);

    expect(
      SettingsSchema.safeParse(
        makeBaseSettingsPayload({ classroomRatios: { PreK: { ratio: 10, maxGroup: 20 } } })
      ).success
    ).toBe(false);

    expect(
      SettingsSchema.safeParse(makeBaseSettingsPayload({ timezone: 'Invalid/Timezone' })).success
    ).toBe(false);

    expect(
      SettingsSchema.safeParse(makeBaseSettingsPayload({ compliancePreset: 'bad_preset' })).success
    ).toBe(false);
  });
});
