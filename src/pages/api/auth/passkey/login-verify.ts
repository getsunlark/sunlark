import type { APIRoute } from 'astro';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { getDb } from '@/db';
import { passkeyCredentials } from '@/db/passkey-schema';
import { user } from '@/db/schema';
import { getWorkerEnv } from '@/lib/cf-env';
import {
  consumePasskeyChallenge,
  mintBetterAuthSessionCookie,
  PasskeyError,
  peekChallengeFromClientData,
  resolveRpConfig,
  verifyAuthenticationResponse,
} from '@/lib/passkey';
import { resolveUserOrganization } from '@/lib/tenant';

const LoginVerifySchema = z.object({
  id: z.string().min(1).max(1024),
  rawId: z.string().min(1).max(1024).optional(),
  type: z.literal('public-key').optional(),
  response: z.object({
    clientDataJSON: z.string().min(1).max(8192),
    authenticatorData: z.string().min(1).max(8192),
    signature: z.string().min(1).max(4096),
    userHandle: z.string().max(1024).nullable().optional(),
  }),
});

export const POST: APIRoute = async ({ request, locals, url }) => {
  try {
    const parsed = LoginVerifySchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) {
      return Response.json({ error: 'Invalid passkey sign-in payload.' }, { status: 400 });
    }

    if (parsed.data.rawId && parsed.data.rawId !== parsed.data.id) {
      return Response.json({ error: 'Credential identifier mismatch.' }, { status: 400 });
    }

    const env = getWorkerEnv(locals);
    const db = getDb(env.DB);
    const rp = resolveRpConfig(env, url);

    let claimedChallenge: string;
    try {
      claimedChallenge = peekChallengeFromClientData(parsed.data.response.clientDataJSON);
    } catch (err) {
      if (err instanceof PasskeyError) {
        return Response.json({ error: err.message, code: err.code }, { status: 400 });
      }
      throw err;
    }

    // Atomically consume single-use challenge before cryptographic verification
    const challengeRow = await consumePasskeyChallenge(db, {
      challenge: claimedChallenge,
      purpose: 'login',
    });
    if (!challengeRow) {
      return Response.json(
        { error: 'Passkey sign-in challenge expired or was already used. Please try again.' },
        { status: 400 }
      );
    }

    const [cred] = await db
      .select()
      .from(passkeyCredentials)
      .where(eq(passkeyCredentials.credentialId, parsed.data.id))
      .limit(1);

    if (!cred) {
      return Response.json(
        { error: 'This passkey is not recognized. Please sign in another way.' },
        { status: 401 }
      );
    }

    const verified = await verifyAuthenticationResponse({
      payload: parsed.data,
      expectedChallenge: challengeRow.challenge,
      expectedOrigin: rp.origin,
      expectedRpId: rp.rpId,
      publicKeySpkiB64: cred.publicKeySpkiB64,
      algorithm: cred.algorithm,
      storedCounter: cred.counter,
    });

    // Atomic anti-race counter & last_used_at update
    const nowIso = new Date().toISOString();
    const updated = await db
      .update(passkeyCredentials)
      .set({
        counter: verified.newCounter,
        lastUsedAt: nowIso,
      })
      .where(and(eq(passkeyCredentials.id, cred.id), eq(passkeyCredentials.counter, cred.counter)))
      .returning({ id: passkeyCredentials.id });

    if (updated.length === 0) {
      return Response.json(
        { error: 'Concurrent passkey sign-in detected. Please try again.' },
        { status: 409 }
      );
    }

    const [userRow] = await db
      .select({ id: user.id })
      .from(user)
      .where(eq(user.id, cred.userId))
      .limit(1);

    if (!userRow) {
      return Response.json({ error: 'Account not found.' }, { status: 401 });
    }

    const resolved = await resolveUserOrganization(db, userRow.id, null);
    const activeOrganizationId = resolved.activeOrg?.id ?? null;

    let redirectTo = '/dashboard';
    if (!resolved.activeOrg) {
      redirectTo = '/onboarding';
    } else if (resolved.memberRole === 'parent') {
      redirectTo = '/portal';
    }

    const { setCookie } = await mintBetterAuthSessionCookie({
      db,
      env,
      request,
      origin: rp.origin,
      userId: userRow.id,
      activeOrganizationId,
    });

    return new Response(JSON.stringify({ ok: true, redirectTo }), {
      status: 200,
      headers: {
        'Content-Type': 'application/json',
        'Set-Cookie': setCookie,
      },
    });
  } catch (err) {
    if (err instanceof PasskeyError) {
      return Response.json({ error: err.message, code: err.code }, { status: 401 });
    }
    console.error('[passkey/login-verify]', err);
    return Response.json({ error: 'Could not verify passkey sign-in.' }, { status: 500 });
  }
};
