/**
 * Pure, timezone-safe helpers for manager scholar attendance logging and corrections.
 */
import { calculateLatePickup, getDayKey, type WeeklyScheduleMap } from '@/lib/rules';

export function computeAttendanceDurationMinutes(
  checkInAt: string | null | undefined,
  checkOutAt: string | null | undefined
): number {
  if (!checkInAt || !checkOutAt) return 0;
  const inMs = Date.parse(checkInAt);
  const outMs = Date.parse(checkOutAt);
  if (!Number.isFinite(inMs) || !Number.isFinite(outMs) || outMs <= inMs) return 0;
  return Math.round((outMs - inMs) / 60_000);
}

export function resolveScheduledLatestPickup(
  scheduleJson: string | null | undefined,
  serviceDate: string
): string | null {
  if (!scheduleJson || !/^\d{4}-\d{2}-\d{2}$/.test(serviceDate)) return null;
  const dayKey = getDayKey(serviceDate);
  if (dayKey === 'sun') return null;
  try {
    const sched = JSON.parse(scheduleJson) as WeeklyScheduleMap;
    return sched[dayKey]?.attending ? (sched[dayKey].latest || null) : null;
  } catch {
    return null;
  }
}

export function evaluateChildCheckoutPolicy(input: {
  checkOutAtIso: string | null;
  scheduledLatestPickup: string | null;
  timeZone?: string;
  lateStrikeMinutes?: number;
}): {
  lateMinutes: number;
  lateFeeApplied: boolean;
  late60MinStrike: boolean;
} {
  if (!input.checkOutAtIso) {
    return { lateMinutes: 0, lateFeeApplied: false, late60MinStrike: false };
  }
  const timeZone = input.timeZone || 'America/New_York';
  const strikeThreshold =
    typeof input.lateStrikeMinutes === 'number' && Number.isFinite(input.lateStrikeMinutes) && input.lateStrikeMinutes > 0
      ? input.lateStrikeMinutes
      : 60;
  const late = calculateLatePickup(input.checkOutAtIso, input.scheduledLatestPickup, timeZone);
  return {
    lateMinutes: late.lateMinutes,
    lateFeeApplied: late.feeApplies,
    late60MinStrike: late.lateMinutes >= strikeThreshold,
  };
}

export function computeStrikeDelta(previousStrike: boolean, nextStrike: boolean): number {
  if (previousStrike === nextStrike) return 0;
  return nextStrike ? 1 : -1;
}
