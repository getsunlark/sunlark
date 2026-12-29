import { getWorkerEnv } from '@/lib/cf-env';
import type { APIRoute } from 'astro';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { getDb } from '@/db';
import { careLogReactions, children, dailyCareLogs } from '@/db/schema';
import { createScopedDb, normalizeScopedRole, ScopedDbForbiddenError } from '@/db/scoped';
import { resolveParentFamilyAccess } from '@/lib/family-access';

const CareReactionSchema = z.object({
  careLogId: z.string().min(1),
});

export const POST: APIRoute = async ({ request, locals }) => {
  if (!locals.organization || !locals.user) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    return Response.json({ error: 'Invalid JSON body.' }, { status: 400 });
  }

  const parsed = CareReactionSchema.safeParse(raw);
  if (!parsed.success) {
    return Response.json({ error: 'Valid careLogId is required.' }, { status: 400 });
  }

  try {
    const db = getDb(getWorkerEnv(locals).DB);
    const access = await resolveParentFamilyAccess(db, locals.organization.id, locals.user.id);
    if (!access) {
      return Response.json({ error: 'Family record not linked to your account.' }, { status: 403 });
    }

    // Primary Parent, Co-Parent, AND Family Viewer (Grandparents/Family Circle) can all react!
    const parentScoped = createScopedDb(getWorkerEnv(locals).DB, {
      organizationId: locals.organization.id,
      role: normalizeScopedRole(locals.memberRole),
      userId: locals.user.id,
      familyId: access.family.id,
    });

    const { careLogId } = parsed.data;

    // Verify care log exists in this org AND belongs to a scholar in this family
    const [careLog] = await parentScoped
      .read('daily_care_logs')
      .select({ id: dailyCareLogs.id })
      .from(dailyCareLogs)
      .innerJoin(children, eq(dailyCareLogs.childId, children.id))
      .where(
        and(
          eq(dailyCareLogs.id, careLogId),
          eq(dailyCareLogs.organizationId, locals.organization.id),
          eq(children.organizationId, locals.organization.id),
          eq(children.familyId, access.family.id)
        )
      )
      .limit(1);

    if (!careLog) {
      return Response.json({ error: 'Care update not found for your family.' }, { status: 404 });
    }

    const [existing] = await parentScoped
      .read('care_log_reactions')
      .select({ id: careLogReactions.id })
      .from(careLogReactions)
      .where(
        parentScoped.orgScope(
          careLogReactions,
          eq(careLogReactions.careLogId, careLog.id),
          eq(careLogReactions.userId, locals.user.id)
        )
      )
      .limit(1);

    let reacted: boolean;
    if (existing) {
      await parentScoped
        .write('care_log_reactions')
        .delete(careLogReactions)
        .where(
          parentScoped.orgScope(
            careLogReactions,
            eq(careLogReactions.id, existing.id),
            eq(careLogReactions.userId, locals.user.id)
          )
        );
      reacted = false;
    } else {
      await parentScoped
        .write('care_log_reactions')
        .insert(careLogReactions)
        .values({
          id: crypto.randomUUID(),
          organizationId: locals.organization.id,
          careLogId: careLog.id,
          userId: locals.user.id,
          userName: locals.user.name || access.memberRecord?.fullName || access.family.primaryGuardianName,
          reaction: 'heart',
          createdAt: new Date().toISOString(),
        });
      reacted = true;
    }

    const allForLog = await parentScoped
      .read('care_log_reactions')
      .select({ id: careLogReactions.id })
      .from(careLogReactions)
      .where(parentScoped.orgScope(careLogReactions, eq(careLogReactions.careLogId, careLog.id)));

    return Response.json({
      ok: true,
      reacted,
      count: allForLog.length,
    });
  } catch (err) {
    if (err instanceof ScopedDbForbiddenError) {
      return Response.json({ error: err.message }, { status: 403 });
    }
    throw err;
  }
};
