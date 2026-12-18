import { z } from 'zod';
import {
  DEFAULT_WEEKLY_SCHEDULE,
  type DayKey,
  type WeeklyScheduleMap,
} from './rules';
import {
  ADMIN_ATTESTATION_TEXT,
  computeSignatureSeal,
  ESIGN_DISCLOSURE_VERSION,
  PARENT_ATTESTATION_TEXT,
  type AdminSignatureInput,
  type ParentSignatureInput,
} from './enrollment-esign';

export const AdditionalPickupInputSchema = z.object({
  fullName: z.string().trim().min(2),
  relationship: z.string().trim().min(2).default('Authorized Pickup'),
  phone: z.string().trim().min(7),
});

export const DayScheduleInputSchema = z.object({
  attending: z.boolean(),
  earliest: z.string().default(''),
  latest: z.string().default(''),
});

export const WeeklyScheduleInputSchema = z
  .object({
    mon: DayScheduleInputSchema.optional(),
    tue: DayScheduleInputSchema.optional(),
    wed: DayScheduleInputSchema.optional(),
    thu: DayScheduleInputSchema.optional(),
    fri: DayScheduleInputSchema.optional(),
    sat: DayScheduleInputSchema.optional(),
  })
  .optional();

export const ExtendedEnrollmentFieldsSchema = {
  preferredName: z.string().optional(),
  schoolName: z.string().optional(),
  schoolGrade: z.string().optional(),
  primaryRelationship: z.string().default('Parent / Guardian'),
  cellPhone: z.string().optional(),
  secondaryGuardianName: z.string().optional(),
  secondaryRelationship: z.string().optional(),
  secondaryPhone: z.string().optional(),
  custodyOrderStatus: z.enum(['none_known', 'copies_attached', 'will_provide_before_care']).optional(),
  chronicConditions: z.string().optional(),
  hasHealthPlan: z.boolean().default(false),
  medicationExpected: z.enum(['yes', 'no', 'unsure']).optional(),
  childRoutines: z.string().optional(),
  accommodations: z.string().optional(),
  serviceProviderDetails: z.string().optional(),
  additionalPickups: z.array(AdditionalPickupInputSchema).max(6).optional(),
  weeklySchedule: WeeklyScheduleInputSchema,
  emergencyTransportAuthorized: z.boolean().default(true),
  emergencyTransportDeclinedAction: z.string().max(1000).optional(),
  extractionMethod: z.string().max(64).optional(),
};

export function buildWeeklyScheduleAndHours(input: {
  earliestDropOff: string;
  latestPickUp: string;
  saturdayCare: boolean;
  weeklySchedule?: Partial<WeeklyScheduleMap>;
}): { schedule: WeeklyScheduleMap; weeklyScheduledHours: number } {
  const schedule: WeeklyScheduleMap = structuredClone(DEFAULT_WEEKLY_SCHEDULE);
  const days: DayKey[] = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

  for (const day of days) {
    const custom = input.weeklySchedule?.[day];
    if (custom) {
      schedule[day] = {
        attending: Boolean(custom.attending),
        earliest: custom.attending ? custom.earliest || input.earliestDropOff : '',
        latest: custom.attending ? custom.latest || input.latestPickUp : '',
      };
    } else if (day === 'sat') {
      schedule.sat = input.saturdayCare
        ? { attending: true, earliest: input.earliestDropOff, latest: input.latestPickUp }
        : { attending: false, earliest: '', latest: '' };
    } else {
      schedule[day] = { attending: true, earliest: input.earliestDropOff, latest: input.latestPickUp };
    }
  }

  let totalMinutes = 0;
  for (const day of days) {
    const slot = schedule[day];
    if (!slot.attending || !/^\d{2}:\d{2}$/.test(slot.earliest) || !/^\d{2}:\d{2}$/.test(slot.latest)) {
      continue;
    }
    const [eh, em] = slot.earliest.split(':').map(Number);
    const [lh, lm] = slot.latest.split(':').map(Number);
    const diff = lh * 60 + lm - (eh * 60 + em);
    if (diff > 0) totalMinutes += diff;
  }

  const weeklyScheduledHours = totalMinutes > 0 ? Math.round(totalMinutes / 60) : input.saturdayCare ? 48 : 40;
  return { schedule, weeklyScheduledHours };
}

export function computeEnrollmentDates(startDate: string, immunizationStatus: string): {
  immunizationDueDate: string | null;
  annualReviewDate: string;
} {
  const startDt = new Date(`${startDate}T00:00:00`);
  startDt.setDate(startDt.getDate() + 30);
  const immunizationDueDate = immunizationStatus === 'pending_30d' ? startDt.toISOString().slice(0, 10) : null;

  const annualDt = new Date(`${startDate}T00:00:00`);
  annualDt.setFullYear(annualDt.getFullYear() + 1);
  const annualReviewDate = annualDt.toISOString().slice(0, 10);

  return { immunizationDueDate, annualReviewDate };
}

export function buildExtendedDetailsPayload(d: {
  custodyOrderStatus?: string;
  medicationExpected?: string;
  childRoutines?: string;
  accommodations?: string;
  serviceProviderDetails?: string;
  secondaryRelationship?: string;
}): Record<string, unknown> | null {
  const details: Record<string, unknown> = {};
  if (d.custodyOrderStatus) details.custodyOrderStatus = d.custodyOrderStatus;
  if (d.medicationExpected) details.medicationExpected = d.medicationExpected;
  if (d.childRoutines?.trim()) details.childRoutines = d.childRoutines.trim();
  if (d.accommodations?.trim()) details.accommodations = d.accommodations.trim();
  if (d.serviceProviderDetails?.trim()) details.serviceProviderDetails = d.serviceProviderDetails.trim();
  if (d.secondaryRelationship?.trim()) details.secondaryRelationship = d.secondaryRelationship.trim();
  return Object.keys(details).length > 0 ? details : null;
}

export async function createSignatureRecordValues(params: {
  organizationId: string;
  envelopeId: string;
  childId: string;
  signerRole: 'parent' | 'administrator';
  signerUserId: string | null;
  signerEmail?: string | null;
  signerPhone?: string | null;
  documentHashSha256: string;
  emergencyTransportAuthorized: boolean;
  ipAddress: string;
  userAgent: string;
  signedAt: string;
  input: ParentSignatureInput | AdminSignatureInput;
}) {
  const isParent = params.signerRole === 'parent';
  const relationshipOrTitle = isParent
    ? (params.input as ParentSignatureInput).signerRelationship
    : (params.input as AdminSignatureInput).signerTitle;
  const attestationText = isParent ? PARENT_ATTESTATION_TEXT : ADMIN_ATTESTATION_TEXT;

  const signatureSealSha256 = await computeSignatureSeal({
    envelopeId: params.envelopeId,
    signerRole: params.signerRole,
    signedName: params.input.signedName,
    signerRelationshipOrTitle: relationshipOrTitle,
    documentHashSha256: params.documentHashSha256,
    esignConsentVersion: ESIGN_DISCLOSURE_VERSION,
    esignConsentAcceptedAt: params.signedAt,
    signedAt: params.signedAt,
    ipAddress: params.ipAddress,
  });

  return {
    id: crypto.randomUUID(),
    organizationId: params.organizationId,
    envelopeId: params.envelopeId,
    childId: params.childId,
    signerRole: params.signerRole,
    signerUserId: params.signerUserId,
    signedName: params.input.signedName.trim(),
    signerRelationshipOrTitle: relationshipOrTitle.trim(),
    signerEmail: params.signerEmail || null,
    signerPhone: params.signerPhone || null,
    signatureMethod: params.input.signatureMethod,
    signatureData: JSON.stringify(params.input.signatureData),
    esignConsentAccepted: true,
    esignConsentVersion: ESIGN_DISCLOSURE_VERSION,
    esignConsentAcceptedAt: params.signedAt,
    attestationText,
    emergencyTransportChoice: isParent
      ? ((params.emergencyTransportAuthorized ? 'authorized' : 'declined') as 'authorized' | 'declined')
      : null,
    documentHashSha256: params.documentHashSha256,
    signatureSealSha256,
    ipAddress: params.ipAddress,
    userAgent: params.userAgent,
    signedAt: params.signedAt,
    createdAt: params.signedAt,
  };
}
