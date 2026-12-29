import { describe, expect, it } from 'bun:test';
import {
  COMPLIANCE_PACK_MAP,
  COMPLIANCE_PACKS,
  CompliancePackSchema,
  GENERIC_US_PACK,
  OHIO_DCY_PACK,
  PENNSYLVANIA_DHS_PACK,
  TEXAS_HHSC_PACK,
  computeComplianceReadiness,
  getCompliancePack,
  getRatioForAgeMonths,
  parseClassroomOverrides,
  resolveTenantCompliance,
  type ComplianceReadinessInput,
} from '@/lib/compliance';

function makeBaseInput(overrides: Partial<ComplianceReadinessInput> = {}): ComplianceReadinessInput {
  return {
    todayIso: '2026-07-15',
    activeChildren: [
      {
        id: 'child-1',
        fullLegalName: 'Noah Carter',
        ageGroup: 'infant',
        immunizationStatus: 'complete',
        allergies: 'Peanuts',
        chronicConditions: null,
        hasHealthCarePlan: true,
        medicalStatementExpiresAt: '2027-02-01',
        qualityScreeningDueAt: '2026-10-01',
      },
      {
        id: 'child-2',
        fullLegalName: 'Ava Brooks',
        ageGroup: 'school_age',
        immunizationStatus: 'complete',
        allergies: 'None',
        chronicConditions: null,
        hasHealthCarePlan: false,
        medicalStatementExpiresAt: '2027-03-01',
        qualityScreeningDueAt: null,
      },
    ],
    allEmployees: [{ id: 'emp-1', status: 'active', cprExpiresAt: '2027-06-01' }],
    activeShifts: [{ employeeId: 'emp-1', classroom: 'Infants' }],
    classroomRatiosInCompliance: true,
    safetyDrills: [
      { drillType: 'fire', drillDate: '2026-07-05' },
      { drillType: 'tornado', drillDate: '2026-07-08' },
      { drillType: 'lockdown', drillDate: '2026-07-10' },
    ],
    ...overrides,
  };
}

describe('Multistate Compliance Packs & Schema Validation', () => {
  it('registers and Zod-validates all built-in packs', () => {
    expect(COMPLIANCE_PACKS.length).toBeGreaterThanOrEqual(4);
    expect(Object.keys(COMPLIANCE_PACK_MAP)).toEqual(
      expect.arrayContaining(['generic_us', 'ohio_dcy', 'pennsylvania_dhs', 'texas_hhsc'])
    );

    for (const pack of COMPLIANCE_PACKS) {
      expect(() => CompliancePackSchema.parse(pack)).not.toThrow();
    }

    expect(OHIO_DCY_PACK.stateCode).toBe('OH');
    expect(OHIO_DCY_PACK.subsidy.kinderConnectEnabled).toBe(true);
    expect(OHIO_DCY_PACK.qualityProgram.enabled).toBe(true);

    expect(PENNSYLVANIA_DHS_PACK.stateCode).toBe('PA');
    expect(PENNSYLVANIA_DHS_PACK.agencyShortName).toBe('PA DHS OCDEL');
    expect(PENNSYLVANIA_DHS_PACK.qualityProgram.shortName).toBe('Keystone STARS');
    expect(PENNSYLVANIA_DHS_PACK.subsidy.kinderConnectEnabled).toBe(false);

    expect(TEXAS_HHSC_PACK.stateCode).toBe('TX');
    expect(TEXAS_HHSC_PACK.defaultTimezone).toBe('America/Chicago');
    expect(TEXAS_HHSC_PACK.staff.registryLabel).toBe('TECPDS ID');
    expect(TEXAS_HHSC_PACK.subsidy.kinderConnectEnabled).toBe(false);

    expect(GENERIC_US_PACK.stateCode).toBe('US');
    expect(GENERIC_US_PACK.qualityProgram.enabled).toBe(false);
    expect(GENERIC_US_PACK.subsidy.kinderConnectEnabled).toBe(false);
  });

  it('rejects packs with non-ascending ratioBands or missing 999 terminal band', () => {
    const badOrder = {
      ...GENERIC_US_PACK,
      ratioBands: [
        { maxAgeMonths: 36, maxChildrenPerStaff: 6, maxGroupSize: 12, band: 'A' },
        { maxAgeMonths: 24, maxChildrenPerStaff: 4, maxGroupSize: 8, band: 'B' },
        { maxAgeMonths: 999, maxChildrenPerStaff: 15, maxGroupSize: 30, band: 'C' },
      ],
    };
    expect(CompliancePackSchema.safeParse(badOrder).success).toBe(false);

    const badTerminal = {
      ...GENERIC_US_PACK,
      ratioBands: [
        { maxAgeMonths: 12, maxChildrenPerStaff: 4, maxGroupSize: 8, band: 'Infants' },
        { maxAgeMonths: 120, maxChildrenPerStaff: 15, maxGroupSize: 30, band: 'School-Age' },
      ],
    };
    expect(CompliancePackSchema.safeParse(badTerminal).success).toBe(false);
  });

  it('validates statutory provenance across built-in packs and rejects invalid provenance', () => {
    expect(OHIO_DCY_PACK.provenance.status).toBe('maintainer_verified');
    expect(OHIO_DCY_PACK.provenance.sourceUrls.length).toBeGreaterThanOrEqual(1);
    expect(PENNSYLVANIA_DHS_PACK.provenance.status).toBe('experimental');
    expect(TEXAS_HHSC_PACK.provenance.status).toBe('experimental');
    expect(GENERIC_US_PACK.provenance.status).toBe('experimental');

    const genericMinimal = {
      ...GENERIC_US_PACK,
      provenance: {
        status: 'experimental' as const,
        sourceUrls: [],
        lastReviewedAt: null,
      },
    };
    expect(CompliancePackSchema.safeParse(genericMinimal).success).toBe(true);

    const operatorReviewed = {
      ...PENNSYLVANIA_DHS_PACK,
      provenance: {
        ...PENNSYLVANIA_DHS_PACK.provenance,
        status: 'operator_reviewed' as const,
        lastReviewedAt: '2026-12-06',
        reviewedBy: 'Jane Director',
      },
    };
    expect(CompliancePackSchema.safeParse(operatorReviewed).success).toBe(true);

    const emptyUrlsNonGeneric = {
      ...OHIO_DCY_PACK,
      provenance: {
        ...OHIO_DCY_PACK.provenance,
        sourceUrls: [],
      },
    };
    expect(CompliancePackSchema.safeParse(emptyUrlsNonGeneric).success).toBe(false);

    const httpUrl = {
      ...OHIO_DCY_PACK,
      provenance: {
        ...OHIO_DCY_PACK.provenance,
        sourceUrls: ['http://codes.ohio.gov/ohio-administrative-code/chapter-5180:2-12'],
      },
    };
    expect(CompliancePackSchema.safeParse(httpUrl).success).toBe(false);

    const operatorNullDate = {
      ...TEXAS_HHSC_PACK,
      provenance: {
        ...TEXAS_HHSC_PACK.provenance,
        status: 'operator_reviewed' as const,
        lastReviewedAt: null,
      },
    };
    expect(CompliancePackSchema.safeParse(operatorNullDate).success).toBe(false);

    const maintainerNullDate = {
      ...OHIO_DCY_PACK,
      provenance: {
        ...OHIO_DCY_PACK.provenance,
        status: 'maintainer_verified' as const,
        lastReviewedAt: null,
      },
    };
    expect(CompliancePackSchema.safeParse(maintainerNullDate).success).toBe(false);

    const invalidDate = {
      ...PENNSYLVANIA_DHS_PACK,
      provenance: {
        ...PENNSYLVANIA_DHS_PACK.provenance,
        lastReviewedAt: '12/06/2026',
      },
    };
    expect(CompliancePackSchema.safeParse(invalidDate).success).toBe(false);
  });
});

describe('getCompliancePack — Preset, State Code, and Fallback Resolution', () => {
  it('resolves exact preset IDs and case-insensitive state codes', () => {
    expect(getCompliancePack('ohio_dcy').id).toBe('ohio_dcy');
    expect(getCompliancePack('pennsylvania_dhs').id).toBe('pennsylvania_dhs');
    expect(getCompliancePack('texas_hhsc').id).toBe('texas_hhsc');
    expect(getCompliancePack('generic_us').id).toBe('generic_us');

    expect(getCompliancePack(null, 'pa').id).toBe('pennsylvania_dhs');
    expect(getCompliancePack(undefined, ' TX ').id).toBe('texas_hhsc');
    expect(getCompliancePack('unknown_preset', 'TX').id).toBe('texas_hhsc');
    expect(getCompliancePack(null, 'US').id).toBe('generic_us');
  });

  it('falls back to generic_us for unmapped US states and ohio_dcy when completely unset', () => {
    expect(getCompliancePack(null, 'ZZ').id).toBe('generic_us');
    expect(getCompliancePack('unknown_preset', 'FL').id).toBe('generic_us');
    expect(getCompliancePack().id).toBe('ohio_dcy');
    expect(getCompliancePack(null, null).id).toBe('ohio_dcy');
    expect(getCompliancePack('unknown_preset').id).toBe('ohio_dcy');
  });
});

describe('parseClassroomOverrides — Validation & Resilience', () => {
  it('parses valid partial and full classroom overrides', () => {
    const partial = parseClassroomOverrides(
      JSON.stringify({ Infants: { ratio: 4, maxGroup: 8 }, Toddlers: { ratio: 6, maxGroup: 12 } })
    );
    expect(partial).toEqual({
      Infants: { ratio: 4, maxGroup: 8 },
      Toddlers: { ratio: 6, maxGroup: 12 },
    });
  });

  it('returns {} for null, empty, malformed JSON, unknown keys, and out-of-range values', () => {
    expect(parseClassroomOverrides(null)).toEqual({});
    expect(parseClassroomOverrides(undefined)).toEqual({});
    expect(parseClassroomOverrides('')).toEqual({});
    expect(parseClassroomOverrides('{bad json')).toEqual({});
    expect(parseClassroomOverrides('[]')).toEqual({});
    expect(parseClassroomOverrides(JSON.stringify({ PreK: { ratio: 10, maxGroup: 20 } }))).toEqual({});
    expect(parseClassroomOverrides(JSON.stringify({ Infants: { ratio: 0, maxGroup: 8 } }))).toEqual({});
    expect(parseClassroomOverrides(JSON.stringify({ Infants: { ratio: 36, maxGroup: 8 } }))).toEqual({});
    expect(parseClassroomOverrides(JSON.stringify({ Infants: { ratio: 4, maxGroup: 71 } }))).toEqual({});
    expect(parseClassroomOverrides(JSON.stringify({ Infants: { ratio: 4.5, maxGroup: 8 } }))).toEqual({});
  });
});

describe('resolveTenantCompliance — Pack, Timezone, and Custom Ratio Merge', () => {
  it('defaults to Ohio DCY when settings are missing', () => {
    const resolved = resolveTenantCompliance(null);
    expect(resolved.pack.id).toBe('ohio_dcy');
    expect(resolved.timezone).toBe('America/New_York');
    expect(resolved.classrooms).toHaveLength(4);
    expect(resolved.classrooms[0].ratio).toBe(5);
    expect(resolved.overrides).toEqual({});
  });

  it('merges classroom overrides onto the selected state pack without mutating pack defaults', () => {
    const resolved = resolveTenantCompliance({
      compliancePreset: 'texas_hhsc',
      stateCode: 'TX',
      timezone: '',
      classroomRatiosJson: JSON.stringify({ Infants: { ratio: 3, maxGroup: 6 } }),
    });

    expect(resolved.pack.id).toBe('texas_hhsc');
    expect(resolved.timezone).toBe('America/Chicago');
    expect(resolved.classrooms.find((c) => c.id === 'Infants')?.ratio).toBe(3);
    expect(resolved.classrooms.find((c) => c.id === 'Infants')?.maxGroup).toBe(6);
    expect(resolved.classrooms.find((c) => c.id === 'Preschool')?.ratio).toBe(15);
    // Original pack remains untouched
    expect(TEXAS_HHSC_PACK.defaultClassrooms.find((c) => c.id === 'Infants')?.ratio).toBe(4);
  });

  it('honors explicit tenant timezone over pack defaultTimezone', () => {
    const resolved = resolveTenantCompliance({
      compliancePreset: 'texas_hhsc',
      stateCode: 'TX',
      timezone: 'America/Denver',
    });
    expect(resolved.timezone).toBe('America/Denver');
  });
});

describe('getRatioForAgeMonths — State-by-State Statutory Bands', () => {
  it('computes Ohio OAC 5180:2-12-18 bands accurately', () => {
    expect(getRatioForAgeMonths(6, OHIO_DCY_PACK)).toMatchObject({ maxChildrenPerStaff: 5, maxGroupSize: 12 });
    expect(getRatioForAgeMonths(12, OHIO_DCY_PACK)).toMatchObject({ maxChildrenPerStaff: 6, maxGroupSize: 12 });
    expect(getRatioForAgeMonths(24, OHIO_DCY_PACK)).toMatchObject({ maxChildrenPerStaff: 7, maxGroupSize: 14 });
    expect(getRatioForAgeMonths(32, OHIO_DCY_PACK)).toMatchObject({ maxChildrenPerStaff: 8, maxGroupSize: 16 });
    expect(getRatioForAgeMonths(40, OHIO_DCY_PACK)).toMatchObject({ maxChildrenPerStaff: 12, maxGroupSize: 24 });
    expect(getRatioForAgeMonths(54, OHIO_DCY_PACK)).toMatchObject({ maxChildrenPerStaff: 14, maxGroupSize: 28 });
    expect(getRatioForAgeMonths(84, OHIO_DCY_PACK)).toMatchObject({ maxChildrenPerStaff: 18, maxGroupSize: 36 });
    expect(getRatioForAgeMonths(138, OHIO_DCY_PACK)).toMatchObject({ maxChildrenPerStaff: 20, maxGroupSize: 40 });
    expect(getRatioForAgeMonths(1200, OHIO_DCY_PACK)).toMatchObject({ maxChildrenPerStaff: 20, maxGroupSize: 40 });
  });

  it('computes Pennsylvania 55 Pa. Code Ch. 3270 bands accurately', () => {
    expect(getRatioForAgeMonths(6, PENNSYLVANIA_DHS_PACK)).toMatchObject({ maxChildrenPerStaff: 4, maxGroupSize: 8 });
    expect(getRatioForAgeMonths(18, PENNSYLVANIA_DHS_PACK)).toMatchObject({ maxChildrenPerStaff: 5, maxGroupSize: 10 });
    expect(getRatioForAgeMonths(30, PENNSYLVANIA_DHS_PACK)).toMatchObject({ maxChildrenPerStaff: 6, maxGroupSize: 12 });
    expect(getRatioForAgeMonths(48, PENNSYLVANIA_DHS_PACK)).toMatchObject({ maxChildrenPerStaff: 10, maxGroupSize: 20 });
    expect(getRatioForAgeMonths(84, PENNSYLVANIA_DHS_PACK)).toMatchObject({ maxChildrenPerStaff: 12, maxGroupSize: 24 });
  });

  it('computes Texas 26 TAC Ch. 746 bands accurately', () => {
    expect(getRatioForAgeMonths(6, TEXAS_HHSC_PACK)).toMatchObject({ maxChildrenPerStaff: 4, maxGroupSize: 10 });
    expect(getRatioForAgeMonths(14, TEXAS_HHSC_PACK)).toMatchObject({ maxChildrenPerStaff: 5, maxGroupSize: 13 });
    expect(getRatioForAgeMonths(20, TEXAS_HHSC_PACK)).toMatchObject({ maxChildrenPerStaff: 9, maxGroupSize: 18 });
    expect(getRatioForAgeMonths(30, TEXAS_HHSC_PACK)).toMatchObject({ maxChildrenPerStaff: 11, maxGroupSize: 22 });
    expect(getRatioForAgeMonths(42, TEXAS_HHSC_PACK)).toMatchObject({ maxChildrenPerStaff: 15, maxGroupSize: 30 });
    expect(getRatioForAgeMonths(54, TEXAS_HHSC_PACK)).toMatchObject({ maxChildrenPerStaff: 18, maxGroupSize: 35 });
    expect(getRatioForAgeMonths(66, TEXAS_HHSC_PACK)).toMatchObject({ maxChildrenPerStaff: 22, maxGroupSize: 35 });
    expect(getRatioForAgeMonths(96, TEXAS_HHSC_PACK)).toMatchObject({ maxChildrenPerStaff: 26, maxGroupSize: 35 });
  });

  it('computes Generic US baseline bands accurately', () => {
    expect(getRatioForAgeMonths(6, GENERIC_US_PACK)).toMatchObject({ maxChildrenPerStaff: 4, maxGroupSize: 8 });
    expect(getRatioForAgeMonths(24, GENERIC_US_PACK)).toMatchObject({ maxChildrenPerStaff: 6, maxGroupSize: 12 });
    expect(getRatioForAgeMonths(48, GENERIC_US_PACK)).toMatchObject({ maxChildrenPerStaff: 10, maxGroupSize: 20 });
    expect(getRatioForAgeMonths(84, GENERIC_US_PACK)).toMatchObject({ maxChildrenPerStaff: 15, maxGroupSize: 30 });
  });
});

describe('computeComplianceReadiness — Multistate Evaluator', () => {
  it('evaluates Ohio DCY with 7 items and seasonal tornado window', () => {
    const res = computeComplianceReadiness(makeBaseInput(), OHIO_DCY_PACK);
    expect(res.score).toBe(100);
    expect(res.items).toHaveLength(7);
    expect(res.tornadoRequiredNow).toBe(true);
    expect(res.items.find((i) => i.key === 'quality_screenings')?.label).toContain('SUTQ');
  });

  it('evaluates Pennsylvania DHS with annual tornado/lockdown drills and non-exempt school-age medicals', () => {
    const paInput = makeBaseInput({
      todayIso: '2026-07-15',
      safetyDrills: [
        { drillType: 'fire', drillDate: '2026-07-02' },
        { drillType: 'tornado', drillDate: '2026-02-14' }, // earlier in same year -> satisfies annual
        { drillType: 'lockdown', drillDate: '2026-01-20' }, // earlier in same year -> satisfies annual
      ],
    });
    const paPass = computeComplianceReadiness(paInput, PENNSYLVANIA_DHS_PACK);
    expect(paPass.score).toBe(100);
    expect(paPass.items).toHaveLength(7);
    expect(paPass.fireDoneThisPeriod).toBe(true);
    expect(paPass.tornadoDoneThisPeriod).toBe(true);
    expect(paPass.lockdownDoneThisPeriod).toBe(true);
    expect(paPass.items.find((i) => i.key === 'quality_screenings')?.label).toContain('Keystone STARS');
    expect(paPass.items.find((i) => i.key === 'medical_statements')?.label).toContain('CD 51');

    // School-age child with expired medical statement IS flagged in PA (medicalSchoolAgeExempt: false)
    paInput.activeChildren[1].medicalStatementExpiresAt = '2025-12-01';
    const paExpired = computeComplianceReadiness(paInput, PENNSYLVANIA_DHS_PACK);
    expect(paExpired.items.find((i) => i.key === 'medical_statements')?.status).toBe('action_needed');
  });

  it('evaluates Texas HHSC with quarterly severe weather/lockdown drills and Texas Rising Star', () => {
    const txInput = makeBaseInput({
      todayIso: '2026-08-20', // Q3
      safetyDrills: [
        { drillType: 'fire', drillDate: '2026-08-03' },
        { drillType: 'tornado', drillDate: '2026-07-12' }, // Same Q3
        { drillType: 'lockdown', drillDate: '2026-07-19' }, // Same Q3
      ],
    });
    const res = computeComplianceReadiness(txInput, TEXAS_HHSC_PACK);
    expect(res.score).toBe(100);
    expect(res.items).toHaveLength(7);
    expect(res.items.find((i) => i.key === 'ratios')?.label).toContain('26 TAC');
    expect(res.items.find((i) => i.key === 'medical_statements')?.label).toContain('Form 3014');
    expect(res.items.find((i) => i.key === 'quality_screenings')?.label).toContain('Texas Rising Star');
  });

  it('omits qualityProgram readiness row for generic_us when qualityProgram.enabled is false', () => {
    const genericInput = makeBaseInput({
      activeChildren: [
        {
          id: 'child-1',
          ageGroup: 'infant',
          immunizationStatus: 'complete',
          allergies: null,
          chronicConditions: null,
          hasHealthCarePlan: false,
          medicalStatementExpiresAt: '2027-02-01',
          qualityScreeningDueAt: '2020-01-01', // Ignored when qualityProgram.enabled === false
        },
      ],
    });

    const res = computeComplianceReadiness(genericInput, GENERIC_US_PACK);
    expect(res.items).toHaveLength(6);
    expect(res.items.some((i) => i.key === 'quality_screenings')).toBe(false);
    expect(res.score).toBe(100);

    // Verify score is rounded cleanly over 6 items when 1 item is action_needed (5/6 = 83%)
    const oneMissing = computeComplianceReadiness(
      { ...genericInput, classroomRatiosInCompliance: false },
      GENERIC_US_PACK
    );
    expect(oneMissing.items).toHaveLength(6);
    expect(oneMissing.score).toBe(83);
  });
});
