import { getWorkerEnv } from '@/lib/cf-env';
import type { APIRoute } from 'astro';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { getDb } from '@/db';
import { employees, staffComplianceLogs } from '@/db/schema';
import { todayIsoDate } from '@/lib/rules';

const ComplianceLogSchema = z.object({
  employeeId: z.string().min(1),
  category: z.enum([
    'background_check',
    'opr_verification',
    'cpr_first_aid',
    'tb_immunization',
    'eprp_annual',
    'handbook',
    'training',
  ]),
  status: z.enum(['verified', 'pending', 'expired', 'revoked']).default('verified'),
  effectiveDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).default(todayIsoDate()),
  expiresAt: z.string().optional(),
  notes: z.string().min(2),
});

export const POST: APIRoute = async ({ request, locals }) => {
  if (!locals.organization || !locals.user) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const parsed = ComplianceLogSchema.safeParse(await request.json());
  if (!parsed.success) {
    return Response.json({ error: 'Invalid state compliance log entry.' }, { status: 400 });
  }

  const d = parsed.data;
  const db = getDb(getWorkerEnv(locals).DB);
  const orgId = locals.organization.id;

  const [emp] = await db
    .select()
    .from(employees)
    .where(and(eq(employees.id, d.employeeId), eq(employees.organizationId, orgId)))
    .limit(1);
  if (!emp) return Response.json({ error: 'Employee not found.' }, { status: 404 });

  const id = crypto.randomUUID();
  await db.insert(staffComplianceLogs).values({
    id,
    organizationId: orgId,
    employeeId: emp.id,
    category: d.category,
    status: d.status,
    effectiveDate: d.effectiveDate,
    expiresAt: d.expiresAt || null,
    verifiedBy: locals.user.name,
    notes: d.notes,
    createdAt: new Date().toISOString(),
  });

  // Keep employee summary fields in sync when verifying key milestones
  if (d.status === 'verified') {
    if (d.category === 'cpr_first_aid' && d.expiresAt) {
      await db.update(employees).set({ cprExpiresAt: d.expiresAt }).where(eq(employees.id, emp.id));
    } else if (d.category === 'eprp_annual') {
      await db.update(employees).set({ eprpReviewedAt: d.effectiveDate }).where(eq(employees.id, emp.id));
    } else if (d.category === 'handbook') {
      await db.update(employees).set({ handbookSignedAt: d.effectiveDate }).where(eq(employees.id, emp.id));
    } else if (d.category === 'tb_immunization') {
      await db.update(employees).set({ tbVerified: true, mmrTdapVerified: true }).where(eq(employees.id, emp.id));
    }
  }

  return Response.json({ ok: true, id });
};
