import type { APIRoute } from 'astro';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { getDb } from '@/db';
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
import { normalizeUsPhone } from '@/lib/auth';
import { sendTransactionalEmail } from '@/lib/email';
import {
  buildEnrollmentSnapshot,
  ENROLLMENT_DOCUMENT_VERSION,
  escapeHtml,
  ESIGN_DISCLOSURE_VERSION,
  extractRequestAuditContext,
  ParentSignatureInputSchema,
  sha256Hex,
} from '@/lib/enrollment-esign';
import {
  buildExtendedDetailsPayload,
  buildWeeklyScheduleAndHours,
  computeEnrollmentDates,
  createSignatureRecordValues,
  ExtendedEnrollmentFieldsSchema,
} from '@/lib/enrollment-workflow';
import { todayIsoDate } from '@/lib/rules';

const PublicEnrollSchema = z
  .object({
    orgSlug: z.string().min(2),
    primaryGuardianName: z.string().min(2),
    primaryPhone: z.string().min(7),
    primaryEmail: z.string().email().optional().or(z.literal('')),
    address: z.string().optional(),
    paymentSource: z.enum(['private_pay', 'pfcc']),
    pfccCaseNumber: z.string().optional(),
    fullLegalName: z.string().min(2),
    dob: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    ageGroup: z.enum(['infant', 'toddler', 'preschool', 'school_age']),
    classroom: z.string().min(1),
    startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    allergies: z.string().optional(),
    emergencyContactName: z.string().min(2),
    emergencyContactRel: z.string().min(2),
    emergencyContactPhone: z.string().min(7),
    earliestDropOff: z.string().default('07:30'),
    latestPickUp: z.string().default('17:30'),
    saturdayCare: z.boolean().default(false),
    eveningCareNeeded: z.boolean().default(false),
    ...ExtendedEnrollmentFieldsSchema,
    parentSignature: ParentSignatureInputSchema,
  })
  .superRefine((val, ctx) => {
    if (
      val.emergencyTransportAuthorized === false &&
      (!val.emergencyTransportDeclinedAction || val.emergencyTransportDeclinedAction.trim().length < 3)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['emergencyTransportDeclinedAction'],
        message: 'Please specify the alternative emergency action when declining emergency transportation.',
      });
    }
  });

export const POST: APIRoute = async ({ request, locals }) => {
  try {
    const parsed = PublicEnrollSchema.safeParse(await request.json());
    if (!parsed.success) {
      return Response.json(
        {
          error: parsed.error.issues[0]?.message || 'Please complete all required application and e-signature fields.',
          details: parsed.error.flatten(),
        },
        { status: 400 }
      );
    }

    const d = parsed.data;
    const db = getDb(locals.runtime.env.DB);
    const [org] = await db.select().from(organization).where(eq(organization.slug, d.orgSlug)).limit(1);
    if (!org) return Response.json({ error: 'Daycare center not found.' }, { status: 404 });

    const [settings] = await db
      .select()
      .from(tenantSettings)
      .where(eq(tenantSettings.organizationId, org.id))
      .limit(1);

    const now = new Date().toISOString();
    const today = todayIsoDate(settings?.timezone || 'America/New_York');
    const familyId = crypto.randomUUID();
    const childId = crypto.randomUUID();
    const envelopeId = crypto.randomUUID();
    const { ipAddress, userAgent } = extractRequestAuditContext(request);

    // Generate random 4-digit temporary PIN (admin can customize on approval)
    const pinBytes = new Uint16Array(1);
    crypto.getRandomValues(pinBytes);
    const randomPin = String(1000 + (pinBytes[0] % 9000));

    const { immunizationDueDate, annualReviewDate } = computeEnrollmentDates(d.startDate, 'pending_30d');
    const extendedDetails = buildExtendedDetailsPayload(d);
    const { schedule, weeklyScheduledHours } = buildWeeklyScheduleAndHours({
      earliestDropOff: d.earliestDropOff,
      latestPickUp: d.latestPickUp,
      saturdayCare: d.saturdayCare,
      weeklySchedule: d.weeklySchedule,
    });

    await db.insert(families).values({
      id: familyId,
      organizationId: org.id,
      linkedUserId: null,
      primaryGuardianName: d.primaryGuardianName,
      primaryRelationship: d.primaryRelationship || 'Parent / Guardian',
      primaryPhone: d.primaryPhone,
      cellPhone: d.cellPhone || null,
      primaryEmail: d.primaryEmail || null,
      normalizedPhone: normalizeUsPhone(d.primaryPhone),
      normalizedEmail: d.primaryEmail ? d.primaryEmail.trim().toLowerCase() : null,
      secondaryGuardianName: d.secondaryGuardianName || null,
      secondaryPhone: d.secondaryPhone || null,
      address: d.address || null,
      paymentSource: d.paymentSource,
      billingFrequency: 'weekly',
      pfccCaseNumber: d.paymentSource === 'pfcc' ? d.pfccCaseNumber || null : null,
      pfccWeeklyCopayCents: 0,
      kioskPin: randomPin,
      status: 'pending',
      createdAt: now,
    });

    await db.insert(children).values({
      id: childId,
      organizationId: org.id,
      familyId,
      fullLegalName: d.fullLegalName,
      preferredName: d.preferredName || null,
      dob: d.dob,
      ageGroup: d.ageGroup,
      classroom: d.classroom,
      startDate: d.startDate,
      allergies: d.allergies || 'None known',
      chronicConditions: d.chronicConditions || null,
      hasHealthPlan: Boolean(d.hasHealthPlan),
      immunizationStatus: 'pending_30d',
      immunizationDueDate,
      emergencyTransportAuthorized: d.emergencyTransportAuthorized,
      emergencyTransportDeclinedAction:
        d.emergencyTransportAuthorized ? null : d.emergencyTransportDeclinedAction?.trim() || null,
      eveningCareNeeded: d.eveningCareNeeded,
      schoolName: d.schoolName || null,
      schoolGrade: d.schoolGrade || null,
      enrollmentDetailsJson: extendedDetails ? JSON.stringify(extendedDetails) : null,
      annualReviewDate,
      late60MinStrikes: 0,
      status: 'pending_review',
      createdAt: now,
    });

    const pickupRows = [
      {
        id: crypto.randomUUID(),
        organizationId: org.id,
        childId,
        fullName: d.primaryGuardianName,
        relationship: d.primaryRelationship || 'Parent / Guardian',
        phone: d.primaryPhone,
        isEmergencyContact: false,
        isRestricted: false,
        notes: 'Submitted via online enrollment',
      },
      {
        id: crypto.randomUUID(),
        organizationId: org.id,
        childId,
        fullName: d.emergencyContactName,
        relationship: d.emergencyContactRel,
        phone: d.emergencyContactPhone,
        isEmergencyContact: true,
        isRestricted: false,
        notes: 'Nonparent emergency contact',
      },
      ...(d.additionalPickups ?? []).map((p) => ({
        id: crypto.randomUUID(),
        organizationId: org.id,
        childId,
        fullName: p.fullName,
        relationship: p.relationship,
        phone: p.phone,
        isEmergencyContact: false,
        isRestricted: false,
        notes: 'Authorized pickup from enrollment application',
      })),
    ];

    await db.insert(authorizedPickups).values(pickupRows);

    await db.insert(attendanceAgreements).values({
      id: crypto.randomUUID(),
      organizationId: org.id,
      childId,
      agreementType: 'initial',
      effectiveDate: d.startDate,
      weeklyScheduledHours,
      scheduleJson: JSON.stringify(schedule),
      parentSignedName: d.parentSignature.signedName.trim(),
      parentSignedAt: today,
      adminSignedName: null,
      adminSignedAt: null,
      isActive: true,
      createdAt: now,
    });

    const documentSnapshotJson = buildEnrollmentSnapshot({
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
        id: childId,
        fullLegalName: d.fullLegalName,
        preferredName: d.preferredName,
        dob: d.dob,
        ageGroup: d.ageGroup,
        classroom: d.classroom,
        startDate: d.startDate,
        schoolName: d.schoolName,
        schoolGrade: d.schoolGrade,
        allergies: d.allergies || 'None known',
        chronicConditions: d.chronicConditions,
        hasHealthPlan: Boolean(d.hasHealthPlan),
        immunizationStatus: 'pending_30d',
        emergencyTransportAuthorized: d.emergencyTransportAuthorized,
        emergencyTransportDeclinedAction:
          d.emergencyTransportAuthorized ? null : d.emergencyTransportDeclinedAction?.trim() || null,
        eveningCareNeeded: d.eveningCareNeeded,
      },
      family: {
        id: familyId,
        primaryGuardianName: d.primaryGuardianName,
        primaryRelationship: d.primaryRelationship || 'Parent / Guardian',
        primaryPhone: d.primaryPhone,
        cellPhone: d.cellPhone,
        primaryEmail: d.primaryEmail || null,
        secondaryGuardianName: d.secondaryGuardianName,
        secondaryPhone: d.secondaryPhone,
        address: d.address,
        paymentSource: d.paymentSource,
        pfccCaseNumber: d.paymentSource === 'pfcc' ? d.pfccCaseNumber || null : null,
        pfccWeeklyCopayCents: 0,
      },
      pickups: pickupRows,
      schedule,
      effectiveDate: d.startDate,
      weeklyScheduledHours,
      extendedDetails,
    });
    const documentHashSha256 = await sha256Hex(documentSnapshotJson);

    await db.insert(enrollmentEnvelopes).values({
      id: envelopeId,
      organizationId: org.id,
      childId,
      familyId,
      status: 'awaiting_admin',
      documentVersion: ENROLLMENT_DOCUMENT_VERSION,
      disclosureVersion: ESIGN_DISCLOSURE_VERSION,
      documentSnapshotJson,
      documentHashSha256,
      parentSignTokenHash: null,
      parentSignTokenExpiresAt: null,
      sourceDocumentId: null,
      extractionMethod: d.extractionMethod || null,
      fileChecklistJson: null,
      parentSignedAt: now,
      adminSignedAt: null,
      completedAt: null,
      createdAt: now,
      updatedAt: now,
    });

    const parentSigValues = await createSignatureRecordValues({
      organizationId: org.id,
      envelopeId,
      childId,
      signerRole: 'parent',
      signerUserId: null,
      signerEmail: d.primaryEmail || null,
      signerPhone: d.primaryPhone,
      documentHashSha256,
      emergencyTransportAuthorized: d.emergencyTransportAuthorized,
      ipAddress,
      userAgent,
      signedAt: now,
      input: d.parentSignature,
    });
    await db.insert(enrollmentSignatures).values(parentSigValues);

    const events = [
      {
        id: crypto.randomUUID(),
        organizationId: org.id,
        envelopeId,
        childId,
        eventType: 'envelope_created' as const,
        actorRole: 'system' as const,
        actorName: 'Online Intake Portal',
        actorUserId: null,
        ipAddress,
        userAgent,
        documentHashSha256,
        metadataJson: null,
        createdAt: now,
      },
      ...(d.extractionMethod
        ? [
            {
              id: crypto.randomUUID(),
              organizationId: org.id,
              envelopeId,
              childId,
              eventType: 'document_extracted' as const,
              actorRole: 'parent' as const,
              actorName: d.primaryGuardianName,
              actorUserId: null,
              ipAddress,
              userAgent,
              documentHashSha256,
              metadataJson: JSON.stringify({ extractionMethod: d.extractionMethod }),
              createdAt: now,
            },
          ]
        : []),
      {
        id: crypto.randomUUID(),
        organizationId: org.id,
        envelopeId,
        childId,
        eventType: 'esign_consent_accepted' as const,
        actorRole: 'parent' as const,
        actorName: d.parentSignature.signedName,
        actorUserId: null,
        ipAddress,
        userAgent,
        documentHashSha256,
        metadataJson: JSON.stringify({ disclosureVersion: ESIGN_DISCLOSURE_VERSION }),
        createdAt: now,
      },
      {
        id: crypto.randomUUID(),
        organizationId: org.id,
        envelopeId,
        childId,
        eventType: 'parent_signed' as const,
        actorRole: 'parent' as const,
        actorName: d.parentSignature.signedName,
        actorUserId: null,
        ipAddress,
        userAgent,
        documentHashSha256,
        metadataJson: JSON.stringify({
          signatureId: parentSigValues.id,
          signatureMethod: parentSigValues.signatureMethod,
        }),
        createdAt: now,
      },
    ];
    await db.insert(enrollmentSignatureEvents).values(events);

    const centerName = settings?.legalName || org.name;
    if (d.primaryEmail) {
      await sendTransactionalEmail(locals.runtime.env, {
        to: d.primaryEmail,
        replyTo: settings?.email || undefined,
        fromName: centerName,
        subject: `Signed Enrollment Application Received — ${centerName}`,
        text: `Hi ${d.primaryGuardianName}, we received your e-signed enrollment application for ${d.fullLegalName} (requested start ${d.startDate}). Verification SHA-256: ${documentHashSha256}. Our administrator will counter-sign and reach out shortly.`,
        html: `<div style="font-family:system-ui,sans-serif;max-width:560px;margin:auto;color:#14262B"><h2 style="color:#0F4C5C">Signed Enrollment Application Received</h2><p>Hi <strong>${escapeHtml(d.primaryGuardianName)}</strong>,</p><p>Thank you for applying to <strong>${escapeHtml(centerName)}</strong> for <strong>${escapeHtml(d.fullLegalName)}</strong> (requested start date: ${escapeHtml(d.startDate)}).</p><p style="font-size:12px;color:#4B6066">Your ESIGN / UETA electronic signature was recorded on ${escapeHtml(now)}.<br/>Document Verification SHA-256: <code>${escapeHtml(documentHashSha256)}</code></p><p>Our administrator will review, counter-sign, and activate enrollment shortly.</p></div>`,
      });
    }
    if (settings?.email) {
      await sendTransactionalEmail(locals.runtime.env, {
        to: settings.email,
        fromName: centerName,
        subject: `New E-Signed Enrollment Ready for Counter-Signature: ${d.fullLegalName}`,
        text: `A new e-signed enrollment application was submitted by ${d.primaryGuardianName} (${d.primaryPhone}) for ${d.fullLegalName} (${d.classroom}). Review and counter-sign it in your Enrollment dashboard to activate.`,
        html: `<p>New e-signed enrollment submitted by <strong>${escapeHtml(d.primaryGuardianName)}</strong> (${escapeHtml(d.primaryPhone)}) for <strong>${escapeHtml(d.fullLegalName)}</strong> (${escapeHtml(d.classroom)}). Review and counter-sign on your Enrollment page to activate care.</p>`,
      });
    }

    return Response.json({
      ok: true,
      applicationId: childId,
      envelopeId,
      documentHashSha256,
    });
  } catch (err) {
    console.error('Public enrollment error:', err);
    return Response.json({ error: 'Unable to submit application.' }, { status: 500 });
  }
};
