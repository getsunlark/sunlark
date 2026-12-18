import { getWorkerEnv } from '@/lib/cf-env';
import type { APIRoute } from 'astro';
import { desc, eq } from 'drizzle-orm';
import { getDb } from '@/db';
import { employees, staffComplianceLogs } from '@/db/schema';
import { todayIsoDate } from '@/lib/rules';

export const GET: APIRoute = async ({ locals }) => {
  if (!locals.organization) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const orgId = locals.organization.id;
  const db = getDb(getWorkerEnv(locals).DB);

  const logs = await db
    .select({
      employeeName: employees.fullName,
      role: employees.role,
      oprId: employees.oprId,
      category: staffComplianceLogs.category,
      status: staffComplianceLogs.status,
      effectiveDate: staffComplianceLogs.effectiveDate,
      expiresAt: staffComplianceLogs.expiresAt,
      verifiedBy: staffComplianceLogs.verifiedBy,
      notes: staffComplianceLogs.notes,
      loggedAt: staffComplianceLogs.createdAt,
    })
    .from(staffComplianceLogs)
    .innerJoin(employees, eq(staffComplianceLogs.employeeId, employees.id))
    .where(eq(staffComplianceLogs.organizationId, orgId))
    .orderBy(desc(staffComplianceLogs.effectiveDate));

  const header = 'Employee,Role,OPR ID,Compliance Category,Status,Effective Date,Expires At,Verified By,Notes,Logged At';
  const rows = logs.map((l) =>
    [
      `"${l.employeeName}"`,
      l.role,
      l.oprId ?? '',
      l.category,
      l.status,
      l.effectiveDate,
      l.expiresAt ?? '',
      `"${l.verifiedBy}"`,
      `"${(l.notes ?? '').replace(/"/g, '""')}"`,
      l.loggedAt,
    ].join(',')
  );

  return new Response([header, ...rows].join('\n'), {
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="${locals.organization.slug}-state-compliance-log-${todayIsoDate()}.csv"`,
    },
  });
};
