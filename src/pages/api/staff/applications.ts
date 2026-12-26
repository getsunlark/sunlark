import { getWorkerEnv } from '@/lib/cf-env';
import type { APIRoute } from 'astro';
import { and, desc, eq } from 'drizzle-orm';
import { z } from 'zod';
import { getDb } from '@/db';
import { jobApplications } from '@/db/hiring-schema';
import { employees, staffComplianceLogs } from '@/db/schema';
import { todayIsoDate } from '@/lib/rules';

const ALLOWED_ADMIN_ROLES = new Set(['owner', 'admin']);

const UpdateStatusSchema = z.object({
  action: z.literal('update_status'),
  applicationId: z.string().min(1),
  status: z.enum(['new', 'interviewing', 'declined']),
  interviewDate: z.string().trim().max(40).optional().nullable(),
  adminNotes: z.string().trim().max(1500).optional().nullable(),
});

const HireApplicantSchema = z.object({
  action: z.literal('hire'),
  applicationId: z.string().min(1),
  role: z
    .enum([
      'administrator',
      'lead_teacher',
      'assistant',
      'child_care_staff',
      'substitute',
      'kitchen',
      'office',
    ])
    .default('child_care_staff'),
  assignedClassroom: z.string().trim().min(1, 'Assigned classroom is required'),
  hourlyRateDollars: z.coerce.number().positive('Hourly rate must be greater than $0'),
  kioskPin: z.string().regex(/^\d{4}$/, 'Kiosk PIN must be exactly 4 digits'),
  adminNotes: z.string().trim().max(1500).optional().nullable(),
});

const PatchApplicationSchema = z.discriminatedUnion('action', [
  UpdateStatusSchema,
  HireApplicantSchema,
]);

function requireAdmin(locals: App.Locals): Response | null {
  if (!locals.organization || !locals.user) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }
  if (!locals.memberRole || !ALLOWED_ADMIN_ROLES.has(locals.memberRole)) {
    return Response.json(
      { error: 'Forbidden: Administrator or Owner access required.' },
      { status: 403 }
    );
  }
  return null;
}

export const GET: APIRoute = async ({ request, locals }) => {
  const denied = requireAdmin(locals);
  if (denied) return denied;

  const orgId = locals.organization!.id;
  const db = getDb(getWorkerEnv(locals).DB);
  const url = new URL(request.url);
  const statusFilter = url.searchParams.get('status');

  const validStatuses = new Set(['new', 'interviewing', 'hired', 'declined']);
  const rows =
    statusFilter && validStatuses.has(statusFilter)
      ? await db
          .select()
          .from(jobApplications)
          .where(
            and(
              eq(jobApplications.organizationId, orgId),
              eq(
                jobApplications.status,
                statusFilter as 'new' | 'interviewing' | 'hired' | 'declined'
              )
            )
          )
          .orderBy(desc(jobApplications.createdAt))
      : await db
          .select()
          .from(jobApplications)
          .where(eq(jobApplications.organizationId, orgId))
          .orderBy(desc(jobApplications.createdAt));

  return Response.json({ ok: true, applications: rows });
};

export const PATCH: APIRoute = async ({ request, locals }) => {
  const denied = requireAdmin(locals);
  if (denied) return denied;

  const orgId = locals.organization!.id;
  const db = getDb(getWorkerEnv(locals).DB);

  let rawBody: unknown;
  try {
    rawBody = await request.json();
  } catch {
    return Response.json({ error: 'Invalid JSON request body.' }, { status: 400 });
  }

  const parsed = PatchApplicationSchema.safeParse(rawBody);
  if (!parsed.success) {
    const firstIssue = parsed.error.issues[0];
    return Response.json(
      { error: firstIssue?.message || 'Invalid application update payload.' },
      { status: 400 }
    );
  }

  const d = parsed.data;

  // Verify the application belongs to the active organization
  const [app] = await db
    .select()
    .from(jobApplications)
    .where(and(eq(jobApplications.id, d.applicationId), eq(jobApplications.organizationId, orgId)))
    .limit(1);

  if (!app) {
    return Response.json({ error: 'Application not found.' }, { status: 404 });
  }

  if (d.action === 'update_status') {
    if (app.status === 'hired') {
      return Response.json(
        { error: 'Hired applications cannot be reverted from here.' },
        { status: 409 }
      );
    }

    await db
      .update(jobApplications)
      .set({
        status: d.status,
        interviewDate: d.interviewDate !== undefined ? d.interviewDate || null : app.interviewDate,
        adminNotes: d.adminNotes !== undefined ? d.adminNotes || null : app.adminNotes,
      })
      .where(and(eq(jobApplications.id, app.id), eq(jobApplications.organizationId, orgId)));

    return Response.json({ ok: true, applicationId: app.id, status: d.status });
  }

  // action === 'hire' — 1-click Hire -> Start Onboarding
  if (app.status === 'hired' && app.hiredEmployeeId) {
    return Response.json(
      { error: 'This applicant has already been hired into onboarding.' },
      { status: 409 }
    );
  }

  const now = new Date().toISOString();
  const today = todayIsoDate();
  const employeeId = crypto.randomUUID();
  const hourlyRateCents = Math.round(d.hourlyRateDollars * 100);

  await db.insert(employees).values({
    id: employeeId,
    organizationId: orgId,
    linkedUserId: null,
    fullName: app.fullLegalName,
    role: d.role,
    assignedClassroom: d.assignedClassroom,
    phone: app.phone,
    email: app.email,
    hourlyRateCents,
    kioskPin: d.kioskPin,
    oprId: null,
    dcyPreliminaryApproved: false,
    dcyEligibleAlone: false,
    bciFbiStatus: 'pending',
    bciFbiDate: null,
    tbVerified: false,
    mmrTdapVerified: false,
    cprExpiresAt: app.cprExpiresAt || null,
    eprpReviewedAt: null,
    handbookSignedAt: null,
    status: 'onboarding',
    createdAt: now,
  });

  await db.insert(staffComplianceLogs).values({
    id: crypto.randomUUID(),
    organizationId: orgId,
    employeeId,
    category: 'background_check',
    status: 'pending',
    effectiveDate: today,
    expiresAt: app.cprExpiresAt || null,
    verifiedBy: locals.user!.name,
    notes: `Hired from online employment application (${app.fullLegalName}). Onboarding file started — awaiting Ohio DCY preliminary approval, BCI/FBI clearance, and OPR verification.${d.adminNotes ? ` Notes: ${d.adminNotes}` : ''}`,
    createdAt: now,
  });

  await db
    .update(jobApplications)
    .set({
      status: 'hired',
      hiredEmployeeId: employeeId,
      adminNotes: d.adminNotes !== undefined ? d.adminNotes || app.adminNotes : app.adminNotes,
    })
    .where(and(eq(jobApplications.id, app.id), eq(jobApplications.organizationId, orgId)));

  return Response.json({
    ok: true,
    applicationId: app.id,
    employeeId,
    status: 'hired',
  });
};
