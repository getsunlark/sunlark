import { getWorkerEnv } from '@/lib/cf-env';
import type { APIRoute } from 'astro';
import { and, eq, isNull } from 'drizzle-orm';
import { z } from 'zod';
import { employeeTimeLogs } from '@/db/schema';
import { createScopedDb, normalizeScopedRole, ScopedDbForbiddenError } from '@/db/scoped';

const RoomTransferSchema = z.object({
  shiftId: z.string().min(1),
  classroom: z.string().trim().min(1).max(80),
});

export const POST: APIRoute = async ({ request, locals }) => {
  if (!locals.organization || !locals.user) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: 'Invalid JSON body.' }, { status: 400 });
  }

  const parsed = RoomTransferSchema.safeParse(body);
  if (!parsed.success) {
    return Response.json({ error: 'Please provide a valid shiftId and target classroom.' }, { status: 400 });
  }

  try {
    const role = normalizeScopedRole(locals.memberRole);
    if (role !== 'owner' && role !== 'admin' && role !== 'staff') {
      return Response.json({ error: 'Forbidden: Classroom staff or director access required.' }, { status: 403 });
    }

    const scoped = createScopedDb(getWorkerEnv(locals).DB, {
      organizationId: locals.organization.id,
      role,
      userId: locals.user.id,
    });

    const { shiftId, classroom } = parsed.data;

    // Verify active shift exists in this organization
    const [shift] = await scoped
      .read('employee_time_logs')
      .select({
        id: employeeTimeLogs.id,
        classroom: employeeTimeLogs.classroom,
      })
      .from(employeeTimeLogs)
      .where(
        scoped.orgScope(
          employeeTimeLogs,
          eq(employeeTimeLogs.id, shiftId),
          isNull(employeeTimeLogs.clockOutAt)
        )
      )
      .limit(1);

    if (!shift) {
      return Response.json({ error: 'Active staff shift not found.' }, { status: 404 });
    }

    // Narrowly scoped update strictly to the classroom column on the verified active shift
    await scoped.db
      .update(employeeTimeLogs)
      .set({ classroom })
      .where(
        and(
          eq(employeeTimeLogs.id, shift.id),
          eq(employeeTimeLogs.organizationId, locals.organization.id),
          isNull(employeeTimeLogs.clockOutAt)
        )
      );

    return Response.json({
      ok: true,
      shiftId: shift.id,
      classroom,
      previousClassroom: shift.classroom,
    });
  } catch (err) {
    if (err instanceof ScopedDbForbiddenError) {
      return Response.json({ error: err.message }, { status: 403 });
    }
    throw err;
  }
};
