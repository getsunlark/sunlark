/**
 * Sunlark — Ohio DCY & Childcare Center Business Rules
 * Source: Sunlark Childcare Operations & Ohio OAC 5180:2-12
 */

export type AgeGroup = 'infant' | 'toddler' | 'preschool' | 'school_age';

export const TUITION_RATES_CENTS: Record<AgeGroup, { weekly: number; hourly: number; label: string }> = {
  infant: { weekly: 42500, hourly: 1600, label: 'Infant' },
  toddler: { weekly: 37500, hourly: 1600, label: 'Toddler' },
  preschool: { weekly: 32500, hourly: 1300, label: 'Preschool / Pre-K' },
  school_age: { weekly: 27500, hourly: 1100, label: 'School-Age' },
};

export const FEES_CENTS = {
  registration: 0,
  latePickupPerOccurrence: 5000, // $50 per child per occurrence
  latePaymentPerOccurrence: 5000, // $50 per occurrence
  returnedPayment: 5000, // $50 per returned payment
  lateStrikeThresholdMinutes: 60, // 60+ minutes late = 1 strike; 2 strikes = termination review
} as const;

export const CLASSROOMS = [
  { id: 'Infants', ageGroup: 'infant' as AgeGroup, ratio: 5, maxGroup: 12, label: 'Infants (0–12m)', tint: '#f3eaf9' },
  { id: 'Toddlers', ageGroup: 'toddler' as AgeGroup, ratio: 7, maxGroup: 14, label: 'Toddlers (12–30m)', tint: '#fff2cf' },
  { id: 'Preschool', ageGroup: 'preschool' as AgeGroup, ratio: 12, maxGroup: 24, label: 'Preschool / Pre-K (3–5y)', tint: '#e8f4e9' },
  { id: 'School-Age', ageGroup: 'school_age' as AgeGroup, ratio: 18, maxGroup: 36, label: 'School-Age (K–12y)', tint: '#e8f0fb' },
] as const;

export interface DaySchedule {
  attending: boolean;
  earliest: string; // HH:MM (24h)
  latest: string; // HH:MM (24h)
}

export type DayKey = 'mon' | 'tue' | 'wed' | 'thu' | 'fri' | 'sat';

export type WeeklyScheduleMap = Record<DayKey, DaySchedule>;

export const DEFAULT_WEEKLY_SCHEDULE: WeeklyScheduleMap = {
  mon: { attending: true, earliest: '07:30', latest: '17:30' },
  tue: { attending: true, earliest: '07:30', latest: '17:30' },
  wed: { attending: true, earliest: '07:30', latest: '17:30' },
  thu: { attending: true, earliest: '07:30', latest: '17:30' },
  fri: { attending: true, earliest: '07:30', latest: '17:30' },
  sat: { attending: false, earliest: '', latest: '' },
};

/**
 * Ohio OAC 5180:2-12-18 Appendix A — Staff-to-Child Ratio by exact age in months
 */
export function getOhioRatioForAgeMonths(ageMonths: number): { maxChildrenPerStaff: number; maxGroupSize: number; band: string } {
  if (ageMonths < 12) return { maxChildrenPerStaff: 5, maxGroupSize: 12, band: 'Birth–12m (1:5)' };
  if (ageMonths < 18) return { maxChildrenPerStaff: 6, maxGroupSize: 12, band: '12–18m (1:6)' };
  if (ageMonths < 30) return { maxChildrenPerStaff: 7, maxGroupSize: 14, band: '18–30m (1:7)' };
  if (ageMonths < 36) return { maxChildrenPerStaff: 8, maxGroupSize: 16, band: '2.5–3y (1:8)' };
  if (ageMonths < 48) return { maxChildrenPerStaff: 12, maxGroupSize: 24, band: '3–4y (1:12)' };
  if (ageMonths < 60) return { maxChildrenPerStaff: 14, maxGroupSize: 28, band: '4y–K (1:14)' };
  if (ageMonths < 132) return { maxChildrenPerStaff: 18, maxGroupSize: 36, band: 'K–11y (1:18)' };
  return { maxChildrenPerStaff: 20, maxGroupSize: 40, band: '11–12y (1:20)' };
}

export function ageMonthsFromDob(dob: string, asOfDate = new Date()): number {
  const birth = new Date(`${dob}T00:00:00`);
  const months =
    (asOfDate.getFullYear() - birth.getFullYear()) * 12 +
    (asOfDate.getMonth() - birth.getMonth()) -
    (asOfDate.getDate() < birth.getDate() ? 1 : 0);
  return Math.max(0, months);
}

/**
 * Compute late pickup minutes compared against child's signed Attendance Days & Hours Agreement.
 *
 * IMPORTANT: Cloudflare Workers execute in UTC regardless of wrangler vars.
 * We extract the local wall-clock HH:MM in the center's IANA timezone (default America/New_York)
 * so scheduled 17:30 is NEVER compared against 17:30 UTC.
 */
export function calculateLatePickup(
  checkOutIso: string,
  scheduledLatestHHMM: string | null,
  timeZone = 'America/New_York'
): {
  lateMinutes: number;
  feeApplies: boolean;
  is60MinStrike: boolean;
} {
  if (!scheduledLatestHHMM || !/^\d{2}:\d{2}$/.test(scheduledLatestHHMM)) {
    return { lateMinutes: 0, feeApplies: false, is60MinStrike: false };
  }

  const [schedH, schedM] = scheduledLatestHHMM.split(':').map(Number);
  const schedTotalMins = schedH * 60 + schedM;

  let actualTotalMins: number;
  // If ISO string has no timezone suffix (e.g. "2026-11-22T18:45:00" from KinderConnect CSV),
  // interpret its wall-clock HH:MM directly as center local time.
  const naiveMatch = /^\d{4}-\d{2}-\d{2}T(\d{2}):(\d{2})/.exec(checkOutIso);
  const hasExplicitTz = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(checkOutIso);

  if (naiveMatch && !hasExplicitTz) {
    actualTotalMins = Number(naiveMatch[1]) * 60 + Number(naiveMatch[2]);
  } else {
    const checkOut = new Date(checkOutIso);
    if (Number.isNaN(checkOut.getTime())) {
      return { lateMinutes: 0, feeApplies: false, is60MinStrike: false };
    }
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone,
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(checkOut);
    const hPart = Number(parts.find((p) => p.type === 'hour')?.value ?? '0');
    const mPart = Number(parts.find((p) => p.type === 'minute')?.value ?? '0');
    actualTotalMins = (hPart === 24 ? 0 : hPart) * 60 + mPart;
  }

  const lateMinutes = Math.max(0, actualTotalMins - schedTotalMins);

  return {
    lateMinutes,
    feeApplies: lateMinutes > 0,
    is60MinStrike: lateMinutes >= FEES_CENTS.lateStrikeThresholdMinutes,
  };
}

export function getDayKey(dateStr: string): DayKey | 'sun' {
  const d = new Date(`${dateStr}T12:00:00Z`);
  const map: Array<DayKey | 'sun'> = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
  return map[d.getUTCDay()];
}

export function formatMoney(cents: number): string {
  const sign = cents < 0 ? '-' : '';
  return `${sign}$${(Math.abs(cents) / 100).toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

export function todayIsoDate(timeZone = 'America/New_York', now = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
}

export function formatTime12h(
  isoOrHHMM: string | null | undefined,
  timeZone = 'America/New_York'
): string {
  if (!isoOrHHMM) return '—';
  if (/^\d{2}:\d{2}$/.test(isoOrHHMM)) {
    const [h, m] = isoOrHHMM.split(':').map(Number);
    const suffix = h >= 12 ? 'p.m.' : 'a.m.';
    const hr = h % 12 === 0 ? 12 : h % 12;
    return `${hr}:${String(m).padStart(2, '0')} ${suffix}`;
  }
  const d = new Date(isoOrHHMM);
  if (Number.isNaN(d.getTime())) return isoOrHHMM;
  return new Intl.DateTimeFormat('en-US', {
    timeZone,
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  }).format(d);
}
