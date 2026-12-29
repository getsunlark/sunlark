import { getWorkerEnv } from '@/lib/cf-env';
import type { APIRoute } from 'astro';
import { asc, eq } from 'drizzle-orm';
import { z } from 'zod';
import { schoolBreakPeriods } from '@/db/schema';
import { createScopedDb, normalizeScopedRole, ScopedDbForbiddenError } from '@/db/scoped';
import {
  buildBillingRateConfig,
  SchoolBreakPeriodPayloadSchema,
} from '@/lib/billing-rates';

const IdPayloadSchema = z.object({
  id: z.string().min(1, 'Break period ID is required.'),
});

type DirectorAuthResult =
  | { ok: false; error: Response }
  | { ok: true; scoped: ReturnType<typeof createScopedDb>; orgId: string };

function requireDirector(locals: App.Locals): DirectorAuthResult {
  if (!locals.organization || !locals.user) {
    return { ok: false, error: Response.json({ error: 'Unauthorized' }, { status: 401 }) };
  }
  if (!['owner', 'admin'].includes(locals.memberRole ?? '')) {
    return {
      ok: false,
      error: Response.json({ error: 'Administrator access required.' }, { status: 403 }),
    };
  }
  const scoped = createScopedDb(getWorkerEnv(locals).DB, {
    organizationId: locals.organization.id,
    role: normalizeScopedRole(locals.memberRole),
    userId: locals.user.id,
  });
  return { ok: true, scoped, orgId: locals.organization.id };
}

export const GET: APIRoute = async ({ locals }) => {
  const auth = requireDirector(locals);
  if (!auth.ok) return auth.error;

  try {
    const rateConfig = buildBillingRateConfig(locals.tenantSettings);
    const periods = await auth.scoped
      .read('school_break_periods')
      .select()
      .from(schoolBreakPeriods)
      .where(auth.scoped.orgScope(schoolBreakPeriods))
      .orderBy(asc(schoolBreakPeriods.startDate), asc(schoolBreakPeriods.name));

    return Response.json({
      ok: true,
      breakPeriods: periods,
      defaultSchoolAgeWeeklyCents: rateConfig.schoolAgeWeeklyCents,
      defaultSchoolAgeBreakWeeklyCents: rateConfig.schoolAgeBreakWeeklyCents,
    });
  } catch (err) {
    if (err instanceof ScopedDbForbiddenError) {
      return Response.json({ error: err.message }, { status: 403 });
    }
    console.error('List school break periods error:', err);
    return Response.json({ error: 'Failed to load break periods.' }, { status: 500 });
  }
};

export const POST: APIRoute = async ({ request, locals }) => {
  const auth = requireDirector(locals);
  if (!auth.ok) return auth.error;

  try {
    const body = await request.json();
    const parsed = SchoolBreakPeriodPayloadSchema.safeParse(body);
    if (!parsed.success) {
      const firstIssue = parsed.error.issues[0]?.message ?? 'Invalid break period details.';
      return Response.json(
        { error: firstIssue, details: parsed.error.flatten() },
        { status: 400 }
      );
    }

    const d = parsed.data;
    const weeklyRateCents =
      d.weeklyRateDollars !== null ? Math.round(d.weeklyRateDollars * 100) : null;
    const record = {
      id: crypto.randomUUID(),
      organizationId: auth.orgId,
      name: d.name,
      startDate: d.startDate,
      endDate: d.endDate,
      weeklyRateCents,
      notes: d.notes,
      createdAt: new Date().toISOString(),
    };

    await auth.scoped
      .write('school_break_periods')
      .insert(schoolBreakPeriods)
      .values(record);

    return Response.json({ ok: true, breakPeriod: record }, { status: 201 });
  } catch (err) {
    if (err instanceof ScopedDbForbiddenError) {
      return Response.json({ error: err.message }, { status: 403 });
    }
    console.error('Create school break period error:', err);
    return Response.json({ error: 'Failed to create break period.' }, { status: 500 });
  }
};

export const PATCH: APIRoute = async ({ request, locals }) => {
  const auth = requireDirector(locals);
  if (!auth.ok) return auth.error;

  try {
    const body = await request.json();
    const idParsed = IdPayloadSchema.safeParse(body);
    if (!idParsed.success) {
      return Response.json({ error: 'Break period ID is required.' }, { status: 400 });
    }
    const parsed = SchoolBreakPeriodPayloadSchema.safeParse(body);
    if (!parsed.success) {
      const firstIssue = parsed.error.issues[0]?.message ?? 'Invalid break period details.';
      return Response.json(
        { error: firstIssue, details: parsed.error.flatten() },
        { status: 400 }
      );
    }

    const { id } = idParsed.data;
    const d = parsed.data;
    const [existing] = await auth.scoped
      .read('school_break_periods')
      .select()
      .from(schoolBreakPeriods)
      .where(auth.scoped.orgScope(schoolBreakPeriods, eq(schoolBreakPeriods.id, id)))
      .limit(1);

    if (!existing) {
      return Response.json({ error: 'Break period not found.' }, { status: 404 });
    }

    const weeklyRateCents =
      d.weeklyRateDollars !== null ? Math.round(d.weeklyRateDollars * 100) : null;

    const [updated] = await auth.scoped
      .write('school_break_periods')
      .update(schoolBreakPeriods)
      .set({
        name: d.name,
        startDate: d.startDate,
        endDate: d.endDate,
        weeklyRateCents,
        notes: d.notes,
      })
      .where(auth.scoped.orgScope(schoolBreakPeriods, eq(schoolBreakPeriods.id, id)))
      .returning();

    return Response.json({ ok: true, breakPeriod: updated });
  } catch (err) {
    if (err instanceof ScopedDbForbiddenError) {
      return Response.json({ error: err.message }, { status: 403 });
    }
    console.error('Update school break period error:', err);
    return Response.json({ error: 'Failed to update break period.' }, { status: 500 });
  }
};

export const DELETE: APIRoute = async ({ request, locals }) => {
  const auth = requireDirector(locals);
  if (!auth.ok) return auth.error;

  try {
    const body = await request.json();
    const idParsed = IdPayloadSchema.safeParse(body);
    if (!idParsed.success) {
      return Response.json({ error: 'Break period ID is required.' }, { status: 400 });
    }

    const deleted = await auth.scoped
      .write('school_break_periods')
      .delete(schoolBreakPeriods)
      .where(
        auth.scoped.orgScope(schoolBreakPeriods, eq(schoolBreakPeriods.id, idParsed.data.id))
      )
      .returning({ id: schoolBreakPeriods.id });

    if (deleted.length === 0) {
      return Response.json({ error: 'Break period not found.' }, { status: 404 });
    }

    return Response.json({ ok: true });
  } catch (err) {
    if (err instanceof ScopedDbForbiddenError) {
      return Response.json({ error: err.message }, { status: 403 });
    }
    console.error('Delete school break period error:', err);
    return Response.json({ error: 'Failed to delete break period.' }, { status: 500 });
  }
};
