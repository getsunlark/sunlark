import { getWorkerEnv } from '@/lib/cf-env';
import type { APIRoute } from 'astro';
import { and, desc, eq } from 'drizzle-orm';
import { z } from 'zod';
import { getDb } from '@/db';
import {
  enrollmentApplications,
  parseAnnualReviewLog,
  withEnrollmentApplicationsTable,
} from '@/db/enrollment-application-schema';
import { attendanceAgreements, authorizedPickups, children, families } from '@/db/schema';
import { normalizeUsPhone } from '@/lib/auth';
import { resolveTenantCompliance } from '@/lib/compliance';
import { EnrollmentPatchSchema } from '@/lib/enrollment-review';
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

const EnrollmentSchema = z.object({
  primaryGuardianName: z.string().min(2),
  primaryRelationship: z.string().default('Mother'),
  primaryPhone: z.string().min(7),
  primaryEmail: z.string().email().optional().or(z.literal('')),
  address: z.string().optional(),
  paymentSource: z.enum(['private_pay', 'pfcc']),
  billingFrequency: z.enum(['weekly', 'hourly']).default('weekly'),
  billingPlan: z.enum(['weekly', 'hourly']).optional(),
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

export const POST: APIRoute = async ({ request, locals }) => {
  const denied = requireDirector(locals);
  if (denied) return denied;
  const orgId = locals.organization!.id;
  const compliance = resolveTenantCompliance(locals.tenantSettings);
  const today = todayIsoDate(compliance.timezone);
  const graceDays = compliance.pack.childHealth.immunizationGraceDays;

  try {
    const body = await request.json();
    const parsed = EnrollmentSchema.safeParse(body);
    if (!parsed.success) {
      return Response.json({ error: 'Please check required enrollment fields.', details: parsed.error.flatten() }, { status: 400 });
    }

    const d = parsed.data;
    const db = getDb(getWorkerEnv(locals).DB);
    const now = new Date().toISOString();

    const familyId = crypto.randomUUID();
    const childId = crypto.randomUUID();

    const immunizationDueDate = d.immunizationStatus === 'pending_30d' ? addDaysIso(d.startDate, graceDays) : null;
    const annualReviewDate = addYearsIso(d.startDate, 1);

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
      billingFrequency: d.billingPlan ?? d.billingFrequency,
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
      billingPlan: d.billingPlan ?? d.billingFrequency,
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
      adminSignedName: locals.user!.name,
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
  const denied = requireDirector(locals);
  if (denied) return denied;
  const orgId = locals.organization!.id;
  const user = locals.user!;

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
  const compliance = resolveTenantCompliance(locals.tenantSettings);
  const today = todayIsoDate(compliance.timezone);
  const graceDays = compliance.pack.childHealth.immunizationGraceDays;
  const d = parsed.data;

  if (d.action === 'approve_enrollment') {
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
    if (d.classroom !== undefined) childUpdates.classroom = d.classroom;
    if (d.ageGroup !== undefined) childUpdates.ageGroup = d.ageGroup;
    if (d.billingPlan !== undefined) childUpdates.billingPlan = d.billingPlan;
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
        adminSignedName: d.adminReviewerName || user.name,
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

    if (d.fileCheck !== undefined || d.adminReviewerName !== undefined) {
      const now = new Date().toISOString();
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
              adminReviewerName: d.adminReviewerName || user.name,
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
            adminReviewerName: d.adminReviewerName || user.name,
            adminReviewedAt: today,
            annualReviewLogJson: '[]',
            createdAt: now,
            updatedAt: now,
          });
        }
      });
    }

    return Response.json({ ok: true });
  }

  if (d.action === 'save_application_review') {
    const [child] = await db
      .select()
      .from(children)
      .where(and(eq(children.id, d.childId), eq(children.organizationId, orgId)))
      .limit(1);
    if (!child) return Response.json({ error: 'Scholar not found.' }, { status: 404 });

    const now = new Date().toISOString();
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

    const now = new Date().toISOString();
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
      adminSignedName: user.name,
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
