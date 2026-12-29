import { getWorkerEnv } from '@/lib/cf-env';
import type { APIRoute } from 'astro';
import { and, desc, eq, gte, isNull, lte, ne, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import { attendanceAgreements, attendanceLogs, children, families } from '@/db/schema';
import { createScopedDb, normalizeScopedRole, ScopedDbForbiddenError } from '@/db/scoped';
import {
  computeAttendanceDurationMinutes,
  computeStrikeDelta,
  evaluateChildCheckoutPolicy,
  resolveScheduledLatestPickup,
} from '@/lib/attendance-time';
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

const CreateAttendanceLogSchema = z.object({
  childId: z.string().min(1),
  serviceDate: DateStrSchema.optional(),
  checkInTime: OptionalTimeSchema,
  checkOutTime: OptionalTimeSchema,
  overnight: z.boolean().optional().default(false),
  checkInNow: z.boolean().optional().default(false),
  dropOffBy: z.string().trim().max(120).optional(),
  pickUpBy: z.string().trim().max(120).optional(),
  notes: z.string().trim().max(500).optional(),
});

const PatchAttendanceLogSchema = z.object({
  logId: z.string().min(1),
  checkOutNow: z.boolean().optional().default(false),
  serviceDate: DateStrSchema.optional(),
  checkInTime: TimeStrSchema.optional(),
  checkOutTime: NullableTimeSchema,
  overnight: z.boolean().optional(),
  dropOffBy: z.string().trim().max(120).nullable().optional(),
  pickUpBy: z.string().trim().max(120).nullable().optional(),
  notes: z.string().trim().max(500).nullable().optional(),
});

const DeleteAttendanceLogSchema = z.object({
  logId: z.string().min(1),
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
  const licensedCapacity = locals.tenantSettings?.licensedCapacity ?? 49;
  const lateStrikeMinutes = locals.tenantSettings?.lateStrikeMinutes ?? 60;
  return {
    ok: true as const,
    orgId: locals.organization.id,
    userName: locals.user.name,
    scoped,
    timeZone,
    licensedCapacity,
    lateStrikeMinutes,
  };
}

async function applyStrikeDelta(
  scoped: ReturnType<typeof createScopedDb>,
  orgId: string,
  childId: string,
  delta: number
) {
  if (delta === 0) return;
  const [child] = await scoped
    .read('children')
    .select({ id: children.id, late60MinStrikes: children.late60MinStrikes })
    .from(children)
    .where(scoped.orgScope(children, eq(children.id, childId)))
    .limit(1);
  if (!child) return;
  const nextStrikes = Math.max(0, child.late60MinStrikes + delta);
  if (nextStrikes !== child.late60MinStrikes) {
    await scoped
      .write('children')
      .update(children)
      .set({ late60MinStrikes: nextStrikes })
      .where(and(eq(children.id, child.id), eq(children.organizationId, orgId)));
  }
}

export const GET: APIRoute = async ({ url, locals }) => {
  const ctx = requireManagerContext(locals);
  if (!ctx.ok) return ctx.response;

  try {
    const childId = url.searchParams.get('childId')?.trim() || '';
    const from = url.searchParams.get('from')?.trim() || '';
    const to = url.searchParams.get('to')?.trim() || '';
    const openOnly = url.searchParams.get('openOnly') === 'true';
    const rawLimit = Number(url.searchParams.get('limit') || '100');
    const limit = Number.isFinite(rawLimit) ? Math.min(500, Math.max(1, Math.floor(rawLimit))) : 100;

    const filters: Array<SQL | undefined> = [];
    if (childId) filters.push(eq(attendanceLogs.childId, childId));
    if (from && /^\d{4}-\d{2}-\d{2}$/.test(from)) filters.push(gte(attendanceLogs.serviceDate, from));
    if (to && /^\d{4}-\d{2}-\d{2}$/.test(to)) filters.push(lte(attendanceLogs.serviceDate, to));
    if (openOnly) {
      filters.push(isNull(attendanceLogs.checkOutAt));
      filters.push(isNull(attendanceLogs.absentType));
    }

    const rows = await ctx.scoped
      .read('attendance_logs')
      .select({
        id: attendanceLogs.id,
        childId: attendanceLogs.childId,
        childName: children.fullLegalName,
        classroom: children.classroom,
        serviceDate: attendanceLogs.serviceDate,
        checkInAt: attendanceLogs.checkInAt,
        checkOutAt: attendanceLogs.checkOutAt,
        dropOffBy: attendanceLogs.dropOffBy,
        pickUpBy: attendanceLogs.pickUpBy,
        source: attendanceLogs.source,
        scheduledLatestPickup: attendanceLogs.scheduledLatestPickup,
        lateMinutes: attendanceLogs.lateMinutes,
        lateFeeApplied: attendanceLogs.lateFeeApplied,
        late60MinStrike: attendanceLogs.late60MinStrike,
        absentType: attendanceLogs.absentType,
        notes: attendanceLogs.notes,
        loggedBy: attendanceLogs.loggedBy,
        updatedBy: attendanceLogs.updatedBy,
        updatedAt: attendanceLogs.updatedAt,
      })
      .from(attendanceLogs)
      .innerJoin(children, eq(attendanceLogs.childId, children.id))
      .where(ctx.scoped.orgScope(attendanceLogs, ...filters))
      .orderBy(desc(attendanceLogs.serviceDate), desc(attendanceLogs.checkInAt))
      .limit(limit);

    return Response.json({ ok: true, timezone: ctx.timeZone, logs: rows });
  } catch (err) {
    if (err instanceof ScopedDbForbiddenError) {
      return Response.json({ error: err.message }, { status: 403 });
    }
    console.error('Attendance logs GET error:', err);
    return Response.json({ error: 'Failed to load attendance logs.' }, { status: 500 });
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

  const parsed = CreateAttendanceLogSchema.safeParse(body);
  if (!parsed.success) {
    return Response.json(
      { error: parsed.error.issues[0]?.message || 'Please check the required attendance fields.' },
      { status: 400 }
    );
  }

  try {
    const d = parsed.data;

    const [child] = await ctx.scoped
      .read('children')
      .select({
        id: children.id,
        familyId: children.familyId,
        fullLegalName: children.fullLegalName,
      })
      .from(children)
      .where(ctx.scoped.orgScope(children, eq(children.id, d.childId)))
      .limit(1);

    if (!child) {
      return Response.json({ error: 'Scholar not found.' }, { status: 404 });
    }

    const [family] = await ctx.scoped
      .read('families')
      .select({ primaryGuardianName: families.primaryGuardianName })
      .from(families)
      .where(ctx.scoped.orgScope(families, eq(families.id, child.familyId)))
      .limit(1);

    let serviceDate: string;
    let checkInAt: string;
    let checkOutAt: string | null;
    let totalMinutes: number;

    if (d.checkInNow) {
      const now = new Date();
      serviceDate = todayIsoDate(ctx.timeZone, now);
      checkInAt = now.toISOString();
      checkOutAt = null;
      totalMinutes = 0;
    } else {
      if (!d.serviceDate || !d.checkInTime) {
        return Response.json(
          { error: 'Service date and drop-off time are required.' },
          { status: 400 }
        );
      }

      const computed = computeShiftTimestamps({
        shiftDate: d.serviceDate,
        clockInTime: d.checkInTime,
        clockOutTime: d.checkOutTime ?? null,
        overnight: d.overnight,
        timeZone: ctx.timeZone,
      });

      if (!computed.ok) {
        return Response.json({ error: computed.error }, { status: 400 });
      }

      serviceDate = computed.shiftDate;
      checkInAt = computed.clockInAt;
      checkOutAt = computed.clockOutAt;
      totalMinutes = computed.totalMinutes;
    }

    if (!checkOutAt) {
      const [openLog] = await ctx.scoped
        .read('attendance_logs')
        .select({ id: attendanceLogs.id })
        .from(attendanceLogs)
        .where(
          ctx.scoped.orgScope(
            attendanceLogs,
            eq(attendanceLogs.childId, child.id),
            isNull(attendanceLogs.checkOutAt),
            isNull(attendanceLogs.absentType)
          )
        )
        .limit(1);

      if (openLog) {
        return Response.json(
          {
            error: `${child.fullLegalName} is already checked in. Check out or edit the open record first.`,
          },
          { status: 409 }
        );
      }

      const currentlyIn = await ctx.scoped
        .read('attendance_logs')
        .select({ id: attendanceLogs.id })
        .from(attendanceLogs)
        .where(
          ctx.scoped.orgScope(
            attendanceLogs,
            eq(attendanceLogs.serviceDate, serviceDate),
            isNull(attendanceLogs.checkOutAt),
            isNull(attendanceLogs.absentType)
          )
        );

      if (currentlyIn.length >= ctx.licensedCapacity) {
        return Response.json(
          { error: `Licensed capacity (${ctx.licensedCapacity}) reached for ${serviceDate}.` },
          { status: 409 }
        );
      }
    }

    const [agreement] = await ctx.scoped
      .read('attendance_agreements')
      .select({ scheduleJson: attendanceAgreements.scheduleJson })
      .from(attendanceAgreements)
      .where(
        ctx.scoped.orgScope(
          attendanceAgreements,
          eq(attendanceAgreements.childId, child.id),
          eq(attendanceAgreements.isActive, true)
        )
      )
      .limit(1);

    const scheduledLatestPickup = resolveScheduledLatestPickup(agreement?.scheduleJson, serviceDate);
    const policy = evaluateChildCheckoutPolicy({
      checkOutAtIso: checkOutAt,
      scheduledLatestPickup,
      timeZone: ctx.timeZone,
      lateStrikeMinutes: ctx.lateStrikeMinutes,
    });

    const defaultGuardian = family?.primaryGuardianName || 'Parent / Guardian';
    const dropOffBy = d.dropOffBy || defaultGuardian;
    const pickUpBy = checkOutAt ? (d.pickUpBy || dropOffBy) : null;
    const id = crypto.randomUUID();

    await ctx.scoped.write('attendance_logs').insert(attendanceLogs).values({
      id,
      organizationId: ctx.orgId,
      childId: child.id,
      serviceDate,
      checkInAt,
      checkOutAt,
      dropOffBy,
      pickUpBy,
      checkInSignatureJson: null,
      checkInDeviceId: null,
      checkOutSignatureJson: null,
      checkOutDeviceId: null,
      source: 'manual',
      scheduledLatestPickup,
      lateMinutes: policy.lateMinutes,
      lateFeeApplied: policy.lateFeeApplied,
      late60MinStrike: policy.late60MinStrike,
      absentType: null,
      notes: d.notes || 'Manual entry by site manager',
      loggedBy: ctx.userName,
      updatedBy: null,
      updatedAt: null,
    });

    if (policy.late60MinStrike) {
      await applyStrikeDelta(ctx.scoped, ctx.orgId, child.id, 1);
    }

    return Response.json({
      ok: true,
      id,
      serviceDate,
      checkInAt,
      checkOutAt,
      totalMinutes,
      lateMinutes: policy.lateMinutes,
      lateFeeApplied: policy.lateFeeApplied,
      late60MinStrike: policy.late60MinStrike,
      source: 'manual',
      loggedBy: ctx.userName,
    });
  } catch (err) {
    if (err instanceof ScopedDbForbiddenError) {
      return Response.json({ error: err.message }, { status: 403 });
    }
    console.error('Attendance logs POST error:', err);
    return Response.json({ error: 'Failed to log scholar attendance hours.' }, { status: 500 });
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

  const parsed = PatchAttendanceLogSchema.safeParse(body);
  if (!parsed.success) {
    return Response.json(
      { error: parsed.error.issues[0]?.message || 'Please check the attendance update fields.' },
      { status: 400 }
    );
  }

  try {
    const d = parsed.data;
    const [existing] = await ctx.scoped
      .read('attendance_logs')
      .select()
      .from(attendanceLogs)
      .where(ctx.scoped.orgScope(attendanceLogs, eq(attendanceLogs.id, d.logId)))
      .limit(1);

    if (!existing) {
      return Response.json({ error: 'Attendance record not found.' }, { status: 404 });
    }

    if (existing.absentType) {
      return Response.json(
        { error: 'Cannot edit check-in/out times on an absence record. Delete it and add a new entry instead.' },
        { status: 400 }
      );
    }

    const now = new Date();
    const nowIso = now.toISOString();

    if (d.checkOutNow) {
      if (existing.checkOutAt) {
        return Response.json({ error: 'This scholar is already checked out for this record.' }, { status: 409 });
      }
      const policy = evaluateChildCheckoutPolicy({
        checkOutAtIso: nowIso,
        scheduledLatestPickup: existing.scheduledLatestPickup,
        timeZone: ctx.timeZone,
        lateStrikeMinutes: ctx.lateStrikeMinutes,
      });
      const pickUpBy = d.pickUpBy !== undefined ? (d.pickUpBy || existing.dropOffBy || null) : (existing.dropOffBy || null);
      const notes = d.notes === undefined ? existing.notes : (d.notes || null);
      const totalMinutes = computeAttendanceDurationMinutes(existing.checkInAt, nowIso);

      await ctx.scoped
        .write('attendance_logs')
        .update(attendanceLogs)
        .set({
          checkOutAt: nowIso,
          pickUpBy,
          lateMinutes: policy.lateMinutes,
          lateFeeApplied: policy.lateFeeApplied,
          late60MinStrike: policy.late60MinStrike,
          notes,
          updatedBy: ctx.userName,
          updatedAt: nowIso,
        })
        .where(and(eq(attendanceLogs.id, existing.id), eq(attendanceLogs.organizationId, ctx.orgId)));

      await applyStrikeDelta(
        ctx.scoped,
        ctx.orgId,
        existing.childId,
        computeStrikeDelta(existing.late60MinStrike, policy.late60MinStrike)
      );

      return Response.json({
        ok: true,
        id: existing.id,
        serviceDate: existing.serviceDate,
        checkInAt: existing.checkInAt,
        checkOutAt: nowIso,
        totalMinutes,
        lateMinutes: policy.lateMinutes,
        lateFeeApplied: policy.lateFeeApplied,
        late60MinStrike: policy.late60MinStrike,
        updatedBy: ctx.userName,
      });
    }

    const nextServiceDate = d.serviceDate ?? existing.serviceDate;
    const nextCheckInTime = d.checkInTime ?? formatTime24h(existing.checkInAt, ctx.timeZone);
    if (!nextCheckInTime) {
      return Response.json({ error: 'Drop-off time is required.' }, { status: 400 });
    }

    const hasExplicitCheckOutKey = Object.prototype.hasOwnProperty.call(
      body as Record<string, unknown>,
      'checkOutTime'
    );
    const nextCheckOutTime = hasExplicitCheckOutKey
      ? d.checkOutTime ?? null
      : existing.checkOutAt
        ? formatTime24h(existing.checkOutAt, ctx.timeZone)
        : null;
    const nextOvernight =
      d.overnight !== undefined
        ? d.overnight
        : !hasExplicitCheckOutKey && isOvernightShift(existing.serviceDate, existing.checkOutAt, ctx.timeZone);

    if (!nextCheckOutTime) {
      const [otherOpen] = await ctx.scoped
        .read('attendance_logs')
        .select({ id: attendanceLogs.id })
        .from(attendanceLogs)
        .where(
          ctx.scoped.orgScope(
            attendanceLogs,
            eq(attendanceLogs.childId, existing.childId),
            isNull(attendanceLogs.checkOutAt),
            isNull(attendanceLogs.absentType),
            ne(attendanceLogs.id, existing.id)
          )
        )
        .limit(1);

      if (otherOpen) {
        return Response.json(
          { error: 'This scholar already has another open check-in. Close it before clearing pick-up time.' },
          { status: 409 }
        );
      }
    }

    const computed = computeShiftTimestamps({
      shiftDate: nextServiceDate,
      clockInTime: nextCheckInTime,
      clockOutTime: nextCheckOutTime,
      overnight: nextOvernight,
      timeZone: ctx.timeZone,
    });

    if (!computed.ok) {
      return Response.json({ error: computed.error }, { status: 400 });
    }

    let scheduledLatestPickup = existing.scheduledLatestPickup;
    if (computed.shiftDate !== existing.serviceDate) {
      const [agreement] = await ctx.scoped
        .read('attendance_agreements')
        .select({ scheduleJson: attendanceAgreements.scheduleJson })
        .from(attendanceAgreements)
        .where(
          ctx.scoped.orgScope(
            attendanceAgreements,
            eq(attendanceAgreements.childId, existing.childId),
            eq(attendanceAgreements.isActive, true)
          )
        )
        .limit(1);
      scheduledLatestPickup = resolveScheduledLatestPickup(agreement?.scheduleJson, computed.shiftDate);
    }

    const policy = evaluateChildCheckoutPolicy({
      checkOutAtIso: computed.clockOutAt,
      scheduledLatestPickup,
      timeZone: ctx.timeZone,
      lateStrikeMinutes: ctx.lateStrikeMinutes,
    });

    const nextDropOffBy = d.dropOffBy === undefined ? existing.dropOffBy : (d.dropOffBy || null);
    const nextPickUpBy = computed.clockOutAt
      ? (d.pickUpBy === undefined ? existing.pickUpBy : (d.pickUpBy || null))
      : null;
    const nextNotes = d.notes === undefined ? existing.notes : (d.notes || null);

    await ctx.scoped
      .write('attendance_logs')
      .update(attendanceLogs)
      .set({
        serviceDate: computed.shiftDate,
        checkInAt: computed.clockInAt,
        checkOutAt: computed.clockOutAt,
        dropOffBy: nextDropOffBy,
        pickUpBy: nextPickUpBy,
        scheduledLatestPickup,
        lateMinutes: policy.lateMinutes,
        lateFeeApplied: policy.lateFeeApplied,
        late60MinStrike: policy.late60MinStrike,
        notes: nextNotes,
        updatedBy: ctx.userName,
        updatedAt: nowIso,
      })
      .where(and(eq(attendanceLogs.id, existing.id), eq(attendanceLogs.organizationId, ctx.orgId)));

    await applyStrikeDelta(
      ctx.scoped,
      ctx.orgId,
      existing.childId,
      computeStrikeDelta(existing.late60MinStrike, policy.late60MinStrike)
    );

    return Response.json({
      ok: true,
      id: existing.id,
      serviceDate: computed.shiftDate,
      checkInAt: computed.clockInAt,
      checkOutAt: computed.clockOutAt,
      totalMinutes: computed.totalMinutes,
      lateMinutes: policy.lateMinutes,
      lateFeeApplied: policy.lateFeeApplied,
      late60MinStrike: policy.late60MinStrike,
      updatedBy: ctx.userName,
    });
  } catch (err) {
    if (err instanceof ScopedDbForbiddenError) {
      return Response.json({ error: err.message }, { status: 403 });
    }
    console.error('Attendance logs PATCH error:', err);
    return Response.json({ error: 'Failed to update attendance record.' }, { status: 500 });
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

  const parsed = DeleteAttendanceLogSchema.safeParse(body);
  if (!parsed.success) {
    return Response.json({ error: 'Please provide a valid logId.' }, { status: 400 });
  }

  try {
    const [existing] = await ctx.scoped
      .read('attendance_logs')
      .select({
        id: attendanceLogs.id,
        childId: attendanceLogs.childId,
        late60MinStrike: attendanceLogs.late60MinStrike,
      })
      .from(attendanceLogs)
      .where(ctx.scoped.orgScope(attendanceLogs, eq(attendanceLogs.id, parsed.data.logId)))
      .limit(1);

    if (!existing) {
      return Response.json({ error: 'Attendance record not found.' }, { status: 404 });
    }

    if (existing.late60MinStrike) {
      await applyStrikeDelta(ctx.scoped, ctx.orgId, existing.childId, -1);
    }

    await ctx.scoped
      .write('attendance_logs')
      .delete(attendanceLogs)
      .where(ctx.scoped.orgScope(attendanceLogs, eq(attendanceLogs.id, existing.id)));

    return Response.json({ ok: true, id: existing.id });
  } catch (err) {
    if (err instanceof ScopedDbForbiddenError) {
      return Response.json({ error: err.message }, { status: 403 });
    }
    console.error('Attendance logs DELETE error:', err);
    return Response.json({ error: 'Failed to delete attendance record.' }, { status: 500 });
  }
};
