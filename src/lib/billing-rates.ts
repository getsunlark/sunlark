import { z } from 'zod';
import {
  DEFAULT_SCHOOL_AGE_BREAK_WEEKLY_CENTS,
  TUITION_RATES_CENTS,
  type AgeGroup,
} from './rules';

export const SCHOOL_AGE_BREAK_MIN_WEEKDAYS = 3;
const MAX_RANGE_DAYS = 370;

export type SchoolAgeRateOverride = 'auto' | 'break' | 'regular';

export interface SchoolBreakPeriodLike {
  id: string;
  name: string;
  startDate: string;
  endDate: string;
  weeklyRateCents: number | null;
  notes?: string | null;
}

export interface BillingRateConfig {
  infantWeeklyCents: number;
  toddlerWeeklyCents: number;
  preschoolWeeklyCents: number;
  schoolAgeWeeklyCents: number;
  schoolAgeBreakWeeklyCents: number;
}

export interface BreakOverlapMatch {
  period: SchoolBreakPeriodLike;
  overlappingWeekdays: number;
  effectiveRateCents: number;
}

export interface ResolvedSchoolAgeBillingRate {
  appliedMode: 'regular' | 'break';
  rateCents: number;
  rateSource: 'regular_default' | 'break_auto' | 'break_override' | 'regular_override';
  matchedBreak: BreakOverlapMatch | null;
  overlappingBreaks: BreakOverlapMatch[];
  totalBreakWeekdaysInPeriod: number;
  totalWeekdaysInPeriod: number;
  labelSuffix: string;
}

export interface WeeklyTuitionLineItem {
  description: string;
  quantity: 1;
  unitPriceCents: number;
  amountCents: number;
  accountCode: '4000';
}

const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

function parseIsoDateUtc(dateStr: string): number | null {
  const m = ISO_DATE_RE.exec(dateStr);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const ms = Date.UTC(year, month - 1, day);
  const dt = new Date(ms);
  if (
    dt.getUTCFullYear() !== year ||
    dt.getUTCMonth() !== month - 1 ||
    dt.getUTCDate() !== day
  ) {
    return null;
  }
  return ms;
}

function formatUtcIsoDate(ms: number): string {
  const dt = new Date(ms);
  const y = String(dt.getUTCFullYear()).padStart(4, '0');
  const m = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const d = String(dt.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function isValidIsoDate(dateStr: string): boolean {
  return parseIsoDateUtc(dateStr) !== null;
}

export function listWeekdaysInRange(startDate: string, endDate: string): string[] {
  const startMs = parseIsoDateUtc(startDate);
  const endMs = parseIsoDateUtc(endDate);
  if (startMs === null || endMs === null || startMs > endMs) {
    return [];
  }

  const dayMs = 86_400_000;
  const spanDays = Math.floor((endMs - startMs) / dayMs);
  if (spanDays > MAX_RANGE_DAYS) {
    return [];
  }

  const weekdays: string[] = [];
  for (let ms = startMs; ms <= endMs; ms += dayMs) {
    const dow = new Date(ms).getUTCDay();
    if (dow >= 1 && dow <= 5) {
      weekdays.push(formatUtcIsoDate(ms));
    }
  }
  return weekdays;
}

export function getCurrentBillingWeek(todayIso: string): {
  periodStart: string;
  periodEnd: string;
  dueDate: string;
} {
  const todayMs = parseIsoDateUtc(todayIso);
  if (todayMs === null) {
    return { periodStart: todayIso, periodEnd: todayIso, dueDate: todayIso };
  }
  const dayMs = 86_400_000;
  const dow = new Date(todayMs).getUTCDay(); // 0=Sun, 1=Mon..6=Sat
  const monOffset = dow === 0 ? 1 : 1 - dow;
  const monMs = todayMs + monOffset * dayMs;
  const satMs = monMs + 5 * dayMs;
  const periodStart = formatUtcIsoDate(monMs);
  const periodEnd = formatUtcIsoDate(satMs);
  return {
    periodStart,
    periodEnd,
    dueDate: periodStart,
  };
}

export function buildBillingRateConfig(
  settings?: Partial<BillingRateConfig> | null
): BillingRateConfig {
  return {
    infantWeeklyCents: settings?.infantWeeklyCents ?? TUITION_RATES_CENTS.infant.weekly,
    toddlerWeeklyCents: settings?.toddlerWeeklyCents ?? TUITION_RATES_CENTS.toddler.weekly,
    preschoolWeeklyCents: settings?.preschoolWeeklyCents ?? TUITION_RATES_CENTS.preschool.weekly,
    schoolAgeWeeklyCents: settings?.schoolAgeWeeklyCents ?? TUITION_RATES_CENTS.school_age.weekly,
    schoolAgeBreakWeeklyCents:
      settings?.schoolAgeBreakWeeklyCents ?? DEFAULT_SCHOOL_AGE_BREAK_WEEKLY_CENTS,
  };
}

export function resolveSchoolAgeBillingRate(input: {
  periodStart: string;
  periodEnd: string;
  config: BillingRateConfig;
  breakPeriods: readonly SchoolBreakPeriodLike[];
  override?: SchoolAgeRateOverride;
}): ResolvedSchoolAgeBillingRate {
  const override = input.override ?? 'auto';
  const periodWeekdays = listWeekdaysInRange(input.periodStart, input.periodEnd);
  const breakWeekdaySet = new Set<string>();
  const overlappingBreaks: BreakOverlapMatch[] = [];

  for (const period of input.breakPeriods) {
    if (!isValidIsoDate(period.startDate) || !isValidIsoDate(period.endDate)) continue;
    if (period.endDate < period.startDate) continue;
    if (period.endDate < input.periodStart || period.startDate > input.periodEnd) continue;

    let overlappingWeekdays = 0;
    for (const day of periodWeekdays) {
      if (day >= period.startDate && day <= period.endDate) {
        overlappingWeekdays += 1;
        breakWeekdaySet.add(day);
      }
    }

    if (overlappingWeekdays > 0) {
      overlappingBreaks.push({
        period,
        overlappingWeekdays,
        effectiveRateCents: period.weeklyRateCents ?? input.config.schoolAgeBreakWeeklyCents,
      });
    }
  }

  overlappingBreaks.sort((a, b) => {
    if (b.overlappingWeekdays !== a.overlappingWeekdays) {
      return b.overlappingWeekdays - a.overlappingWeekdays;
    }
    if (a.period.startDate !== b.period.startDate) {
      return a.period.startDate.localeCompare(b.period.startDate);
    }
    return a.period.name.localeCompare(b.period.name);
  });

  const primaryBreak = overlappingBreaks[0] ?? null;
  const totalBreakWeekdaysInPeriod = breakWeekdaySet.size;
  const totalWeekdaysInPeriod = periodWeekdays.length;

  if (override === 'break') {
    return {
      appliedMode: 'break',
      rateCents: primaryBreak
        ? primaryBreak.effectiveRateCents
        : input.config.schoolAgeBreakWeeklyCents,
      rateSource: 'break_override',
      matchedBreak: primaryBreak,
      overlappingBreaks,
      totalBreakWeekdaysInPeriod,
      totalWeekdaysInPeriod,
      labelSuffix: primaryBreak ? primaryBreak.period.name : 'School Break',
    };
  }

  if (override === 'regular') {
    return {
      appliedMode: 'regular',
      rateCents: input.config.schoolAgeWeeklyCents,
      rateSource: 'regular_override',
      matchedBreak: primaryBreak,
      overlappingBreaks,
      totalBreakWeekdaysInPeriod,
      totalWeekdaysInPeriod,
      labelSuffix: '',
    };
  }

  if (totalBreakWeekdaysInPeriod >= SCHOOL_AGE_BREAK_MIN_WEEKDAYS && primaryBreak) {
    return {
      appliedMode: 'break',
      rateCents: primaryBreak.effectiveRateCents,
      rateSource: 'break_auto',
      matchedBreak: primaryBreak,
      overlappingBreaks,
      totalBreakWeekdaysInPeriod,
      totalWeekdaysInPeriod,
      labelSuffix: primaryBreak.period.name,
    };
  }

  return {
    appliedMode: 'regular',
    rateCents: input.config.schoolAgeWeeklyCents,
    rateSource: 'regular_default',
    matchedBreak: null,
    overlappingBreaks,
    totalBreakWeekdaysInPeriod,
    totalWeekdaysInPeriod,
    labelSuffix: '',
  };
}

export function resolveWeeklyTuitionLineItem(input: {
  ageGroup: AgeGroup;
  childName: string;
  periodStart: string;
  periodEnd: string;
  config: BillingRateConfig;
  schoolAgeResolution: ResolvedSchoolAgeBillingRate;
}): WeeklyTuitionLineItem {
  const { ageGroup, childName, periodStart, periodEnd, config, schoolAgeResolution } = input;

  if (ageGroup === 'school_age') {
    const unitPriceCents = schoolAgeResolution.rateCents;
    const description =
      schoolAgeResolution.appliedMode === 'break'
        ? `Weekly School-Age Break Tuition (${schoolAgeResolution.labelSuffix}) — ${childName} (${periodStart} to ${periodEnd})`
        : `Weekly School-Age Tuition — ${childName} (${periodStart} to ${periodEnd})`;
    return {
      description,
      quantity: 1,
      unitPriceCents,
      amountCents: unitPriceCents,
      accountCode: '4000',
    };
  }

  const rateByAge: Record<Exclude<AgeGroup, 'school_age'>, number> = {
    infant: config.infantWeeklyCents,
    toddler: config.toddlerWeeklyCents,
    preschool: config.preschoolWeeklyCents,
  };
  const unitPriceCents = rateByAge[ageGroup];
  return {
    description: `Weekly ${TUITION_RATES_CENTS[ageGroup].label} Tuition — ${childName} (${periodStart} to ${periodEnd})`,
    quantity: 1,
    unitPriceCents,
    amountCents: unitPriceCents,
    accountCode: '4000',
  };
}

const OptionalRateDollarsSchema = z.preprocess(
  (val) => {
    if (val === null || val === undefined) return null;
    if (typeof val === 'string') {
      const trimmed = val.trim();
      if (trimmed === '') return null;
      return Number(trimmed);
    }
    return val;
  },
  z.number().finite().min(0).max(10000).nullable()
);

const OptionalNotesSchema = z.preprocess(
  (val) => {
    if (val === null || val === undefined) return null;
    if (typeof val === 'string') {
      const trimmed = val.trim();
      return trimmed === '' ? null : trimmed;
    }
    return val;
  },
  z.string().max(240).nullable()
);

export const SchoolBreakPeriodPayloadSchema = z
  .object({
    name: z.string().trim().min(2, 'Break name must be at least 2 characters.').max(80),
    startDate: z.string().refine(isValidIsoDate, 'Enter a valid start date (YYYY-MM-DD).'),
    endDate: z.string().refine(isValidIsoDate, 'Enter a valid end date (YYYY-MM-DD).'),
    weeklyRateDollars: OptionalRateDollarsSchema.optional().default(null),
    notes: OptionalNotesSchema.optional().default(null),
  })
  .refine((d) => d.endDate >= d.startDate, {
    message: 'End date must be on or after the start date.',
    path: ['endDate'],
  });
