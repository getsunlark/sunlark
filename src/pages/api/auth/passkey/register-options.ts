import type { APIRoute } from 'astro';
import { eq } from 'drizzle-orm';
import { getDb } from '@/db';
import { passkeyCredentials } from '@/db/passkey-schema';
import { createAuth } from '@/lib/auth';
import {
  bytesToBase64Url,
  COSE_ALG_ES256,
  COSE_ALG_RS256,
  createPasskeyChallenge,
  resolveRpConfig,
  type PasskeyTransport,
} from '@/lib/passkey';

const utf8Encoder = new TextEncoder();

function parseStoredTransports(json: string | null): PasskeyTransport[] | undefined {
  if (!json) return undefined;
  try {
    const parsed = JSON.parse(json);
    if (Array.isArray(parsed) && parsed.length > 0) {
      return parsed.filter((t): t is PasskeyTransport => typeof t === 'string');
    }
  } catch {
    // Ignore malformed JSON
  }
  return undefined;
}

export const POST: APIRoute = async ({ request, locals, url }) => {
  try {
    // /api/auth/* is in PUBLIC_PREFIXES; middleware skips populating locals.user.
    const auth = createAuth(locals.runtime.env, url.origin);
    const sessionData = await auth.api.getSession({ headers: request.headers });
    if (!sessionData?.user || !sessionData?.session) {
      return Response.json({ error: 'Unauthorized. Please sign in.' }, { status: 401 });
    }

    const db = getDb(locals.runtime.env.DB);
    const rp = resolveRpConfig(locals.runtime.env, url);

    const existing = await db
      .select({
        credentialId: passkeyCredentials.credentialId,
        transportsJson: passkeyCredentials.transportsJson,
      })
      .from(passkeyCredentials)
      .where(eq(passkeyCredentials.userId, sessionData.user.id));

    const { challenge, expiresAt } = await createPasskeyChallenge(db, {
      purpose: 'register',
      userId: sessionData.user.id,
    });

    const excludeCredentials = existing.map((cred) => {
      const transports = parseStoredTransports(cred.transportsJson);
      return {
        id: cred.credentialId,
        type: 'public-key' as const,
        ...(transports ? { transports } : {}),
      };
    });

    const userIdBytes = utf8Encoder.encode(sessionData.user.id).slice(0, 64);

    return Response.json({
      challenge,
      rp: {
        name: rp.rpName,
        id: rp.rpId,
      },
      user: {
        id: bytesToBase64Url(userIdBytes),
        name: sessionData.user.email,
        displayName: sessionData.user.name || sessionData.user.email,
      },
      pubKeyCredParams: [
        { alg: COSE_ALG_ES256, type: 'public-key' },
        { alg: COSE_ALG_RS256, type: 'public-key' },
      ],
      timeout: 60000,
      attestation: 'none',
      excludeCredentials,
      authenticatorSelection: {
        residentKey: 'preferred',
        userVerification: 'preferred',
      },
      expiresAt,
    });
  } catch (err) {
    console.error('[passkey/register-options]', err);
    return Response.json({ error: 'Could not start passkey registration.' }, { status: 500 });
  }
};
