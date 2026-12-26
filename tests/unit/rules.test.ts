import { describe, expect, it } from 'bun:test';
import {
  ageMonthsFromDob,
  calculateLatePickup,
  formatMoney,
  formatTime12h,
  getDayKey,
  getOhioRatioForAgeMonths,
} from '@/lib/rules';

describe('Ohio DCY & Sunlark Center Business Rules', () => {
  it('computes exact Ohio OAC 5180:2-12-18 age-based staff-to-child ratios', () => {
    expect(getOhioRatioForAgeMonths(6).maxChildrenPerStaff).toBe(5);
    expect(getOhioRatioForAgeMonths(14).maxChildrenPerStaff).toBe(6);
    expect(getOhioRatioForAgeMonths(24).maxChildrenPerStaff).toBe(7);
    expect(getOhioRatioForAgeMonths(32).maxChildrenPerStaff).toBe(8);
    expect(getOhioRatioForAgeMonths(40).maxChildrenPerStaff).toBe(12);
    expect(getOhioRatioForAgeMonths(54).maxChildrenPerStaff).toBe(14);
    expect(getOhioRatioForAgeMonths(84).maxChildrenPerStaff).toBe(18);
    expect(getOhioRatioForAgeMonths(138).maxChildrenPerStaff).toBe(20);
  });

  it('calculates late pickup fee and 60-minute strike threshold accurately', () => {
    // On time
    expect(calculateLatePickup('2026-11-20T17:25:00', '17:30')).toEqual({
      lateMinutes: 0,
      feeApplies: false,
      is60MinStrike: false,
    });

    // 15 minutes late -> $50 fee applies, not a 60-min strike
    expect(calculateLatePickup('2026-11-20T17:45:00', '17:30')).toEqual({
      lateMinutes: 15,
      feeApplies: true,
      is60MinStrike: false,
    });

    // 65 minutes late -> $50 fee + 60-min strike
    expect(calculateLatePickup('2026-11-20T18:35:00', '17:30')).toEqual({
      lateMinutes: 65,
      feeApplies: true,
      is60MinStrike: true,
    });

    // Missing schedule -> safe no-op
    expect(calculateLatePickup('2026-11-20T18:35:00', null)).toEqual({
      lateMinutes: 0,
      feeApplies: false,
      is60MinStrike: false,
    });
  });

  it('calculates age in months accurately', () => {
    const ref = new Date('2026-11-21T12:00:00');
    expect(ageMonthsFromDob('2026-03-14', ref)).toBe(8);
    expect(ageMonthsFromDob('2024-11-21', ref)).toBe(24);
  });

  it('formats money, 12-hour times, and weekday keys cleanly', () => {
    expect(formatMoney(42500)).toBe('$425.00');
    expect(formatMoney(-5000)).toBe('-$50.00');
    expect(formatTime12h('07:30')).toBe('7:30 a.m.');
    expect(formatTime12h('17:30')).toBe('5:30 p.m.');
    expect(formatTime12h('00:00')).toBe('12:00 a.m.');
    expect(getDayKey('2026-11-21')).toBe('sat');
    expect(getDayKey('2026-11-22')).toBe('sun');
  });
});
