import { getWorkerEnv } from '@/lib/cf-env';
import type { APIRoute } from 'astro';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { getDb } from '@/db';
import { member, session } from '@/db/schema';

const SwitchSchema = z.object({ organizationId: z.string().min(1) });

export const POST: APIRoute = async ({ request, locals }) => {
  if (!locals.user || !locals.session) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const parsed = SwitchSchema.safeParse(await request.json());
  if (!parsed.success) return Response.json({ error: 'Invalid org ID' }, { status: 400 });

  const db = getDb(getWorkerEnv(locals).DB);
  const [m] = await db
    .select()
    .from(member)
    .where(and(eq(member.userId, locals.user.id), eq(member.organizationId, parsed.data.organizationId)))
    .limit(1);

  if (!m) return Response.json({ error: 'Not a member of that organization.' }, { status: 403 });

  await db
    .update(session)
    .set({ activeOrganizationId: m.organizationId, updatedAt: new Date() })
    .where(eq(session.id, locals.session.id));

  return Response.json({ ok: true });
};
