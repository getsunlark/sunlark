import { getWorkerEnv } from '@/lib/cf-env';
import type { APIRoute } from 'astro';
import { desc, eq } from 'drizzle-orm';
import { employees, employeeTimeLogs } from '@/db/schema';
import { createScopedDb, normalizeScopedRole, ScopedDbForbiddenError } from '@/db/scoped';
import { resolveTenantCompliance } from '@/lib/compliance';
import { todayIsoDate } from '@/lib/rules';

function csvCell(value: string | number | null | undefined): string {
  const str = value === null || value === undefined ? '' : String(value);
  return `"${str.replace(/"/g, '""')}"`;
}

export const GET: APIRoute = async ({ locals }) => {
  if (!locals.organization || !locals.user) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const role = normalizeScopedRole(locals.memberRole);
  if (role !== 'owner' && role !== 'admin') {
    return Response.json(
      { error: 'Forbidden: Site Manager / Administrator access required.' },
      { status: 403 }
    );
  }

  try {
    const scoped = createScopedDb(getWorkerEnv(locals).DB, {
      organizationId: locals.organization.id,
      role,
      userId: locals.user.id,
    });
    const timeZone = resolveTenantCompliance(locals.tenantSettings).timezone;

    const logs = await scoped
      .read('employee_time_logs')
      .select({
        employeeName: employees.fullName,
        role: employees.role,
        hourlyRateCents: employees.hourlyRateCents,
        shiftDate: employeeTimeLogs.shiftDate,
        classroom: employeeTimeLogs.classroom,
        clockInAt: employeeTimeLogs.clockInAt,
        clockOutAt: employeeTimeLogs.clockOutAt,
        totalMinutes: employeeTimeLogs.totalMinutes,
        source: employeeTimeLogs.source,
        loggedBy: employeeTimeLogs.loggedBy,
        updatedBy: employeeTimeLogs.updatedBy,
        handoffNotes: employeeTimeLogs.handoffNotes,
      })
      .from(employeeTimeLogs)
      .innerJoin(employees, eq(employeeTimeLogs.employeeId, employees.id))
      .where(scoped.orgScope(employeeTimeLogs))
      .orderBy(desc(employeeTimeLogs.shiftDate));

    const header =
      'Employee,Role,Shift Date,Classroom,Clock In,Clock Out,Hours,Hourly Rate ($),Gross Est ($),Source,Logged / Edited By,Handoff Notes';
    const rows = logs.map((l) => {
      const hours = (l.totalMinutes / 60).toFixed(2);
      const rate = (l.hourlyRateCents / 100).toFixed(2);
      const gross = (((l.totalMinutes / 60) * l.hourlyRateCents) / 100).toFixed(2);
      const auditBy = l.updatedBy
        ? l.loggedBy && l.loggedBy !== l.updatedBy
          ? `${l.loggedBy} (edited by ${l.updatedBy})`
          : l.loggedBy
            ? `${l.loggedBy} (edited)`
            : `Edited by ${l.updatedBy}`
        : l.loggedBy ?? '';
      return [
        csvCell(l.employeeName),
        csvCell(l.role),
        csvCell(l.shiftDate),
        csvCell(l.classroom),
        csvCell(l.clockInAt),
        csvCell(l.clockOutAt ?? 'ACTIVE'),
        hours,
        rate,
        gross,
        csvCell(l.source ?? 'kiosk'),
        csvCell(auditBy),
        csvCell(l.handoffNotes ?? ''),
      ].join(',');
    });

    return new Response([header, ...rows].join('\n'), {
      headers: {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="${locals.organization.slug}-payroll-${todayIsoDate(timeZone)}.csv"`,
      },
    });
  } catch (err) {
    if (err instanceof ScopedDbForbiddenError) {
      return Response.json({ error: err.message }, { status: 403 });
    }
    console.error('Export payroll error:', err);
    return Response.json({ error: 'Failed to export payroll CSV.' }, { status: 500 });
  }
};
