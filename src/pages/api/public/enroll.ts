import { getWorkerEnv } from '@/lib/cf-env';
import type { APIRoute } from 'astro';
import { eq } from 'drizzle-orm';
import { getDb } from '@/db';
import {
  buildEnrollmentPacket,
  combineStreetAndCity,
  computeWeeklyScheduledHours,
  enrollmentApplications,
  PublicEnrollmentApplicationSchema,
  resolveWeeklyScheduleFromInput,
  withEnrollmentApplicationsTable,
} from '@/db/enrollment-application-schema';
import { attendanceAgreements, authorizedPickups, children, families, organization, tenantSettings } from '@/db/schema';
import { normalizeUsPhone } from '@/lib/auth';
import { resolveTenantCompliance } from '@/lib/compliance';
import { sendTransactionalEmail } from '@/lib/email';
import { getPostHogServer } from '@/lib/posthog-server';
import { todayIsoDate } from '@/lib/rules';

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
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

export const POST: APIRoute = async ({ request, locals }) => {
  try {
    const parsed = PublicEnrollmentApplicationSchema.safeParse(await request.json());
    if (!parsed.success) {
      const firstIssue = parsed.error.issues[0];
      return Response.json(
        { error: firstIssue?.message || 'Please complete all required application fields.' },
        { status: 400 }
      );
    }

    const d = parsed.data;
    const env = getWorkerEnv(locals);
    const db = getDb(env.DB);
    const [org] = await db.select().from(organization).where(eq(organization.slug, d.orgSlug)).limit(1);
    if (!org) return Response.json({ error: 'Daycare center not found.' }, { status: 404 });

    const [settings] = await db
      .select()
      .from(tenantSettings)
      .where(eq(tenantSettings.organizationId, org.id))
      .limit(1);

    const compliance = resolveTenantCompliance(settings);
    const now = new Date().toISOString();
    const today = todayIsoDate(compliance.timezone);
    const graceDays = compliance.pack.childHealth.immunizationGraceDays;
    const familyId = crypto.randomUUID();
    const childId = crypto.randomUUID();

    // Generate random 4-digit temporary PIN (admin can customize on approval)
    const pinBytes = new Uint16Array(1);
    crypto.getRandomValues(pinBytes);
    const randomPin = String(1000 + (pinBytes[0] % 9000));

    const immunizationDueDate = addDaysIso(d.startDate, graceDays);
    const annualReviewDate = addYearsIso(d.startDate, 1);

    const childAddress = combineStreetAndCity(d.childStreetAddress, d.childCityStateZip) || d.address?.trim() || null;
    const guardian1Address = d.primaryAddressSameAsChild
      ? childAddress
      : combineStreetAndCity(d.primaryStreetAddress, d.primaryCityStateZip) || childAddress;

    const normalizedFamilyPaymentSource = d.paymentSource === 'pfcc' ? 'pfcc' : 'private_pay';
    const hasSecondaryGuardian = !d.secondaryNotApplicable && Boolean(d.secondaryGuardianName?.trim());

    await db.insert(families).values({
      id: familyId,
      organizationId: org.id,
      linkedUserId: null,
      primaryGuardianName: d.primaryGuardianName,
      primaryRelationship: d.primaryRelationship?.trim() || 'Parent / Guardian',
      primaryPhone: d.primaryPhone,
      cellPhone: d.primaryCellPhone?.trim() || null,
      primaryEmail: d.primaryEmail || null,
      normalizedPhone: normalizeUsPhone(d.primaryPhone),
      normalizedEmail: d.primaryEmail ? d.primaryEmail.trim().toLowerCase() : null,
      secondaryGuardianName: hasSecondaryGuardian ? d.secondaryGuardianName.trim() : null,
      secondaryPhone: hasSecondaryGuardian && d.secondaryPhone?.trim() ? d.secondaryPhone.trim() : null,
      address: childAddress || guardian1Address,
      paymentSource: normalizedFamilyPaymentSource,
      billingFrequency: 'weekly',
      pfccCaseNumber: d.paymentSource === 'pfcc' ? d.pfccCaseNumber?.trim() || null : null,
      pfccWeeklyCopayCents: 0,
      kioskPin: randomPin,
      status: 'pending',
      createdAt: now,
    });

    const allergyText = d.allergies?.trim() || 'None known';
    const chronicText = d.hasChronicCondition
      ? d.allergies?.trim() || 'Chronic condition reported — see health-care plan'
      : null;

    await db.insert(children).values({
      id: childId,
      organizationId: org.id,
      familyId,
      fullLegalName: d.fullLegalName,
      preferredName: d.preferredName?.trim() || null,
      dob: d.dob,
      ageGroup: d.ageGroup,
      classroom: d.classroom,
      startDate: d.startDate,
      allergies: allergyText,
      chronicConditions: chronicText,
      hasHealthPlan: d.hasChronicCondition,
      hasHealthCarePlan01236: d.hasChronicCondition,
      immunizationStatus: 'pending_30d',
      immunizationDueDate,
      emergencyTransportAuthorized: d.emergencyTransportAuthorized,
      eveningCareNeeded: d.eveningCareNeeded,
      annualReviewDate,
      late60MinStrikes: 0,
      status: 'pending_review',
      createdAt: now,
    });

    const pickupRows: Array<typeof authorizedPickups.$inferInsert> = [
      {
        id: crypto.randomUUID(),
        organizationId: org.id,
        childId,
        fullName: d.primaryGuardianName,
        relationship: d.primaryRelationship?.trim() || 'Parent / Guardian',
        phone: d.primaryPhone,
        isEmergencyContact: false,
        isRestricted: false,
        notes: 'Primary guardian — submitted via online enrollment',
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
        notes: [
          d.emergencyContactCanRelease ? 'May release child' : 'Emergency contact only — do not release',
          d.emergencyContactAltContact?.trim() ? `Alt: ${d.emergencyContactAltContact.trim()}` : '',
        ]
          .filter(Boolean)
          .join(' · '),
      },
    ];

    if (hasSecondaryGuardian && d.secondaryPhone?.trim()) {
      pickupRows.push({
        id: crypto.randomUUID(),
        organizationId: org.id,
        childId,
        fullName: d.secondaryGuardianName.trim(),
        relationship: d.secondaryRelationship?.trim() || 'Parent / Guardian #2',
        phone: d.secondaryPhone.trim(),
        isEmergencyContact: false,
        isRestricted: false,
        notes: 'Parent / Guardian #2 — submitted via online enrollment',
      });
    }

    if (!d.secondEmergencyNotApplicable && d.secondEmergencyName?.trim() && d.secondEmergencyPhone?.trim()) {
      pickupRows.push({
        id: crypto.randomUUID(),
        organizationId: org.id,
        childId,
        fullName: d.secondEmergencyName.trim(),
        relationship: d.secondEmergencyRel?.trim() || 'Emergency Contact',
        phone: d.secondEmergencyPhone.trim(),
        isEmergencyContact: true,
        isRestricted: false,
        notes: [
          d.secondEmergencyCanRelease ? 'May release child' : 'Emergency contact only — do not release',
          d.secondEmergencyAltContact?.trim() ? `Alt: ${d.secondEmergencyAltContact.trim()}` : '',
        ]
          .filter(Boolean)
          .join(' · '),
      });
    }

    for (const extra of d.additionalPickups ?? []) {
      const name = extra.fullName?.trim();
      const phone = extra.phone?.trim();
      if (!name || !phone) continue;
      pickupRows.push({
        id: crypto.randomUUID(),
        organizationId: org.id,
        childId,
        fullName: name,
        relationship: extra.relationship?.trim() || 'Authorized Pickup',
        phone,
        isEmergencyContact: false,
        isRestricted: false,
        notes: 'Authorized pickup from online enrollment',
      });
    }

    await db.insert(authorizedPickups).values(pickupRows);

    const schedule = resolveWeeklyScheduleFromInput(d);
    const weeklyScheduledHours = computeWeeklyScheduledHours(schedule);
    const signedName = d.parentSignedName?.trim() || d.primaryGuardianName;
    const signedDate = d.parentSignedDate || today;

    await db.insert(attendanceAgreements).values({
      id: crypto.randomUUID(),
      organizationId: org.id,
      childId,
      agreementType: 'initial',
      effectiveDate: d.startDate,
      weeklyScheduledHours,
      scheduleJson: JSON.stringify(schedule),
      parentSignedName: signedName,
      parentSignedAt: signedDate,
      adminSignedName: null,
      adminSignedAt: null,
      isActive: true,
      createdAt: now,
    });

    const packet = buildEnrollmentPacket(d, schedule, signedDate);
    await withEnrollmentApplicationsTable(env.DB, () =>
      db.insert(enrollmentApplications).values({
        id: crypto.randomUUID(),
        organizationId: org.id,
        childId,
        familyId,
        packetJson: JSON.stringify(packet),
        fileCheckJson: null,
        adminReviewerName: null,
        adminReviewedAt: null,
        annualReviewLogJson: '[]',
        createdAt: now,
        updatedAt: now,
      })
    );

    const centerName = settings?.legalName || org.name;
    const reviewPath = `/enrollment/applications/${childId}`;
    const envMap = env as unknown as Record<string, string | undefined>;
    const baseUrl = (envMap.APP_URL || envMap.BETTER_AUTH_URL || '').replace(/\/+$/, '');
    const reviewUrl = baseUrl ? `${baseUrl}${reviewPath}` : reviewPath;

    if (d.primaryEmail) {
      await sendTransactionalEmail(getWorkerEnv(locals), {
        to: d.primaryEmail,
        replyTo: settings?.email || undefined,
        fromName: centerName,
        subject: `Enrollment Application Received — ${centerName}`,
        text: `Hi ${d.primaryGuardianName}, we received your enrollment application for ${d.fullLegalName} (requested start ${d.startDate}). Our administrator will review and reach out shortly!`,
        html: `<div style="font-family:system-ui,sans-serif;max-width:560px;margin:auto;color:#14262B"><h2 style="color:#0F4C5C">Enrollment Application Received</h2><p>Hi <strong>${escapeHtml(d.primaryGuardianName)}</strong>,</p><p>Thank you for applying to <strong>${escapeHtml(centerName)}</strong> for <strong>${escapeHtml(d.fullLegalName)}</strong> (requested start date: ${escapeHtml(d.startDate)}). Our administrator will review your application and contact you shortly.</p></div>`,
      });
    }
    if (settings?.email) {
      await sendTransactionalEmail(getWorkerEnv(locals), {
        to: settings.email,
        fromName: centerName,
        subject: `New Online Enrollment: ${d.fullLegalName}`,
        text: `A new online enrollment application was submitted by ${d.primaryGuardianName} (${d.primaryPhone}) for ${d.fullLegalName} (${d.classroom}). Review it here: ${reviewUrl}`,
        html: `<div style="font-family:system-ui,sans-serif;max-width:560px;margin:auto;color:#14262B"><h2 style="color:#0F4C5C">New Online Enrollment Application</h2><p>Submitted by <strong>${escapeHtml(d.primaryGuardianName)}</strong> (${escapeHtml(d.primaryPhone)}) for <strong>${escapeHtml(d.fullLegalName)}</strong> (${escapeHtml(d.classroom)}).</p><p><a href="${escapeHtml(reviewUrl)}" style="display:inline-block;padding:10px 16px;background:#0F4C5C;color:#ffffff;text-decoration:none;border-radius:8px;font-weight:700">Review Application</a></p></div>`,
      });
    }

    // Public, unauthenticated submission: personless event (no person profile is created).
    const posthog = getPostHogServer(locals);
    if (posthog) {
      posthog.capture({
        distinctId: familyId,
        event: 'enrollment_application_submitted',
        properties: {
          $process_person_profile: false,
          age_group: d.ageGroup,
          classroom: d.classroom,
          payment_source: normalizedFamilyPaymentSource,
          has_secondary_guardian: hasSecondaryGuardian,
          additional_pickups_count: pickupRows.length,
          weekly_scheduled_hours: weeklyScheduledHours,
        },
        groups: { organization: org.id },
      });
      await posthog.flush().catch(() => {});
    }

    return Response.json({ ok: true, applicationId: childId });
  } catch (err) {
    console.error('Public enrollment error:', err);
    return Response.json({ error: 'Unable to submit application.' }, { status: 500 });
  }
};
