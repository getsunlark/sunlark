import type { APIRoute } from 'astro';
import { eq } from 'drizzle-orm';
import { getDb } from '@/db';
import { passkeyCredentials } from '@/db/passkey-schema';
import { getWorkerEnv } from '@/lib/cf-env';
import {
  bytesToBase64Url,
  COSE_ALG_ES256,
  COSE_ALG_RS256,
  createPasskeyChallenge,
  requireSession,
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
    const authRes = await requireSession(locals, request, url.origin);
    if (!authRes.ok) {
      return authRes.response;
    }

    const env = getWorkerEnv(locals);
    const db = getDb(env.DB);
    const rp = resolveRpConfig(env, url);

    const existing = await db
      .select({
        credentialId: passkeyCredentials.credentialId,
        transportsJson: passkeyCredentials.transportsJson,
      })
      .from(passkeyCredentials)
      .where(eq(passkeyCredentials.userId, authRes.user.id));

    const { challenge, expiresAt } = await createPasskeyChallenge(db, {
      purpose: 'register',
      userId: authRes.user.id,
    });

    const excludeCredentials = existing.map((cred) => {
      const transports = parseStoredTransports(cred.transportsJson);
      return {
        id: cred.credentialId,
        type: 'public-key' as const,
        ...(transports ? { transports } : {}),
      };
    });

    const userIdBytes = utf8Encoder.encode(authRes.user.id).slice(0, 64);

    return Response.json({
      challenge,
      rp: {
        name: rp.rpName,
        id: rp.rpId,
      },
      user: {
        id: bytesToBase64Url(userIdBytes),
        name: authRes.user.email,
        displayName: authRes.user.name || authRes.user.email,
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
