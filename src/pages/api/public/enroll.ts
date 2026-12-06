import { getWorkerEnv } from '@/lib/cf-env';
import type { APIRoute } from 'astro';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { getDb } from '@/db';
import { attendanceAgreements, authorizedPickups, children, families, organization, tenantSettings } from '@/db/schema';
import { sendTransactionalEmail } from '@/lib/email';
import { DEFAULT_WEEKLY_SCHEDULE, todayIsoDate, type WeeklyScheduleMap } from '@/lib/rules';

const PublicEnrollSchema = z.object({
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
});

export const POST: APIRoute = async ({ request, locals }) => {
  try {
    const parsed = PublicEnrollSchema.safeParse(await request.json());
    if (!parsed.success) {
      return Response.json({ error: 'Please complete all required application fields.' }, { status: 400 });
    }

    const d = parsed.data;
    const db = getDb(getWorkerEnv(locals).DB);
    const [org] = await db.select().from(organization).where(eq(organization.slug, d.orgSlug)).limit(1);
    if (!org) return Response.json({ error: 'Daycare center not found.' }, { status: 404 });

    const now = new Date().toISOString();
    const today = todayIsoDate();
    const familyId = crypto.randomUUID();
    const childId = crypto.randomUUID();

    // Generate random 4-digit temporary PIN (admin can customize on approval)
    const pinBytes = new Uint16Array(1);
    crypto.getRandomValues(pinBytes);
    const randomPin = String(1000 + (pinBytes[0] % 9000));

    const startDt = new Date(`${d.startDate}T00:00:00`);
    startDt.setDate(startDt.getDate() + 30);

    await db.insert(families).values({
      id: familyId,
      organizationId: org.id,
      linkedUserId: null,
      primaryGuardianName: d.primaryGuardianName,
      primaryRelationship: 'Parent / Guardian',
      primaryPhone: d.primaryPhone,
      primaryEmail: d.primaryEmail || null,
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
      dob: d.dob,
      ageGroup: d.ageGroup,
      classroom: d.classroom,
      startDate: d.startDate,
      allergies: d.allergies || 'None known',
      hasHealthPlan: false,
      immunizationStatus: 'pending_30d',
      immunizationDueDate: startDt.toISOString().slice(0, 10),
      emergencyTransportAuthorized: true,
      eveningCareNeeded: d.eveningCareNeeded,
      late60MinStrikes: 0,
      status: 'pending_review',
      createdAt: now,
    });

    await db.insert(authorizedPickups).values([
      {
        id: crypto.randomUUID(),
        organizationId: org.id,
        childId,
        fullName: d.primaryGuardianName,
        relationship: 'Parent / Guardian',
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
    ]);

    const schedule: WeeklyScheduleMap = structuredClone(DEFAULT_WEEKLY_SCHEDULE);
    for (const day of ['mon', 'tue', 'wed', 'thu', 'fri'] as const) {
      schedule[day] = { attending: true, earliest: d.earliestDropOff, latest: d.latestPickUp };
    }
    schedule.sat = d.saturdayCare
      ? { attending: true, earliest: d.earliestDropOff, latest: d.latestPickUp }
      : { attending: false, earliest: '', latest: '' };

    await db.insert(attendanceAgreements).values({
      id: crypto.randomUUID(),
      organizationId: org.id,
      childId,
      agreementType: 'initial',
      effectiveDate: d.startDate,
      weeklyScheduledHours: d.saturdayCare ? 48 : 40,
      scheduleJson: JSON.stringify(schedule),
      parentSignedName: d.primaryGuardianName,
      parentSignedAt: today,
      adminSignedName: null,
      adminSignedAt: null,
      isActive: true,
      createdAt: now,
    });

    const [settings] = await db
      .select()
      .from(tenantSettings)
      .where(eq(tenantSettings.organizationId, org.id))
      .limit(1);

    const centerName = settings?.legalName || org.name;
    if (d.primaryEmail) {
      await sendTransactionalEmail(getWorkerEnv(locals), {
        to: d.primaryEmail,
        replyTo: settings?.email || undefined,
        fromName: centerName,
        subject: `Enrollment Application Received — ${centerName}`,
        text: `Hi ${d.primaryGuardianName}, we received your enrollment application for ${d.fullLegalName} (requested start ${d.startDate}). Our administrator will review and reach out shortly!`,
        html: `<div style="font-family:system-ui,sans-serif;max-width:560px;margin:auto;color:#292238"><h2 style="color:#34104f">Enrollment Application Received</h2><p>Hi <strong>${d.primaryGuardianName}</strong>,</p><p>Thank you for applying to <strong>${centerName}</strong> for <strong>${d.fullLegalName}</strong> (requested start date: ${d.startDate}). Our administrator will review your application and contact you shortly.</p></div>`,
      });
    }
    if (settings?.email) {
      await sendTransactionalEmail(getWorkerEnv(locals), {
        to: settings.email,
        fromName: centerName,
        subject: `New Online Enrollment: ${d.fullLegalName}`,
        text: `A new online enrollment application was submitted by ${d.primaryGuardianName} (${d.primaryPhone}) for ${d.fullLegalName} (${d.classroom}). Review and approve it in your Enrollment dashboard.`,
        html: `<p>New online enrollment submitted by <strong>${d.primaryGuardianName}</strong> (${d.primaryPhone}) for <strong>${d.fullLegalName}</strong> (${d.classroom}). Review and approve it on your Enrollment page.</p>`,
      });
    }

    return Response.json({ ok: true, applicationId: childId });
  } catch (err) {
    console.error('Public enrollment error:', err);
    return Response.json({ error: 'Unable to submit application.' }, { status: 500 });
  }
};
