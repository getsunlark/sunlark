import { getWorkerEnv } from '@/lib/cf-env';
import type { APIRoute } from 'astro';
import { and, desc, eq, gte, isNull, lte, ne, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import { employees, employeeTimeLogs } from '@/db/schema';
import { createScopedDb, normalizeScopedRole, ScopedDbForbiddenError } from '@/db/scoped';
import { resolveTenantCompliance } from '@/lib/compliance';
import { todayIsoDate } from '@/lib/rules';
import { computeShiftTimestamps, formatTime24h, isOvernightShift } from '@/lib/staff-time';

const DateStrSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD date format.');
const TimeStrSchema = z.string().regex(/^\d{2}:\d{2}$/, 'Use HH:MM time format.');

const OptionalTimeSchema = z.preprocess(
  (v) => (v === '' || v === null || v === undefined ? undefined : v),
  TimeStrSchema.optional()
);

const NullableTimeSchema = z.preprocess(
  (v) => {
    if (v === undefined) return undefined;
    if (v === null || v === '') return null;
    return v;
  },
  TimeStrSchema.nullable().optional()
);

const CreateTimeLogSchema = z.object({
  employeeId: z.string().min(1),
  classroom: z.string().trim().min(1).max(80),
  shiftDate: DateStrSchema.optional(),
  clockInTime: OptionalTimeSchema,
  clockOutTime: OptionalTimeSchema,
  overnight: z.boolean().optional().default(false),
  clockInNow: z.boolean().optional().default(false),
  handoffNotes: z.string().trim().max(500).optional(),
});

const PatchTimeLogSchema = z.object({
  timeLogId: z.string().min(1),
  clockOutNow: z.boolean().optional().default(false),
  shiftDate: DateStrSchema.optional(),
  classroom: z.string().trim().min(1).max(80).optional(),
  clockInTime: TimeStrSchema.optional(),
  clockOutTime: NullableTimeSchema,
  overnight: z.boolean().optional(),
  handoffNotes: z.string().trim().max(500).nullable().optional(),
});

const DeleteTimeLogSchema = z.object({
  timeLogId: z.string().min(1),
});

function requireManagerContext(locals: App.Locals) {
  if (!locals.organization || !locals.user) {
    return { ok: false as const, response: Response.json({ error: 'Unauthorized' }, { status: 401 }) };
  }
  const role = normalizeScopedRole(locals.memberRole);
  if (role !== 'owner' && role !== 'admin') {
    return {
      ok: false as const,
      response: Response.json(
        { error: 'Forbidden: Site Manager / Administrator access required.' },
        { status: 403 }
      ),
    };
  }
  const scoped = createScopedDb(getWorkerEnv(locals).DB, {
    organizationId: locals.organization.id,
    role,
    userId: locals.user.id,
  });
  const timeZone = resolveTenantCompliance(locals.tenantSettings).timezone;
  return {
    ok: true as const,
    orgId: locals.organization.id,
    userName: locals.user.name,
    scoped,
    timeZone,
  };
}

export const GET: APIRoute = async ({ url, locals }) => {
  const ctx = requireManagerContext(locals);
  if (!ctx.ok) return ctx.response;

  try {
    const employeeId = url.searchParams.get('employeeId')?.trim() || '';
    const from = url.searchParams.get('from')?.trim() || '';
    const to = url.searchParams.get('to')?.trim() || '';
    const rawLimit = Number(url.searchParams.get('limit') || '100');
    const limit = Number.isFinite(rawLimit) ? Math.min(500, Math.max(1, Math.floor(rawLimit))) : 100;

    const filters: Array<SQL | undefined> = [];
    if (employeeId) filters.push(eq(employeeTimeLogs.employeeId, employeeId));
    if (from && /^\d{4}-\d{2}-\d{2}$/.test(from)) filters.push(gte(employeeTimeLogs.shiftDate, from));
    if (to && /^\d{4}-\d{2}-\d{2}$/.test(to)) filters.push(lte(employeeTimeLogs.shiftDate, to));

    const rows = await ctx.scoped
      .read('employee_time_logs')
      .select({
        id: employeeTimeLogs.id,
        employeeId: employeeTimeLogs.employeeId,
        employeeName: employees.fullName,
        employeeRole: employees.role,
        shiftDate: employeeTimeLogs.shiftDate,
        clockInAt: employeeTimeLogs.clockInAt,
        clockOutAt: employeeTimeLogs.clockOutAt,
        classroom: employeeTimeLogs.classroom,
        handoffNotes: employeeTimeLogs.handoffNotes,
        totalMinutes: employeeTimeLogs.totalMinutes,
        source: employeeTimeLogs.source,
        loggedBy: employeeTimeLogs.loggedBy,
        updatedBy: employeeTimeLogs.updatedBy,
        updatedAt: employeeTimeLogs.updatedAt,
      })
      .from(employeeTimeLogs)
      .innerJoin(employees, eq(employeeTimeLogs.employeeId, employees.id))
      .where(ctx.scoped.orgScope(employeeTimeLogs, ...filters))
      .orderBy(desc(employeeTimeLogs.shiftDate), desc(employeeTimeLogs.clockInAt))
      .limit(limit);

    return Response.json({ ok: true, timezone: ctx.timeZone, logs: rows });
  } catch (err) {
    if (err instanceof ScopedDbForbiddenError) {
      return Response.json({ error: err.message }, { status: 403 });
    }
    console.error('Time logs GET error:', err);
    return Response.json({ error: 'Failed to load staff time logs.' }, { status: 500 });
  }
};

export const POST: APIRoute = async ({ request, locals }) => {
  const ctx = requireManagerContext(locals);
  if (!ctx.ok) return ctx.response;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: 'Invalid JSON body.' }, { status: 400 });
  }

  const parsed = CreateTimeLogSchema.safeParse(body);
  if (!parsed.success) {
    return Response.json(
      { error: parsed.error.issues[0]?.message || 'Please check the required shift fields.' },
      { status: 400 }
    );
  }

  try {
    const d = parsed.data;

    const [emp] = await ctx.scoped
      .read('employees')
      .select({ id: employees.id, fullName: employees.fullName })
      .from(employees)
      .where(ctx.scoped.orgScope(employees, eq(employees.id, d.employeeId)))
      .limit(1);

    if (!emp) {
      return Response.json({ error: 'Employee not found.' }, { status: 404 });
    }

    let shiftDate: string;
    let clockInAt: string;
    let clockOutAt: string | null;
    let totalMinutes: number;

    if (d.clockInNow) {
      const [openShift] = await ctx.scoped
        .read('employee_time_logs')
        .select({ id: employeeTimeLogs.id })
        .from(employeeTimeLogs)
        .where(
          ctx.scoped.orgScope(
            employeeTimeLogs,
            eq(employeeTimeLogs.employeeId, emp.id),
            isNull(employeeTimeLogs.clockOutAt)
          )
        )
        .limit(1);

      if (openShift) {
        return Response.json(
          {
            error: `${emp.fullName} already has an open shift. Clock out or edit the active shift first.`,
          },
          { status: 409 }
        );
      }

      const now = new Date();
      shiftDate = todayIsoDate(ctx.timeZone, now);
      clockInAt = now.toISOString();
      clockOutAt = null;
      totalMinutes = 0;
    } else {
      if (!d.shiftDate || !d.clockInTime) {
        return Response.json(
          { error: 'Shift date and clock-in time are required.' },
          { status: 400 }
        );
      }

      if (!d.clockOutTime) {
        const [openShift] = await ctx.scoped
          .read('employee_time_logs')
          .select({ id: employeeTimeLogs.id })
          .from(employeeTimeLogs)
          .where(
            ctx.scoped.orgScope(
              employeeTimeLogs,
              eq(employeeTimeLogs.employeeId, emp.id),
              isNull(employeeTimeLogs.clockOutAt)
            )
          )
          .limit(1);

        if (openShift) {
          return Response.json(
            {
              error: `${emp.fullName} already has an open shift. Enter a clock-out time or close the active shift first.`,
            },
            { status: 409 }
          );
        }
      }

      const computed = computeShiftTimestamps({
        shiftDate: d.shiftDate,
        clockInTime: d.clockInTime,
        clockOutTime: d.clockOutTime ?? null,
        overnight: d.overnight,
        timeZone: ctx.timeZone,
      });

      if (!computed.ok) {
        return Response.json({ error: computed.error }, { status: 400 });
      }

      shiftDate = computed.shiftDate;
      clockInAt = computed.clockInAt;
      clockOutAt = computed.clockOutAt;
      totalMinutes = computed.totalMinutes;
    }

    const id = crypto.randomUUID();
    await ctx.scoped.write('employee_time_logs').insert(employeeTimeLogs).values({
      id,
      organizationId: ctx.orgId,
      employeeId: emp.id,
      shiftDate,
      clockInAt,
      clockOutAt,
      classroom: d.classroom,
      handoffNotes: d.handoffNotes || null,
      totalMinutes,
      source: 'manual',
      loggedBy: ctx.userName,
      updatedBy: null,
      updatedAt: null,
    });

    return Response.json({
      ok: true,
      id,
      shiftDate,
      clockInAt,
      clockOutAt,
      totalMinutes,
      classroom: d.classroom,
      source: 'manual',
      loggedBy: ctx.userName,
    });
  } catch (err) {
    if (err instanceof ScopedDbForbiddenError) {
      return Response.json({ error: err.message }, { status: 403 });
    }
    console.error('Time logs POST error:', err);
    return Response.json({ error: 'Failed to log staff hours.' }, { status: 500 });
  }
};

export const PATCH: APIRoute = async ({ request, locals }) => {
  const ctx = requireManagerContext(locals);
  if (!ctx.ok) return ctx.response;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: 'Invalid JSON body.' }, { status: 400 });
  }

  const parsed = PatchTimeLogSchema.safeParse(body);
  if (!parsed.success) {
    return Response.json(
      { error: parsed.error.issues[0]?.message || 'Please check the shift update fields.' },
      { status: 400 }
    );
  }

  try {
    const d = parsed.data;
    const [existing] = await ctx.scoped
      .read('employee_time_logs')
      .select()
      .from(employeeTimeLogs)
      .where(ctx.scoped.orgScope(employeeTimeLogs, eq(employeeTimeLogs.id, d.timeLogId)))
      .limit(1);

    if (!existing) {
      return Response.json({ error: 'Shift record not found.' }, { status: 404 });
    }

    const now = new Date();
    const nowIso = now.toISOString();

    if (d.clockOutNow) {
      if (existing.clockOutAt) {
        return Response.json({ error: 'This shift is already clocked out.' }, { status: 409 });
      }
      const totalMinutes = Math.max(
        1,
        Math.round((now.getTime() - new Date(existing.clockInAt).getTime()) / 60000)
      );
      const handoffNotes =
        d.handoffNotes === undefined ? existing.handoffNotes : d.handoffNotes || null;

      await ctx.scoped
        .write('employee_time_logs')
        .update(employeeTimeLogs)
        .set({
          clockOutAt: nowIso,
          totalMinutes,
          handoffNotes,
          updatedBy: ctx.userName,
          updatedAt: nowIso,
        })
        .where(and(eq(employeeTimeLogs.id, existing.id), eq(employeeTimeLogs.organizationId, ctx.orgId)));

      return Response.json({
        ok: true,
        id: existing.id,
        shiftDate: existing.shiftDate,
        clockInAt: existing.clockInAt,
        clockOutAt: nowIso,
        totalMinutes,
        classroom: existing.classroom,
        updatedBy: ctx.userName,
      });
    }

    const nextShiftDate = d.shiftDate ?? existing.shiftDate;
    const nextClassroom = d.classroom ?? existing.classroom;
    const nextClockInTime = d.clockInTime ?? formatTime24h(existing.clockInAt, ctx.timeZone);
    const hasExplicitClockOutKey = Object.prototype.hasOwnProperty.call(
      body as Record<string, unknown>,
      'clockOutTime'
    );
    const nextClockOutTime = hasExplicitClockOutKey
      ? d.clockOutTime ?? null
      : existing.clockOutAt
        ? formatTime24h(existing.clockOutAt, ctx.timeZone)
        : null;
    const nextOvernight =
      d.overnight !== undefined
        ? d.overnight
        : !hasExplicitClockOutKey && isOvernightShift(existing.shiftDate, existing.clockOutAt, ctx.timeZone);

    if (!nextClockOutTime) {
      const [otherOpen] = await ctx.scoped
        .read('employee_time_logs')
        .select({ id: employeeTimeLogs.id })
        .from(employeeTimeLogs)
        .where(
          ctx.scoped.orgScope(
            employeeTimeLogs,
            eq(employeeTimeLogs.employeeId, existing.employeeId),
            isNull(employeeTimeLogs.clockOutAt),
            ne(employeeTimeLogs.id, existing.id)
          )
        )
        .limit(1);

      if (otherOpen) {
        return Response.json(
          { error: 'This employee already has another open shift. Close it before clearing clock-out.' },
          { status: 409 }
        );
      }
    }

    const computed = computeShiftTimestamps({
      shiftDate: nextShiftDate,
      clockInTime: nextClockInTime,
      clockOutTime: nextClockOutTime,
      overnight: nextOvernight,
      timeZone: ctx.timeZone,
    });

    if (!computed.ok) {
      return Response.json({ error: computed.error }, { status: 400 });
    }

    const nextNotes =
      d.handoffNotes === undefined ? existing.handoffNotes : d.handoffNotes || null;

    await ctx.scoped
      .write('employee_time_logs')
      .update(employeeTimeLogs)
      .set({
        shiftDate: computed.shiftDate,
        clockInAt: computed.clockInAt,
        clockOutAt: computed.clockOutAt,
        totalMinutes: computed.totalMinutes,
        classroom: nextClassroom,
        handoffNotes: nextNotes,
        updatedBy: ctx.userName,
        updatedAt: nowIso,
      })
      .where(and(eq(employeeTimeLogs.id, existing.id), eq(employeeTimeLogs.organizationId, ctx.orgId)));

    return Response.json({
      ok: true,
      id: existing.id,
      shiftDate: computed.shiftDate,
      clockInAt: computed.clockInAt,
      clockOutAt: computed.clockOutAt,
      totalMinutes: computed.totalMinutes,
      classroom: nextClassroom,
      updatedBy: ctx.userName,
    });
  } catch (err) {
    if (err instanceof ScopedDbForbiddenError) {
      return Response.json({ error: err.message }, { status: 403 });
    }
    console.error('Time logs PATCH error:', err);
    return Response.json({ error: 'Failed to update staff shift.' }, { status: 500 });
  }
};

export const DELETE: APIRoute = async ({ request, locals }) => {
  const ctx = requireManagerContext(locals);
  if (!ctx.ok) return ctx.response;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: 'Invalid JSON body.' }, { status: 400 });
  }

  const parsed = DeleteTimeLogSchema.safeParse(body);
  if (!parsed.success) {
    return Response.json({ error: 'Please provide a valid timeLogId.' }, { status: 400 });
  }

  try {
    const [existing] = await ctx.scoped
      .read('employee_time_logs')
      .select({ id: employeeTimeLogs.id })
      .from(employeeTimeLogs)
      .where(ctx.scoped.orgScope(employeeTimeLogs, eq(employeeTimeLogs.id, parsed.data.timeLogId)))
      .limit(1);

    if (!existing) {
      return Response.json({ error: 'Shift record not found.' }, { status: 404 });
    }

    await ctx.scoped
      .write('employee_time_logs')
      .delete(employeeTimeLogs)
      .where(ctx.scoped.orgScope(employeeTimeLogs, eq(employeeTimeLogs.id, existing.id)));

    return Response.json({ ok: true, id: existing.id });
  } catch (err) {
    if (err instanceof ScopedDbForbiddenError) {
      return Response.json({ error: err.message }, { status: 403 });
    }
    console.error('Time logs DELETE error:', err);
    return Response.json({ error: 'Failed to delete staff shift.' }, { status: 500 });
  }
};
