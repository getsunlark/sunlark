import { getWorkerEnv } from '@/lib/cf-env';
import type { APIRoute } from 'astro';
import { desc, eq } from 'drizzle-orm';
import { getDb } from '@/db';
import { employees, employeeTimeLogs } from '@/db/schema';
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
      hourlyRateCents: employees.hourlyRateCents,
      shiftDate: employeeTimeLogs.shiftDate,
      classroom: employeeTimeLogs.classroom,
      clockInAt: employeeTimeLogs.clockInAt,
      clockOutAt: employeeTimeLogs.clockOutAt,
      totalMinutes: employeeTimeLogs.totalMinutes,
      handoffNotes: employeeTimeLogs.handoffNotes,
    })
    .from(employeeTimeLogs)
    .innerJoin(employees, eq(employeeTimeLogs.employeeId, employees.id))
    .where(eq(employeeTimeLogs.organizationId, orgId))
    .orderBy(desc(employeeTimeLogs.shiftDate));

  const header = 'Employee,Role,Shift Date,Classroom,Clock In,Clock Out,Hours,Hourly Rate ($),Gross Est ($),Handoff Notes';
  const rows = logs.map((l) => {
    const hours = (l.totalMinutes / 60).toFixed(2);
    const rate = (l.hourlyRateCents / 100).toFixed(2);
    const gross = (((l.totalMinutes / 60) * l.hourlyRateCents) / 100).toFixed(2);
    return [
      `"${l.employeeName}"`,
      l.role,
      l.shiftDate,
      `"${l.classroom}"`,
      l.clockInAt,
      l.clockOutAt ?? 'ACTIVE',
      hours,
      rate,
      gross,
      `"${(l.handoffNotes ?? '').replace(/"/g, '""')}"`,
    ].join(',');
  });

  return new Response([header, ...rows].join('\n'), {
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="${locals.organization.slug}-payroll-${todayIsoDate()}.csv"`,
    },
  });
};
