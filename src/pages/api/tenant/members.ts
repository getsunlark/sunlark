import { getWorkerEnv } from '@/lib/cf-env';
import type { APIRoute } from 'astro';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { getDb } from '@/db';
import { families, member, user } from '@/db/schema';
import { createAuth } from '@/lib/auth';
import { getPostHogServer } from '@/lib/posthog-server';

const AddMemberSchema = z.object({
  name: z.string().min(2),
  email: z.string().email(),
  password: z.string().min(8),
  role: z.enum(['admin', 'staff', 'parent']),
  familyId: z.string().optional(),
});

export const POST: APIRoute = async ({ request, locals, url }) => {
  if (!locals.organization || !['owner', 'admin'].includes(locals.memberRole ?? '')) {
    return Response.json({ error: 'Administrator access required.' }, { status: 403 });
  }
  const orgId = locals.organization.id;

  try {
    const parsed = AddMemberSchema.safeParse(await request.json());
    if (!parsed.success) {
      return Response.json({ error: 'Invalid user details (password min 8 chars).' }, { status: 400 });
    }

    const d = parsed.data;
    const db = getDb(getWorkerEnv(locals).DB);
    const emailLower = d.email.trim().toLowerCase();

    let [existingUser] = await db.select().from(user).where(eq(user.email, emailLower)).limit(1);

    if (!existingUser) {
      const auth = createAuth(getWorkerEnv(locals), url.origin);
      const created = await auth.api.signUpEmail({
        body: {
          name: d.name,
          email: emailLower,
          password: d.password,
        },
      });
      if (!created?.user) {
        return Response.json({ error: 'Could not create user account.' }, { status: 400 });
      }
      const [u] = await db.select().from(user).where(eq(user.id, created.user.id)).limit(1);
      existingUser = u;
    }

    // Add to organization if not already a member
    const [existingMember] = await db
      .select()
      .from(member)
      .where(and(eq(member.organizationId, orgId), eq(member.userId, existingUser.id)))
      .limit(1);

    if (!existingMember) {
      await db.insert(member).values({
        id: crypto.randomUUID(),
        organizationId: orgId,
        userId: existingUser.id,
        role: d.role,
        createdAt: new Date(),
      });
    } else {
      await db.update(member).set({ role: d.role }).where(eq(member.id, existingMember.id));
    }

    // Link family record for Parent Portal access
    if (d.role === 'parent' && d.familyId) {
      await db
        .update(families)
        .set({ linkedUserId: existingUser.id })
        .where(and(eq(families.id, d.familyId), eq(families.organizationId, orgId)));
    }

    const posthog = getPostHogServer(locals);
    if (posthog) {
      posthog.capture({
        event: 'member_added',
        properties: {
          member_role: d.role,
          was_existing_member: Boolean(existingMember),
          linked_family: d.role === 'parent' && Boolean(d.familyId),
        },
        groups: { organization: orgId },
      });
      await posthog.flush().catch(() => {});
    }

    return Response.json({ ok: true, userId: existingUser.id });
  } catch (err) {
    console.error('Add member error:', err);
    return Response.json({ error: 'Failed to provision member account.' }, { status: 500 });
  }
};
