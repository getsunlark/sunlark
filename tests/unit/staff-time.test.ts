import { describe, expect, it } from 'bun:test';
import {
  addDaysIso,
  computeShiftTimestamps,
  formatDuration,
  formatHoursDecimal,
  formatTime24h,
  isOvernightShift,
  zonedWallClockToUtcDate,
} from '@/lib/staff-time';

describe('Staff Timeclock — Timezone-Safe Shift Helpers', () => {
  it('adds calendar days cleanly across month, year, and leap-year boundaries', () => {
    expect(addDaysIso('2026-12-31', 1)).toBe('2027-01-01');
    expect(addDaysIso('2024-02-28', 1)).toBe('2024-02-29');
    expect(addDaysIso('2026-02-28', 1)).toBe('2026-03-01');
    expect(addDaysIso('2026-03-01', -1)).toBe('2026-02-28');
  });

  it('converts local wall-clock times accurately across US timezones under TZ=UTC', () => {
    // EST (UTC-5): 2026-11-22 08:00 EST -> 13:00Z
    expect(zonedWallClockToUtcDate('2026-11-22', '08:00', 'America/New_York').toISOString()).toBe(
      '2026-11-22T13:00:00.000Z'
    );
    // EDT (UTC-4): 2026-07-15 08:00 EDT -> 12:00Z
    expect(zonedWallClockToUtcDate('2026-07-15', '08:00', 'America/New_York').toISOString()).toBe(
      '2026-07-15T12:00:00.000Z'
    );
    // CST (UTC-6): 2026-11-22 08:00 CST -> 14:00Z
    expect(zonedWallClockToUtcDate('2026-11-22', '08:00', 'America/Chicago').toISOString()).toBe(
      '2026-11-22T14:00:00.000Z'
    );
    // PST (UTC-8): 2026-11-22 08:00 PST -> 16:00Z
    expect(zonedWallClockToUtcDate('2026-11-22', '08:00', 'America/Los_Angeles').toISOString()).toBe(
      '2026-11-22T16:00:00.000Z'
    );
  });

  it('rejects invalid calendar dates and out-of-range times', () => {
    expect(() => zonedWallClockToUtcDate('2026-02-31', '08:00', 'America/New_York')).toThrow();
    expect(() => zonedWallClockToUtcDate('2026-13-01', '08:00', 'America/New_York')).toThrow();
    expect(() => zonedWallClockToUtcDate('2026-11-22', '24:00', 'America/New_York')).toThrow();
    expect(() => zonedWallClockToUtcDate('2026-11-22', '08:60', 'America/New_York')).toThrow();
  });

  it('formats 24h wall-clock times and detects overnight shifts in tenant timezone', () => {
    expect(formatTime24h('2026-11-22T22:30:00.000Z', 'America/New_York')).toBe('17:30');
    expect(formatTime24h('2026-11-23T05:00:00.000Z', 'America/New_York')).toBe('00:00');
    expect(formatTime24h('09:15', 'America/New_York')).toBe('09:15');
    expect(formatTime24h(null, 'America/New_York')).toBe('');
    expect(formatTime24h('not-a-date', 'America/New_York')).toBe('');

    expect(isOvernightShift('2026-11-22', '2026-11-23T03:00:00.000Z', 'America/New_York')).toBe(false); // 10:00 PM same local day
    expect(isOvernightShift('2026-11-22', '2026-11-23T06:30:00.000Z', 'America/New_York')).toBe(true); // 1:30 AM next local day
  });

  it('computes same-day, open, and overnight shift timestamps accurately', () => {
    const sameDay = computeShiftTimestamps({
      shiftDate: '2026-11-22',
      clockInTime: '08:00',
      clockOutTime: '16:30',
      timeZone: 'America/New_York',
    });
    expect(sameDay.ok).toBe(true);
    if (sameDay.ok) {
      expect(sameDay.clockInAt).toBe('2026-11-22T13:00:00.000Z');
      expect(sameDay.clockOutAt).toBe('2026-11-22T21:30:00.000Z');
      expect(sameDay.totalMinutes).toBe(510);
    }

    const openShift = computeShiftTimestamps({
      shiftDate: '2026-11-22',
      clockInTime: '07:45',
      clockOutTime: null,
      timeZone: 'America/New_York',
    });
    expect(openShift.ok).toBe(true);
    if (openShift.ok) {
      expect(openShift.clockOutAt).toBeNull();
      expect(openShift.totalMinutes).toBe(0);
    }

    const overnight = computeShiftTimestamps({
      shiftDate: '2026-11-22',
      clockInTime: '22:00',
      clockOutTime: '06:00',
      overnight: true,
      timeZone: 'America/New_York',
    });
    expect(overnight.ok).toBe(true);
    if (overnight.ok) {
      expect(overnight.clockInAt).toBe('2026-11-23T03:00:00.000Z');
      expect(overnight.clockOutAt).toBe('2026-11-23T11:00:00.000Z');
      expect(overnight.totalMinutes).toBe(480);
    }
  });

  it('rejects inverted same-day times, >24h shifts, and invalid calendar dates', () => {
    const inverted = computeShiftTimestamps({
      shiftDate: '2026-11-22',
      clockInTime: '17:00',
      clockOutTime: '08:00',
      overnight: false,
      timeZone: 'America/New_York',
    });
    expect(inverted.ok).toBe(false);
    if (!inverted.ok) {
      expect(inverted.error).toContain('Ends next day');
    }

    const equal = computeShiftTimestamps({
      shiftDate: '2026-11-22',
      clockInTime: '08:00',
      clockOutTime: '08:00',
      overnight: false,
      timeZone: 'America/New_York',
    });
    expect(equal.ok).toBe(false);

    const tooLong = computeShiftTimestamps({
      shiftDate: '2026-11-22',
      clockInTime: '06:00',
      clockOutTime: '08:00',
      overnight: true,
      timeZone: 'America/New_York',
    });
    expect(tooLong.ok).toBe(false);
    if (!tooLong.ok) {
      expect(tooLong.error).toContain('24 hours');
    }

    const badDate = computeShiftTimestamps({
      shiftDate: '2026-02-31',
      clockInTime: '08:00',
      clockOutTime: '12:00',
      timeZone: 'America/New_York',
    });
    expect(badDate.ok).toBe(false);
  });

  it('computes exact elapsed minutes across DST spring-forward and fall-back transitions', () => {
    // Spring forward 2026-03-08 in America/New_York: 01:00 EST -> 04:00 EDT = 2 hours (120m)
    const springForward = computeShiftTimestamps({
      shiftDate: '2026-03-08',
      clockInTime: '01:00',
      clockOutTime: '04:00',
      timeZone: 'America/New_York',
    });
    expect(springForward.ok).toBe(true);
    if (springForward.ok) {
      expect(springForward.totalMinutes).toBe(120);
    }

    // Fall back 2026-11-01 in America/New_York: 00:00 EDT -> 04:00 EST = 5 hours (300m)
    const fallBack = computeShiftTimestamps({
      shiftDate: '2026-11-01',
      clockInTime: '00:00',
      clockOutTime: '04:00',
      timeZone: 'America/New_York',
    });
    expect(fallBack.ok).toBe(true);
    if (fallBack.ok) {
      expect(fallBack.totalMinutes).toBe(300);
    }
  });

  it('formats durations and decimal hours cleanly', () => {
    expect(formatDuration(0)).toBe('0m');
    expect(formatDuration(45)).toBe('45m');
    expect(formatDuration(480)).toBe('8h 00m');
    expect(formatDuration(510)).toBe('8h 30m');
    expect(formatHoursDecimal(0)).toBe('0.00');
    expect(formatHoursDecimal(510)).toBe('8.50');
    expect(formatHoursDecimal(90)).toBe('1.50');
  });
});
