import { describe, expect, it } from 'bun:test';
import {
  computeAttendanceDurationMinutes,
  computeStrikeDelta,
  evaluateChildCheckoutPolicy,
  resolveScheduledLatestPickup,
} from '@/lib/attendance-time';

describe('Manager Scholar Attendance Time Helpers', () => {
  it('computes duration in minutes safely for open, completed, and invalid logs', () => {
    expect(computeAttendanceDurationMinutes('2026-12-29T13:00:00Z', '2026-12-29T21:30:00Z')).toBe(510);
    expect(computeAttendanceDurationMinutes('2026-12-29T13:00:00Z', null)).toBe(0);
    expect(computeAttendanceDurationMinutes(null, '2026-12-29T21:30:00Z')).toBe(0);
    expect(computeAttendanceDurationMinutes('2026-12-29T21:30:00Z', '2026-12-29T13:00:00Z')).toBe(0);
    expect(computeAttendanceDurationMinutes('not-a-date', '2026-12-29T21:30:00Z')).toBe(0);
  });

  it('resolves scheduled latest pickup time from attendance agreement JSON', () => {
    const scheduleJson = JSON.stringify({
      mon: { attending: true, earliest: '07:30', latest: '17:30' },
      tue: { attending: true, earliest: '07:30', latest: '17:00' },
      sat: { attending: false, earliest: '', latest: '' },
    });
    expect(resolveScheduledLatestPickup(scheduleJson, '2026-12-28')).toBe('17:30'); // Mon
    expect(resolveScheduledLatestPickup(scheduleJson, '2026-12-29')).toBe('17:00'); // Tue
    expect(resolveScheduledLatestPickup(scheduleJson, '2027-01-02')).toBeNull(); // Sat off
    expect(resolveScheduledLatestPickup(scheduleJson, '2027-01-03')).toBeNull(); // Sun
    expect(resolveScheduledLatestPickup('invalid-json', '2026-12-28')).toBeNull();
    expect(resolveScheduledLatestPickup(null, '2026-12-28')).toBeNull();
  });

  it('evaluates late pickup and strike policy in center timezone (EST vs EDT)', () => {
    // EST (UTC-5): 2026-12-29T22:25:00Z = 17:25 EST (on time for 17:30)
    expect(
      evaluateChildCheckoutPolicy({
        checkOutAtIso: '2026-12-29T22:25:00Z',
        scheduledLatestPickup: '17:30',
        timeZone: 'America/New_York',
        lateStrikeMinutes: 60,
      })
    ).toEqual({ lateMinutes: 0, lateFeeApplied: false, late60MinStrike: false });

    // EST (UTC-5): 2026-12-29T22:50:00Z = 17:50 EST (20m late -> fee, no strike)
    expect(
      evaluateChildCheckoutPolicy({
        checkOutAtIso: '2026-12-29T22:50:00Z',
        scheduledLatestPickup: '17:30',
        timeZone: 'America/New_York',
        lateStrikeMinutes: 60,
      })
    ).toEqual({ lateMinutes: 20, lateFeeApplied: true, late60MinStrike: false });

    // EST (UTC-5): 2026-12-29T23:35:00Z = 18:35 EST (65m late -> fee + strike)
    expect(
      evaluateChildCheckoutPolicy({
        checkOutAtIso: '2026-12-29T23:35:00Z',
        scheduledLatestPickup: '17:30',
        timeZone: 'America/New_York',
        lateStrikeMinutes: 60,
      })
    ).toEqual({ lateMinutes: 65, lateFeeApplied: true, late60MinStrike: true });

    // Custom 30-min strike threshold
    expect(
      evaluateChildCheckoutPolicy({
        checkOutAtIso: '2026-12-29T23:05:00Z', // 18:05 EST (35m late)
        scheduledLatestPickup: '17:30',
        timeZone: 'America/New_York',
        lateStrikeMinutes: 30,
      })
    ).toEqual({ lateMinutes: 35, lateFeeApplied: true, late60MinStrike: true });

    // Open check-in (null checkout) -> no late policy
    expect(
      evaluateChildCheckoutPolicy({
        checkOutAtIso: null,
        scheduledLatestPickup: '17:30',
        timeZone: 'America/New_York',
      })
    ).toEqual({ lateMinutes: 0, lateFeeApplied: false, late60MinStrike: false });
  });

  it('computes late strike deltas accurately', () => {
    expect(computeStrikeDelta(false, false)).toBe(0);
    expect(computeStrikeDelta(true, true)).toBe(0);
    expect(computeStrikeDelta(false, true)).toBe(1);
    expect(computeStrikeDelta(true, false)).toBe(-1);
  });
});
