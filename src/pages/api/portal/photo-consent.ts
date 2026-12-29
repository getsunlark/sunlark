import { getWorkerEnv } from '@/lib/cf-env';
import type { APIRoute } from 'astro';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { children } from '@/db/schema';
import { createScopedDb, normalizeScopedRole, ScopedDbForbiddenError } from '@/db/scoped';
import { resolveParentFamilyAccess } from '@/lib/family-access';

const ConsentSchema = z.object({
  childId: z.string().min(1),
  status: z.enum(['granted', 'declined']),
  acknowledged: z.literal(true),
});

export const POST: APIRoute = async ({ request, locals }) => {
  if (!locals.user || !locals.organization) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const parsed = ConsentSchema.safeParse(await request.json());
  if (!parsed.success) {
    return Response.json(
      { error: 'Please confirm your Media & Photo Waiver acknowledgement before saving.' },
      { status: 400 }
    );
  }

  try {
    const role = normalizeScopedRole(locals.memberRole);
    const baseScoped = createScopedDb(getWorkerEnv(locals).DB, {
      organizationId: locals.organization.id,
      role,
      userId: locals.user.id,
    });

    // Only Primary Parents or Co-Parents can sign or revoke Media Waivers (Family Viewers -> 403)
    const access = await resolveParentFamilyAccess(baseScoped.db, locals.organization.id, locals.user.id);
    if (!access) {
      return Response.json({ error: 'Family record not linked to your account.' }, { status: 403 });
    }
    if (!access.canManageFamily) {
      return Response.json(
        { error: 'Forbidden: Only Primary Parents or Co-Parents can manage the Media & Photo Waiver.' },
        { status: 403 }
      );
    }
    const family = access.family;

    const parentScoped = createScopedDb(getWorkerEnv(locals).DB, {
      organizationId: locals.organization.id,
      role,
      userId: locals.user.id,
      familyId: family.id,
    });

    const [child] = await parentScoped
      .read('children')
      .select({ id: children.id, fullLegalName: children.fullLegalName })
      .from(children)
      .where(parentScoped.familyScope(children, eq(children.id, parsed.data.childId)))
      .limit(1);

    if (!child) {
      return Response.json({ error: 'Scholar not found in your family.' }, { status: 404 });
    }

    const signedAt = new Date().toISOString();
    const signedBy = locals.user.name || family.primaryGuardianName;

    // Narrowly scoped update strictly to the three media waiver fields on the verified owned child
    await parentScoped.db
      .update(children)
      .set({
        photoConsentStatus: parsed.data.status,
        photoConsentSignedAt: signedAt,
        photoConsentSignedBy: signedBy,
      })
      .where(
        and(
          eq(children.id, child.id),
          eq(children.organizationId, locals.organization.id),
          eq(children.familyId, family.id)
        )
      );

    return Response.json({
      ok: true,
      childId: child.id,
      status: parsed.data.status,
      signedAt,
      signedBy,
    });
  } catch (err) {
    if (err instanceof ScopedDbForbiddenError) {
      return Response.json({ error: err.message }, { status: 403 });
    }
    throw err;
  }
};
