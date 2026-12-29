import { describe, expect, it } from 'bun:test';
import {
  DEFAULT_WEEKLY_INCLUDED_HOURS,
  computeAttendedMinutes,
  computeChildPeriodCharges,
  formatHours,
  hasPfccCopayBilledForFamily,
  hasWeeklyRunInvoiceForFamily,
  hasWeeklyTuitionBilledForChild,
  hourlyRateForAge,
  isDropInHourlyItem,
  isInvoiceVisibleToParent,
  isWeeklyTuitionItem,
  resolveChildBillingPlan,
  resolveChildEffectiveRates,
  roundMinutesToQuarterHours,
  roundQuarterHours,
  simulateFamilyInvoice,
  weeklyRateForAge,
} from '@/lib/billing-calc';

describe('Billing Calculations — Private-Pay Weekly + Extra Hourly & Drop-In Hourly', () => {
  it('rounds minutes to nearest 15-minute (0.25 hr) increments', () => {
    expect(roundMinutesToQuarterHours(0)).toBe(0);
    expect(roundMinutesToQuarterHours(-10)).toBe(0);
    expect(roundMinutesToQuarterHours(7)).toBe(0);
    expect(roundMinutesToQuarterHours(8)).toBe(0.25);
    expect(roundMinutesToQuarterHours(15)).toBe(0.25);
    expect(roundMinutesToQuarterHours(22)).toBe(0.25);
    expect(roundMinutesToQuarterHours(23)).toBe(0.5);
    expect(roundMinutesToQuarterHours(45)).toBe(0.75);
    expect(roundMinutesToQuarterHours(2550)).toBe(42.5);
  });

  it('rounds hours cleanly to quarter-hour steps and formats display hours', () => {
    expect(roundQuarterHours(1.1)).toBe(1);
    expect(roundQuarterHours(1.15)).toBe(1.25);
    expect(roundQuarterHours(1.63)).toBe(1.75);
    expect(formatHours(2)).toBe('2');
    expect(formatHours(1.5)).toBe('1.5');
    expect(formatHours(1.25)).toBe('1.25');
  });

  it('resolves per-child billing plan over family default billingFrequency', () => {
    expect(resolveChildBillingPlan('hourly', 'weekly')).toBe('hourly');
    expect(resolveChildBillingPlan('weekly', 'hourly')).toBe('weekly');
    expect(resolveChildBillingPlan(null, 'hourly')).toBe('hourly');
    expect(resolveChildBillingPlan(undefined, null)).toBe('weekly');
  });

  it('computes attended minutes ignoring absent logs or incomplete check-ins', () => {
    const mins = computeAttendedMinutes([
      {
        checkInAt: '2026-12-14T12:00:00Z',
        checkOutAt: '2026-12-14T18:40:00Z', // 6h 40m = 400m
        absentType: null,
      },
      {
        checkInAt: '2026-12-15T12:00:00Z',
        checkOutAt: null, // open / missing checkout ignored
        absentType: null,
      },
      {
        checkInAt: '2026-12-16T12:00:00Z',
        checkOutAt: '2026-12-16T14:00:00Z',
        absentType: 'excused', // absent log ignored
      },
    ]);
    expect(mins).toBe(400);
  });

  it('bills Weekly child flat weekly rate when attended hours <= signed weekly schedule', () => {
    const res = computeChildPeriodCharges({
      child: { id: 'c1', fullLegalName: 'Ava Smith', ageGroup: 'preschool', billingPlan: 'weekly' },
      familyBillingFrequency: 'weekly',
      weeklyScheduledHours: 40,
      logs: [
        { checkInAt: '2026-12-14T12:00:00Z', checkOutAt: '2026-12-14T20:00:00Z', absentType: null }, // 8h
        { checkInAt: '2026-12-15T12:00:00Z', checkOutAt: '2026-12-15T20:00:00Z', absentType: null }, // 8h
      ],
      periodStart: '2026-12-14',
      periodEnd: '2026-12-19',
    });

    expect(res.plan).toBe('weekly');
    expect(res.extraHours).toBe(0);
    expect(res.lines).toHaveLength(1);
    expect(res.lines[0].kind).toBe('weekly_tuition');
    expect(res.lines[0].amountCents).toBe(weeklyRateForAge('preschool'));
  });

  it('bills Weekly child flat weekly rate PLUS hourly extra hours when exceeding signed schedule', () => {
    // 42h 20m = 2540 mins -> rounds to 42.25 hrs vs 40h signed schedule -> 2.25 extra hrs @ $13/hr = $29.25 (2925 cents)
    const res = computeChildPeriodCharges({
      child: { id: 'c1', fullLegalName: 'Ava Smith', ageGroup: 'preschool', billingPlan: 'weekly' },
      familyBillingFrequency: 'weekly',
      weeklyScheduledHours: 40,
      logs: [
        { checkInAt: '2026-12-14T10:00:00Z', checkOutAt: '2026-12-14T20:00:00Z', absentType: null }, // 10h
        { checkInAt: '2026-12-15T10:00:00Z', checkOutAt: '2026-12-15T20:00:00Z', absentType: null }, // 10h
        { checkInAt: '2026-12-16T10:00:00Z', checkOutAt: '2026-12-16T20:00:00Z', absentType: null }, // 10h
        { checkInAt: '2026-12-17T10:00:00Z', checkOutAt: '2026-12-17T22:20:00Z', absentType: null }, // 12h 20m
      ],
      periodStart: '2026-12-14',
      periodEnd: '2026-12-19',
    });

    expect(res.attendedHours).toBe(42.25);
    expect(res.extraHours).toBe(2.25);
    expect(res.lines).toHaveLength(2);
    expect(res.lines[0].kind).toBe('weekly_tuition');
    expect(res.lines[0].amountCents).toBe(32500);
    expect(res.lines[1].kind).toBe('extra_hours');
    expect(res.lines[1].amountCents).toBe(Math.round(2.25 * hourlyRateForAge('preschool')));
    expect(res.lines[1].description).toContain('Extra Care Hours over 40h Week');
    expect(res.lines[1].description).toContain('2.25 hrs');
  });

  it('respects custom signed weeklyScheduledHours (e.g. 30h schedule)', () => {
    const res = computeChildPeriodCharges({
      child: { id: 'c1', fullLegalName: 'Noah Lee', ageGroup: 'toddler', billingPlan: 'weekly' },
      weeklyScheduledHours: 30,
      logs: [
        { checkInAt: '2026-12-14T12:00:00Z', checkOutAt: '2026-12-14T22:00:00Z', absentType: null }, // 10h
        { checkInAt: '2026-12-15T12:00:00Z', checkOutAt: '2026-12-15T22:00:00Z', absentType: null }, // 10h
        { checkInAt: '2026-12-16T12:00:00Z', checkOutAt: '2026-12-16T22:00:00Z', absentType: null }, // 10h
        { checkInAt: '2026-12-17T12:00:00Z', checkOutAt: '2026-12-17T14:30:00Z', absentType: null }, // 2.5h
      ],
      periodStart: '2026-12-14',
      periodEnd: '2026-12-19',
    });

    expect(res.scheduledHours).toBe(30);
    expect(res.extraHours).toBe(2.5);
    expect(res.lines[1].amountCents).toBe(Math.round(2.5 * 1600));
  });

  it('bills Drop-In child purely by attended hours rounded to nearest 15 min without weekly charge', () => {
    // 6h 40m = 400 mins -> rounds to 6.75 hrs * $11.00/hr (school_age) = $74.25 (7425 cents)
    const res = computeChildPeriodCharges({
      child: { id: 'c2', fullLegalName: 'Arnold Plyler', ageGroup: 'school_age', billingPlan: 'hourly' },
      familyBillingFrequency: 'weekly', // per-child plan overrides family default
      logs: [{ checkInAt: '2026-12-14T13:00:00Z', checkOutAt: '2026-12-14T19:40:00Z', absentType: null }],
      periodStart: '2026-12-14',
      periodEnd: '2026-12-19',
    });

    expect(res.plan).toBe('hourly');
    expect(res.attendedHours).toBe(6.75);
    expect(res.lines).toHaveLength(1);
    expect(res.lines[0].kind).toBe('drop_in_hourly');
    expect(res.lines[0].amountCents).toBe(7425);
    expect(res.lines[0].description).toContain('Drop-In Hourly Care');
    expect(res.lines[0].description).toContain('6.75 hrs @ $11.00/hr');
  });

  it('produces zero lines for a Drop-In child with 0 attended hours', () => {
    const res = computeChildPeriodCharges({
      child: { id: 'c2', fullLegalName: 'Drop-In Scholar', ageGroup: 'infant', billingPlan: 'hourly' },
      logs: [],
      periodStart: '2026-12-14',
      periodEnd: '2026-12-19',
    });

    expect(res.plan).toBe('hourly');
    expect(res.attendedHours).toBe(0);
    expect(res.lines).toHaveLength(0);
  });

  it('defaults included weekly hours to 45 when neither child nor center overrides it', () => {
    const res = computeChildPeriodCharges({
      child: { id: 'c3', fullLegalName: 'Maya Patel', ageGroup: 'preschool', billingPlan: 'weekly' },
      logs: [
        { checkInAt: '2026-12-14T10:00:00Z', checkOutAt: '2026-12-14T20:00:00Z', absentType: null }, // 10h
        { checkInAt: '2026-12-15T10:00:00Z', checkOutAt: '2026-12-15T20:00:00Z', absentType: null }, // 10h
        { checkInAt: '2026-12-16T10:00:00Z', checkOutAt: '2026-12-16T20:00:00Z', absentType: null }, // 10h
        { checkInAt: '2026-12-17T10:00:00Z', checkOutAt: '2026-12-17T20:00:00Z', absentType: null }, // 10h
        { checkInAt: '2026-12-18T10:00:00Z', checkOutAt: '2026-12-18T17:30:00Z', absentType: null }, // 7.5h
      ],
      periodStart: '2026-12-14',
      periodEnd: '2026-12-19',
    });

    expect(DEFAULT_WEEKLY_INCLUDED_HOURS).toBe(45);
    expect(res.includedHours).toBe(45);
    expect(res.scheduledHours).toBe(45);
    expect(res.attendedHours).toBe(47.5);
    expect(res.extraHours).toBe(2.5);
    expect(res.lines[1].description).toContain('Extra Care Hours over 45h Week');
    expect(res.lines[1].amountCents).toBe(Math.round(2.5 * 1300));
  });

  it('prefers per-child overrides over center settings including $0 scholarship rates', () => {
    const settings = {
      infantWeeklyCents: 42500,
      toddlerWeeklyCents: 37500,
      preschoolWeeklyCents: 32500,
      schoolAgeWeeklyCents: 27500,
      infantHourlyCents: 1600,
      toddlerHourlyCents: 1600,
      preschoolHourlyCents: 1300,
      schoolAgeHourlyCents: 1100,
      weeklyIncludedHours: 45,
      latePickupFeeCents: 5000,
    };

    const staffChild = resolveChildEffectiveRates(
      {
        ageGroup: 'infant',
        billingPlan: 'weekly',
        customWeeklyCents: 0,
        customHourlyCents: 0,
        weeklyIncludedHours: 50,
      },
      'weekly',
      settings
    );
    expect(staffChild.hasCustomWeekly).toBe(true);
    expect(staffChild.hasCustomHourly).toBe(true);
    expect(staffChild.hasCustomIncludedHours).toBe(true);
    expect(staffChild.hasCustomRates).toBe(true);
    expect(staffChild.weeklyCents).toBe(0);
    expect(staffChild.hourlyCents).toBe(0);
    expect(staffChild.weeklyIncludedHours).toBe(50);

    const charged = computeChildPeriodCharges({
      child: {
        id: 'c4',
        fullLegalName: 'Sibling Discount Kid',
        ageGroup: 'toddler',
        billingPlan: 'weekly',
        customWeeklyCents: 30000,
        customHourlyCents: 1200,
        weeklyIncludedHours: 42,
      },
      weeklyScheduledHours: 50, // ignored because child override takes precedence
      logs: [
        { checkInAt: '2026-12-14T10:00:00Z', checkOutAt: '2026-12-14T20:00:00Z', absentType: null }, // 10h
        { checkInAt: '2026-12-15T10:00:00Z', checkOutAt: '2026-12-15T20:00:00Z', absentType: null }, // 10h
        { checkInAt: '2026-12-16T10:00:00Z', checkOutAt: '2026-12-16T20:00:00Z', absentType: null }, // 10h
        { checkInAt: '2026-12-17T10:00:00Z', checkOutAt: '2026-12-17T20:00:00Z', absentType: null }, // 10h
        { checkInAt: '2026-12-18T10:00:00Z', checkOutAt: '2026-12-18T15:00:00Z', absentType: null }, // 5h
      ],
      settings,
      periodStart: '2026-12-14',
      periodEnd: '2026-12-19',
    });

    expect(charged.includedHours).toBe(42);
    expect(charged.extraHours).toBe(3);
    expect(charged.lines[0].amountCents).toBe(30000);
    expect(charged.lines[1].amountCents).toBe(3600);
  });

  it('uses center settings.weeklyIncludedHours over attendance agreement window', () => {
    const settings = {
      infantWeeklyCents: 42500,
      toddlerWeeklyCents: 37500,
      preschoolWeeklyCents: 32500,
      schoolAgeWeeklyCents: 27500,
      infantHourlyCents: 1600,
      toddlerHourlyCents: 1600,
      preschoolHourlyCents: 1300,
      schoolAgeHourlyCents: 1100,
      weeklyIncludedHours: 45,
    };

    const res = computeChildPeriodCharges({
      child: { id: 'c5', fullLegalName: 'Liam Ray', ageGroup: 'preschool', billingPlan: 'weekly' },
      weeklyScheduledHours: 50,
      logs: [
        { checkInAt: '2026-12-14T10:00:00Z', checkOutAt: '2026-12-14T20:00:00Z', absentType: null }, // 10h
        { checkInAt: '2026-12-15T10:00:00Z', checkOutAt: '2026-12-15T20:00:00Z', absentType: null }, // 10h
        { checkInAt: '2026-12-16T10:00:00Z', checkOutAt: '2026-12-16T20:00:00Z', absentType: null }, // 10h
        { checkInAt: '2026-12-17T10:00:00Z', checkOutAt: '2026-12-17T20:00:00Z', absentType: null }, // 10h
        { checkInAt: '2026-12-18T10:00:00Z', checkOutAt: '2026-12-18T18:00:00Z', absentType: null }, // 8h
      ],
      settings,
      periodStart: '2026-12-14',
      periodEnd: '2026-12-19',
    });

    expect(res.includedHours).toBe(45);
    expect(res.extraHours).toBe(3);
    expect(res.lines[1].amountCents).toBe(3900);
  });
});

describe('Simulated Family Invoice Estimator', () => {
  const settings = {
    infantWeeklyCents: 42500,
    toddlerWeeklyCents: 37500,
    preschoolWeeklyCents: 32500,
    schoolAgeWeeklyCents: 27500,
    infantHourlyCents: 1600,
    toddlerHourlyCents: 1600,
    preschoolHourlyCents: 1300,
    schoolAgeHourlyCents: 1100,
    weeklyIncludedHours: 45,
    latePickupFeeCents: 5000,
  };

  it('simulates multi-child mixed Weekly + Drop-In household with extra hours, overrides, and late fees', () => {
    const sim = simulateFamilyInvoice({
      paymentSource: 'private_pay',
      settings,
      children: [
        {
          name: 'Ava',
          ageGroup: 'preschool',
          billingPlan: 'weekly',
          attendedHours: 47.5, // 2.5 extra hrs @ $13 = $32.50
          latePickupCount: 1, // $50
        },
        {
          name: 'Leo',
          ageGroup: 'school_age',
          billingPlan: 'hourly',
          attendedHours: 10, // 10 hrs @ custom $10/hr = $100
          customHourlyCents: 1000,
        },
      ],
    });

    expect(sim.billingType).toBe('private_weekly');
    expect(sim.subtotalCents).toBe(32500 + 3250 + 10000);
    expect(sim.feesCents).toBe(5000);
    expect(sim.creditsCents).toBe(0);
    expect(sim.totalCents).toBe(50750);
    expect(sim.fourWeekEstimateCents).toBe(50750 * 4);
    expect(sim.monthlyEstimateCents).toBe(Math.round(50750 * 4.33));
    expect(sim.children[1].hasCustomRates).toBe(true);
    expect(sim.children[1].alternatePlan).toBe('weekly');
  });

  it('computes alternate plan savings hint when Drop-In is cheaper than Weekly for low hours', () => {
    const sim = simulateFamilyInvoice({
      paymentSource: 'private_pay',
      settings,
      children: [
        {
          name: 'Part-Timer',
          ageGroup: 'preschool',
          billingPlan: 'weekly', // $325
          attendedHours: 10, // Drop-In would be 10 * $13 = $130
        },
      ],
    });

    expect(sim.children[0].alternatePlan).toBe('hourly');
    expect(sim.children[0].alternatePlanTotalCents).toBe(13000);
    expect(sim.children[0].savingsWithAlternateCents).toBe(19500);
  });

  it('bills PFCC copay on active weeks and waives it on 0-hour weeks (OAC 5180:6-1-09)', () => {
    const activeWeek = simulateFamilyInvoice({
      paymentSource: 'pfcc',
      pfccWeeklyCopayCents: 4500,
      settings,
      children: [
        { name: 'Scholar', ageGroup: 'toddler', billingPlan: 'weekly', attendedHours: 32, latePickupCount: 0 },
      ],
    });
    expect(activeWeek.billingType).toBe('pfcc_copay');
    expect(activeWeek.pfccWaived).toBe(false);
    expect(activeWeek.totalCents).toBe(4500);

    const zeroWeek = simulateFamilyInvoice({
      paymentSource: 'pfcc',
      pfccWeeklyCopayCents: 4500,
      settings,
      children: [
        { name: 'Scholar', ageGroup: 'toddler', billingPlan: 'weekly', attendedHours: 0, latePickupCount: 0 },
      ],
    });
    expect(zeroWeek.pfccWaived).toBe(true);
    expect(zeroWeek.creditsCents).toBe(4500);
    expect(zeroWeek.totalCents).toBe(0);
    expect(zeroWeek.pfccWaiverReason).toContain('OAC 5180:6-1-09');
  });
});

describe('Billing Coverage & Deduplication Helpers', () => {
  it('classifies weekly tuition and drop-in hourly invoice items accurately', () => {
    expect(
      isWeeklyTuitionItem({ accountCode: '4000', description: 'Weekly School-Age Tuition — Sam (2026-12-28 to 2027-01-02)' })
    ).toBe(true);
    expect(
      isWeeklyTuitionItem({ accountCode: '4000', description: 'Weekly School-Age Break Tuition (Summer Break) — Sam (2027-06-14 to 2027-06-19)' })
    ).toBe(true);
    expect(
      isWeeklyTuitionItem({ accountCode: '4000', description: 'Extra Care Hours (School-Age · 2 hrs @ $11.00/hr) — Sam (2026-12-28)' })
    ).toBe(false);
    expect(
      isWeeklyTuitionItem({ accountCode: '4030', description: 'Weekly late fee' })
    ).toBe(false);

    expect(
      isDropInHourlyItem({ accountCode: '4000', description: 'Drop-In Hourly Care (Toddler · 4 hrs @ $16.00/hr) — Mia (2026-12-28)' })
    ).toBe(true);
    expect(
      isDropInHourlyItem({ accountCode: '4000', description: 'Extra Care Hours (Toddler · 2 hrs @ $16.00/hr) — Mia (2026-12-28)' })
    ).toBe(false);
  });

  it('does not treat a standalone manual $22 extra-hours invoice as billed weekly tuition or a completed weekly run', () => {
    const manualOverageInvoice = {
      id: 'inv-overage',
      familyId: 'fam-1',
      periodStart: '2026-12-28',
      periodEnd: '2026-12-28',
      billingType: 'private_weekly',
      status: 'open',
      notes: 'Manual extra care hours charge',
    };
    const manualOverageItem = {
      invoiceId: 'inv-overage',
      childId: 'child-1',
      description: 'Extra Care Hours (School-Age · 2 hrs @ $11.00/hr) — Zamari (2026-12-28)',
      accountCode: '4000',
    };

    expect(
      hasWeeklyTuitionBilledForChild({
        childId: 'child-1',
        familyId: 'fam-1',
        periodStart: '2026-12-28',
        periodEnd: '2027-01-02',
        existingInvoices: [manualOverageInvoice],
        existingItems: [manualOverageItem],
      })
    ).toBe(false);

    expect(
      hasWeeklyRunInvoiceForFamily({
        familyId: 'fam-1',
        periodStart: '2026-12-28',
        existingInvoices: [manualOverageInvoice],
      })
    ).toBe(false);
  });

  it('ignores voided invoices and isolates per-child weekly tuition coverage within a multi-child family', () => {
    const invoices = [
      {
        id: 'inv-void',
        familyId: 'fam-1',
        periodStart: '2026-12-28',
        periodEnd: '2027-01-02',
        billingType: 'private_weekly',
        status: 'void',
        notes: 'Private Pay weekly billing run',
      },
      {
        id: 'inv-a',
        familyId: 'fam-1',
        periodStart: '2026-12-28',
        periodEnd: '2027-01-02',
        billingType: 'private_weekly',
        status: 'open',
        notes: 'Weekly tuition + manual extra care hours',
      },
    ];
    const items = [
      {
        invoiceId: 'inv-void',
        childId: 'child-b',
        description: 'Weekly Preschool Tuition — Child B (2026-12-28 to 2027-01-02)',
        accountCode: '4000',
      },
      {
        invoiceId: 'inv-a',
        childId: 'child-a',
        description: 'Weekly School-Age Tuition — Child A (2026-12-28 to 2027-01-02)',
        accountCode: '4000',
      },
      {
        invoiceId: 'inv-a',
        childId: 'child-a',
        description: 'Extra Care Hours (School-Age · 2 hrs @ $11.00/hr) — Child A (2026-12-28)',
        accountCode: '4000',
      },
    ];

    expect(
      hasWeeklyTuitionBilledForChild({
        childId: 'child-a',
        familyId: 'fam-1',
        periodStart: '2026-12-28',
        periodEnd: '2027-01-02',
        existingInvoices: invoices,
        existingItems: items,
      })
    ).toBe(true);

    expect(
      hasWeeklyTuitionBilledForChild({
        childId: 'child-b',
        familyId: 'fam-1',
        periodStart: '2026-12-28',
        periodEnd: '2027-01-02',
        existingInvoices: invoices,
        existingItems: items,
      })
    ).toBe(false);
  });

  it('tracks completed weekly runs and PFCC copay/waived invoices while ignoring voided ones', () => {
    const invoices = [
      {
        id: 'inv-pfcc-waived',
        familyId: 'fam-pfcc',
        periodStart: '2026-12-28',
        periodEnd: '2027-01-02',
        billingType: 'pfcc_copay',
        status: 'waived',
        notes: 'Ohio OAC 5180:6-1-09: Weekly PFCC copayment waived (0 attendance hours in period).',
      },
      {
        id: 'inv-pfcc-void',
        familyId: 'fam-pfcc-2',
        periodStart: '2026-12-28',
        periodEnd: '2027-01-02',
        billingType: 'pfcc_copay',
        status: 'void',
        notes: 'Ohio PFCC Copay weekly billing run',
      },
      {
        id: 'inv-run',
        familyId: 'fam-priv',
        periodStart: '2026-12-28',
        periodEnd: '2027-01-02',
        billingType: 'private_weekly',
        status: 'open',
        notes: 'Private Pay weekly billing run',
      },
      {
        id: 'inv-dropin-run',
        familyId: 'fam-drop',
        periodStart: '2026-12-28',
        periodEnd: '2027-01-02',
        billingType: 'private_hourly',
        status: 'open',
        notes: 'Private Pay drop-in hourly billing run',
      },
    ];

    expect(
      hasPfccCopayBilledForFamily({
        familyId: 'fam-pfcc',
        periodStart: '2026-12-28',
        periodEnd: '2027-01-02',
        existingInvoices: invoices,
      })
    ).toBe(true);

    expect(
      hasPfccCopayBilledForFamily({
        familyId: 'fam-pfcc-2',
        periodStart: '2026-12-28',
        periodEnd: '2027-01-02',
        existingInvoices: invoices,
      })
    ).toBe(false);

    expect(
      hasWeeklyRunInvoiceForFamily({
        familyId: 'fam-priv',
        periodStart: '2026-12-28',
        existingInvoices: invoices,
      })
    ).toBe(true);

    expect(
      hasWeeklyRunInvoiceForFamily({
        familyId: 'fam-drop',
        periodStart: '2026-12-28',
        existingInvoices: invoices,
      })
    ).toBe(true);
  });

  it('hides draft and void invoices from parent portal visibility', () => {
    expect(isInvoiceVisibleToParent('draft')).toBe(false);
    expect(isInvoiceVisibleToParent('void')).toBe(false);
    expect(isInvoiceVisibleToParent('open')).toBe(true);
    expect(isInvoiceVisibleToParent('partial')).toBe(true);
    expect(isInvoiceVisibleToParent('paid')).toBe(true);
    expect(isInvoiceVisibleToParent('waived')).toBe(true);
  });
});
