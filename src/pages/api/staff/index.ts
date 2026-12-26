import { getWorkerEnv } from '@/lib/cf-env';
import type { APIRoute } from 'astro';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { getDb } from '@/db';
import { employees, staffComplianceLogs } from '@/db/schema';
import { todayIsoDate } from '@/lib/rules';

const StaffSchema = z.object({
  fullName: z.string().min(2),
  role: z.enum(['administrator', 'lead_teacher', 'assistant', 'child_care_staff', 'substitute', 'kitchen', 'office']),
  assignedClassroom: z.string().min(1),
  phone: z.string().min(7),
  email: z.string().email().optional().or(z.literal('')),
  hourlyRateDollars: z.coerce.number().positive(),
  kioskPin: z.string().regex(/^\d{4,6}$/),
  oprId: z.string().optional(),
  dcyPreliminaryApproved: z.boolean().default(false),
  dcyEligibleAlone: z.boolean().default(false),
  bciFbiStatus: z.enum(['pending', 'cleared', 'expired']).default('pending'),
  tbVerified: z.boolean().default(false),
  mmrTdapVerified: z.boolean().default(false),
  cprExpiresAt: z.string().optional(),
});

const PatchStaffSchema = z.object({
  employeeId: z.string().min(1),
  dcyPreliminaryApproved: z.boolean(),
  dcyEligibleAlone: z.boolean(),
  bciFbiStatus: z.enum(['pending', 'cleared', 'expired']),
  tbVerified: z.boolean(),
  cprExpiresAt: z.string().optional(),
  notes: z.string().optional(),
});

export const POST: APIRoute = async ({ request, locals }) => {
  if (!locals.organization || !locals.user) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const orgId = locals.organization.id;

  try {
    const parsed = StaffSchema.safeParse(await request.json());
    if (!parsed.success) {
      return Response.json({ error: 'Please check required employee fields.' }, { status: 400 });
    }

    const d = parsed.data;
    const db = getDb(getWorkerEnv(locals).DB);
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    const today = todayIsoDate();

    await db.insert(employees).values({
      id,
      organizationId: orgId,
      linkedUserId: null,
      fullName: d.fullName,
      role: d.role,
      assignedClassroom: d.assignedClassroom,
      phone: d.phone,
      email: d.email || null,
      hourlyRateCents: Math.round(d.hourlyRateDollars * 100),
      kioskPin: d.kioskPin,
      oprId: d.oprId || null,
      dcyPreliminaryApproved: d.dcyPreliminaryApproved,
      dcyEligibleAlone: d.dcyEligibleAlone,
      bciFbiStatus: d.bciFbiStatus,
      bciFbiDate: d.bciFbiStatus === 'cleared' ? today : null,
      tbVerified: d.tbVerified,
      mmrTdapVerified: d.mmrTdapVerified,
      cprExpiresAt: d.cprExpiresAt || null,
      eprpReviewedAt: null,
      handbookSignedAt: null,
      status: d.dcyPreliminaryApproved ? 'active' : 'onboarding',
      createdAt: now,
    });

    // Automatically write immutable initial compliance audit entry
    await db.insert(staffComplianceLogs).values({
      id: crypto.randomUUID(),
      organizationId: orgId,
      employeeId: id,
      category: 'background_check',
      status: d.dcyPreliminaryApproved ? 'verified' : 'pending',
      effectiveDate: today,
      expiresAt: d.cprExpiresAt || null,
      verifiedBy: locals.user.name,
      notes: `Initial onboarding file created (BCI/FBI: ${d.bciFbiStatus}, Eligible Alone: ${d.dcyEligibleAlone ? 'Yes' : 'No'})`,
      createdAt: now,
    });

    return Response.json({ ok: true, id });
  } catch (err) {
    console.error('Staff API error:', err);
    return Response.json({ error: 'Failed to add employee.' }, { status: 500 });
  }
};

export const PATCH: APIRoute = async ({ request, locals }) => {
  if (!locals.organization || !locals.user) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const orgId = locals.organization.id;

  const parsed = PatchStaffSchema.safeParse(await request.json());
  if (!parsed.success) {
    return Response.json({ error: 'Invalid compliance update.' }, { status: 400 });
  }

  const d = parsed.data;
  const db = getDb(getWorkerEnv(locals).DB);
  const today = todayIsoDate();
  const now = new Date().toISOString();

  await db
    .update(employees)
    .set({
      dcyPreliminaryApproved: d.dcyPreliminaryApproved,
      dcyEligibleAlone: d.dcyEligibleAlone,
      bciFbiStatus: d.bciFbiStatus,
      bciFbiDate: d.bciFbiStatus === 'cleared' ? today : undefined,
      tbVerified: d.tbVerified,
      cprExpiresAt: d.cprExpiresAt || undefined,
      status: d.dcyPreliminaryApproved ? 'active' : 'onboarding',
    })
    .where(and(eq(employees.id, d.employeeId), eq(employees.organizationId, orgId)));

  await db.insert(staffComplianceLogs).values({
    id: crypto.randomUUID(),
    organizationId: orgId,
    employeeId: d.employeeId,
    category: 'background_check',
    status: d.dcyPreliminaryApproved ? 'verified' : 'pending',
    effectiveDate: today,
    expiresAt: d.cprExpiresAt || null,
    verifiedBy: locals.user.name,
    notes: d.notes || `Updated clearances: Prelim=${d.dcyPreliminaryApproved}, Alone=${d.dcyEligibleAlone}, BCI/FBI=${d.bciFbiStatus}`,
    createdAt: now,
  });

  return Response.json({ ok: true });
};
