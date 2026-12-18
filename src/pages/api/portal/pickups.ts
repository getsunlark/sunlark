import { getWorkerEnv } from '@/lib/cf-env';
import type { APIRoute } from 'astro';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { getDb } from '@/db';
import { authorizedPickups, children, families } from '@/db/schema';

const AddPickupSchema = z.object({
  childId: z.string().min(1),
  fullName: z.string().min(2).max(80),
  relationship: z.string().min(2).max(50),
  phone: z.string().min(7).max(30),
  isEmergencyContact: z.boolean().default(false),
  notes: z.string().max(200).optional(),
});

const DeletePickupSchema = z.object({
  pickupId: z.string().min(1),
});

export const POST: APIRoute = async ({ request, locals }) => {
  if (!locals.user || !locals.organization) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const parsed = AddPickupSchema.safeParse(await request.json());
  if (!parsed.success) {
    return Response.json({ error: 'Please enter the person’s full name, relationship, and phone number.' }, { status: 400 });
  }

  const d = parsed.data;
  const db = getDb(getWorkerEnv(locals).DB);
  const orgId = locals.organization.id;

  const [child] = await db
    .select()
    .from(children)
    .where(and(eq(children.id, d.childId), eq(children.organizationId, orgId)))
    .limit(1);

  if (!child) return Response.json({ error: 'Scholar not found.' }, { status: 404 });

  if (locals.memberRole === 'parent') {
    const [fam] = await db
      .select()
      .from(families)
      .where(and(eq(families.id, child.familyId), eq(families.organizationId, orgId), eq(families.linkedUserId, locals.user.id)))
      .limit(1);
    if (!fam) {
      return Response.json({ error: 'Forbidden' }, { status: 403 });
    }
  }

  const id = crypto.randomUUID();
  await db.insert(authorizedPickups).values({
    id,
    organizationId: orgId,
    childId: child.id,
    fullName: d.fullName.trim(),
    relationship: d.relationship.trim(),
    phone: d.phone.trim(),
    isEmergencyContact: d.isEmergencyContact,
    isRestricted: false,
    notes: d.notes?.trim() || `Added by ${locals.user.name} via Parent Portal (verify photo ID at pickup)`,
  });

  return Response.json({ ok: true, id });
};

export const DELETE: APIRoute = async ({ request, locals }) => {
  if (!locals.user || !locals.organization) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const parsed = DeletePickupSchema.safeParse(await request.json());
  if (!parsed.success) {
    return Response.json({ error: 'Invalid pickup ID.' }, { status: 400 });
  }

  const db = getDb(getWorkerEnv(locals).DB);
  const orgId = locals.organization.id;

  const [pickup] = await db
    .select()
    .from(authorizedPickups)
    .where(and(eq(authorizedPickups.id, parsed.data.pickupId), eq(authorizedPickups.organizationId, orgId)))
    .limit(1);

  if (!pickup) return Response.json({ error: 'Responsible party not found.' }, { status: 404 });

  // Court-ordered custody restrictions can NEVER be deleted by parents
  if (pickup.isRestricted) {
    return Response.json({ error: 'Custody restrictions can only be modified by the Center Administrator.' }, { status: 403 });
  }

  if (locals.memberRole === 'parent') {
    const [child] = await db
      .select()
      .from(children)
      .where(and(eq(children.id, pickup.childId), eq(children.organizationId, orgId)))
      .limit(1);
    if (!child) return Response.json({ error: 'Not found.' }, { status: 404 });

    const [fam] = await db
      .select()
      .from(families)
      .where(and(eq(families.id, child.familyId), eq(families.organizationId, orgId), eq(families.linkedUserId, locals.user.id)))
      .limit(1);
    if (!fam) return Response.json({ error: 'Forbidden' }, { status: 403 });
  }

  await db
    .delete(authorizedPickups)
    .where(and(eq(authorizedPickups.id, pickup.id), eq(authorizedPickups.organizationId, orgId)));

  return Response.json({ ok: true });
};
