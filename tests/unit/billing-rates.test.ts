import { describe, expect, it } from 'bun:test';
import { computeChildPeriodCharges } from '@/lib/billing-calc';
import {
  buildBillingRateConfig,
  getCurrentBillingWeek,
  isValidIsoDate,
  resolveSchoolAgeBillingRate,
  resolveWeeklyTuitionLineItem,
  SchoolBreakPeriodPayloadSchema,
  type SchoolBreakPeriodLike,
} from '@/lib/billing-rates';
import { SettingsSchema } from '@/pages/api/tenant/settings';

const DEFAULT_CONFIG = buildBillingRateConfig();

const SUMMER_BREAK: SchoolBreakPeriodLike = {
  id: 'bp-summer',
  name: 'Summer Break 2027',
  startDate: '2027-06-07',
  endDate: '2027-08-20',
  weeklyRateCents: null,
};

describe('School-Age Break / Summer Billing Rates', () => {
  it('validates ISO calendar dates strictly including leap years', () => {
    expect(isValidIsoDate('2027-06-07')).toBe(true);
    expect(isValidIsoDate('2024-02-29')).toBe(true);
    expect(isValidIsoDate('2026-02-29')).toBe(false);
    expect(isValidIsoDate('2026-02-30')).toBe(false);
    expect(isValidIsoDate('2026-13-01')).toBe(false);
    expect(isValidIsoDate('2026-6-7')).toBe(false);
  });

  it('computes Monday-Saturday billing weeks for Mon, Wed, Sat, and Sun', () => {
    expect(getCurrentBillingWeek('2026-12-28')).toEqual({
      periodStart: '2026-12-28',
      periodEnd: '2027-01-02',
      dueDate: '2026-12-28',
    });
    expect(getCurrentBillingWeek('2026-12-30')).toEqual({
      periodStart: '2026-12-28',
      periodEnd: '2027-01-02',
      dueDate: '2026-12-28',
    });
    expect(getCurrentBillingWeek('2027-01-02')).toEqual({
      periodStart: '2026-12-28',
      periodEnd: '2027-01-02',
      dueDate: '2026-12-28',
    });
    expect(getCurrentBillingWeek('2027-01-03')).toEqual({
      periodStart: '2027-01-04',
      periodEnd: '2027-01-09',
      dueDate: '2027-01-04',
    });
  });

  it('uses regular school-year rate when no break periods are configured', () => {
    const res = resolveSchoolAgeBillingRate({
      periodStart: '2027-06-07',
      periodEnd: '2027-06-12',
      config: DEFAULT_CONFIG,
      breakPeriods: [],
    });
    expect(res.appliedMode).toBe('regular');
    expect(res.rateCents).toBe(27500);
    expect(res.rateSource).toBe('regular_default');
    expect(res.matchedBreak).toBeNull();
    expect(res.totalBreakWeekdaysInPeriod).toBe(0);
    expect(res.totalWeekdaysInPeriod).toBe(5);
  });

  it('auto-applies center default break rate for a full break week (5/5 weekdays)', () => {
    const res = resolveSchoolAgeBillingRate({
      periodStart: '2027-06-14',
      periodEnd: '2027-06-19',
      config: DEFAULT_CONFIG,
      breakPeriods: [SUMMER_BREAK],
    });
    expect(res.appliedMode).toBe('break');
    expect(res.rateCents).toBe(30000);
    expect(res.rateSource).toBe('break_auto');
    expect(res.labelSuffix).toBe('Summer Break 2027');
    expect(res.totalBreakWeekdaysInPeriod).toBe(5);
  });

  it('keeps regular rate for a 2-weekday partial overlap but reports overlap details', () => {
    const res = resolveSchoolAgeBillingRate({
      periodStart: '2027-05-31',
      periodEnd: '2027-06-05',
      config: DEFAULT_CONFIG,
      breakPeriods: [
        {
          id: 'bp-thu-fri',
          name: 'Early Summer',
          startDate: '2027-06-03',
          endDate: '2027-06-10',
          weeklyRateCents: null,
        },
      ],
    });
    expect(res.appliedMode).toBe('regular');
    expect(res.rateCents).toBe(27500);
    expect(res.rateSource).toBe('regular_default');
    expect(res.matchedBreak).toBeNull();
    expect(res.totalBreakWeekdaysInPeriod).toBe(2);
    expect(res.overlappingBreaks).toHaveLength(1);
    expect(res.overlappingBreaks[0].period.name).toBe('Early Summer');
  });

  it('auto-applies break rate at the exact 3-weekday threshold (Wed-Fri)', () => {
    const res = resolveSchoolAgeBillingRate({
      periodStart: '2027-05-31',
      periodEnd: '2027-06-05',
      config: DEFAULT_CONFIG,
      breakPeriods: [
        {
          id: 'bp-wed-fri',
          name: 'Summer Kickoff',
          startDate: '2027-06-02',
          endDate: '2027-06-10',
          weeklyRateCents: null,
        },
      ],
    });
    expect(res.appliedMode).toBe('break');
    expect(res.rateCents).toBe(30000);
    expect(res.rateSource).toBe('break_auto');
    expect(res.totalBreakWeekdaysInPeriod).toBe(3);
  });

  it('does not count Saturday or Sunday toward the 3-weekday threshold', () => {
    const res = resolveSchoolAgeBillingRate({
      periodStart: '2027-06-07',
      periodEnd: '2027-06-13',
      config: DEFAULT_CONFIG,
      breakPeriods: [
        {
          id: 'bp-fri-sun',
          name: 'Weekend Overlap',
          startDate: '2027-06-11',
          endDate: '2027-06-13',
          weeklyRateCents: null,
        },
      ],
    });
    expect(res.appliedMode).toBe('regular');
    expect(res.totalBreakWeekdaysInPeriod).toBe(1);
  });

  it('respects custom per-break rate overrides including $0 and inherits null', () => {
    const customRes = resolveSchoolAgeBillingRate({
      periodStart: '2027-06-14',
      periodEnd: '2027-06-19',
      config: DEFAULT_CONFIG,
      breakPeriods: [{ ...SUMMER_BREAK, weeklyRateCents: 32500 }],
    });
    expect(customRes.rateCents).toBe(32500);

    const zeroRes = resolveSchoolAgeBillingRate({
      periodStart: '2027-06-14',
      periodEnd: '2027-06-19',
      config: DEFAULT_CONFIG,
      breakPeriods: [{ ...SUMMER_BREAK, weeklyRateCents: 0 }],
    });
    expect(zeroRes.appliedMode).toBe('break');
    expect(zeroRes.rateCents).toBe(0);
  });

  it('unions adjacent breaks in the same week and chooses primary break deterministically', () => {
    const res = resolveSchoolAgeBillingRate({
      periodStart: '2027-12-20',
      periodEnd: '2027-12-25',
      config: DEFAULT_CONFIG,
      breakPeriods: [
        {
          id: 'bp-b',
          name: 'Holiday Closure',
          startDate: '2027-12-23',
          endDate: '2027-12-24',
          weeklyRateCents: 31000,
        },
        {
          id: 'bp-a',
          name: 'Winter Break',
          startDate: '2027-12-22',
          endDate: '2027-12-22',
          weeklyRateCents: 29500,
        },
      ],
    });
    expect(res.appliedMode).toBe('break');
    expect(res.totalBreakWeekdaysInPeriod).toBe(3);
    expect(res.matchedBreak?.period.name).toBe('Holiday Closure');
    expect(res.rateCents).toBe(31000);
  });

  it('supports manual override to force break rate or regular rate', () => {
    // Force break on non-break week -> uses center default & generic label
    const forcedBreakNoOverlap = resolveSchoolAgeBillingRate({
      periodStart: '2027-02-01',
      periodEnd: '2027-02-06',
      config: DEFAULT_CONFIG,
      breakPeriods: [SUMMER_BREAK],
      override: 'break',
    });
    expect(forcedBreakNoOverlap.appliedMode).toBe('break');
    expect(forcedBreakNoOverlap.rateSource).toBe('break_override');
    expect(forcedBreakNoOverlap.rateCents).toBe(30000);
    expect(forcedBreakNoOverlap.labelSuffix).toBe('School Break');

    // Force break on 2-weekday partial break -> uses that break's name & custom rate
    const forcedBreakPartial = resolveSchoolAgeBillingRate({
      periodStart: '2027-05-31',
      periodEnd: '2027-06-05',
      config: DEFAULT_CONFIG,
      breakPeriods: [
        {
          id: 'bp-partial',
          name: 'Spring Transition',
          startDate: '2027-06-03',
          endDate: '2027-06-10',
          weeklyRateCents: 31500,
        },
      ],
      override: 'break',
    });
    expect(forcedBreakPartial.appliedMode).toBe('break');
    expect(forcedBreakPartial.rateSource).toBe('break_override');
    expect(forcedBreakPartial.rateCents).toBe(31500);
    expect(forcedBreakPartial.labelSuffix).toBe('Spring Transition');

    // Force regular during active summer break
    const forcedRegular = resolveSchoolAgeBillingRate({
      periodStart: '2027-06-14',
      periodEnd: '2027-06-19',
      config: DEFAULT_CONFIG,
      breakPeriods: [SUMMER_BREAK],
      override: 'regular',
    });
    expect(forcedRegular.appliedMode).toBe('regular');
    expect(forcedRegular.rateSource).toBe('regular_override');
    expect(forcedRegular.rateCents).toBe(27500);
  });

  it('builds weekly tuition line items keeping infant/toddler/preschool unaffected during breaks', () => {
    const breakResolution = resolveSchoolAgeBillingRate({
      periodStart: '2027-06-14',
      periodEnd: '2027-06-19',
      config: DEFAULT_CONFIG,
      breakPeriods: [SUMMER_BREAK],
    });

    expect(
      resolveWeeklyTuitionLineItem({
        ageGroup: 'infant',
        childName: 'Leo',
        periodStart: '2027-06-14',
        periodEnd: '2027-06-19',
        config: DEFAULT_CONFIG,
        schoolAgeResolution: breakResolution,
      })
    ).toMatchObject({ unitPriceCents: 42500, amountCents: 42500, description: 'Weekly Infant Tuition — Leo (2027-06-14 to 2027-06-19)' });

    expect(
      resolveWeeklyTuitionLineItem({
        ageGroup: 'toddler',
        childName: 'Mia',
        periodStart: '2027-06-14',
        periodEnd: '2027-06-19',
        config: DEFAULT_CONFIG,
        schoolAgeResolution: breakResolution,
      })
    ).toMatchObject({ unitPriceCents: 37500, amountCents: 37500, description: 'Weekly Toddler Tuition — Mia (2027-06-14 to 2027-06-19)' });

    expect(
      resolveWeeklyTuitionLineItem({
        ageGroup: 'preschool',
        childName: 'Nora',
        periodStart: '2027-06-14',
        periodEnd: '2027-06-19',
        config: DEFAULT_CONFIG,
        schoolAgeResolution: breakResolution,
      })
    ).toMatchObject({ unitPriceCents: 32500, amountCents: 32500, description: 'Weekly Preschool / Pre-K Tuition — Nora (2027-06-14 to 2027-06-19)' });

    expect(
      resolveWeeklyTuitionLineItem({
        ageGroup: 'school_age',
        childName: 'Sam',
        periodStart: '2027-06-14',
        periodEnd: '2027-06-19',
        config: DEFAULT_CONFIG,
        schoolAgeResolution: breakResolution,
      })
    ).toMatchObject({
      unitPriceCents: 30000,
      amountCents: 30000,
      description: 'Weekly School-Age Break Tuition (Summer Break 2027) — Sam (2027-06-14 to 2027-06-19)',
    });
  });

  it('validates SchoolBreakPeriodPayloadSchema cleanly', () => {
    const valid = SchoolBreakPeriodPayloadSchema.parse({
      name: '  Summer Break 2027  ',
      startDate: '2027-06-07',
      endDate: '2027-08-20',
      weeklyRateDollars: '',
      notes: '  Full-day camp  ',
    });
    expect(valid).toEqual({
      name: 'Summer Break 2027',
      startDate: '2027-06-07',
      endDate: '2027-08-20',
      weeklyRateDollars: null,
      notes: 'Full-day camp',
    });

    const zeroRate = SchoolBreakPeriodPayloadSchema.parse({
      name: 'Scholarship Week',
      startDate: '2027-07-05',
      endDate: '2027-07-10',
      weeklyRateDollars: 0,
    });
    expect(zeroRate.weeklyRateDollars).toBe(0);

    expect(
      SchoolBreakPeriodPayloadSchema.safeParse({
        name: 'Bad Range',
        startDate: '2027-06-20',
        endDate: '2027-06-10',
      }).success
    ).toBe(false);

    expect(
      SchoolBreakPeriodPayloadSchema.safeParse({
        name: 'Bad Date',
        startDate: '2027-02-30',
        endDate: '2027-03-05',
      }).success
    ).toBe(false);
  });

  it('keeps schoolAgeBreakWeeklyDollars optional in SettingsSchema for backward compatibility', () => {
    const basePayload = {
      legalName: 'Test Center LLC',
      licensedCapacity: 40,
      infantWeeklyDollars: 425,
      toddlerWeeklyDollars: 375,
      preschoolWeeklyDollars: 325,
      schoolAgeWeeklyDollars: 275,
      latePickupFeeDollars: 50,
      lateStrikeMinutes: 60,
    };
    const withoutBreak = SettingsSchema.safeParse(basePayload);
    expect(withoutBreak.success).toBe(true);
    if (withoutBreak.success) {
      expect(withoutBreak.data.schoolAgeBreakWeeklyDollars).toBeUndefined();
    }

    const withBreak = SettingsSchema.safeParse({
      ...basePayload,
      schoolAgeBreakWeeklyDollars: 300,
    });
    expect(withBreak.success).toBe(true);
    if (withBreak.success) {
      expect(withBreak.data.schoolAgeBreakWeeklyDollars).toBe(300);
    }
  });

  it('integrates schoolAgeBreak into computeChildPeriodCharges for weekly, drop-in, and custom-rate scholars', () => {
    const settings = {
      infantWeeklyCents: 42500,
      toddlerWeeklyCents: 37500,
      preschoolWeeklyCents: 32500,
      schoolAgeWeeklyCents: 27500,
      schoolAgeBreakWeeklyCents: 30000,
      infantHourlyCents: 1600,
      toddlerHourlyCents: 1600,
      preschoolHourlyCents: 1300,
      schoolAgeHourlyCents: 1100,
      weeklyIncludedHours: 45,
    };
    const logs = [
      // 47 total hours (2 extra hours over 45h)
      { checkInAt: '2027-06-14T08:00:00Z', checkOutAt: '2027-06-14T18:00:00Z', absentType: null },
      { checkInAt: '2027-06-15T08:00:00Z', checkOutAt: '2027-06-15T18:00:00Z', absentType: null },
      { checkInAt: '2027-06-16T08:00:00Z', checkOutAt: '2027-06-16T18:00:00Z', absentType: null },
      { checkInAt: '2027-06-17T08:00:00Z', checkOutAt: '2027-06-17T18:00:00Z', absentType: null },
      { checkInAt: '2027-06-18T08:00:00Z', checkOutAt: '2027-06-18T15:00:00Z', absentType: null },
    ];
    const breakInfo = { rateCents: 30000, labelSuffix: 'Summer Break 2027' };

    const weeklyRes = computeChildPeriodCharges({
      child: { id: 'c1', fullLegalName: 'Sam', ageGroup: 'school_age', billingPlan: 'weekly' },
      schoolAgeBreak: breakInfo,
      logs,
      settings,
      periodStart: '2027-06-14',
      periodEnd: '2027-06-19',
    });
    expect(weeklyRes.schoolAgeBreakApplied).toBe(true);
    expect(weeklyRes.lines[0]).toMatchObject({
      kind: 'weekly_tuition',
      amountCents: 30000,
      description: 'Weekly School-Age Break Tuition (Summer Break 2027) — Sam (2027-06-14 to 2027-06-19)',
    });
    expect(weeklyRes.lines[1]).toMatchObject({
      kind: 'extra_hours',
      amountCents: 2200, // 2h * $11/hr
    });

    // Drop-in hourly child is unaffected by weekly break rate
    const dropInRes = computeChildPeriodCharges({
      child: { id: 'c2', fullLegalName: 'Riley', ageGroup: 'school_age', billingPlan: 'hourly' },
      schoolAgeBreak: breakInfo,
      logs: [{ checkInAt: '2027-06-14T08:00:00Z', checkOutAt: '2027-06-14T13:00:00Z', absentType: null }],
      settings,
      periodStart: '2027-06-14',
      periodEnd: '2027-06-19',
    });
    expect(dropInRes.schoolAgeBreakApplied).toBe(false);
    expect(dropInRes.lines[0]).toMatchObject({ kind: 'drop_in_hourly', amountCents: 5500 });

    // Per-child custom weekly rate takes precedence over break rate
    const customRes = computeChildPeriodCharges({
      child: {
        id: 'c3',
        fullLegalName: 'Jordan',
        ageGroup: 'school_age',
        billingPlan: 'weekly',
        customWeeklyCents: 25000,
      },
      schoolAgeBreak: breakInfo,
      logs: [],
      settings,
      periodStart: '2027-06-14',
      periodEnd: '2027-06-19',
    });
    expect(customRes.schoolAgeBreakApplied).toBe(false);
    expect(customRes.lines[0]).toMatchObject({ kind: 'weekly_tuition', amountCents: 25000 });
  });
});
