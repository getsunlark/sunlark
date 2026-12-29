import { z } from 'zod';
import { AnnualReviewEntrySchema, FileCheckStateSchema } from '@/db/enrollment-application-schema';
import { AdminFileChecklistSchema, AdminSignatureInputSchema } from '@/lib/enrollment-esign';
import { formatTime12h, type DayKey, type WeeklyScheduleMap } from '@/lib/rules';

const NON_ALLERGY_VALUES = new Set([
  '',
  'none',
  'none known',
  'no',
  'n/a',
  'na',
  'no known allergies',
  'none reported',
]);

const DAY_LABELS: ReadonlyArray<{ key: DayKey; label: string }> = [
  { key: 'mon', label: 'Mon' },
  { key: 'tue', label: 'Tue' },
  { key: 'wed', label: 'Wed' },
  { key: 'thu', label: 'Thu' },
  { key: 'fri', label: 'Fri' },
  { key: 'sat', label: 'Sat' },
];

/** Format a child's age in months into a readable years/months string. */
export function formatAgeFromMonths(months: number): string {
  const safeMonths = Math.max(0, Math.floor(months));
  if (safeMonths < 12) {
    return `${safeMonths} ${safeMonths === 1 ? 'mo' : 'mos'}`;
  }
  const years = Math.floor(safeMonths / 12);
  const rem = safeMonths % 12;
  const yearPart = `${years} ${years === 1 ? 'yr' : 'yrs'}`;
  if (rem === 0) return yearPart;
  return `${yearPart}, ${rem} ${rem === 1 ? 'mo' : 'mos'}`;
}

/** Safely parse a serialized WeeklyScheduleMap JSON string. */
export function parseScheduleJson(raw: string | null | undefined): WeeklyScheduleMap | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    return parsed as WeeklyScheduleMap;
  } catch {
    return null;
  }
}

/** Summarize an attendance agreement schedule into a concise human-readable line. */
export function summarizeSchedule(schedule: WeeklyScheduleMap | null): string {
  if (!schedule) return 'Schedule not specified';

  const attendingDays = DAY_LABELS.filter(({ key }) => schedule[key]?.attending);
  if (attendingDays.length === 0) return 'Schedule not specified';

  const weekdayKeys: DayKey[] = ['mon', 'tue', 'wed', 'thu', 'fri'];
  const weekdaysAllAttending = weekdayKeys.every((k) => schedule[k]?.attending);
  const firstWeekday = schedule.mon;
  const weekdaysUniform =
    weekdaysAllAttending &&
    firstWeekday &&
    weekdayKeys.every(
      (k) =>
        schedule[k]?.earliest === firstWeekday.earliest &&
        schedule[k]?.latest === firstWeekday.latest
    );

  if (weekdaysUniform) {
    const base = `Mon–Fri ${formatTime12h(firstWeekday.earliest)}–${formatTime12h(firstWeekday.latest)}`;
    if (schedule.sat?.attending) {
      return `${base} · Sat ${formatTime12h(schedule.sat.earliest)}–${formatTime12h(schedule.sat.latest)}`;
    }
    return base;
  }

  return attendingDays
    .map(({ key, label }) => {
      const slot = schedule[key];
      return `${label} ${formatTime12h(slot.earliest)}–${formatTime12h(slot.latest)}`;
    })
    .join(', ');
}

/** Determine whether a child's allergies field contains an actual allergy/condition vs a placeholder. */
export function hasReportedAllergies(allergies: string | null | undefined): boolean {
  const normalized = (allergies ?? '').trim().toLowerCase();
  return !NON_ALLERGY_VALUES.has(normalized);
}

function optionalNullableNumber(schema: z.ZodNumber) {
  return z.preprocess((val) => {
    if (val === undefined) return undefined;
    if (val === null) return null;
    if (typeof val === 'string') {
      const trimmed = val.trim();
      if (trimmed === '') return null;
      const num = Number(trimmed);
      return Number.isFinite(num) ? num : val;
    }
    if (typeof val === 'boolean' || Array.isArray(val)) return val;
    return val;
  }, schema.nullable().optional());
}

export const OptionalCustomWeeklyDollarsSchema = optionalNullableNumber(z.number().finite().min(0).max(5000));
export const OptionalCustomHourlyDollarsSchema = optionalNullableNumber(z.number().finite().min(0).max(500));
export const OptionalWeeklyIncludedHoursSchema = optionalNullableNumber(z.number().int().min(1).max(168));

/** Shared PATCH validation schema for `/api/enrollment` review & lifecycle actions. */
export const EnrollmentPatchSchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('approve_enrollment'),
    childId: z.string().min(1),
    kioskPin: z.string().regex(/^\d{4,6}$/, 'PIN must be 4-6 digits').optional(),
    classroom: z.string().min(1).optional(),
    ageGroup: z.enum(['infant', 'toddler', 'preschool', 'school_age']).optional(),
    startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    allergies: z.string().max(500).optional(),
    immunizationStatus: z.enum(['complete', 'pending_30d', 'exempt']).optional(),
    paymentSource: z.enum(['private_pay', 'pfcc']).optional(),
    billingPlan: z.enum(['weekly', 'hourly']).optional(),
    weeklyIncludedHours: OptionalWeeklyIncludedHoursSchema,
    customWeeklyDollars: OptionalCustomWeeklyDollarsSchema,
    customHourlyDollars: OptionalCustomHourlyDollarsSchema,
    pfccCaseNumber: z.string().max(100).optional(),
    pfccWeeklyCopayDollars: z.coerce.number().min(0).optional(),
    kinderConnectId: z.string().max(100).optional(),
    fileCheck: FileCheckStateSchema.optional(),
    adminReviewerName: z.string().trim().min(2).max(120).optional(),
    adminSignature: AdminSignatureInputSchema.optional(),
    fileChecklist: AdminFileChecklistSchema.optional(),
  }),
  z.object({
    action: z.literal('resend_signing_link'),
    childId: z.string().min(1),
  }),
  z.object({
    action: z.literal('issue_kiosk_signing_code'),
    childId: z.string().min(1),
  }),
  z.object({
    action: z.literal('save_application_review'),
    childId: z.string().min(1),
    fileCheck: FileCheckStateSchema,
    adminReviewerName: z.string().trim().min(2).max(120).optional(),
    adminReviewedAt: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  }),
  z.object({
    action: z.literal('add_annual_review'),
    childId: z.string().min(1),
    entry: AnnualReviewEntrySchema,
  }),
  z.object({
    action: z.literal('waitlist_enrollment'),
    childId: z.string().min(1),
  }),
  z.object({
    action: z.literal('decline_enrollment'),
    childId: z.string().min(1),
  }),
  z.object({
    action: z.literal('reopen_enrollment'),
    childId: z.string().min(1),
  }),
  z.object({
    action: z.literal('update_immunization'),
    childId: z.string().min(1),
    immunizationStatus: z.enum(['complete', 'pending_30d', 'exempt']),
  }),
  z.object({
    action: z.literal('update_billing_plan'),
    childId: z.string().min(1),
    billingPlan: z.enum(['weekly', 'hourly']),
  }),
  z.object({
    action: z.literal('update_billing_config'),
    childId: z.string().min(1),
    billingPlan: z.enum(['weekly', 'hourly']),
    weeklyIncludedHours: OptionalWeeklyIncludedHoursSchema,
    customWeeklyDollars: OptionalCustomWeeklyDollarsSchema,
    customHourlyDollars: OptionalCustomHourlyDollarsSchema,
  }),
  z.object({
    action: z.literal('replace_agreement'),
    childId: z.string().min(1),
    effectiveDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    earliestDropOff: z.string().regex(/^\d{2}:\d{2}$/),
    latestPickUp: z.string().regex(/^\d{2}:\d{2}$/),
    saturdayCare: z.boolean().default(false),
    parentSignedName: z.string().min(2),
  }),
  z.object({
    action: z.literal('add_pickup'),
    childId: z.string().min(1),
    fullName: z.string().min(2),
    relationship: z.string().min(2),
    phone: z.string().min(7),
    isRestricted: z.boolean().default(false),
    notes: z.string().optional(),
  }),
]);

export type EnrollmentPatchInput = z.infer<typeof EnrollmentPatchSchema>;
