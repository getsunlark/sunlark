import { getWorkerEnv } from '@/lib/cf-env';
import type { APIRoute } from 'astro';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { getDb } from '@/db';
import { familyMembers, member, session } from '@/db/schema';
import { createAuth } from '@/lib/auth';

const AcceptSchema = z.object({
  token: z.string().min(10).max(128),
  email: z.string().email('Enter a valid email address'),
  password: z.string().min(8, 'Password must be at least 8 characters'),
});

export const POST: APIRoute = async ({ request, locals, url }) => {
  try {
    const parsed = AcceptSchema.safeParse(await request.json());
    if (!parsed.success) {
      return Response.json(
        { error: parsed.error.issues[0]?.message || 'Please complete all fields.' },
        { status: 400 }
      );
    }

    const db = getDb(getWorkerEnv(locals).DB);
    const [invite] = await db
      .select()
      .from(familyMembers)
      .where(eq(familyMembers.inviteToken, parsed.data.token.trim()))
      .limit(1);

    if (!invite || invite.status === 'revoked') {
      return Response.json({ error: 'This family invite link is invalid or has been revoked.' }, { status: 404 });
    }

    if (invite.status === 'active' && invite.userId) {
      return Response.json(
        { error: 'This invite has already been accepted. Please sign in on the Login page.' },
        { status: 409 }
      );
    }

    const email = parsed.data.email.trim().toLowerCase();
    const auth = createAuth(getWorkerEnv(locals), url.origin);

    // Create Better Auth account (or sign in if user already exists with matching password)
    let authRes = await auth.api.signUpEmail({
      body: {
        name: invite.fullName,
        email,
        password: parsed.data.password,
      },
      asResponse: true,
    });

    if (!authRes.ok) {
      authRes = await auth.api.signInEmail({
        body: {
          email,
          password: parsed.data.password,
        },
        asResponse: true,
      });
    }

    if (!authRes.ok) {
      const errBody = await authRes.json().catch(() => ({}));
      return Response.json(
        { error: (errBody as { message?: string }).message || 'Could not create your family account. Try another email or sign in.' },
        { status: 400 }
      );
    }

    const payload = (await authRes.json()) as { user?: { id: string } };
    const userId = payload.user?.id;
    if (!userId) {
      return Response.json({ error: 'Account creation did not return a user session.' }, { status: 500 });
    }

    // Ensure organization membership with role = 'parent'
    const [existingMember] = await db
      .select()
      .from(member)
      .where(and(eq(member.organizationId, invite.organizationId), eq(member.userId, userId)))
      .limit(1);

    if (!existingMember) {
      await db.insert(member).values({
        id: crypto.randomUUID(),
        organizationId: invite.organizationId,
        userId,
        role: 'parent',
        createdAt: new Date(),
      });
    }

    // Activate family_members record
    await db
      .update(familyMembers)
      .set({
        userId,
        email,
        status: 'active',
        acceptedAt: new Date().toISOString(),
      })
      .where(eq(familyMembers.id, invite.id));

    // Pin activeOrganizationId on the new session
    await db
      .update(session)
      .set({ activeOrganizationId: invite.organizationId })
      .where(eq(session.userId, userId));

    const headers = new Headers({ 'Content-Type': 'application/json' });
    const setCookies = (authRes.headers as unknown as { getSetCookie?: () => string[] }).getSetCookie?.() ?? [];
    for (const c of setCookies) headers.append('set-cookie', c);
    if (setCookies.length === 0) {
      const single = authRes.headers.get('set-cookie');
      if (single) headers.set('set-cookie', single);
    }

    return new Response(
      JSON.stringify({ ok: true, redirectTo: '/portal', accessLevel: invite.accessLevel }),
      { status: 200, headers }
    );
  } catch (err) {
    console.error('[join-family]', err);
    return Response.json({ error: 'Could not accept family invite.' }, { status: 500 });
  }
};
