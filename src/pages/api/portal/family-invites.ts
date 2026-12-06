import { getWorkerEnv } from '@/lib/cf-env';
import type { APIRoute } from 'astro';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { familyMembers } from '@/db/schema';
import { createScopedDb, normalizeScopedRole, ScopedDbForbiddenError } from '@/db/scoped';
import { normalizeUsPhone } from '@/lib/auth';
import { resolveParentFamilyAccess } from '@/lib/family-access';

const InviteSchema = z.object({
  fullName: z.string().min(2).max(100),
  relationship: z.string().min(2).max(60),
  email: z.string().email().optional().or(z.literal('')),
  phone: z.string().max(30).optional().or(z.literal('')),
  accessLevel: z.enum(['co_parent', 'family_viewer']).default('family_viewer'),
});

const RevokeSchema = z.object({
  inviteId: z.string().min(1),
});

function generateInviteToken(): string {
  const bytes = new Uint8Array(18);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

export const POST: APIRoute = async ({ request, locals, url }) => {
  if (!locals.user || !locals.organization) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const parsed = InviteSchema.safeParse(await request.json());
  if (!parsed.success) {
    return Response.json(
      { error: 'Please enter the family member’s full name and relationship.' },
      { status: 400 }
    );
  }

  try {
    const scoped = createScopedDb(getWorkerEnv(locals).DB, {
      organizationId: locals.organization.id,
      role: normalizeScopedRole(locals.memberRole),
      userId: locals.user.id,
    });

    const access = await resolveParentFamilyAccess(scoped.db, locals.organization.id, locals.user.id);
    if (!access) {
      return Response.json({ error: 'Family record not linked to your account.' }, { status: 403 });
    }
    if (!access.canManageFamily) {
      return Response.json(
        { error: 'Forbidden: Only Primary Parents or Co-Parents can invite family members.' },
        { status: 403 }
      );
    }

    const d = parsed.data;
    const id = crypto.randomUUID();
    const inviteToken = generateInviteToken();
    const now = new Date().toISOString();
    const normalizedPhone = d.phone && d.phone.replace(/\D/g, '').length >= 10 ? normalizeUsPhone(d.phone) : null;

    await scoped
      .write('family_members')
      .insert(familyMembers)
      .values({
        id,
        organizationId: locals.organization.id,
        familyId: access.family.id,
        fullName: d.fullName.trim(),
        relationship: d.relationship.trim(),
        email: d.email?.trim().toLowerCase() || null,
        phone: normalizedPhone,
        normalizedEmail: d.email?.trim().toLowerCase() || null,
        normalizedPhone,
        accessLevel: d.accessLevel,
        inviteToken,
        status: 'pending',
        invitedBy: locals.user.name,
        createdAt: now,
      });

    const inviteUrl = `${url.origin}/join-family/${inviteToken}`;
    return Response.json({
      ok: true,
      id,
      inviteToken,
      inviteUrl,
      accessLevel: d.accessLevel,
    });
  } catch (err) {
    if (err instanceof ScopedDbForbiddenError) {
      return Response.json({ error: err.message }, { status: 403 });
    }
    throw err;
  }
};

export const DELETE: APIRoute = async ({ request, locals }) => {
  if (!locals.user || !locals.organization) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const parsed = RevokeSchema.safeParse(await request.json());
  if (!parsed.success) {
    return Response.json({ error: 'Invite ID required.' }, { status: 400 });
  }

  try {
    const scoped = createScopedDb(getWorkerEnv(locals).DB, {
      organizationId: locals.organization.id,
      role: normalizeScopedRole(locals.memberRole),
      userId: locals.user.id,
    });

    const access = await resolveParentFamilyAccess(scoped.db, locals.organization.id, locals.user.id);
    if (!access || !access.canManageFamily) {
      return Response.json(
        { error: 'Forbidden: Only Primary Parents or Co-Parents can revoke family access.' },
        { status: 403 }
      );
    }

    await scoped
      .write('family_members')
      .update(familyMembers)
      .set({ status: 'revoked' })
      .where(
        and(
          eq(familyMembers.id, parsed.data.inviteId),
          eq(familyMembers.organizationId, locals.organization.id),
          eq(familyMembers.familyId, access.family.id)
        )
      );

    return Response.json({ ok: true });
  } catch (err) {
    if (err instanceof ScopedDbForbiddenError) {
      return Response.json({ error: err.message }, { status: 403 });
    }
    throw err;
  }
};
