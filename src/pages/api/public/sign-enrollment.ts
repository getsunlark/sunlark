import type { APIRoute } from 'astro';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { getDb } from '@/db';
import { getWorkerEnv } from '@/lib/cf-env';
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
import { sendTransactionalEmail } from '@/lib/email';
import {
  buildEnrollmentSnapshot,
  escapeHtml,
  ESIGN_DISCLOSURE_VERSION,
  extractRequestAuditContext,
  ParentSignatureInputSchema,
  sha256Hex,
} from '@/lib/enrollment-esign';
import { createSignatureRecordValues } from '@/lib/enrollment-workflow';
import { todayIsoDate, type WeeklyScheduleMap } from '@/lib/rules';

const RemoteSignSchema = z
  .object({
    token: z.string().min(16).max(256),
    emergencyTransportAuthorized: z.boolean(),
    emergencyTransportDeclinedAction: z.string().max(1000).optional(),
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
        message: 'Please provide alternative emergency action instructions when declining emergency transportation.',
      });
    }
  });

export const POST: APIRoute = async ({ request, locals }) => {
  try {
    const parsed = RemoteSignSchema.safeParse(await request.json());
    if (!parsed.success) {
      return Response.json(
        { error: parsed.error.issues[0]?.message || 'Please complete all required signature fields.' },
        { status: 400 }
      );
    }

    const d = parsed.data;
    const env = getWorkerEnv(locals);
    const db = getDb(env.DB);
    const tokenHash = await sha256Hex(d.token);
    const now = new Date().toISOString();

    const [envelope] = await db
      .select()
      .from(enrollmentEnvelopes)
      .where(eq(enrollmentEnvelopes.parentSignTokenHash, tokenHash))
      .limit(1);

    if (!envelope || envelope.status !== 'awaiting_parent') {
      return Response.json(
        { error: 'This e-signature link is invalid or has already been signed.' },
        { status: 400 }
      );
    }

    if (envelope.parentSignTokenExpiresAt && envelope.parentSignTokenExpiresAt < now) {
      return Response.json(
        { error: 'This e-signature link has expired. Please ask the center administrator to send a fresh link.' },
        { status: 400 }
      );
    }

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
      return Response.json({ error: 'Enrollment record not found.' }, { status: 404 });
    }

    const declinedAction = d.emergencyTransportAuthorized
      ? null
      : d.emergencyTransportDeclinedAction?.trim() || null;

    await db
      .update(children)
      .set({
        emergencyTransportAuthorized: d.emergencyTransportAuthorized,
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
        emergencyTransportAuthorized: d.emergencyTransportAuthorized,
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
      weeklyScheduledHours: agreement?.weeklyScheduledHours ?? 40,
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
      emergencyTransportAuthorized: d.emergencyTransportAuthorized,
      ipAddress,
      userAgent,
      signedAt: now,
      input: d.parentSignature,
    });

    await db.insert(enrollmentSignatures).values(parentSigValues);

    await db
      .update(enrollmentEnvelopes)
      .set({
        status: 'awaiting_admin',
        documentSnapshotJson: lockedSnapshotJson,
        documentHashSha256,
        parentSignTokenHash: null,
        parentSignTokenExpiresAt: null,
        parentSignedAt: now,
        updatedAt: now,
      })
      .where(and(eq(enrollmentEnvelopes.id, envelope.id), eq(enrollmentEnvelopes.organizationId, org.id)));

    if (agreement) {
      await db
        .update(attendanceAgreements)
        .set({
          parentSignedName: d.parentSignature.signedName.trim(),
          parentSignedAt: today,
        })
        .where(and(eq(attendanceAgreements.id, agreement.id), eq(attendanceAgreements.organizationId, org.id)));
    }

    await db.insert(enrollmentSignatureEvents).values([
      {
        id: crypto.randomUUID(),
        organizationId: org.id,
        envelopeId: envelope.id,
        childId: child.id,
        eventType: 'esign_consent_accepted',
        actorRole: 'parent',
        actorName: d.parentSignature.signedName.trim(),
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
        envelopeId: envelope.id,
        childId: child.id,
        eventType: 'parent_signed',
        actorRole: 'parent',
        actorName: d.parentSignature.signedName.trim(),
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
    ]);

    const centerName = settings?.legalName || org.name;
    if (family.primaryEmail) {
      await sendTransactionalEmail(env, {
        to: family.primaryEmail,
        replyTo: settings?.email || undefined,
        fromName: centerName,
        subject: `Enrollment Signature Confirmed — ${centerName}`,
        text: `Hi ${family.primaryGuardianName}, your electronic signature for ${child.fullLegalName} has been recorded. Document SHA-256: ${documentHashSha256}. Our administrator will counter-sign to complete activation.`,
        html: `<div style="font-family:system-ui,sans-serif;max-width:560px;margin:auto;color:#14262B"><h2 style="color:#0F4C5C">Enrollment E-Signature Recorded</h2><p>Hi <strong>${escapeHtml(family.primaryGuardianName)}</strong>,</p><p>Your legal e-signature for <strong>${escapeHtml(child.fullLegalName)}</strong> at <strong>${escapeHtml(centerName)}</strong> was recorded on ${escapeHtml(now)}.</p><p style="font-size:12px;color:#4B6066">Document SHA-256: <code>${escapeHtml(documentHashSha256)}</code></p><p>Your enrollment is now queued for administrator counter-signature and activation.</p></div>`,
      });
    }
    if (settings?.email) {
      await sendTransactionalEmail(env, {
        to: settings.email,
        fromName: centerName,
        subject: `Parent E-Signed Enrollment Ready for Activation: ${child.fullLegalName}`,
        text: `${d.parentSignature.signedName} signed the enrollment packet for ${child.fullLegalName}. Open Enrollment to counter-sign and activate.`,
        html: `<p><strong>${escapeHtml(d.parentSignature.signedName)}</strong> has e-signed the enrollment packet for <strong>${escapeHtml(child.fullLegalName)}</strong>. Open your Enrollment dashboard to counter-sign and activate care.</p>`,
      });
    }

    return Response.json({
      ok: true,
      childId: child.id,
      envelopeId: envelope.id,
      documentHashSha256,
    });
  } catch (err) {
    console.error('Remote enrollment sign error:', err);
    return Response.json({ error: 'Unable to record e-signature.' }, { status: 500 });
  }
};
