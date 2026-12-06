import { index, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { z } from 'zod';
import { employees, organization } from './schema';

// ============================================================================
// EMPLOYMENT APPLICATIONS & DIRECTOR HIRING PIPELINE
// Matches Sunlark / Ohio DCY Childcare Employment Application
// (Explicitly excludes SSN and medical history)
// ============================================================================

export const jobApplications = sqliteTable(
  'job_applications',
  {
    id: text('id').primaryKey(),
    organizationId: text('organization_id')
      .notNull()
      .references(() => organization.id, { onDelete: 'cascade' }),
    fullLegalName: text('full_legal_name').notNull(),
    preferredName: text('preferred_name'),
    phone: text('phone').notNull(),
    email: text('email').notNull(),
    address: text('address').notNull(),
    positionsJson: text('positions_json').notNull(),
    employmentType: text('employment_type', {
      enum: ['full_time', 'part_time', 'substitute'],
    })
      .notNull()
      .default('full_time'),
    earliestStartDate: text('earliest_start_date').notNull(),
    preferredWeeklyHours: integer('preferred_weekly_hours'),
    availabilityJson: text('availability_json').notNull(),
    preferredShiftsJson: text('preferred_shifts_json').notNull(),
    authorizedToWorkUs: integer('authorized_to_work_us', { mode: 'boolean' })
      .notNull()
      .default(true),
    highestEducation: text('highest_education').notNull(),
    schoolOrProgram: text('school_or_program'),
    credentialsJson: text('credentials_json').notNull(),
    hasOprProfile: integer('has_opr_profile', { mode: 'boolean' })
      .notNull()
      .default(false),
    cprExpiresAt: text('cpr_expires_at'),
    workExperienceJson: text('work_experience_json').notNull(),
    skillsStrengths: text('skills_strengths'),
    referencesJson: text('references_json').notNull(),
    certifiedAt: text('certified_at').notNull(),
    status: text('status', {
      enum: ['new', 'interviewing', 'hired', 'declined'],
    })
      .notNull()
      .default('new'),
    interviewDate: text('interview_date'),
    adminNotes: text('admin_notes'),
    hiredEmployeeId: text('hired_employee_id').references(() => employees.id, {
      onDelete: 'set null',
    }),
    createdAt: text('created_at').notNull(),
  },
  (t) => [
    index('idx_job_apps_org_status').on(t.organizationId, t.status),
    index('idx_job_apps_org_created').on(t.organizationId, t.createdAt),
  ]
);

export type JobApplicationRow = typeof jobApplications.$inferSelect;
export type NewJobApplicationRow = typeof jobApplications.$inferInsert;

// ============================================================================
// SHARED CONSTANTS, TYPES & ZOD VALIDATION SCHEMAS
// ============================================================================

export const HIRING_DAYS = [
  { key: 'mon', label: 'Monday', short: 'Mon' },
  { key: 'tue', label: 'Tuesday', short: 'Tue' },
  { key: 'wed', label: 'Wednesday', short: 'Wed' },
  { key: 'thu', label: 'Thursday', short: 'Thu' },
  { key: 'fri', label: 'Friday', short: 'Fri' },
  { key: 'sat', label: 'Saturday', short: 'Sat' },
] as const;

export type HiringDayKey = (typeof HIRING_DAYS)[number]['key'];

export const POSITION_OPTIONS = [
  { value: 'Lead Teacher', label: 'Lead Teacher', defaultRole: 'lead_teacher' },
  { value: 'Assistant Teacher', label: 'Assistant Teacher', defaultRole: 'assistant' },
  { value: 'Child Care Staff Member', label: 'Child Care Staff Member', defaultRole: 'child_care_staff' },
  { value: 'Infant / Toddler Caregiver', label: 'Infant / Toddler Caregiver', defaultRole: 'child_care_staff' },
  { value: 'Evening / Extended Care Staff', label: 'Evening / Extended Care Staff (7p–12a)', defaultRole: 'child_care_staff' },
  { value: 'Substitute / Float', label: 'Substitute / Float', defaultRole: 'substitute' },
  { value: 'Kitchen / Food Service', label: 'Kitchen / Food Service', defaultRole: 'kitchen' },
  { value: 'Office / Administrative Assistant', label: 'Office / Administrative Assistant', defaultRole: 'office' },
] as const;

export const PREFERRED_SHIFT_OPTIONS = [
  { value: 'opening', label: 'Opening (6:00 a.m. – 2:00 p.m.)' },
  { value: 'midday', label: 'Mid-Day (9:00 a.m. – 5:00 p.m.)' },
  { value: 'closing', label: 'Afternoon / Closing (11:00 a.m. – 7:00 p.m.)' },
  { value: 'evening', label: 'Evening Care (7:00 p.m. – 12:00 midnight)' },
  { value: 'saturday', label: 'Saturday Shifts (6:00 a.m. – 12:00 midnight)' },
] as const;

export const EDUCATION_OPTIONS = [
  'High School Diploma / GED (Ohio DCY Minimum)',
  'Child Development Associate (CDA) Credential',
  'Some College — Early Childhood Education / Child Development',
  'Associate Degree (ECE or Related Field)',
  'Bachelor Degree (ECE, Education, or Related Field)',
  'Master Degree or Higher',
  'Ohio Career-Technical High School ECE Program',
] as const;

export const CREDENTIAL_OPTIONS = [
  { value: 'cpr', label: 'Pediatric & Adult CPR' },
  { value: 'first_aid', label: 'First Aid' },
  { value: 'child_abuse', label: 'Child Abuse Recognition & Prevention' },
  { value: 'communicable_disease', label: 'Management of Communicable Disease' },
  { value: 'cda', label: 'Child Development Associate (CDA)' },
] as const;

const PHONE_REGEX_DIGITS = (value: string): boolean => {
  const digits = value.replace(/\D/g, '');
  return digits.length >= 10 && digits.length <= 15;
};

const TIME_HHMM_REGEX = /^([01]\d|2[0-3]):[0-5]\d$/;

export const DayAvailabilitySchema = z
  .object({
    available: z.boolean().default(false),
    earliest: z.string().trim().default(''),
    latest: z.string().trim().default(''),
  })
  .superRefine((val, ctx) => {
    if (!val.available) return;
    if (!TIME_HHMM_REGEX.test(val.earliest)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['earliest'],
        message: 'Earliest time must be in HH:MM format when available.',
      });
    }
    if (!TIME_HHMM_REGEX.test(val.latest)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['latest'],
        message: 'Latest time must be in HH:MM format when available.',
      });
    }
    if (TIME_HHMM_REGEX.test(val.earliest) && TIME_HHMM_REGEX.test(val.latest)) {
      // Allow 00:00 as 12:00 midnight end-of-shift (center operates 6:00 a.m. – 12:00 midnight)
      const [eh, em] = val.earliest.split(':').map(Number);
      const [lh, lm] = val.latest.split(':').map(Number);
      const startMins = eh * 60 + em;
      const endMins = lh === 0 && lm === 0 ? 24 * 60 : lh * 60 + lm;
      if (endMins <= startMins) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['latest'],
          message: 'Latest available time must be after earliest available time.',
        });
      }
    }
  });

export type DayAvailability = z.infer<typeof DayAvailabilitySchema>;

export const AvailabilityMapSchema = z.object({
  mon: DayAvailabilitySchema.default({ available: false, earliest: '', latest: '' }),
  tue: DayAvailabilitySchema.default({ available: false, earliest: '', latest: '' }),
  wed: DayAvailabilitySchema.default({ available: false, earliest: '', latest: '' }),
  thu: DayAvailabilitySchema.default({ available: false, earliest: '', latest: '' }),
  fri: DayAvailabilitySchema.default({ available: false, earliest: '', latest: '' }),
  sat: DayAvailabilitySchema.default({ available: false, earliest: '', latest: '' }),
});

export type AvailabilityMap = z.infer<typeof AvailabilityMapSchema>;

export const WorkExperienceEntrySchema = z.object({
  employer: z.string().trim().max(120).default(''),
  roleTitle: z.string().trim().max(120).default(''),
  dates: z.string().trim().max(80).default(''),
  responsibilities: z.string().trim().max(600).default(''),
  reasonForLeaving: z.string().trim().max(200).default(''),
});

export type WorkExperienceEntry = z.infer<typeof WorkExperienceEntrySchema>;

export const ReferenceEntrySchema = z.object({
  name: z.string().trim().min(2, 'Reference full name is required').max(120),
  relationship: z.string().trim().min(2, 'Reference relationship/title is required').max(120),
  phone: z
    .string()
    .trim()
    .refine(PHONE_REGEX_DIGITS, 'Valid 10-digit phone number is required for each reference'),
  email: z
    .string()
    .trim()
    .email('Invalid reference email')
    .optional()
    .or(z.literal(''))
    .default(''),
});

export type ReferenceEntry = z.infer<typeof ReferenceEntrySchema>;

export const PublicApplicationSchema = z.object({
  orgSlug: z.string().trim().min(2, 'Organization slug is required'),
  fullLegalName: z.string().trim().min(2, 'Full legal name is required').max(120),
  preferredName: z.string().trim().max(80).optional().default(''),
  phone: z
    .string()
    .trim()
    .refine(PHONE_REGEX_DIGITS, 'Please enter a valid 10-digit phone number'),
  email: z.string().trim().email('Please enter a valid email address'),
  address: z.string().trim().min(5, 'Mailing address is required').max(250),
  positions: z
    .array(z.string().trim().min(1))
    .min(1, 'Please select at least one position'),
  employmentType: z.enum(['full_time', 'part_time', 'substitute']),
  earliestStartDate: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'Please enter a valid earliest start date (YYYY-MM-DD)'),
  preferredWeeklyHours: z.coerce
    .number()
    .int()
    .min(4, 'Preferred weekly hours must be at least 4')
    .max(60, 'Preferred weekly hours cannot exceed 60')
    .optional()
    .nullable(),
  availability: AvailabilityMapSchema,
  preferredShifts: z.array(z.string().trim().min(1)).default([]),
  authorizedToWorkUs: z.boolean(),
  highestEducation: z
    .string()
    .trim()
    .min(2, 'Highest education / Ohio qualifying pathway is required')
    .max(160),
  schoolOrProgram: z.string().trim().max(160).optional().default(''),
  credentials: z.array(z.string().trim().min(1)).default([]),
  hasOprProfile: z.boolean().default(false),
  cprExpiresAt: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'CPR expiration must be YYYY-MM-DD')
    .optional()
    .or(z.literal(''))
    .default(''),
  workExperience: z.array(WorkExperienceEntrySchema).max(2).default([]),
  skillsStrengths: z.string().trim().max(1500).optional().default(''),
  references: z
    .array(ReferenceEntrySchema)
    .length(2, 'Please provide 2 professional references'),
  certifiedTruthful: z.literal(true, {
    errorMap: () => ({
      message: 'You must agree to the Pre-Employment Licensing Certification.',
    }),
  }),
  certifiedSignature: z
    .string()
    .trim()
    .min(2, 'Please type your full name to electronically sign this application')
    .max(120),
});

export type PublicApplicationInput = z.infer<typeof PublicApplicationSchema>;

/**
 * Normalizes and serializes Mon–Sat availability into a clean JSON string.
 * Unavailable days have empty earliest/latest strings so downstream UI is consistent.
 */
export function serializeAvailability(availability: AvailabilityMap): string {
  const normalized: AvailabilityMap = {
    mon: availability.mon.available
      ? { available: true, earliest: availability.mon.earliest, latest: availability.mon.latest }
      : { available: false, earliest: '', latest: '' },
    tue: availability.tue.available
      ? { available: true, earliest: availability.tue.earliest, latest: availability.tue.latest }
      : { available: false, earliest: '', latest: '' },
    wed: availability.wed.available
      ? { available: true, earliest: availability.wed.earliest, latest: availability.wed.latest }
      : { available: false, earliest: '', latest: '' },
    thu: availability.thu.available
      ? { available: true, earliest: availability.thu.earliest, latest: availability.thu.latest }
      : { available: false, earliest: '', latest: '' },
    fri: availability.fri.available
      ? { available: true, earliest: availability.fri.earliest, latest: availability.fri.latest }
      : { available: false, earliest: '', latest: '' },
    sat: availability.sat.available
      ? { available: true, earliest: availability.sat.earliest, latest: availability.sat.latest }
      : { available: false, earliest: '', latest: '' },
  };
  return JSON.stringify(normalized);
}

/**
 * Safely parses stored availabilityJson back into an AvailabilityMap.
 */
export function parseAvailability(json: string): AvailabilityMap {
  const fallback: AvailabilityMap = {
    mon: { available: false, earliest: '', latest: '' },
    tue: { available: false, earliest: '', latest: '' },
    wed: { available: false, earliest: '', latest: '' },
    thu: { available: false, earliest: '', latest: '' },
    fri: { available: false, earliest: '', latest: '' },
    sat: { available: false, earliest: '', latest: '' },
  };
  try {
    const parsed = AvailabilityMapSchema.safeParse(JSON.parse(json));
    return parsed.success ? parsed.data : fallback;
  } catch {
    return fallback;
  }
}

/**
 * Strips blank work experience entries so only filled employers are stored.
 */
export function serializeWorkExperience(entries: WorkExperienceEntry[]): string {
  const cleaned = entries.filter(
    (e) => e.employer.trim().length > 0 || e.roleTitle.trim().length > 0
  );
  return JSON.stringify(cleaned);
}
