import type { APIRoute } from 'astro';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { getDb } from '@/db';
import { passkeyCredentials } from '@/db/passkey-schema';
import { user } from '@/db/schema';
import { getWorkerEnv } from '@/lib/cf-env';
import { createPasskeyChallenge, resolveRpConfig, type PasskeyTransport } from '@/lib/passkey';

const LoginOptionsSchema = z
  .object({
    email: z.string().email().max(254).optional().or(z.literal('')),
  })
  .optional();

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
    const rawBody = await request.text();
    let jsonBody: unknown = undefined;
    if (rawBody.trim().length > 0) {
      try {
        jsonBody = JSON.parse(rawBody);
      } catch {
        return Response.json({ error: 'Invalid JSON request body.' }, { status: 400 });
      }
    }

    const parsed = LoginOptionsSchema.safeParse(jsonBody);
    if (!parsed.success) {
      return Response.json({ error: 'Please enter a valid email address.' }, { status: 400 });
    }

    const env = getWorkerEnv(locals);
    const db = getDb(env.DB);
    const rp = resolveRpConfig(env, url);

    const normalizedEmail = parsed.data?.email?.trim().toLowerCase() || '';
    let allowCredentials: Array<{ id: string; type: 'public-key'; transports?: PasskeyTransport[] }> = [];

    if (normalizedEmail) {
      const [matchedUser] = await db
        .select({ id: user.id })
        .from(user)
        .where(eq(user.email, normalizedEmail))
        .limit(1);

      if (matchedUser) {
        const creds = await db
          .select({
            credentialId: passkeyCredentials.credentialId,
            transportsJson: passkeyCredentials.transportsJson,
          })
          .from(passkeyCredentials)
          .where(eq(passkeyCredentials.userId, matchedUser.id));

        allowCredentials = creds.map((cred) => {
          const transports = parseStoredTransports(cred.transportsJson);
          return {
            id: cred.credentialId,
            type: 'public-key' as const,
            ...(transports ? { transports } : {}),
          };
        });
      }
      // Never leak whether the email exists: always return a valid challenge below.
    }

    const { challenge, expiresAt } = await createPasskeyChallenge(db, {
      purpose: 'login',
      userId: null,
    });

    return Response.json({
      challenge,
      rpId: rp.rpId,
      timeout: 60000,
      userVerification: 'preferred',
      allowCredentials,
      expiresAt,
    });
  } catch (err) {
    console.error('[passkey/login-options]', err);
    return Response.json({ error: 'Could not start passkey sign-in.' }, { status: 500 });
  }
};
