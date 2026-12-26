import type { APIRoute } from 'astro';
import { z } from 'zod';
import { getDb } from '@/db';
import { passkeyCredentials } from '@/db/passkey-schema';
import { createAuth } from '@/lib/auth';
import {
  consumePasskeyChallenge,
  PasskeyError,
  peekChallengeFromClientData,
  resolveRpConfig,
  sanitizeDeviceName,
  verifyRegistrationResponse,
} from '@/lib/passkey';

const RegisterVerifySchema = z.object({
  id: z.string().min(1).max(1024).optional(),
  rawId: z.string().min(1).max(1024).optional(),
  type: z.literal('public-key').optional(),
  deviceName: z.string().max(120).optional(),
  response: z.object({
    clientDataJSON: z.string().min(1).max(8192),
    attestationObject: z.string().min(1).max(16384),
    transports: z.array(z.string().max(32)).max(10).optional(),
  }),
});

export const POST: APIRoute = async ({ request, locals, url }) => {
  try {
    // /api/auth/* is in PUBLIC_PREFIXES; middleware skips populating locals.user.
    const auth = createAuth(locals.runtime.env, url.origin);
    const sessionData = await auth.api.getSession({ headers: request.headers });
    if (!sessionData?.user || !sessionData?.session) {
      return Response.json({ error: 'Unauthorized. Please sign in.' }, { status: 401 });
    }

    const parsed = RegisterVerifySchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) {
      return Response.json({ error: 'Invalid passkey registration payload.' }, { status: 400 });
    }

    const db = getDb(locals.runtime.env.DB);
    const rp = resolveRpConfig(locals.runtime.env, url);

    let claimedChallenge: string;
    try {
      claimedChallenge = peekChallengeFromClientData(parsed.data.response.clientDataJSON);
    } catch (err) {
      if (err instanceof PasskeyError) {
        return Response.json({ error: err.message, code: err.code }, { status: 400 });
      }
      throw err;
    }

    // Atomically consume single-use challenge bound strictly to this user & purpose='register'
    const challengeRow = await consumePasskeyChallenge(db, {
      challenge: claimedChallenge,
      purpose: 'register',
      userId: sessionData.user.id,
    });
    if (!challengeRow) {
      return Response.json(
        { error: 'Passkey registration challenge expired or was already used. Please try again.' },
        { status: 400 }
      );
    }

    const verified = await verifyRegistrationResponse({
      payload: parsed.data,
      expectedChallenge: challengeRow.challenge,
      expectedOrigin: rp.origin,
      expectedRpId: rp.rpId,
    });

    const id = crypto.randomUUID();
    const nowIso = new Date().toISOString();
    const deviceName = sanitizeDeviceName(parsed.data.deviceName);

    try {
      await db.insert(passkeyCredentials).values({
        id,
        userId: sessionData.user.id,
        credentialId: verified.credentialId,
        publicKeySpkiB64: verified.publicKeySpkiB64,
        algorithm: verified.algorithm,
        counter: verified.counter,
        transportsJson: verified.transports.length > 0 ? JSON.stringify(verified.transports) : null,
        deviceName,
        createdAt: nowIso,
        lastUsedAt: null,
      });
    } catch (dbErr) {
      const msg = dbErr instanceof Error ? dbErr.message : '';
      if (msg.includes('UNIQUE constraint')) {
        return Response.json(
          { error: 'This passkey is already registered.' },
          { status: 409 }
        );
      }
      throw dbErr;
    }

    return Response.json(
      {
        ok: true,
        passkey: {
          id,
          deviceName,
          algorithm: verified.algorithm,
          transports: verified.transports,
          createdAt: nowIso,
          lastUsedAt: null,
        },
      },
      { status: 201 }
    );
  } catch (err) {
    if (err instanceof PasskeyError) {
      return Response.json({ error: err.message, code: err.code }, { status: 400 });
    }
    console.error('[passkey/register-verify]', err);
    return Response.json({ error: 'Could not verify passkey registration.' }, { status: 500 });
  }
};
