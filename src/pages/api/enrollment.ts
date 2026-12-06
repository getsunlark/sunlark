import { getWorkerEnv } from '@/lib/cf-env';
import type { APIRoute } from 'astro';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { getDb } from '@/db';
import { attendanceAgreements, authorizedPickups, children, families } from '@/db/schema';
import { normalizeUsPhone } from '@/lib/auth';
import { DEFAULT_WEEKLY_SCHEDULE, todayIsoDate, type WeeklyScheduleMap } from '@/lib/rules';

const EnrollmentSchema = z.object({
  primaryGuardianName: z.string().min(2),
  primaryRelationship: z.string().default('Mother'),
  primaryPhone: z.string().min(7),
  primaryEmail: z.string().email().optional().or(z.literal('')),
  address: z.string().optional(),
  paymentSource: z.enum(['private_pay', 'pfcc']),
  billingFrequency: z.enum(['weekly', 'hourly']).default('weekly'),
  pfccCaseNumber: z.string().optional(),
  pfccWeeklyCopayDollars: z.coerce.number().min(0).default(0),
  kioskPin: z.string().regex(/^\d{4,6}$/, 'PIN must be 4-6 digits'),
  fullLegalName: z.string().min(2),
  preferredName: z.string().optional(),
  dob: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  ageGroup: z.enum(['infant', 'toddler', 'preschool', 'school_age']),
  classroom: z.string().min(1),
  startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  kinderConnectId: z.string().optional(),
  allergies: z.string().optional(),
  hasHealthPlan: z.boolean().default(false),
  immunizationStatus: z.enum(['complete', 'pending_30d', 'exempt']).default('pending_30d'),
  eveningCareNeeded: z.boolean().default(false),
  emergencyContactName: z.string().min(2),
  emergencyContactRel: z.string().min(2),
  emergencyContactPhone: z.string().min(7),
  earliestDropOff: z.string().default('07:30'),
  latestPickUp: z.string().default('17:30'),
  saturdayCare: z.boolean().default(false),
});

const PatchSchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('approve_enrollment'),
    childId: z.string().min(1),
    kioskPin: z.string().regex(/^\d{4,6}$/).optional(),
  }),
  z.object({
    action: z.literal('update_immunization'),
    childId: z.string().min(1),
    immunizationStatus: z.enum(['complete', 'pending_30d', 'exempt']),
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

export const POST: APIRoute = async ({ request, locals }) => {
  if (!locals.organization || !locals.user) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const orgId = locals.organization.id;

  try {
    const body = await request.json();
    const parsed = EnrollmentSchema.safeParse(body);
    if (!parsed.success) {
      return Response.json({ error: 'Please check required enrollment fields.', details: parsed.error.flatten() }, { status: 400 });
    }

    const d = parsed.data;
    const db = getDb(getWorkerEnv(locals).DB);
    const now = new Date().toISOString();
    const today = todayIsoDate();

    const familyId = crypto.randomUUID();
    const childId = crypto.randomUUID();

    const startDt = new Date(`${d.startDate}T00:00:00`);
    startDt.setDate(startDt.getDate() + 30);
    const immunizationDueDate = d.immunizationStatus === 'pending_30d' ? startDt.toISOString().slice(0, 10) : null;

    const annualDt = new Date(`${d.startDate}T00:00:00`);
    annualDt.setFullYear(annualDt.getFullYear() + 1);
    const annualReviewDate = annualDt.toISOString().slice(0, 10);

    await db.insert(families).values({
      id: familyId,
      organizationId: orgId,
      linkedUserId: null,
      primaryGuardianName: d.primaryGuardianName,
      primaryRelationship: d.primaryRelationship,
      primaryPhone: d.primaryPhone,
      primaryEmail: d.primaryEmail || null,
      normalizedPhone: normalizeUsPhone(d.primaryPhone),
      normalizedEmail: d.primaryEmail ? d.primaryEmail.trim().toLowerCase() : null,
      address: d.address || null,
      paymentSource: d.paymentSource,
      billingFrequency: d.billingFrequency,
      pfccCaseNumber: d.paymentSource === 'pfcc' ? d.pfccCaseNumber || null : null,
      pfccWeeklyCopayCents: d.paymentSource === 'pfcc' ? Math.round(d.pfccWeeklyCopayDollars * 100) : 0,
      kioskPin: d.kioskPin,
      status: 'active',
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
      classroom: d.classroom,
      startDate: d.startDate,
      kinderConnectId: d.kinderConnectId || null,
      allergies: d.allergies || 'None known',
      hasHealthPlan: d.hasHealthPlan,
      immunizationStatus: d.immunizationStatus,
      immunizationDueDate,
      emergencyTransportAuthorized: true,
      eveningCareNeeded: d.eveningCareNeeded,
      annualReviewDate,
      late60MinStrikes: 0,
      status: 'active',
      createdAt: now,
    });

    await db.insert(authorizedPickups).values([
      {
        id: crypto.randomUUID(),
        organizationId: orgId,
        childId,
        fullName: d.primaryGuardianName,
        relationship: d.primaryRelationship,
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
      organizationId: orgId,
      childId,
      agreementType: 'initial',
      effectiveDate: d.startDate,
      endDate: null,
      weeklyScheduledHours: d.saturdayCare ? 48 : 40,
      scheduleJson: JSON.stringify(schedule),
      parentSignedName: d.primaryGuardianName,
      parentSignedAt: today,
      adminSignedName: locals.user.name,
      adminSignedAt: today,
      isActive: true,
      createdAt: now,
    });

    return Response.json({ ok: true, familyId, childId });
  } catch (err) {
    console.error('Enrollment API error:', err);
    return Response.json({ error: 'Failed to save enrollment record.' }, { status: 500 });
  }
};

export const PATCH: APIRoute = async ({ request, locals }) => {
  if (!locals.organization || !locals.user) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const orgId = locals.organization.id;

  const parsed = PatchSchema.safeParse(await request.json());
  if (!parsed.success) {
    return Response.json({ error: 'Invalid update request.' }, { status: 400 });
  }

  const db = getDb(getWorkerEnv(locals).DB);
  const d = parsed.data;

  if (d.action === 'approve_enrollment') {
    const [child] = await db
      .select()
      .from(children)
      .where(and(eq(children.id, d.childId), eq(children.organizationId, orgId)))
      .limit(1);
    if (!child) return Response.json({ error: 'Scholar not found.' }, { status: 404 });

    await db
      .update(children)
      .set({ status: 'active' })
      .where(and(eq(children.id, child.id), eq(children.organizationId, orgId)));

    await db
      .update(families)
      .set({ status: 'active', ...(d.kioskPin ? { kioskPin: d.kioskPin } : {}) })
      .where(and(eq(families.id, child.familyId), eq(families.organizationId, orgId)));

    await db
      .update(attendanceAgreements)
      .set({ adminSignedName: locals.user.name, adminSignedAt: todayIsoDate() })
      .where(and(eq(attendanceAgreements.childId, child.id), eq(attendanceAgreements.organizationId, orgId)));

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

  if (d.action === 'replace_agreement') {
    // Archive existing active agreements per center written-change policy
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

    const schedule: WeeklyScheduleMap = structuredClone(DEFAULT_WEEKLY_SCHEDULE);
    for (const day of ['mon', 'tue', 'wed', 'thu', 'fri'] as const) {
      schedule[day] = { attending: true, earliest: d.earliestDropOff, latest: d.latestPickUp };
    }
    schedule.sat = d.saturdayCare
      ? { attending: true, earliest: d.earliestDropOff, latest: d.latestPickUp }
      : { attending: false, earliest: '', latest: '' };

    const today = todayIsoDate();
    await db.insert(attendanceAgreements).values({
      id: crypto.randomUUID(),
      organizationId: orgId,
      childId: d.childId,
      agreementType: 'replacement',
      effectiveDate: d.effectiveDate,
      endDate: null,
      weeklyScheduledHours: d.saturdayCare ? 48 : 40,
      scheduleJson: JSON.stringify(schedule),
      parentSignedName: d.parentSignedName,
      parentSignedAt: today,
      adminSignedName: locals.user.name,
      adminSignedAt: today,
      isActive: true,
      createdAt: new Date().toISOString(),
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
