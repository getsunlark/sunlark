import { describe, expect, it } from 'bun:test';
import { calculateLatePickup, formatTime12h, todayIsoDate } from '@/lib/rules';

describe('Per-Tenant Timezone & UTC-Safe Late Pickup Rules', () => {
  it('computes on-time pickup accurately in America/New_York even when Worker runs in UTC', () => {
    // 2026-11-22T22:15:00Z = 5:15 PM EST (scheduled latest is 17:30 -> 0 min late!)
    // Previously setHours(17, 30) in UTC caused a false 285-minute late strike!
    const res = calculateLatePickup('2026-11-22T22:15:00Z', '17:30', 'America/New_York');
    expect(res.lateMinutes).toBe(0);
    expect(res.feeApplies).toBe(false);
    expect(res.is60MinStrike).toBe(false);
  });

  it('flags exact 65-minute late pickup & strike in America/New_York', () => {
    // 2026-11-22T23:35:00Z = 6:35 PM EST (scheduled 17:30 -> 65 min late -> strike!)
    const res = calculateLatePickup('2026-11-22T23:35:00Z', '17:30', 'America/New_York');
    expect(res.lateMinutes).toBe(65);
    expect(res.feeApplies).toBe(true);
    expect(res.is60MinStrike).toBe(true);
  });

  it('respects America/Chicago and America/Los_Angeles timezones cleanly', () => {
    // 2026-11-22T23:00:00Z = 5:00 PM CST (on time for 17:30) and 3:00 PM PST (on time for 17:30)
    expect(calculateLatePickup('2026-11-22T23:00:00Z', '17:30', 'America/Chicago').lateMinutes).toBe(0);
    expect(calculateLatePickup('2026-11-22T23:00:00Z', '17:30', 'America/Los_Angeles').lateMinutes).toBe(0);

    // 2026-07-15T22:45:00Z (EDT = UTC-4) -> 6:45 PM EDT -> 75 min late for 17:30
    const dstRes = calculateLatePickup('2026-07-15T22:45:00Z', '17:30', 'America/New_York');
    expect(dstRes.lateMinutes).toBe(75);
    expect(dstRes.is60MinStrike).toBe(true);
  });

  it('handles naive local timestamps from KinderConnect CSV without UTC shift', () => {
    const res = calculateLatePickup('2026-11-22T18:45:00', '17:30', 'America/New_York');
    expect(res.lateMinutes).toBe(75);
    expect(res.is60MinStrike).toBe(true);
  });

  it('formats todayIsoDate and formatTime12h per tenant timezone', () => {
    // 2026-11-23T02:30:00Z = Nov 22 9:30 PM EST, Nov 22 6:30 PM PST
    const instant = new Date('2026-11-23T02:30:00Z');
    expect(todayIsoDate('America/New_York', instant)).toBe('2026-11-22');
    expect(todayIsoDate('America/Los_Angeles', instant)).toBe('2026-11-22');
    expect(formatTime12h('2026-11-23T02:30:00Z', 'America/New_York')).toContain('9:30');
    expect(formatTime12h('2026-11-23T02:30:00Z', 'America/Los_Angeles')).toContain('6:30');
  });
});
