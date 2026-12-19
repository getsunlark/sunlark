import type { APIRoute } from 'astro';
import { and, desc, eq } from 'drizzle-orm';
import { z } from 'zod';
import { getDb } from '@/db';
import {
  enrollmentApplications,
  parseAnnualReviewLog,
  withEnrollmentApplicationsTable,
} from '@/db/enrollment-application-schema';
import {
  attendanceAgreements,
  authorizedPickups,
  children,
  enrollmentEnvelopes,
  enrollmentSignatureEvents,
  enrollmentSignatures,
  families,
} from '@/db/schema';
import { normalizeUsPhone } from '@/lib/auth';
import { getWorkerEnv } from '@/lib/cf-env';
import { resolveTenantCompliance } from '@/lib/compliance';
import { sendTransactionalEmail } from '@/lib/email';
import {
  AdminFileChecklistSchema,
  AdminSignatureInputSchema,
  buildEnrollmentSnapshot,
  ENROLLMENT_DOCUMENT_VERSION,
  escapeHtml,
  ESIGN_DISCLOSURE_VERSION,
  extractRequestAuditContext,
  generateSigningToken,
  ParentSignatureInputSchema,
  sha256Hex,
} from '@/lib/enrollment-esign';
import {
  EnrollmentPatchSchema,
  OptionalCustomHourlyDollarsSchema,
  OptionalCustomWeeklyDollarsSchema,
  OptionalWeeklyIncludedHoursSchema,
} from '@/lib/enrollment-review';
import {
  buildExtendedDetailsPayload,
  buildWeeklyScheduleAndHours,
  createSignatureRecordValues,
  ExtendedEnrollmentFieldsSchema,
} from '@/lib/enrollment-workflow';
import { generateKioskSigningCode, normalizeKioskSigningCode } from '@/lib/kiosk-auth';
import { DEFAULT_WEEKLY_SCHEDULE, todayIsoDate, type WeeklyScheduleMap } from '@/lib/rules';

const ALLOWED_DIRECTOR_ROLES = new Set(['owner', 'admin']);

function requireDirector(locals: App.Locals): Response | null {
  if (!locals.organization || !locals.user) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }
  if (!locals.memberRole || !ALLOWED_DIRECTOR_ROLES.has(locals.memberRole)) {
    return Response.json({ error: 'Forbidden: Director / Administrator access required.' }, { status: 403 });
  }
  return null;
}

function addDaysIso(isoDate: string, days: number): string {
  const dt = new Date(`${isoDate}T12:00:00Z`);
  dt.setUTCDate(dt.getUTCDate() + days);
  return dt.toISOString().slice(0, 10);
}

function addYearsIso(isoDate: string, years: number): string {
  const dt = new Date(`${isoDate}T12:00:00Z`);
  dt.setUTCFullYear(dt.getUTCFullYear() + years);
  return dt.toISOString().slice(0, 10);
}

const EnrollmentSchema = z
  .object({
    primaryGuardianName: z.string().min(2),
    primaryPhone: z.string().min(7),
    primaryEmail: z.string().email().optional().or(z.literal('')),
    address: z.string().optional(),
    paymentSource: z.enum(['private_pay', 'pfcc']),
    billingFrequency: z.enum(['weekly', 'hourly']).default('weekly'),
    billingPlan: z.enum(['weekly', 'hourly']).optional(),
    weeklyIncludedHours: OptionalWeeklyIncludedHoursSchema,
    customWeeklyDollars: OptionalCustomWeeklyDollarsSchema,
    customHourlyDollars: OptionalCustomHourlyDollarsSchema,
    pfccCaseNumber: z.string().optional(),
    pfccWeeklyCopayDollars: z.coerce.number().min(0).default(0),
    kioskPin: z.string().regex(/^\d{4,6}$/, 'PIN must be 4-6 digits'),
    fullLegalName: z.string().min(2),
    dob: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    ageGroup: z.enum(['infant', 'toddler', 'preschool', 'school_age']),
    classroom: z.string().min(1),
    startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    kinderConnectId: z.string().optional(),
    allergies: z.string().optional(),
    immunizationStatus: z.enum(['complete', 'pending_30d', 'exempt']).default('pending_30d'),
    eveningCareNeeded: z.boolean().default(false),
    emergencyContactName: z.string().min(2),
    emergencyContactRel: z.string().min(2),
    emergencyContactPhone: z.string().min(7),
    earliestDropOff: z.string().default('07:30'),
    latestPickUp: z.string().default('17:30'),
    saturdayCare: z.boolean().default(false),
    ...ExtendedEnrollmentFieldsSchema,
    activationMode: z.enum(['dual_sign_activate', 'request_parent_signature']).default('dual_sign_activate'),
    parentSignature: ParentSignatureInputSchema.optional(),
    adminSignature: AdminSignatureInputSchema.optional(),
    fileChecklist: AdminFileChecklistSchema.optional(),
  })
  .superRefine((val, ctx) => {
    if (
      val.emergencyTransportAuthorized === false &&
      (!val.emergencyTransportDeclinedAction || val.emergencyTransportDeclinedAction.trim().length < 3)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['emergencyTransportDeclinedAction'],
        message: 'Alternative emergency action is required when emergency transportation is declined.',
      });
    }
    if (val.activationMode === 'dual_sign_activate') {
      if (!val.parentSignature) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['parentSignature'],
          message: 'Parent/Guardian legal e-signature is required for immediate activation.',
        });
      }
      if (!val.adminSignature) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['adminSignature'],
          message: 'Administrator counter-signature is required for immediate activation.',
        });
      }
    }
  });

export const POST: APIRoute = async ({ request, locals, url }) => {
  const denied = requireDirector(locals);
  if (denied) return denied;
  const org = locals.organization!;
  const orgId = org.id;
  const user = locals.user!;
  const settings = locals.tenantSettings;
  const compliance = resolveTenantCompliance(settings);
  const today = todayIsoDate(compliance.timezone);
  const graceDays = compliance.pack.childHealth.immunizationGraceDays;

  try {
    const body = await request.json();
    const parsed = EnrollmentSchema.safeParse(body);
    if (!parsed.success) {
      return Response.json(
        {
          error: parsed.error.issues[0]?.message || 'Please check required enrollment and e-signature fields.',
          details: parsed.error.flatten(),
        },
        { status: 400 }
      );
    }

    const d = parsed.data;
    const env = getWorkerEnv(locals);
    const db = getDb(env.DB);
    const now = new Date().toISOString();
    const { ipAddress, userAgent } = extractRequestAuditContext(request);

    const familyId = crypto.randomUUID();
    const childId = crypto.randomUUID();
    const envelopeId = crypto.randomUUID();

    const immunizationDueDate = d.immunizationStatus === 'pending_30d' ? addDaysIso(d.startDate, graceDays) : null;
    const annualReviewDate = addYearsIso(d.startDate, 1);
    const extendedDetails = buildExtendedDetailsPayload(d);
    const { schedule, weeklyScheduledHours } = buildWeeklyScheduleAndHours({
      earliestDropOff: d.earliestDropOff,
      latestPickUp: d.latestPickUp,
      saturdayCare: d.saturdayCare,
      weeklySchedule: d.weeklySchedule,
    });

    const isDualActivate = d.activationMode === 'dual_sign_activate';
    const copayCents = d.paymentSource === 'pfcc' ? Math.round(d.pfccWeeklyCopayDollars * 100) : 0;
    const resolvedBillingPlan = d.billingPlan ?? d.billingFrequency;
    const customWeeklyCents =
      typeof d.customWeeklyDollars === 'number' ? Math.round(d.customWeeklyDollars * 100) : null;
    const customHourlyCents =
      typeof d.customHourlyDollars === 'number' ? Math.round(d.customHourlyDollars * 100) : null;
    const childWeeklyIncludedHours =
      typeof d.weeklyIncludedHours === 'number' ? Math.round(d.weeklyIncludedHours) : null;

    await db.insert(families).values({
      id: familyId,
      organizationId: orgId,
      linkedUserId: null,
      primaryGuardianName: d.primaryGuardianName,
      primaryRelationship: d.primaryRelationship || 'Mother',
      primaryPhone: d.primaryPhone,
      cellPhone: d.cellPhone || null,
      primaryEmail: d.primaryEmail || null,
      normalizedPhone: normalizeUsPhone(d.primaryPhone),
      normalizedEmail: d.primaryEmail ? d.primaryEmail.trim().toLowerCase() : null,
      secondaryGuardianName: d.secondaryGuardianName || null,
      secondaryPhone: d.secondaryPhone || null,
      address: d.address || null,
      paymentSource: d.paymentSource,
      billingFrequency: resolvedBillingPlan,
      pfccCaseNumber: d.paymentSource === 'pfcc' ? d.pfccCaseNumber || null : null,
      pfccWeeklyCopayCents: copayCents,
      kioskPin: d.kioskPin,
      status: isDualActivate ? 'active' : 'pending',
      createdAt: now,
    });

    await db.insert(children).values({
      id: childId,
      organizationId: orgId,
      familyId,
      fullLegalName: d.fullLegalName,
      preferredName: d.preferredName || null,
      dob: d.dob,
      ageGroup: d.ageGroup,
      billingPlan: resolvedBillingPlan,
      customWeeklyCents,
      customHourlyCents,
      weeklyIncludedHours: childWeeklyIncludedHours,
      classroom: d.classroom,
      startDate: d.startDate,
      kinderConnectId: d.kinderConnectId || null,
      allergies: d.allergies || 'None known',
      chronicConditions: d.chronicConditions || null,
      hasHealthPlan: d.hasHealthPlan,
      immunizationStatus: d.immunizationStatus,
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
      status: isDualActivate ? 'active' : 'pending_review',
      createdAt: now,
    });

    const pickupRows = [
      {
        id: crypto.randomUUID(),
        organizationId: orgId,
        childId,
        fullName: d.primaryGuardianName,
        relationship: d.primaryRelationship || 'Mother',
        phone: d.primaryPhone,
        isEmergencyContact: false,
        isRestricted: false,
        notes: 'Primary guardian',
      },
      {
        id: crypto.randomUUID(),
        organizationId: orgId,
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
        organizationId: orgId,
        childId,
        fullName: p.fullName,
        relationship: p.relationship,
        phone: p.phone,
        isEmergencyContact: false,
        isRestricted: false,
        notes: 'Authorized pickup from enrollment form',
      })),
    ];

    await db.insert(authorizedPickups).values(pickupRows);

    await db.insert(attendanceAgreements).values({
      id: crypto.randomUUID(),
      organizationId: orgId,
      childId,
      agreementType: 'initial',
      effectiveDate: d.startDate,
      endDate: null,
      weeklyScheduledHours,
      scheduleJson: JSON.stringify(schedule),
      parentSignedName: isDualActivate ? d.parentSignature!.signedName.trim() : null,
      parentSignedAt: isDualActivate ? today : null,
      adminSignedName: isDualActivate ? d.adminSignature!.signedName.trim() : null,
      adminSignedAt: isDualActivate ? today : null,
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
        hasHealthPlan: d.hasHealthPlan,
        immunizationStatus: d.immunizationStatus,
        emergencyTransportAuthorized: d.emergencyTransportAuthorized,
        emergencyTransportDeclinedAction:
          d.emergencyTransportAuthorized ? null : d.emergencyTransportDeclinedAction?.trim() || null,
        eveningCareNeeded: d.eveningCareNeeded,
      },
      family: {
        id: familyId,
        primaryGuardianName: d.primaryGuardianName,
        primaryRelationship: d.primaryRelationship || 'Mother',
        primaryPhone: d.primaryPhone,
        cellPhone: d.cellPhone,
        primaryEmail: d.primaryEmail || null,
        secondaryGuardianName: d.secondaryGuardianName,
        secondaryPhone: d.secondaryPhone,
        address: d.address,
        paymentSource: d.paymentSource,
        pfccCaseNumber: d.paymentSource === 'pfcc' ? d.pfccCaseNumber || null : null,
        pfccWeeklyCopayCents: copayCents,
      },
      pickups: pickupRows,
      schedule,
      effectiveDate: d.startDate,
      weeklyScheduledHours,
      extendedDetails,
    });
    const documentHashSha256 = await sha256Hex(documentSnapshotJson);
    const centerName = settings?.legalName || org.name;

    if (isDualActivate) {
      await db.insert(enrollmentEnvelopes).values({
        id: envelopeId,
        organizationId: orgId,
        childId,
        familyId,
        status: 'completed',
        documentVersion: ENROLLMENT_DOCUMENT_VERSION,
        disclosureVersion: ESIGN_DISCLOSURE_VERSION,
        documentSnapshotJson,
        documentHashSha256,
        parentSignTokenHash: null,
        parentSignTokenExpiresAt: null,
        sourceDocumentId: null,
        extractionMethod: d.extractionMethod || null,
        fileChecklistJson: d.fileChecklist ? JSON.stringify(d.fileChecklist) : null,
        parentSignedAt: now,
        adminSignedAt: now,
        completedAt: now,
        createdAt: now,
        updatedAt: now,
      });

      const parentSigValues = await createSignatureRecordValues({
        organizationId: orgId,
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
        input: d.parentSignature!,
      });

      const adminSigValues = await createSignatureRecordValues({
        organizationId: orgId,
        envelopeId,
        childId,
        signerRole: 'administrator',
        signerUserId: user.id,
        signerEmail: user.email,
        signerPhone: settings?.phone || null,
        documentHashSha256,
        emergencyTransportAuthorized: d.emergencyTransportAuthorized,
        ipAddress,
        userAgent,
        signedAt: now,
        input: d.adminSignature!,
      });

      await db.insert(enrollmentSignatures).values([parentSigValues, adminSigValues]);

      await db.insert(enrollmentSignatureEvents).values([
        {
          id: crypto.randomUUID(),
          organizationId: orgId,
          envelopeId,
          childId,
          eventType: 'envelope_created',
          actorRole: 'administrator',
          actorName: user.name,
          actorUserId: user.id,
          ipAddress,
          userAgent,
          documentHashSha256,
          metadataJson: JSON.stringify({ mode: 'dual_sign_activate' }),
          createdAt: now,
        },
        ...(d.extractionMethod
          ? [
              {
                id: crypto.randomUUID(),
                organizationId: orgId,
                envelopeId,
                childId,
                eventType: 'document_extracted' as const,
                actorRole: 'administrator' as const,
                actorName: user.name,
                actorUserId: user.id,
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
          organizationId: orgId,
          envelopeId,
          childId,
          eventType: 'esign_consent_accepted',
          actorRole: 'parent',
          actorName: d.parentSignature!.signedName,
          actorUserId: null,
          ipAddress,
          userAgent,
          documentHashSha256,
          metadataJson: JSON.stringify({ disclosureVersion: ESIGN_DISCLOSURE_VERSION }),
          createdAt: now,
        },
        {
          id: crypto.randomUUID(),
          organizationId: orgId,
          envelopeId,
          childId,
          eventType: 'parent_signed',
          actorRole: 'parent',
          actorName: d.parentSignature!.signedName,
          actorUserId: null,
          ipAddress,
          userAgent,
          documentHashSha256,
          metadataJson: JSON.stringify({ signatureId: parentSigValues.id }),
          createdAt: now,
        },
        {
          id: crypto.randomUUID(),
          organizationId: orgId,
          envelopeId,
          childId,
          eventType: 'admin_countersigned',
          actorRole: 'administrator',
          actorName: d.adminSignature!.signedName,
          actorUserId: user.id,
          ipAddress,
          userAgent,
          documentHashSha256,
          metadataJson: JSON.stringify({ signatureId: adminSigValues.id }),
          createdAt: now,
        },
        {
          id: crypto.randomUUID(),
          organizationId: orgId,
          envelopeId,
          childId,
          eventType: 'enrollment_activated',
          actorRole: 'administrator',
          actorName: user.name,
          actorUserId: user.id,
          ipAddress,
          userAgent,
          documentHashSha256,
          metadataJson: null,
          createdAt: now,
        },
      ]);

      if (d.primaryEmail) {
        await sendTransactionalEmail(env, {
          to: d.primaryEmail,
          replyTo: settings?.email || undefined,
          fromName: centerName,
          subject: `Enrollment Activated & Signed Certificate — ${centerName}`,
          text: `Hi ${d.primaryGuardianName}, enrollment for ${d.fullLegalName} at ${centerName} is now ACTIVE! Verification SHA-256: ${documentHashSha256}. You can view your signed enrollment certificate anytime in your Parent Portal.`,
          html: `<div style="font-family:system-ui,sans-serif;max-width:560px;margin:auto;color:#14262B"><h2 style="color:#0F4C5C">Enrollment Activated</h2><p>Hi <strong>${escapeHtml(d.primaryGuardianName)}</strong>,</p><p>Your enrollment packet for <strong>${escapeHtml(d.fullLegalName)}</strong> at <strong>${escapeHtml(centerName)}</strong> is fully executed and <strong>Active</strong>.</p><p style="font-size:12px;color:#4B6066">Document Verification SHA-256: <code>${escapeHtml(documentHashSha256)}</code></p></div>`,
        });
      }

      return Response.json({
        ok: true,
        familyId,
        childId,
        envelopeId,
        status: 'active',
        documentHashSha256,
      });
    }

    // Mode B: request_parent_signature -> generates 14-day remote signing token + 30-min kiosk code
    const { token, tokenHash } = await generateSigningToken();
    const expiresAt = new Date(Date.now() + 14 * 24 * 60 * 60 * 1000).toISOString();
    const signingUrl = `${url.origin}/sign/enrollment/${token}`;
    const kioskSigningCode = generateKioskSigningCode();
    const kioskSignCodeHash = await sha256Hex(normalizeKioskSigningCode(kioskSigningCode));
    const kioskSignCodeExpiresAt = new Date(Date.now() + 30 * 60 * 1000).toISOString();

    await db.insert(enrollmentEnvelopes).values({
      id: envelopeId,
      organizationId: orgId,
      childId,
      familyId,
      status: 'awaiting_parent',
      documentVersion: ENROLLMENT_DOCUMENT_VERSION,
      disclosureVersion: ESIGN_DISCLOSURE_VERSION,
      documentSnapshotJson,
      documentHashSha256,
      parentSignTokenHash: tokenHash,
      parentSignTokenExpiresAt: expiresAt,
      kioskSignCodeHash,
      kioskSignCodeExpiresAt,
      sourceDocumentId: null,
      extractionMethod: d.extractionMethod || null,
      fileChecklistJson: d.fileChecklist ? JSON.stringify(d.fileChecklist) : null,
      parentSignedAt: null,
      adminSignedAt: null,
      completedAt: null,
      createdAt: now,
      updatedAt: now,
    });

    await db.insert(enrollmentSignatureEvents).values([
      {
        id: crypto.randomUUID(),
        organizationId: orgId,
        envelopeId,
        childId,
        eventType: 'envelope_created',
        actorRole: 'administrator',
        actorName: user.name,
        actorUserId: user.id,
        ipAddress,
        userAgent,
        documentHashSha256,
        metadataJson: JSON.stringify({ mode: 'request_parent_signature' }),
        createdAt: now,
      },
      ...(d.extractionMethod
        ? [
            {
              id: crypto.randomUUID(),
              organizationId: orgId,
              envelopeId,
              childId,
              eventType: 'document_extracted' as const,
              actorRole: 'administrator' as const,
              actorName: user.name,
              actorUserId: user.id,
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
        organizationId: orgId,
        envelopeId,
        childId,
        eventType: 'signing_link_issued',
        actorRole: 'administrator',
        actorName: user.name,
        actorUserId: user.id,
        ipAddress,
        userAgent,
        documentHashSha256,
        metadataJson: JSON.stringify({ expiresAt }),
        createdAt: now,
      },
    ]);

    if (d.primaryEmail) {
      await sendTransactionalEmail(env, {
        to: d.primaryEmail,
        replyTo: settings?.email || undefined,
        fromName: centerName,
        subject: `Action Required: E-Sign Enrollment for ${d.fullLegalName} — ${centerName}`,
        text: `Hi ${d.primaryGuardianName}, please review and e-sign ${d.fullLegalName}'s enrollment application for ${centerName} here: ${signingUrl}`,
        html: `<div style="font-family:system-ui,sans-serif;max-width:560px;margin:auto;color:#14262B"><h2 style="color:#0F4C5C">Please E-Sign Your Child's Enrollment Packet</h2><p>Hi <strong>${escapeHtml(d.primaryGuardianName)}</strong>,</p><p><strong>${escapeHtml(centerName)}</strong> has prepared the enrollment packet for <strong>${escapeHtml(d.fullLegalName)}</strong>. Please review and legally e-sign it so care can be activated:</p><p style="margin:20px 0"><a href="${escapeHtml(signingUrl)}" style="background:#0F4C5C;color:#ffffff;padding:12px 20px;border-radius:8px;text-decoration:none;font-weight:bold;display:inline-block">Review &amp; E-Sign Enrollment</a></p><p style="font-size:12px;color:#4B6066">Or copy this link: ${escapeHtml(signingUrl)}</p></div>`,
      });
    }

    return Response.json({
      ok: true,
      familyId,
      childId,
      envelopeId,
      status: 'pending_review',
      signingUrl,
      kioskSigningCode,
      kioskSigningCodeExpiresAt: kioskSignCodeExpiresAt,
    });
  } catch (err) {
    console.error('Enrollment API error:', err);
    return Response.json({ error: 'Failed to save enrollment record.' }, { status: 500 });
  }
};

export const PATCH: APIRoute = async ({ request, locals, url }) => {
  const denied = requireDirector(locals);
  if (denied) return denied;
  const org = locals.organization!;
  const orgId = org.id;
  const user = locals.user!;
  const settings = locals.tenantSettings;

  const parsed = EnrollmentPatchSchema.safeParse(await request.json());
  if (!parsed.success) {
    const firstIssue = parsed.error.issues[0];
    return Response.json(
      { error: firstIssue?.message || 'Invalid update request.' },
      { status: 400 }
    );
  }

  const env = getWorkerEnv(locals);
  const db = getDb(env.DB);
  const compliance = resolveTenantCompliance(settings);
  const today = todayIsoDate(compliance.timezone);
  const graceDays = compliance.pack.childHealth.immunizationGraceDays;
  const now = new Date().toISOString();
  const { ipAddress, userAgent } = extractRequestAuditContext(request);
  const d = parsed.data;

  if (d.action === 'approve_enrollment') {
    const [child] = await db
      .select()
      .from(children)
      .where(and(eq(children.id, d.childId), eq(children.organizationId, orgId)))
      .limit(1);
    if (!child) return Response.json({ error: 'Scholar not found.' }, { status: 404 });

    // HARD LEGAL E-SIGNATURE ACTIVATION GATE
    const [envelope] = await db
      .select()
      .from(enrollmentEnvelopes)
      .where(and(eq(enrollmentEnvelopes.childId, child.id), eq(enrollmentEnvelopes.organizationId, orgId)))
      .orderBy(desc(enrollmentEnvelopes.createdAt))
      .limit(1);

    const sigs = envelope
      ? await db
          .select()
          .from(enrollmentSignatures)
          .where(
            and(
              eq(enrollmentSignatures.envelopeId, envelope.id),
              eq(enrollmentSignatures.organizationId, orgId)
            )
          )
      : [];

    const parentSig = sigs.find((s) => s.signerRole === 'parent' && s.esignConsentAccepted);
    if (!envelope || envelope.status === 'voided' || !parentSig) {
      return Response.json(
        {
          error:
            'Final enrollment activation requires a legally signed Parent/Guardian e-signature before Administrator counter-signature.',
          code: 'MISSING_PARENT_SIGNATURE',
        },
        { status: 422 }
      );
    }

    const recomputedDocHash = await sha256Hex(envelope.documentSnapshotJson);
    if (
      recomputedDocHash !== envelope.documentHashSha256 ||
      parentSig.documentHashSha256 !== envelope.documentHashSha256
    ) {
      return Response.json(
        {
          error: 'Enrollment record integrity check failed. Re-signature required.',
          code: 'HASH_MISMATCH',
        },
        { status: 409 }
      );
    }

    if (!d.adminSignature) {
      return Response.json(
        {
          error: 'Administrator legal e-signature and ESIGN consent are required to activate enrollment.',
          code: 'MISSING_ADMIN_SIGNATURE',
        },
        { status: 400 }
      );
    }

    const existingAdminSig = sigs.find((s) => s.signerRole === 'administrator');
    if (existingAdminSig && envelope.status === 'completed') {
      return Response.json({ error: 'Enrollment is already counter-signed and active.' }, { status: 409 });
    }

    const [family] = await db
      .select()
      .from(families)
      .where(and(eq(families.id, child.familyId), eq(families.organizationId, orgId)))
      .limit(1);

    const adminSigValues = await createSignatureRecordValues({
      organizationId: orgId,
      envelopeId: envelope.id,
      childId: child.id,
      signerRole: 'administrator',
      signerUserId: user.id,
      signerEmail: user.email,
      signerPhone: settings?.phone || null,
      documentHashSha256: envelope.documentHashSha256,
      emergencyTransportAuthorized: child.emergencyTransportAuthorized,
      ipAddress,
      userAgent,
      signedAt: now,
      input: d.adminSignature,
    });

    await db.insert(enrollmentSignatures).values(adminSigValues);

    const checklistPayload =
      d.fileChecklist ??
      (d.fileCheck
        ? {
            attendanceAgreement: d.fileCheck.attendanceAgreement,
            handbookNotice: d.fileCheck.handbookNotice,
            healthPlanIfNeeded: d.fileCheck.healthPlan,
            approvedPickupsVerified: d.fileCheck.approvedPickups,
            feeAgreement: d.fileCheck.feeAgreement,
            otherNotes: d.fileCheck.otherText || undefined,
          }
        : undefined);

    await db
      .update(enrollmentEnvelopes)
      .set({
        status: 'completed',
        adminSignedAt: now,
        completedAt: now,
        updatedAt: now,
        ...(checklistPayload ? { fileChecklistJson: JSON.stringify(checklistPayload) } : {}),
      })
      .where(and(eq(enrollmentEnvelopes.id, envelope.id), eq(enrollmentEnvelopes.organizationId, orgId)));

    await db.insert(enrollmentSignatureEvents).values([
      {
        id: crypto.randomUUID(),
        organizationId: orgId,
        envelopeId: envelope.id,
        childId: child.id,
        eventType: 'esign_consent_accepted',
        actorRole: 'administrator',
        actorName: d.adminSignature.signedName.trim(),
        actorUserId: user.id,
        ipAddress,
        userAgent,
        documentHashSha256: envelope.documentHashSha256,
        metadataJson: JSON.stringify({ disclosureVersion: ESIGN_DISCLOSURE_VERSION }),
        createdAt: now,
      },
      {
        id: crypto.randomUUID(),
        organizationId: orgId,
        envelopeId: envelope.id,
        childId: child.id,
        eventType: 'admin_countersigned',
        actorRole: 'administrator',
        actorName: d.adminSignature.signedName.trim(),
        actorUserId: user.id,
        ipAddress,
        userAgent,
        documentHashSha256: envelope.documentHashSha256,
        metadataJson: JSON.stringify({ signatureId: adminSigValues.id }),
        createdAt: now,
      },
      {
        id: crypto.randomUUID(),
        organizationId: orgId,
        envelopeId: envelope.id,
        childId: child.id,
        eventType: 'enrollment_activated',
        actorRole: 'administrator',
        actorName: user.name,
        actorUserId: user.id,
        ipAddress,
        userAgent,
        documentHashSha256: envelope.documentHashSha256,
        metadataJson: null,
        createdAt: now,
      },
    ]);

    const effectiveStartDate = d.startDate ?? child.startDate;
    const annualReviewDate =
      !child.annualReviewDate || d.startDate ? addYearsIso(effectiveStartDate, 1) : child.annualReviewDate;

    const effectiveImmunizationStatus = d.immunizationStatus ?? child.immunizationStatus;
    let immunizationDueDate = child.immunizationDueDate;
    if (effectiveImmunizationStatus === 'complete' || effectiveImmunizationStatus === 'exempt') {
      immunizationDueDate = null;
    } else if (d.immunizationStatus === 'pending_30d' || d.startDate) {
      immunizationDueDate = addDaysIso(effectiveStartDate, graceDays);
    }

    const childUpdates: Partial<typeof children.$inferInsert> = {
      status: 'active',
      immunizationStatus: effectiveImmunizationStatus,
      immunizationDueDate,
      annualReviewDate,
    };
    const effectivePaymentSource = d.paymentSource ?? family?.paymentSource ?? 'private_pay';
    if (d.classroom !== undefined) childUpdates.classroom = d.classroom;
    if (d.ageGroup !== undefined) childUpdates.ageGroup = d.ageGroup;
    if (d.billingPlan !== undefined) childUpdates.billingPlan = d.billingPlan;
    if (effectivePaymentSource !== 'pfcc') {
      if (d.weeklyIncludedHours !== undefined) {
        childUpdates.weeklyIncludedHours =
          typeof d.weeklyIncludedHours === 'number' ? Math.round(d.weeklyIncludedHours) : null;
      }
      if (d.customWeeklyDollars !== undefined) {
        childUpdates.customWeeklyCents =
          typeof d.customWeeklyDollars === 'number' ? Math.round(d.customWeeklyDollars * 100) : null;
      }
      if (d.customHourlyDollars !== undefined) {
        childUpdates.customHourlyCents =
          typeof d.customHourlyDollars === 'number' ? Math.round(d.customHourlyDollars * 100) : null;
      }
    }
    if (d.startDate !== undefined) childUpdates.startDate = d.startDate;
    if (d.allergies !== undefined) {
      childUpdates.allergies = d.allergies.trim() || 'None known';
    }
    if (d.kinderConnectId !== undefined) {
      childUpdates.kinderConnectId = d.kinderConnectId.trim() || null;
    }

    await db
      .update(children)
      .set(childUpdates)
      .where(and(eq(children.id, child.id), eq(children.organizationId, orgId)));

    if (family) {
      const effectivePaymentSource = d.paymentSource ?? family.paymentSource;
      const familyUpdates: Partial<typeof families.$inferInsert> = {
        status: 'active',
        normalizedPhone: family.normalizedPhone || normalizeUsPhone(family.primaryPhone),
        normalizedEmail:
          family.normalizedEmail || (family.primaryEmail ? family.primaryEmail.trim().toLowerCase() : null),
      };
      if (d.kioskPin !== undefined) familyUpdates.kioskPin = d.kioskPin;
      if (d.paymentSource !== undefined) familyUpdates.paymentSource = d.paymentSource;

      if (effectivePaymentSource === 'private_pay') {
        familyUpdates.pfccCaseNumber = null;
        familyUpdates.pfccWeeklyCopayCents = 0;
      } else {
        if (d.pfccCaseNumber !== undefined) {
          familyUpdates.pfccCaseNumber = d.pfccCaseNumber.trim() || null;
        }
        if (d.pfccWeeklyCopayDollars !== undefined) {
          familyUpdates.pfccWeeklyCopayCents = Math.round(d.pfccWeeklyCopayDollars * 100);
        }
      }

      await db
        .update(families)
        .set(familyUpdates)
        .where(and(eq(families.id, family.id), eq(families.organizationId, orgId)));
    }

    const agreements = await db
      .select()
      .from(attendanceAgreements)
      .where(and(eq(attendanceAgreements.childId, child.id), eq(attendanceAgreements.organizationId, orgId)))
      .orderBy(desc(attendanceAgreements.createdAt));

    const targetAgreement = agreements.find((a) => a.isActive) ?? agreements[0];
    if (targetAgreement) {
      const agreementUpdates: Partial<typeof attendanceAgreements.$inferInsert> = {
        isActive: true,
        adminSignedName: d.adminSignature.signedName.trim(),
        adminSignedAt: today,
      };
      if (d.startDate && targetAgreement.agreementType === 'initial' && !targetAgreement.adminSignedAt) {
        agreementUpdates.effectiveDate = d.startDate;
      }
      await db
        .update(attendanceAgreements)
        .set(agreementUpdates)
        .where(
          and(
            eq(attendanceAgreements.id, targetAgreement.id),
            eq(attendanceAgreements.organizationId, orgId)
          )
        );
    }

    const reviewerName = d.adminReviewerName || d.adminSignature.signedName.trim();
    await withEnrollmentApplicationsTable(env.DB, async () => {
      const [existingApp] = await db
        .select({ id: enrollmentApplications.id })
        .from(enrollmentApplications)
        .where(and(eq(enrollmentApplications.organizationId, orgId), eq(enrollmentApplications.childId, child.id)))
        .limit(1);

      if (existingApp) {
        await db
          .update(enrollmentApplications)
          .set({
            ...(d.fileCheck !== undefined ? { fileCheckJson: JSON.stringify(d.fileCheck) } : {}),
            adminReviewerName: reviewerName,
            adminReviewedAt: today,
            updatedAt: now,
          })
          .where(and(eq(enrollmentApplications.id, existingApp.id), eq(enrollmentApplications.organizationId, orgId)));
      } else {
        await db.insert(enrollmentApplications).values({
          id: crypto.randomUUID(),
          organizationId: orgId,
          childId: child.id,
          familyId: child.familyId,
          packetJson: '{}',
          fileCheckJson: d.fileCheck ? JSON.stringify(d.fileCheck) : null,
          adminReviewerName: reviewerName,
          adminReviewedAt: today,
          annualReviewLogJson: '[]',
          createdAt: now,
          updatedAt: now,
        });
      }
    });

    if (family?.primaryEmail) {
      const centerName = settings?.legalName || org.name;
      await sendTransactionalEmail(env, {
        to: family.primaryEmail,
        replyTo: settings?.email || undefined,
        fromName: centerName,
        subject: `Enrollment Activated — ${child.fullLegalName} at ${centerName}`,
        text: `Hi ${family.primaryGuardianName}, ${centerName} has counter-signed and activated ${child.fullLegalName}'s enrollment! Document SHA-256: ${envelope.documentHashSha256}.`,
        html: `<div style="font-family:system-ui,sans-serif;max-width:560px;margin:auto;color:#14262B"><h2 style="color:#0F4C5C">Enrollment Activated</h2><p>Hi <strong>${escapeHtml(family.primaryGuardianName)}</strong>,</p><p><strong>${escapeHtml(centerName)}</strong> has reviewed, counter-signed, and activated enrollment for <strong>${escapeHtml(child.fullLegalName)}</strong>.</p><p style="font-size:12px;color:#4B6066">Document Verification SHA-256: <code>${escapeHtml(envelope.documentHashSha256)}</code></p></div>`,
      });
    }

    return Response.json({
      ok: true,
      childId: child.id,
      envelopeId: envelope.id,
      documentHashSha256: envelope.documentHashSha256,
      certificatePath: `/enrollment/certificate/${child.id}`,
    });
  }

  if (d.action === 'resend_signing_link') {
    const [child] = await db
      .select()
      .from(children)
      .where(and(eq(children.id, d.childId), eq(children.organizationId, orgId)))
      .limit(1);
    if (!child) return Response.json({ error: 'Scholar not found.' }, { status: 404 });

    const [family] = await db
      .select()
      .from(families)
      .where(and(eq(families.id, child.familyId), eq(families.organizationId, orgId)))
      .limit(1);
    if (!family) return Response.json({ error: 'Family not found.' }, { status: 404 });

    const [existingEnv] = await db
      .select()
      .from(enrollmentEnvelopes)
      .where(and(eq(enrollmentEnvelopes.childId, child.id), eq(enrollmentEnvelopes.organizationId, orgId)))
      .orderBy(desc(enrollmentEnvelopes.createdAt))
      .limit(1);

    if (existingEnv && existingEnv.status === 'completed') {
      return Response.json({ error: 'Enrollment is already fully executed.' }, { status: 400 });
    }

    const { token, tokenHash } = await generateSigningToken();
    const expiresAt = new Date(Date.now() + 14 * 24 * 60 * 60 * 1000).toISOString();
    const signingUrl = `${url.origin}/sign/enrollment/${token}`;
    let envelopeId = existingEnv?.id;
    let documentHashSha256 = existingEnv?.documentHashSha256 ?? '';

    if (!existingEnv) {
      const [pickups, [agreement]] = await Promise.all([
        db
          .select()
          .from(authorizedPickups)
          .where(and(eq(authorizedPickups.childId, child.id), eq(authorizedPickups.organizationId, orgId))),
        db
          .select()
          .from(attendanceAgreements)
          .where(
            and(
              eq(attendanceAgreements.childId, child.id),
              eq(attendanceAgreements.organizationId, orgId),
              eq(attendanceAgreements.isActive, true)
            )
          )
          .limit(1),
      ]);
      const schedule = agreement
        ? (JSON.parse(agreement.scheduleJson) as WeeklyScheduleMap)
        : DEFAULT_WEEKLY_SCHEDULE;
      const snapshot = buildEnrollmentSnapshot({
        organization: {
          id: org.id,
          name: org.name,
          legalName: settings?.legalName,
          licenseNumber: settings?.licenseNumber,
          stateCode: settings?.stateCode,
          address: settings?.address,
          phone: settings?.phone,
        },
        child,
        family,
        pickups,
        schedule,
        effectiveDate: agreement?.effectiveDate || child.startDate,
        weeklyScheduledHours: agreement?.weeklyScheduledHours ?? 45,
      });
      documentHashSha256 = await sha256Hex(snapshot);
      envelopeId = crypto.randomUUID();

      await db.insert(enrollmentEnvelopes).values({
        id: envelopeId,
        organizationId: orgId,
        childId: child.id,
        familyId: family.id,
        status: 'awaiting_parent',
        documentVersion: ENROLLMENT_DOCUMENT_VERSION,
        disclosureVersion: ESIGN_DISCLOSURE_VERSION,
        documentSnapshotJson: snapshot,
        documentHashSha256,
        parentSignTokenHash: tokenHash,
        parentSignTokenExpiresAt: expiresAt,
        sourceDocumentId: null,
        extractionMethod: null,
        fileChecklistJson: null,
        parentSignedAt: null,
        adminSignedAt: null,
        completedAt: null,
        createdAt: now,
        updatedAt: now,
      });
    } else {
      await db
        .update(enrollmentEnvelopes)
        .set({
          status: 'awaiting_parent',
          parentSignTokenHash: tokenHash,
          parentSignTokenExpiresAt: expiresAt,
          updatedAt: now,
        })
        .where(and(eq(enrollmentEnvelopes.id, existingEnv.id), eq(enrollmentEnvelopes.organizationId, orgId)));
    }

    await db.insert(enrollmentSignatureEvents).values({
      id: crypto.randomUUID(),
      organizationId: orgId,
      envelopeId: envelopeId!,
      childId: child.id,
      eventType: 'signing_link_issued',
      actorRole: 'administrator',
      actorName: user.name,
      actorUserId: user.id,
      ipAddress,
      userAgent,
      documentHashSha256,
      metadataJson: JSON.stringify({ expiresAt, resent: Boolean(existingEnv) }),
      createdAt: now,
    });

    if (family.primaryEmail) {
      const centerName = settings?.legalName || org.name;
      await sendTransactionalEmail(env, {
        to: family.primaryEmail,
        replyTo: settings?.email || undefined,
        fromName: centerName,
        subject: `E-Sign Enrollment Packet for ${child.fullLegalName} — ${centerName}`,
        text: `Hi ${family.primaryGuardianName}, please review and e-sign ${child.fullLegalName}'s enrollment packet here: ${signingUrl}`,
        html: `<p>Hi <strong>${escapeHtml(family.primaryGuardianName)}</strong>, please review and e-sign the enrollment packet for <strong>${escapeHtml(child.fullLegalName)}</strong>:</p><p><a href="${escapeHtml(signingUrl)}">${escapeHtml(signingUrl)}</a></p>`,
      });
    }

    return Response.json({ ok: true, signingUrl });
  }

  if (d.action === 'issue_kiosk_signing_code') {
    const [child] = await db
      .select()
      .from(children)
      .where(and(eq(children.id, d.childId), eq(children.organizationId, orgId)))
      .limit(1);
    if (!child) return Response.json({ error: 'Scholar not found.' }, { status: 404 });

    const [family] = await db
      .select()
      .from(families)
      .where(and(eq(families.id, child.familyId), eq(families.organizationId, orgId)))
      .limit(1);
    if (!family) return Response.json({ error: 'Family not found.' }, { status: 404 });

    const [existingEnv] = await db
      .select()
      .from(enrollmentEnvelopes)
      .where(and(eq(enrollmentEnvelopes.childId, child.id), eq(enrollmentEnvelopes.organizationId, orgId)))
      .orderBy(desc(enrollmentEnvelopes.createdAt))
      .limit(1);

    if (existingEnv && (existingEnv.status === 'completed' || existingEnv.status === 'awaiting_admin')) {
      return Response.json(
        { error: 'Parent e-signature is already recorded for this enrollment.' },
        { status: 400 }
      );
    }

    const kioskSigningCode = generateKioskSigningCode();
    const kioskSignCodeHash = await sha256Hex(normalizeKioskSigningCode(kioskSigningCode));
    const kioskExpiresAt = new Date(Date.now() + 30 * 60 * 1000).toISOString();
    let envelopeId = existingEnv?.id;
    let documentHashSha256 = existingEnv?.documentHashSha256 ?? '';

    if (!existingEnv) {
      const [pickups, [agreement]] = await Promise.all([
        db
          .select()
          .from(authorizedPickups)
          .where(and(eq(authorizedPickups.childId, child.id), eq(authorizedPickups.organizationId, orgId))),
        db
          .select()
          .from(attendanceAgreements)
          .where(
            and(
              eq(attendanceAgreements.childId, child.id),
              eq(attendanceAgreements.organizationId, orgId),
              eq(attendanceAgreements.isActive, true)
            )
          )
          .limit(1),
      ]);
      const schedule = agreement
        ? (JSON.parse(agreement.scheduleJson) as WeeklyScheduleMap)
        : DEFAULT_WEEKLY_SCHEDULE;
      const snapshot = buildEnrollmentSnapshot({
        organization: {
          id: org.id,
          name: org.name,
          legalName: settings?.legalName,
          licenseNumber: settings?.licenseNumber,
          stateCode: settings?.stateCode,
          address: settings?.address,
          phone: settings?.phone,
        },
        child,
        family,
        pickups,
        schedule,
        effectiveDate: agreement?.effectiveDate || child.startDate,
        weeklyScheduledHours: agreement?.weeklyScheduledHours ?? 45,
      });
      documentHashSha256 = await sha256Hex(snapshot);
      envelopeId = crypto.randomUUID();

      await db.insert(enrollmentEnvelopes).values({
        id: envelopeId,
        organizationId: orgId,
        childId: child.id,
        familyId: family.id,
        status: 'awaiting_parent',
        documentVersion: ENROLLMENT_DOCUMENT_VERSION,
        disclosureVersion: ESIGN_DISCLOSURE_VERSION,
        documentSnapshotJson: snapshot,
        documentHashSha256,
        parentSignTokenHash: null,
        parentSignTokenExpiresAt: null,
        kioskSignCodeHash,
        kioskSignCodeExpiresAt: kioskExpiresAt,
        sourceDocumentId: null,
        extractionMethod: null,
        fileChecklistJson: null,
        parentSignedAt: null,
        adminSignedAt: null,
        completedAt: null,
        createdAt: now,
        updatedAt: now,
      });
    } else {
      await db
        .update(enrollmentEnvelopes)
        .set({
          kioskSignCodeHash,
          kioskSignCodeExpiresAt: kioskExpiresAt,
          updatedAt: now,
        })
        .where(and(eq(enrollmentEnvelopes.id, existingEnv.id), eq(enrollmentEnvelopes.organizationId, orgId)));
    }

    await db.insert(enrollmentSignatureEvents).values({
      id: crypto.randomUUID(),
      organizationId: orgId,
      envelopeId: envelopeId!,
      childId: child.id,
      eventType: 'signing_link_issued',
      actorRole: 'administrator',
      actorName: user.name,
      actorUserId: user.id,
      ipAddress,
      userAgent,
      documentHashSha256,
      metadataJson: JSON.stringify({ channel: 'kiosk_code', expiresAt: kioskExpiresAt }),
      createdAt: now,
    });

    return Response.json({
      ok: true,
      envelopeId: envelopeId!,
      kioskSigningCode,
      expiresAt: kioskExpiresAt,
    });
  }

  if (d.action === 'save_application_review') {
    const [child] = await db
      .select()
      .from(children)
      .where(and(eq(children.id, d.childId), eq(children.organizationId, orgId)))
      .limit(1);
    if (!child) return Response.json({ error: 'Scholar not found.' }, { status: 404 });

    const reviewedAt = d.adminReviewedAt || today;
    const reviewerName = d.adminReviewerName || user.name;

    await withEnrollmentApplicationsTable(env.DB, async () => {
      const [existingApp] = await db
        .select({ id: enrollmentApplications.id })
        .from(enrollmentApplications)
        .where(and(eq(enrollmentApplications.organizationId, orgId), eq(enrollmentApplications.childId, child.id)))
        .limit(1);

      if (existingApp) {
        await db
          .update(enrollmentApplications)
          .set({
            fileCheckJson: JSON.stringify(d.fileCheck),
            adminReviewerName: reviewerName,
            adminReviewedAt: reviewedAt,
            updatedAt: now,
          })
          .where(and(eq(enrollmentApplications.id, existingApp.id), eq(enrollmentApplications.organizationId, orgId)));
      } else {
        await db.insert(enrollmentApplications).values({
          id: crypto.randomUUID(),
          organizationId: orgId,
          childId: child.id,
          familyId: child.familyId,
          packetJson: '{}',
          fileCheckJson: JSON.stringify(d.fileCheck),
          adminReviewerName: reviewerName,
          adminReviewedAt: reviewedAt,
          annualReviewLogJson: '[]',
          createdAt: now,
          updatedAt: now,
        });
      }
    });

    return Response.json({ ok: true });
  }

  if (d.action === 'add_annual_review') {
    const [child] = await db
      .select()
      .from(children)
      .where(and(eq(children.id, d.childId), eq(children.organizationId, orgId)))
      .limit(1);
    if (!child) return Response.json({ error: 'Scholar not found.' }, { status: 404 });

    await withEnrollmentApplicationsTable(env.DB, async () => {
      const [existingApp] = await db
        .select({ id: enrollmentApplications.id, annualReviewLogJson: enrollmentApplications.annualReviewLogJson })
        .from(enrollmentApplications)
        .where(and(eq(enrollmentApplications.organizationId, orgId), eq(enrollmentApplications.childId, child.id)))
        .limit(1);

      const currentLog = parseAnnualReviewLog(existingApp?.annualReviewLogJson);
      const updatedLog = [...currentLog, d.entry];

      if (existingApp) {
        await db
          .update(enrollmentApplications)
          .set({
            annualReviewLogJson: JSON.stringify(updatedLog),
            updatedAt: now,
          })
          .where(and(eq(enrollmentApplications.id, existingApp.id), eq(enrollmentApplications.organizationId, orgId)));
      } else {
        await db.insert(enrollmentApplications).values({
          id: crypto.randomUUID(),
          organizationId: orgId,
          childId: child.id,
          familyId: child.familyId,
          packetJson: '{}',
          fileCheckJson: null,
          adminReviewerName: null,
          adminReviewedAt: null,
          annualReviewLogJson: JSON.stringify(updatedLog),
          createdAt: now,
          updatedAt: now,
        });
      }
    });

    const baseDate = d.entry.adminDate || d.entry.parentDate || today;
    await db
      .update(children)
      .set({ annualReviewDate: addYearsIso(baseDate, 1) })
      .where(and(eq(children.id, child.id), eq(children.organizationId, orgId)));

    return Response.json({ ok: true });
  }

  if (d.action === 'waitlist_enrollment') {
    const [child] = await db
      .select()
      .from(children)
      .where(and(eq(children.id, d.childId), eq(children.organizationId, orgId)))
      .limit(1);
    if (!child) return Response.json({ error: 'Scholar not found.' }, { status: 404 });

    await db
      .update(children)
      .set({ status: 'waitlist' })
      .where(and(eq(children.id, child.id), eq(children.organizationId, orgId)));

    const siblings = await db
      .select({ id: children.id, status: children.status })
      .from(children)
      .where(and(eq(children.familyId, child.familyId), eq(children.organizationId, orgId)));

    const hasActiveSibling = siblings.some((s) => s.id !== child.id && s.status === 'active');
    if (!hasActiveSibling) {
      await db
        .update(families)
        .set({ status: 'waitlist' })
        .where(and(eq(families.id, child.familyId), eq(families.organizationId, orgId)));
    }

    return Response.json({ ok: true });
  }

  if (d.action === 'decline_enrollment') {
    const [child] = await db
      .select()
      .from(children)
      .where(and(eq(children.id, d.childId), eq(children.organizationId, orgId)))
      .limit(1);
    if (!child) return Response.json({ error: 'Scholar not found.' }, { status: 404 });

    await db
      .update(children)
      .set({ status: 'disenrolled' })
      .where(and(eq(children.id, child.id), eq(children.organizationId, orgId)));

    await db
      .update(attendanceAgreements)
      .set({ isActive: false })
      .where(and(eq(attendanceAgreements.childId, child.id), eq(attendanceAgreements.organizationId, orgId)));

    const siblings = await db
      .select({ id: children.id, status: children.status })
      .from(children)
      .where(and(eq(children.familyId, child.familyId), eq(children.organizationId, orgId)));

    const hasOpenSibling = siblings.some(
      (s) => s.id !== child.id && (s.status === 'active' || s.status === 'pending_review' || s.status === 'waitlist')
    );
    if (!hasOpenSibling) {
      await db
        .update(families)
        .set({ status: 'inactive' })
        .where(and(eq(families.id, child.familyId), eq(families.organizationId, orgId)));
    }

    return Response.json({ ok: true });
  }

  if (d.action === 'reopen_enrollment') {
    const [child] = await db
      .select()
      .from(children)
      .where(and(eq(children.id, d.childId), eq(children.organizationId, orgId)))
      .limit(1);
    if (!child) return Response.json({ error: 'Scholar not found.' }, { status: 404 });

    await db
      .update(children)
      .set({ status: 'pending_review' })
      .where(and(eq(children.id, child.id), eq(children.organizationId, orgId)));

    const [family] = await db
      .select()
      .from(families)
      .where(and(eq(families.id, child.familyId), eq(families.organizationId, orgId)))
      .limit(1);

    if (family && (family.status === 'waitlist' || family.status === 'inactive')) {
      await db
        .update(families)
        .set({ status: 'pending' })
        .where(and(eq(families.id, family.id), eq(families.organizationId, orgId)));
    }

    const agreements = await db
      .select()
      .from(attendanceAgreements)
      .where(and(eq(attendanceAgreements.childId, child.id), eq(attendanceAgreements.organizationId, orgId)))
      .orderBy(desc(attendanceAgreements.createdAt));

    const hasActiveAgreement = agreements.some((a) => a.isActive);
    if (!hasActiveAgreement && agreements[0]) {
      await db
        .update(attendanceAgreements)
        .set({ isActive: true, adminSignedName: null, adminSignedAt: null })
        .where(
          and(
            eq(attendanceAgreements.id, agreements[0].id),
            eq(attendanceAgreements.organizationId, orgId)
          )
        );
    }

    return Response.json({ ok: true });
  }

  if (d.action === 'update_immunization') {
    await db
      .update(children)
      .set({
        immunizationStatus: d.immunizationStatus,
        immunizationDueDate: d.immunizationStatus === 'complete' ? null : undefined,
      })
      .where(and(eq(children.id, d.childId), eq(children.organizationId, orgId)));
    return Response.json({ ok: true });
  }

  if (d.action === 'update_billing_plan') {
    const [child] = await db
      .select({ id: children.id })
      .from(children)
      .where(and(eq(children.id, d.childId), eq(children.organizationId, orgId)))
      .limit(1);
    if (!child) return Response.json({ error: 'Scholar not found.' }, { status: 404 });

    await db
      .update(children)
      .set({ billingPlan: d.billingPlan })
      .where(and(eq(children.id, d.childId), eq(children.organizationId, orgId)));
    return Response.json({ ok: true });
  }

  if (d.action === 'update_billing_config') {
    const [child] = await db
      .select({ id: children.id })
      .from(children)
      .where(and(eq(children.id, d.childId), eq(children.organizationId, orgId)))
      .limit(1);
    if (!child) return Response.json({ error: 'Scholar not found.' }, { status: 404 });

    const updates: Partial<typeof children.$inferInsert> = {
      billingPlan: d.billingPlan,
    };
    if (d.weeklyIncludedHours !== undefined) {
      updates.weeklyIncludedHours =
        typeof d.weeklyIncludedHours === 'number' ? Math.round(d.weeklyIncludedHours) : null;
    }
    if (d.customWeeklyDollars !== undefined) {
      updates.customWeeklyCents =
        typeof d.customWeeklyDollars === 'number' ? Math.round(d.customWeeklyDollars * 100) : null;
    }
    if (d.customHourlyDollars !== undefined) {
      updates.customHourlyCents =
        typeof d.customHourlyDollars === 'number' ? Math.round(d.customHourlyDollars * 100) : null;
    }

    await db
      .update(children)
      .set(updates)
      .where(and(eq(children.id, d.childId), eq(children.organizationId, orgId)));
    return Response.json({ ok: true });
  }

  if (d.action === 'replace_agreement') {
    const [child] = await db
      .select({ id: children.id })
      .from(children)
      .where(and(eq(children.id, d.childId), eq(children.organizationId, orgId)))
      .limit(1);
    if (!child) return Response.json({ error: 'Scholar not found.' }, { status: 404 });

    await db
      .update(attendanceAgreements)
      .set({ isActive: false, endDate: d.effectiveDate })
      .where(
        and(
          eq(attendanceAgreements.childId, d.childId),
          eq(attendanceAgreements.organizationId, orgId),
          eq(attendanceAgreements.isActive, true)
        )
      );

    const { schedule, weeklyScheduledHours } = buildWeeklyScheduleAndHours({
      earliestDropOff: d.earliestDropOff,
      latestPickUp: d.latestPickUp,
      saturdayCare: d.saturdayCare,
    });

    await db.insert(attendanceAgreements).values({
      id: crypto.randomUUID(),
      organizationId: orgId,
      childId: d.childId,
      agreementType: 'replacement',
      effectiveDate: d.effectiveDate,
      endDate: null,
      weeklyScheduledHours,
      scheduleJson: JSON.stringify(schedule),
      parentSignedName: d.parentSignedName,
      parentSignedAt: today,
      adminSignedName: user.name,
      adminSignedAt: today,
      isActive: true,
      createdAt: now,
    });
    return Response.json({ ok: true });
  }

  if (d.action === 'add_pickup') {
    await db.insert(authorizedPickups).values({
      id: crypto.randomUUID(),
      organizationId: orgId,
      childId: d.childId,
      fullName: d.fullName,
      relationship: d.relationship,
      phone: d.phone,
      isEmergencyContact: false,
      isRestricted: d.isRestricted,
      notes: d.notes || null,
    });
    return Response.json({ ok: true });
  }

  return Response.json({ error: 'Unhandled action' }, { status: 400 });
};
