import { describe, expect, it } from 'bun:test';
import {
  computeAttendedMinutes,
  computeChildPeriodCharges,
  formatHours,
  hourlyRateForAge,
  resolveChildBillingPlan,
  roundMinutesToQuarterHours,
  roundQuarterHours,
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
    expect(res.lines[1].description).toContain('Extra Care Hours over 40h Schedule');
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
});
