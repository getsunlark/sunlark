import { index, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { z } from 'zod';
import { children, families, organization } from './schema';
import { DEFAULT_WEEKLY_SCHEDULE, type DayKey, type WeeklyScheduleMap } from '@/lib/rules';

// ============================================================================
// CHILD ENROLLMENT APPLICATION PACKET (Ohio DCY 01234 Rev. 12/2025)
// Stores full 11-section parent intake packet + Section 12 File Check + Section 13 Annual Review Log
// ============================================================================

export const enrollmentApplications = sqliteTable(
  'enrollment_applications',
  {
    id: text('id').primaryKey(),
    organizationId: text('organization_id')
      .notNull()
      .references(() => organization.id, { onDelete: 'cascade' }),
    childId: text('child_id')
      .notNull()
      .references(() => children.id, { onDelete: 'cascade' }),
    familyId: text('family_id')
      .notNull()
      .references(() => families.id, { onDelete: 'cascade' }),
    packetJson: text('packet_json').notNull(),
    fileCheckJson: text('file_check_json'),
    adminReviewerName: text('admin_reviewer_name'),
    adminReviewedAt: text('admin_reviewed_at'),
    annualReviewLogJson: text('annual_review_log_json').notNull().default('[]'),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (t) => [
    index('idx_enroll_apps_org_child').on(t.organizationId, t.childId),
    index('idx_enroll_apps_org_created').on(t.organizationId, t.createdAt),
  ]
);

export type EnrollmentApplicationRow = typeof enrollmentApplications.$inferSelect;
export type NewEnrollmentApplicationRow = typeof enrollmentApplications.$inferInsert;

const ENROLLMENT_APPS_DDL = [
  `CREATE TABLE IF NOT EXISTS enrollment_applications (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL REFERENCES organization(id) ON DELETE CASCADE,
    child_id TEXT NOT NULL REFERENCES children(id) ON DELETE CASCADE,
    family_id TEXT NOT NULL REFERENCES families(id) ON DELETE CASCADE,
    packet_json TEXT NOT NULL,
    file_check_json TEXT,
    admin_reviewer_name TEXT,
    admin_reviewed_at TEXT,
    annual_review_log_json TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_enroll_apps_org_child ON enrollment_applications(organization_id, child_id)`,
  `CREATE INDEX IF NOT EXISTS idx_enroll_apps_org_created ON enrollment_applications(organization_id, created_at)`,
] as const;

/** Lazily ensures `enrollment_applications` exists on D1 if code deploys ahead of `db:migrate:remote`. */
export async function ensureEnrollmentApplicationsTable(d1: D1Database): Promise<void> {
  for (const stmt of ENROLLMENT_APPS_DDL) {
    await d1.prepare(stmt).run();
  }
}

/**
 * Executes a Drizzle/D1 operation against `enrollment_applications`, auto-initializing the table
 * and retrying once if SQLite reports `no such table: enrollment_applications`.
 */
export async function withEnrollmentApplicationsTable<T>(
  d1: D1Database,
  fn: () => Promise<T>
): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const causeMsg =
      err instanceof Error && err.cause instanceof Error ? err.cause.message : '';
    const combined = `${msg} ${causeMsg}`.toLowerCase();
    if (combined.includes('no such table') && combined.includes('enrollment_applications')) {
      await ensureEnrollmentApplicationsTable(d1);
      return await fn();
    }
    throw err;
  }
}

// ============================================================================
// ZOD SCHEMAS & TYPES FOR SECTIONS 1–13
// ============================================================================

export const FileCheckStateSchema = z.object({
  attendanceAgreement: z.boolean().default(false),
  handbookNotice: z.boolean().default(false),
  healthPlan: z.boolean().default(false),
  approvedPickups: z.boolean().default(false),
  feeAgreement: z.boolean().default(false),
  other: z.boolean().default(false),
  otherText: z.string().trim().max(200).optional().default(''),
});
export type FileCheckState = z.infer<typeof FileCheckStateSchema>;

export const DEFAULT_FILE_CHECK_STATE: FileCheckState = {
  attendanceAgreement: false,
  handbookNotice: false,
  healthPlan: false,
  approvedPickups: false,
  feeAgreement: false,
  other: false,
  otherText: '',
};

export const AnnualReviewEntrySchema = z.object({
  parentInitials: z.string().trim().min(1, 'Parent/guardian initials required').max(16),
  parentDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Valid parent review date required'),
  adminInitials: z.string().trim().min(1, 'Administrator initials required').max(16),
  adminDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Valid administrator review date required'),
});
export type AnnualReviewEntry = z.infer<typeof AnnualReviewEntrySchema>;

export const AdditionalPickupSchema = z.object({
  fullName: z.string().trim().max(120).optional().default(''),
  relationship: z.string().trim().max(80).optional().default(''),
  phone: z.string().trim().max(40).optional().default(''),
});
export type AdditionalPickupInput = z.infer<typeof AdditionalPickupSchema>;

export const DayCareSlotSchema = z.object({
  attending: z.boolean().default(false),
  earliest: z.string().max(10).default(''),
  latest: z.string().max(10).default(''),
});

export const WeeklyCareScheduleSchema = z.object({
  mon: DayCareSlotSchema,
  tue: DayCareSlotSchema,
  wed: DayCareSlotSchema,
  thu: DayCareSlotSchema,
  fri: DayCareSlotSchema,
  sat: DayCareSlotSchema,
});

const optionalEmailSchema = z
  .string()
  .trim()
  .email('Please enter a valid email address')
  .optional()
  .or(z.literal(''));

const optionalIsoDateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .optional()
  .or(z.literal(''));

export const PublicEnrollmentApplicationSchema = z
  .object({
    orgSlug: z.string().trim().min(2, 'Center identifier is required'),

    // Section 1: Child Information
    fullLegalName: z.string().trim().min(2, "Child's full legal name is required").max(160),
    dob: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Valid date of birth (YYYY-MM-DD) is required'),
    startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Valid start date (YYYY-MM-DD) is required'),
    preferredName: z.string().trim().max(120).optional().default(''),
    childStreetAddress: z.string().trim().max(200).optional().default(''),
    childCityStateZip: z.string().trim().max(160).optional().default(''),
    ageGroup: z.enum(['infant', 'toddler', 'preschool', 'school_age']),
    classroom: z.string().trim().min(1, 'Program / classroom is required'),
    schoolName: z.string().trim().max(160).optional().default(''),
    schoolGrade: z.string().trim().max(60).optional().default(''),

    // Section 2: Parent / Guardian #1
    primaryGuardianName: z.string().trim().min(2, 'Primary parent/guardian name is required').max(160),
    primaryRelationship: z.string().trim().max(80).optional().default('Parent / Guardian'),
    primaryPhone: z.string().trim().min(7, 'Primary phone number is required').max(40),
    primaryEmail: optionalEmailSchema.default(''),
    primaryCellPhone: z.string().trim().max(40).optional().default(''),
    primaryAddressSameAsChild: z.boolean().default(true),
    primaryStreetAddress: z.string().trim().max(200).optional().default(''),
    primaryCityStateZip: z.string().trim().max(160).optional().default(''),
    address: z.string().trim().max(300).optional().default(''),
    primaryWorkSchoolName: z.string().trim().max(160).optional().default(''),
    primaryWorkSchoolPhone: z.string().trim().max(40).optional().default(''),

    // Section 3: Parent / Guardian #2
    secondaryNotApplicable: z.boolean().default(true),
    secondaryGuardianName: z.string().trim().max(160).optional().default(''),
    secondaryRelationship: z.string().trim().max(80).optional().default(''),
    secondaryPhone: z.string().trim().max(40).optional().default(''),
    secondaryEmail: optionalEmailSchema.default(''),
    secondaryCellPhone: z.string().trim().max(40).optional().default(''),
    secondaryAddressSameAsChild: z.boolean().default(true),
    secondaryStreetAddress: z.string().trim().max(200).optional().default(''),
    secondaryCityStateZip: z.string().trim().max(160).optional().default(''),
    secondaryWorkSchoolName: z.string().trim().max(160).optional().default(''),
    secondaryWorkSchoolPhone: z.string().trim().max(40).optional().default(''),

    // Section 4: Emergency Contacts (Not Parents/Guardians)
    emergencyContactName: z.string().trim().min(2, 'Primary nonparent emergency contact name is required').max(160),
    emergencyContactRel: z.string().trim().min(2, 'Emergency contact relationship is required').max(80),
    emergencyContactPhone: z.string().trim().min(7, 'Emergency contact phone number is required').max(40),
    emergencyContactAltContact: z.string().trim().max(160).optional().default(''),
    emergencyContactCanRelease: z.boolean().default(true),

    secondEmergencyNotApplicable: z.boolean().default(true),
    secondEmergencyName: z.string().trim().max(160).optional().default(''),
    secondEmergencyRel: z.string().trim().max(80).optional().default(''),
    secondEmergencyPhone: z.string().trim().max(40).optional().default(''),
    secondEmergencyAltContact: z.string().trim().max(160).optional().default(''),
    secondEmergencyCanRelease: z.boolean().default(true),

    // Section 5: Other People Authorized for Pickup & Custody/Court Orders
    additionalPickups: z.array(AdditionalPickupSchema).max(6).optional().default([]),
    custodyCourtOrdersStatus: z.enum(['none_known', 'copies_attached', 'will_provide']).default('none_known'),

    // Section 6: Health and Individualized Care
    hasChronicCondition: z.boolean().default(false),
    allergies: z.string().trim().max(1000).optional().default(''),
    medicationExpected: z.enum(['yes', 'no', 'unsure']).default('no'),

    // Section 7: What Helps Your Child Feel Safe, Supported & Ready to Learn
    childRoutinesAndComfort: z.string().trim().max(1500).optional().default(''),
    accommodationsNeeded: z.string().trim().max(1500).optional().default(''),
    receivesIndividualizedServices: z.boolean().default(false),
    individualizedServicesDetails: z.string().trim().max(1000).optional().default(''),

    // Section 8: Requested Care Days and Hours
    weeklySchedule: WeeklyCareScheduleSchema.optional(),
    earliestDropOff: z.string().max(10).default('07:30'),
    latestPickUp: z.string().max(10).default('17:30'),
    saturdayCare: z.boolean().default(false),

    // Section 9: Tuition and Payment Planning
    paymentSource: z.enum(['private_pay', 'pfcc', 'undecided']),
    pfccCaseNumber: z.string().trim().max(100).optional().default(''),
    eveningCareNeeded: z.boolean().default(false),

    // Section 10: Emergency Transportation Authorization
    emergencyTransportAuthorized: z.boolean().default(true),
    emergencyTransportAltAction: z.string().trim().max(1500).optional().default(''),

    // Section 11: Parent / Guardian Accuracy & Handbook Acknowledgment
    parentAcknowledged: z.boolean().default(true),
    parentSignedName: z.string().trim().max(160).optional().default(''),
    parentSignedDate: optionalIsoDateSchema.default(''),
  })
  .superRefine((data, ctx) => {
    if (!data.emergencyTransportAuthorized && !data.emergencyTransportAltAction?.trim()) {
      ctx.addIssue({
        code: 'custom',
        path: ['emergencyTransportAltAction'],
        message: 'Please describe the action staff should take when emergency transportation permission is not given.',
      });
    }
    if (!data.parentAcknowledged) {
      ctx.addIssue({
        code: 'custom',
        path: ['parentAcknowledged'],
        message: 'Please acknowledge accuracy and receipt of the center handbook & parent information notice.',
      });
    }
    if (!data.secondaryNotApplicable) {
      if (!data.secondaryGuardianName?.trim()) {
        ctx.addIssue({
          code: 'custom',
          path: ['secondaryGuardianName'],
          message: 'Please enter Parent / Guardian #2 name or mark Not applicable.',
        });
      }
      if (!data.secondaryPhone?.trim() || data.secondaryPhone.trim().length < 7) {
        ctx.addIssue({
          code: 'custom',
          path: ['secondaryPhone'],
          message: 'Please enter Parent / Guardian #2 primary phone number or mark Not applicable.',
        });
      }
    }
    if (!data.secondEmergencyNotApplicable) {
      if (!data.secondEmergencyName?.trim()) {
        ctx.addIssue({
          code: 'custom',
          path: ['secondEmergencyName'],
          message: 'Please enter Second Emergency Contact name or mark Not applicable.',
        });
      }
      if (!data.secondEmergencyPhone?.trim() || data.secondEmergencyPhone.trim().length < 7) {
        ctx.addIssue({
          code: 'custom',
          path: ['secondEmergencyPhone'],
          message: 'Please enter Second Emergency Contact phone number or mark Not applicable.',
        });
      }
    }
  });

export type PublicEnrollmentApplicationInput = z.infer<typeof PublicEnrollmentApplicationSchema>;

export interface EnrollmentPacket {
  version: number;
  // Section 1
  preferredName: string;
  childStreetAddress: string;
  childCityStateZip: string;
  schoolName: string;
  schoolGrade: string;
  // Section 2
  primaryRelationship: string;
  primaryCellPhone: string;
  primaryAddressSameAsChild: boolean;
  primaryStreetAddress: string;
  primaryCityStateZip: string;
  primaryWorkSchoolName: string;
  primaryWorkSchoolPhone: string;
  // Section 3
  secondaryNotApplicable: boolean;
  secondaryGuardianName: string;
  secondaryRelationship: string;
  secondaryPhone: string;
  secondaryEmail: string;
  secondaryCellPhone: string;
  secondaryAddressSameAsChild: boolean;
  secondaryStreetAddress: string;
  secondaryCityStateZip: string;
  secondaryWorkSchoolName: string;
  secondaryWorkSchoolPhone: string;
  // Section 4
  emergencyContactAltContact: string;
  emergencyContactCanRelease: boolean;
  secondEmergencyNotApplicable: boolean;
  secondEmergencyName: string;
  secondEmergencyRel: string;
  secondEmergencyPhone: string;
  secondEmergencyAltContact: string;
  secondEmergencyCanRelease: boolean;
  // Section 5
  additionalPickups: Array<{ fullName: string; relationship: string; phone: string }>;
  custodyCourtOrdersStatus: 'none_known' | 'copies_attached' | 'will_provide';
  // Section 6
  hasChronicCondition: boolean;
  allergiesAndSafetyNeeds: string;
  medicationExpected: 'yes' | 'no' | 'unsure';
  // Section 7
  childRoutinesAndComfort: string;
  accommodationsNeeded: string;
  receivesIndividualizedServices: boolean;
  individualizedServicesDetails: string;
  // Section 8
  weeklySchedule: WeeklyScheduleMap;
  // Section 9
  anticipatedPaymentSource: 'private_pay' | 'pfcc' | 'undecided';
  pfccCaseNumber: string;
  eveningCareNeeded: boolean;
  // Section 10
  emergencyTransportAuthorized: boolean;
  emergencyTransportAltAction: string;
  // Section 11
  parentAcknowledged: boolean;
  parentSignedName: string;
  parentSignedDate: string;
}

const DAY_KEYS: readonly DayKey[] = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

/** Joins street and city/state/ZIP cleanly into a single address string. */
export function combineStreetAndCity(street?: string | null, cityStateZip?: string | null): string | null {
  const parts = [street?.trim() ?? '', cityStateZip?.trim() ?? ''].filter(Boolean);
  return parts.length > 0 ? parts.join(', ') : null;
}

/** Resolves a normalized 6-day WeeklyScheduleMap from either per-day inputs or legacy drop-off/pick-up fields. */
export function resolveWeeklyScheduleFromInput(
  input: Pick<PublicEnrollmentApplicationInput, 'weeklySchedule' | 'earliestDropOff' | 'latestPickUp' | 'saturdayCare'>
): WeeklyScheduleMap {
  if (input.weeklySchedule) {
    const out = structuredClone(DEFAULT_WEEKLY_SCHEDULE);
    for (const day of DAY_KEYS) {
      const slot = input.weeklySchedule[day];
      if (slot?.attending) {
        out[day] = {
          attending: true,
          earliest: slot.earliest || input.earliestDropOff || '07:30',
          latest: slot.latest || input.latestPickUp || '17:30',
        };
      } else {
        out[day] = { attending: false, earliest: '', latest: '' };
      }
    }
    return out;
  }

  const schedule: WeeklyScheduleMap = structuredClone(DEFAULT_WEEKLY_SCHEDULE);
  const earliest = input.earliestDropOff || '07:30';
  const latest = input.latestPickUp || '17:30';
  for (const day of ['mon', 'tue', 'wed', 'thu', 'fri'] as const) {
    schedule[day] = { attending: true, earliest, latest };
  }
  schedule.sat = input.saturdayCare
    ? { attending: true, earliest, latest }
    : { attending: false, earliest: '', latest: '' };
  return schedule;
}

function hhmmToMinutes(hhmm: string, isLatest: boolean): number | null {
  if (!/^\d{2}:\d{2}$/.test(hhmm)) return null;
  const [h, m] = hhmm.split(':').map(Number);
  if (Number.isNaN(h) || Number.isNaN(m)) return null;
  if (isLatest && h === 0 && m === 0) return 24 * 60;
  return h * 60 + m;
}

/** Sums scheduled hours across attending days (treating 00:00 pickup as 12:00 midnight). */
export function computeWeeklyScheduledHours(schedule: WeeklyScheduleMap): number {
  let totalMinutes = 0;
  for (const day of DAY_KEYS) {
    const slot = schedule[day];
    if (!slot?.attending) continue;
    const startMins = hhmmToMinutes(slot.earliest, false);
    const endMins = hhmmToMinutes(slot.latest, true);
    if (startMins !== null && endMins !== null && endMins > startMins) {
      totalMinutes += endMins - startMins;
    } else {
      totalMinutes += 8 * 60;
    }
  }
  if (totalMinutes <= 0) return 40;
  return Math.round(totalMinutes / 60);
}

/** Builds the canonical JSON packet stored in `enrollment_applications.packet_json`. */
export function buildEnrollmentPacket(
  d: PublicEnrollmentApplicationInput,
  resolvedSchedule: WeeklyScheduleMap,
  signedDate: string
): EnrollmentPacket {
  const cleanPickups = (d.additionalPickups ?? [])
    .map((p) => ({
      fullName: p.fullName?.trim() ?? '',
      relationship: p.relationship?.trim() ?? '',
      phone: p.phone?.trim() ?? '',
    }))
    .filter((p) => p.fullName.length > 0 && p.phone.length > 0);

  return {
    version: 1,
    preferredName: d.preferredName?.trim() ?? '',
    childStreetAddress: d.childStreetAddress?.trim() || d.address?.trim() || '',
    childCityStateZip: d.childCityStateZip?.trim() ?? '',
    schoolName: d.schoolName?.trim() ?? '',
    schoolGrade: d.schoolGrade?.trim() ?? '',

    primaryRelationship: d.primaryRelationship?.trim() || 'Parent / Guardian',
    primaryCellPhone: d.primaryCellPhone?.trim() ?? '',
    primaryAddressSameAsChild: d.primaryAddressSameAsChild,
    primaryStreetAddress: d.primaryStreetAddress?.trim() ?? '',
    primaryCityStateZip: d.primaryCityStateZip?.trim() ?? '',
    primaryWorkSchoolName: d.primaryWorkSchoolName?.trim() ?? '',
    primaryWorkSchoolPhone: d.primaryWorkSchoolPhone?.trim() ?? '',

    secondaryNotApplicable: d.secondaryNotApplicable,
    secondaryGuardianName: d.secondaryNotApplicable ? '' : d.secondaryGuardianName?.trim() ?? '',
    secondaryRelationship: d.secondaryNotApplicable ? '' : d.secondaryRelationship?.trim() ?? '',
    secondaryPhone: d.secondaryNotApplicable ? '' : d.secondaryPhone?.trim() ?? '',
    secondaryEmail: d.secondaryNotApplicable ? '' : d.secondaryEmail?.trim() ?? '',
    secondaryCellPhone: d.secondaryNotApplicable ? '' : d.secondaryCellPhone?.trim() ?? '',
    secondaryAddressSameAsChild: d.secondaryAddressSameAsChild,
    secondaryStreetAddress: d.secondaryNotApplicable ? '' : d.secondaryStreetAddress?.trim() ?? '',
    secondaryCityStateZip: d.secondaryNotApplicable ? '' : d.secondaryCityStateZip?.trim() ?? '',
    secondaryWorkSchoolName: d.secondaryNotApplicable ? '' : d.secondaryWorkSchoolName?.trim() ?? '',
    secondaryWorkSchoolPhone: d.secondaryNotApplicable ? '' : d.secondaryWorkSchoolPhone?.trim() ?? '',

    emergencyContactAltContact: d.emergencyContactAltContact?.trim() ?? '',
    emergencyContactCanRelease: d.emergencyContactCanRelease,
    secondEmergencyNotApplicable: d.secondEmergencyNotApplicable,
    secondEmergencyName: d.secondEmergencyNotApplicable ? '' : d.secondEmergencyName?.trim() ?? '',
    secondEmergencyRel: d.secondEmergencyNotApplicable ? '' : d.secondEmergencyRel?.trim() ?? '',
    secondEmergencyPhone: d.secondEmergencyNotApplicable ? '' : d.secondEmergencyPhone?.trim() ?? '',
    secondEmergencyAltContact: d.secondEmergencyNotApplicable ? '' : d.secondEmergencyAltContact?.trim() ?? '',
    secondEmergencyCanRelease: d.secondEmergencyCanRelease,

    additionalPickups: cleanPickups,
    custodyCourtOrdersStatus: d.custodyCourtOrdersStatus,

    hasChronicCondition: d.hasChronicCondition,
    allergiesAndSafetyNeeds: d.allergies?.trim() ?? '',
    medicationExpected: d.medicationExpected,

    childRoutinesAndComfort: d.childRoutinesAndComfort?.trim() ?? '',
    accommodationsNeeded: d.accommodationsNeeded?.trim() ?? '',
    receivesIndividualizedServices: d.receivesIndividualizedServices,
    individualizedServicesDetails: d.receivesIndividualizedServices ? d.individualizedServicesDetails?.trim() ?? '' : '',

    weeklySchedule: resolvedSchedule,

    anticipatedPaymentSource: d.paymentSource,
    pfccCaseNumber: d.pfccCaseNumber?.trim() ?? '',
    eveningCareNeeded: d.eveningCareNeeded,

    emergencyTransportAuthorized: d.emergencyTransportAuthorized,
    emergencyTransportAltAction: d.emergencyTransportAuthorized ? '' : d.emergencyTransportAltAction?.trim() ?? '',

    parentAcknowledged: d.parentAcknowledged,
    parentSignedName: d.parentSignedName?.trim() || d.primaryGuardianName.trim(),
    parentSignedDate: d.parentSignedDate || signedDate,
  };
}

/** Safely parses stored `packet_json` (returns null for missing or empty `{}` legacy stubs). */
export function parseEnrollmentPacket(raw: string | null | undefined): EnrollmentPacket | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<EnrollmentPacket>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !('version' in parsed)) {
      return null;
    }
    return parsed as EnrollmentPacket;
  } catch {
    return null;
  }
}

/** Safely parses stored Section 12 File Check JSON. */
export function parseFileCheckState(raw: string | null | undefined): FileCheckState {
  if (!raw) return { ...DEFAULT_FILE_CHECK_STATE };
  try {
    const validated = FileCheckStateSchema.safeParse(JSON.parse(raw));
    return validated.success ? validated.data : { ...DEFAULT_FILE_CHECK_STATE };
  } catch {
    return { ...DEFAULT_FILE_CHECK_STATE };
  }
}

/** Safely parses stored Section 13 Annual Review Log JSON. */
export function parseAnnualReviewLog(raw: string | null | undefined): AnnualReviewEntry[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const out: AnnualReviewEntry[] = [];
    for (const item of parsed) {
      const validated = AnnualReviewEntrySchema.safeParse(item);
      if (validated.success) out.push(validated.data);
    }
    return out;
  } catch {
    return [];
  }
}
