import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import type { AppDb } from '@/db';
import type { EnrollmentEnvelopeRow } from '@/db/enrollment-esign-schema';
import {
  attendanceAgreements,
  authorizedPickups,
  children,
  enrollmentEnvelopes,
  enrollmentSignatureEvents,
  enrollmentSignatures,
  families,
  organization,
  tenantSettings,
} from '@/db/schema';
import { sendTransactionalEmail } from './email';
import {
  DEFAULT_WEEKLY_SCHEDULE,
  todayIsoDate,
  type DayKey,
  type WeeklyScheduleMap,
} from './rules';
import {
  ADMIN_ATTESTATION_TEXT,
  buildEnrollmentSnapshot,
  computeSignatureSeal,
  escapeHtml,
  ESIGN_DISCLOSURE_VERSION,
  extractRequestAuditContext,
  PARENT_ATTESTATION_TEXT,
  sha256Hex,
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

  const weeklyScheduledHours = totalMinutes > 0 ? Math.round(totalMinutes / 60) : input.saturdayCare ? 48 : 45;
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

export async function completeParentEnrollmentSignature(params: {
  db: AppDb;
  env: Env;
  request: Request;
  envelope: EnrollmentEnvelopeRow;
  emergencyTransportAuthorized: boolean;
  emergencyTransportDeclinedAction?: string;
  parentSignature: ParentSignatureInput;
  kioskContext?: { deviceId: string; deviceName: string };
}): Promise<
  | {
      ok: true;
      childId: string;
      envelopeId: string;
      documentHashSha256: string;
      childName: string;
      signedAt: string;
    }
  | { ok: false; status: number; error: string }
> {
  const { db, env, request, envelope } = params;
  const now = new Date().toISOString();

  const [[child], [family], pickups, [agreement], [org], [settings]] = await Promise.all([
    db
      .select()
      .from(children)
      .where(and(eq(children.id, envelope.childId), eq(children.organizationId, envelope.organizationId)))
      .limit(1),
    db
      .select()
      .from(families)
      .where(and(eq(families.id, envelope.familyId), eq(families.organizationId, envelope.organizationId)))
      .limit(1),
    db
      .select()
      .from(authorizedPickups)
      .where(
        and(
          eq(authorizedPickups.childId, envelope.childId),
          eq(authorizedPickups.organizationId, envelope.organizationId)
        )
      ),
    db
      .select()
      .from(attendanceAgreements)
      .where(
        and(
          eq(attendanceAgreements.childId, envelope.childId),
          eq(attendanceAgreements.organizationId, envelope.organizationId),
          eq(attendanceAgreements.isActive, true)
        )
      )
      .limit(1),
    db.select().from(organization).where(eq(organization.id, envelope.organizationId)).limit(1),
    db
      .select()
      .from(tenantSettings)
      .where(eq(tenantSettings.organizationId, envelope.organizationId))
      .limit(1),
  ]);

  if (!child || !family || !org) {
    return { ok: false, status: 404, error: 'Enrollment record not found.' };
  }

  const declinedAction = params.emergencyTransportAuthorized
    ? null
    : params.emergencyTransportDeclinedAction?.trim() || null;

  await db
    .update(children)
    .set({
      emergencyTransportAuthorized: params.emergencyTransportAuthorized,
      emergencyTransportDeclinedAction: declinedAction,
    })
    .where(and(eq(children.id, child.id), eq(children.organizationId, org.id)));

  const schedule = agreement ? (JSON.parse(agreement.scheduleJson) as WeeklyScheduleMap) : ({} as WeeklyScheduleMap);
  const extendedDetails = child.enrollmentDetailsJson
    ? (JSON.parse(child.enrollmentDetailsJson) as Record<string, unknown>)
    : null;

  const lockedSnapshotJson = buildEnrollmentSnapshot({
    documentVersion: envelope.documentVersion,
    disclosureVersion: envelope.disclosureVersion,
    organization: {
      id: org.id,
      name: org.name,
      legalName: settings?.legalName,
      licenseNumber: settings?.licenseNumber,
      stateCode: settings?.stateCode,
      address: settings?.address,
      phone: settings?.phone,
    },
    child: {
      id: child.id,
      fullLegalName: child.fullLegalName,
      preferredName: child.preferredName,
      dob: child.dob,
      ageGroup: child.ageGroup,
      classroom: child.classroom,
      startDate: child.startDate,
      schoolName: child.schoolName,
      schoolGrade: child.schoolGrade,
      allergies: child.allergies,
      chronicConditions: child.chronicConditions,
      hasHealthPlan: child.hasHealthPlan,
      immunizationStatus: child.immunizationStatus,
      emergencyTransportAuthorized: params.emergencyTransportAuthorized,
      emergencyTransportDeclinedAction: declinedAction,
      eveningCareNeeded: child.eveningCareNeeded,
    },
    family: {
      id: family.id,
      primaryGuardianName: family.primaryGuardianName,
      primaryRelationship: family.primaryRelationship,
      primaryPhone: family.primaryPhone,
      cellPhone: family.cellPhone,
      primaryEmail: family.primaryEmail,
      secondaryGuardianName: family.secondaryGuardianName,
      secondaryPhone: family.secondaryPhone,
      address: family.address,
      paymentSource: family.paymentSource,
      pfccCaseNumber: family.pfccCaseNumber,
      pfccWeeklyCopayCents: family.pfccWeeklyCopayCents,
    },
    pickups,
    schedule,
    effectiveDate: agreement?.effectiveDate || child.startDate,
    weeklyScheduledHours: agreement?.weeklyScheduledHours ?? 45,
    extendedDetails,
  });

  const documentHashSha256 = await sha256Hex(lockedSnapshotJson);
  const { ipAddress, userAgent } = extractRequestAuditContext(request);
  const today = todayIsoDate(settings?.timezone || 'America/New_York');

  const parentSigValues = await createSignatureRecordValues({
    organizationId: org.id,
    envelopeId: envelope.id,
    childId: child.id,
    signerRole: 'parent',
    signerUserId: null,
    signerEmail: family.primaryEmail,
    signerPhone: family.primaryPhone,
    documentHashSha256,
    emergencyTransportAuthorized: params.emergencyTransportAuthorized,
    ipAddress,
    userAgent,
    signedAt: now,
    input: params.parentSignature,
  });

  await db.insert(enrollmentSignatures).values(parentSigValues);

  // Invalidate BOTH single-use tokens/codes once Parent signs so neither can be replayed
  await db
    .update(enrollmentEnvelopes)
    .set({
      status: 'awaiting_admin',
      documentSnapshotJson: lockedSnapshotJson,
      documentHashSha256,
      parentSignTokenHash: null,
      parentSignTokenExpiresAt: null,
      kioskSignCodeHash: null,
      kioskSignCodeExpiresAt: null,
      parentSignedAt: now,
      updatedAt: now,
    })
    .where(and(eq(enrollmentEnvelopes.id, envelope.id), eq(enrollmentEnvelopes.organizationId, org.id)));

  if (agreement) {
    await db
      .update(attendanceAgreements)
      .set({
        parentSignedName: params.parentSignature.signedName.trim(),
        parentSignedAt: today,
      })
      .where(and(eq(attendanceAgreements.id, agreement.id), eq(attendanceAgreements.organizationId, org.id)));
  }

  const channelMeta = params.kioskContext
    ? {
        signingChannel: 'kiosk',
        kioskDeviceId: params.kioskContext.deviceId,
        kioskDeviceName: params.kioskContext.deviceName,
      }
    : { signingChannel: 'remote_link' };

  await db.insert(enrollmentSignatureEvents).values([
    {
      id: crypto.randomUUID(),
      organizationId: org.id,
      envelopeId: envelope.id,
      childId: child.id,
      eventType: 'esign_consent_accepted',
      actorRole: 'parent',
      actorName: params.parentSignature.signedName.trim(),
      actorUserId: null,
      ipAddress,
      userAgent,
      documentHashSha256,
      metadataJson: JSON.stringify({
        disclosureVersion: ESIGN_DISCLOSURE_VERSION,
        ...channelMeta,
      }),
      createdAt: now,
    },
    {
      id: crypto.randomUUID(),
      organizationId: org.id,
      envelopeId: envelope.id,
      childId: child.id,
      eventType: 'parent_signed',
      actorRole: 'parent',
      actorName: params.parentSignature.signedName.trim(),
      actorUserId: null,
      ipAddress,
      userAgent,
      documentHashSha256,
      metadataJson: JSON.stringify({
        signatureId: parentSigValues.id,
        signatureMethod: parentSigValues.signatureMethod,
        ...channelMeta,
      }),
      createdAt: now,
    },
  ]);

  const centerName = settings?.legalName || org.name;
  if (family.primaryEmail) {
    await sendTransactionalEmail(env, {
      to: family.primaryEmail,
      replyTo: settings?.email || undefined,
      fromName: centerName,
      subject: `Enrollment Signature Confirmed — ${centerName}`,
      text: `Hi ${family.primaryGuardianName}, your electronic signature for ${child.fullLegalName} has been recorded. Document SHA-256: ${documentHashSha256}. Our administrator will counter-sign to complete activation.`,
      html: `<div style="font-family:system-ui,sans-serif;max-width:560px;margin:auto;color:#14262B"><h2 style="color:#0F4C5C">Enrollment E-Signature Recorded</h2><p>Hi <strong>${escapeHtml(family.primaryGuardianName)}</strong>,</p><p>Your legal e-signature for <strong>${escapeHtml(child.fullLegalName)}</strong> at <strong>${escapeHtml(centerName)}</strong> was recorded on ${escapeHtml(now)}${params.kioskContext ? ` via Front Desk Kiosk (${escapeHtml(params.kioskContext.deviceName)})` : ''}.</p><p style="font-size:12px;color:#4B6066">Document SHA-256: <code>${escapeHtml(documentHashSha256)}</code></p><p>Your enrollment is now queued for administrator counter-signature and activation.</p></div>`,
    });
  }
  if (settings?.email) {
    await sendTransactionalEmail(env, {
      to: settings.email,
      fromName: centerName,
      subject: `Parent E-Signed Enrollment Ready for Activation: ${child.fullLegalName}`,
      text: `${params.parentSignature.signedName} signed the enrollment packet for ${child.fullLegalName}. Open Enrollment to counter-sign and activate.`,
      html: `<p><strong>${escapeHtml(params.parentSignature.signedName)}</strong> has e-signed the enrollment packet for <strong>${escapeHtml(child.fullLegalName)}</strong>${params.kioskContext ? ` on Front Desk Kiosk (${escapeHtml(params.kioskContext.deviceName)})` : ''}. Open your Enrollment dashboard to counter-sign and activate care.</p>`,
    });
  }

  return {
    ok: true,
    childId: child.id,
    envelopeId: envelope.id,
    documentHashSha256,
    childName: child.fullLegalName,
    signedAt: now,
  };
}
