/**
 * Pure, timezone-safe helpers for staff shift timeclock calculations.
 * Cloudflare Workers run in UTC regardless of wrangler vars, so wall-clock
 * YYYY-MM-DD + HH:MM inputs are always converted using the tenant's IANA timezone.
 */

const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const HHMM_RE = /^(\d{2}):(\d{2})$/;
const MAX_SHIFT_MINUTES = 24 * 60;

function parseValidDateParts(dateStr: string): { year: number; month: number; day: number } {
  const match = ISO_DATE_RE.exec(dateStr.trim());
  if (!match) {
    throw new Error(`Invalid date format "${dateStr}". Expected YYYY-MM-DD.`);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() !== month - 1 ||
    probe.getUTCDate() !== day
  ) {
    throw new Error(`Invalid calendar date "${dateStr}".`);
  }
  return { year, month, day };
}

function parseValidTimeParts(hhmm: string): { hour: number; minute: number } {
  const match = HHMM_RE.exec(hhmm.trim());
  if (!match) {
    throw new Error(`Invalid time format "${hhmm}". Expected HH:MM.`);
  }
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) {
    throw new Error(`Invalid time value "${hhmm}". Expected 00:00–23:59.`);
  }
  return { hour, minute };
}

function getTimezoneOffsetMs(utcMs: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date(utcMs));

  const get = (type: Intl.DateTimeFormatPartTypes) =>
    Number(parts.find((p) => p.type === type)?.value ?? '0');

  const rawHour = get('hour');
  const hour = rawHour === 24 ? 0 : rawHour;
  const asUtcMs = Date.UTC(
    get('year'),
    get('month') - 1,
    get('day'),
    hour,
    get('minute'),
    get('second'),
    0
  );
  return asUtcMs - utcMs;
}

/**
 * Adds whole calendar days to a YYYY-MM-DD date string using UTC calendar math.
 */
export function addDaysIso(dateStr: string, days: number): string {
  const { year, month, day } = parseValidDateParts(dateStr);
  const d = new Date(Date.UTC(year, month - 1, day + days));
  const y = String(d.getUTCFullYear()).padStart(4, '0');
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dayNum = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${dayNum}`;
}

/**
 * Converts a local wall-clock date + HH:MM time in `timeZone` to an exact UTC Date
 * using a two-pass Intl.DateTimeFormat offset probe so DST transitions stay accurate.
 */
export function zonedWallClockToUtcDate(
  dateStr: string,
  hhmm: string,
  timeZone = 'America/New_York'
): Date {
  const { year, month, day } = parseValidDateParts(dateStr);
  const { hour, minute } = parseValidTimeParts(hhmm);

  const targetUtcMs = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  const offset1 = getTimezoneOffsetMs(targetUtcMs, timeZone);
  const guessMs = targetUtcMs - offset1;
  const offset2 = getTimezoneOffsetMs(guessMs, timeZone);
  return new Date(targetUtcMs - offset2);
}

/**
 * Formats an ISO timestamp or HH:MM string as 24-hour HH:MM in `timeZone`.
 * Returns '' if empty or invalid.
 */
export function formatTime24h(
  isoOrHHMM: string | null | undefined,
  timeZone = 'America/New_York'
): string {
  if (!isoOrHHMM) return '';
  const trimmed = isoOrHHMM.trim();
  if (!trimmed) return '';
  if (HHMM_RE.test(trimmed)) {
    const { hour, minute } = parseValidTimeParts(trimmed);
    return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
  }
  const d = new Date(trimmed);
  if (Number.isNaN(d.getTime())) return '';
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(d);
  const rawHour = Number(parts.find((p) => p.type === 'hour')?.value ?? '0');
  const hour = rawHour === 24 ? 0 : rawHour;
  const minute = Number(parts.find((p) => p.type === 'minute')?.value ?? '0');
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}

/**
 * Returns true when `clockOutAt` falls on a later local calendar date than `shiftDate`.
 */
export function isOvernightShift(
  shiftDate: string,
  clockOutAt: string | null | undefined,
  timeZone = 'America/New_York'
): boolean {
  if (!clockOutAt) return false;
  const d = new Date(clockOutAt);
  if (Number.isNaN(d.getTime())) return false;
  const clockOutDate = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(d);
  return clockOutDate > shiftDate;
}

export type ShiftTimestampResult =
  | {
      ok: true;
      shiftDate: string;
      clockInAt: string;
      clockOutAt: string | null;
      totalMinutes: number;
    }
  | {
      ok: false;
      error: string;
    };

/**
 * Validates and computes UTC ISO timestamps and totalMinutes for a manual/edited staff shift.
 */
export function computeShiftTimestamps(input: {
  shiftDate: string;
  clockInTime: string;
  clockOutTime?: string | null;
  overnight?: boolean;
  timeZone?: string;
}): ShiftTimestampResult {
  const timeZone = input.timeZone || 'America/New_York';
  const shiftDate = input.shiftDate.trim();
  const clockInTime = input.clockInTime.trim();
  const clockOutTime = input.clockOutTime?.trim() || '';

  let clockInDate: Date;
  try {
    clockInDate = zonedWallClockToUtcDate(shiftDate, clockInTime, timeZone);
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Invalid shift date or clock-in time.',
    };
  }

  if (!clockOutTime) {
    return {
      ok: true,
      shiftDate,
      clockInAt: clockInDate.toISOString(),
      clockOutAt: null,
      totalMinutes: 0,
    };
  }

  let clockOutDate: Date;
  try {
    const outDateStr = input.overnight ? addDaysIso(shiftDate, 1) : shiftDate;
    clockOutDate = zonedWallClockToUtcDate(outDateStr, clockOutTime, timeZone);
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Invalid clock-out time.',
    };
  }

  const diffMs = clockOutDate.getTime() - clockInDate.getTime();
  if (diffMs <= 0) {
    return {
      ok: false,
      error: 'Clock-out time must be after clock-in time (check "Ends next day" for overnight shifts).',
    };
  }

  const totalMinutes = Math.round(diffMs / 60000);
  if (totalMinutes > MAX_SHIFT_MINUTES) {
    return {
      ok: false,
      error: 'A single shift cannot exceed 24 hours. Split multi-day shifts into separate entries.',
    };
  }

  return {
    ok: true,
    shiftDate,
    clockInAt: clockInDate.toISOString(),
    clockOutAt: clockOutDate.toISOString(),
    totalMinutes,
  };
}

/**
 * Formats shift minutes into a human-friendly duration (e.g., 0m, 45m, 8h 00m, 8h 30m).
 */
export function formatDuration(totalMinutes: number): string {
  const safe = Math.max(0, Math.round(totalMinutes));
  const hours = Math.floor(safe / 60);
  const minutes = safe % 60;
  if (hours === 0) return `${minutes}m`;
  return `${hours}h ${String(minutes).padStart(2, '0')}m`;
}

/**
 * Formats shift minutes as decimal hours with two decimal places (e.g., "8.50").
 */
export function formatHoursDecimal(totalMinutes: number): string {
  return (Math.max(0, totalMinutes) / 60).toFixed(2);
}
