import { getWorkerEnv } from '@/lib/cf-env';
import type { APIRoute } from 'astro';
import { and, desc, eq } from 'drizzle-orm';
import { z } from 'zod';
import { getDb } from '@/db';
import { children, families, familyMessages } from '@/db/schema';
import { createScopedDb, normalizeScopedRole, ScopedDbForbiddenError } from '@/db/scoped';
import { resolveParentFamilyAccess } from '@/lib/family-access';

const SendMessageSchema = z.object({
  familyId: z.string().min(1).optional(),
  childId: z.string().min(1).nullable().optional(),
  body: z.string().trim().min(1, 'Message cannot be empty.').max(2000, 'Message is too long.'),
});

export const GET: APIRoute = async ({ url, locals }) => {
  if (!locals.organization || !locals.user) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const role = normalizeScopedRole(locals.memberRole);

    if (role === 'parent') {
      const db = getDb(getWorkerEnv(locals).DB);
      const access = await resolveParentFamilyAccess(db, locals.organization.id, locals.user.id);
      if (!access) {
        return Response.json({ error: 'Family record not linked to your account.' }, { status: 403 });
      }
      if (!access.canManageFamily) {
        return Response.json(
          { error: 'Forbidden: Only Primary Parents or Co-Parents can access classroom messaging.' },
          { status: 403 }
        );
      }

      const parentScoped = createScopedDb(getWorkerEnv(locals).DB, {
        organizationId: locals.organization.id,
        role,
        userId: locals.user.id,
        familyId: access.family.id,
      });

      const rows = await parentScoped
        .read('family_messages')
        .select()
        .from(familyMessages)
        .where(parentScoped.familyScope(familyMessages))
        .orderBy(desc(familyMessages.createdAt))
        .limit(100);

      return Response.json({ ok: true, messages: rows.reverse() });
    }

    const scoped = createScopedDb(getWorkerEnv(locals).DB, {
      organizationId: locals.organization.id,
      role,
      userId: locals.user.id,
    });

    const familyId = url.searchParams.get('familyId')?.trim() || null;

    const rows = await scoped
      .read('family_messages')
      .select()
      .from(familyMessages)
      .where(scoped.orgScope(familyMessages, familyId ? eq(familyMessages.familyId, familyId) : undefined))
      .orderBy(desc(familyMessages.createdAt))
      .limit(100);

    return Response.json({ ok: true, messages: rows.reverse() });
  } catch (err) {
    if (err instanceof ScopedDbForbiddenError) {
      return Response.json({ error: err.message }, { status: 403 });
    }
    throw err;
  }
};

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

  const parsed = SendMessageSchema.safeParse(raw);
  if (!parsed.success) {
    return Response.json(
      { error: parsed.error.issues[0]?.message || 'Please enter a valid message.' },
      { status: 400 }
    );
  }

  try {
    const role = normalizeScopedRole(locals.memberRole);
    const now = new Date().toISOString();

    if (role === 'parent') {
      const db = getDb(getWorkerEnv(locals).DB);
      const access = await resolveParentFamilyAccess(db, locals.organization.id, locals.user.id);
      if (!access) {
        return Response.json({ error: 'Family record not linked to your account.' }, { status: 403 });
      }
      if (!access.canManageFamily) {
        return Response.json(
          { error: 'Forbidden: Only Primary Parents or Co-Parents can message classroom staff.' },
          { status: 403 }
        );
      }

      const parentScoped = createScopedDb(getWorkerEnv(locals).DB, {
        organizationId: locals.organization.id,
        role,
        userId: locals.user.id,
        familyId: access.family.id,
      });

      let validChildId: string | null = null;
      if (parsed.data.childId) {
        const [child] = await parentScoped
          .read('children')
          .select({ id: children.id })
          .from(children)
          .where(parentScoped.familyScope(children, eq(children.id, parsed.data.childId)))
          .limit(1);
        if (!child) {
          return Response.json({ error: 'Scholar not found in your family.' }, { status: 404 });
        }
        validChildId = child.id;
      }

      const message = {
        id: crypto.randomUUID(),
        organizationId: locals.organization.id,
        familyId: access.family.id,
        childId: validChildId,
        senderRole: 'parent' as const,
        senderName: locals.user.name || access.memberRecord?.fullName || access.family.primaryGuardianName,
        body: parsed.data.body,
        createdAt: now,
      };

      await parentScoped.write('family_messages').insert(familyMessages).values(message);
      return Response.json({ ok: true, message });
    }

    const scoped = createScopedDb(getWorkerEnv(locals).DB, {
      organizationId: locals.organization.id,
      role,
      userId: locals.user.id,
    });
    scoped.assertAccess('family_messages', 'write');

    const targetFamilyId = parsed.data.familyId;
    if (!targetFamilyId) {
      return Response.json({ error: 'familyId is required when sending a message from staff or director.' }, { status: 400 });
    }

    // Verify family belongs to this organization (narrowly scoped existence check so staff can reply)
    const [targetFamily] = await scoped.db
      .select({ id: families.id })
      .from(families)
      .where(and(eq(families.id, targetFamilyId), eq(families.organizationId, locals.organization.id)))
      .limit(1);

    if (!targetFamily) {
      return Response.json({ error: 'Family not found in this organization.' }, { status: 404 });
    }

    let validChildId: string | null = null;
    if (parsed.data.childId) {
      const [child] = await scoped
        .read('children')
        .select({ id: children.id })
        .from(children)
        .where(
          scoped.orgScope(
            children,
            eq(children.id, parsed.data.childId),
            eq(children.familyId, targetFamily.id)
          )
        )
        .limit(1);
      if (!child) {
        return Response.json({ error: 'Scholar not found for this family.' }, { status: 404 });
      }
      validChildId = child.id;
    }

    const senderRole: 'director' | 'staff' = role === 'owner' || role === 'admin' ? 'director' : 'staff';
    const message = {
      id: crypto.randomUUID(),
      organizationId: locals.organization.id,
      familyId: targetFamily.id,
      childId: validChildId,
      senderRole,
      senderName: locals.user.name,
      body: parsed.data.body,
      createdAt: now,
    };

    await scoped.write('family_messages').insert(familyMessages).values(message);
    return Response.json({ ok: true, message });
  } catch (err) {
    if (err instanceof ScopedDbForbiddenError) {
      return Response.json({ error: err.message }, { status: 403 });
    }
    throw err;
  }
};
