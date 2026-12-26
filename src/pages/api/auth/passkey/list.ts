import type { APIRoute } from 'astro';
import { and, desc, eq } from 'drizzle-orm';
import { z } from 'zod';
import { getDb } from '@/db';
import { passkeyCredentials } from '@/db/passkey-schema';
import { createAuth } from '@/lib/auth';

const DeletePasskeySchema = z.object({
  id: z.string().min(1).max(128),
});

function parseTransports(json: string | null): string[] {
  if (!json) return [];
  try {
    const parsed = JSON.parse(json);
    return Array.isArray(parsed) ? parsed.filter((t): t is string => typeof t === 'string') : [];
  } catch {
    return [];
  }
}

export const GET: APIRoute = async ({ request, locals, url }) => {
  try {
    // /api/auth/* is in PUBLIC_PREFIXES; middleware skips populating locals.user.
    const auth = createAuth(locals.runtime.env, url.origin);
    const sessionData = await auth.api.getSession({ headers: request.headers });
    if (!sessionData?.user || !sessionData?.session) {
      return Response.json({ error: 'Unauthorized. Please sign in.' }, { status: 401 });
    }

    const db = getDb(locals.runtime.env.DB);
    // Explicitly omit publicKeySpkiB64 and raw credentialId
    const rows = await db
      .select({
        id: passkeyCredentials.id,
        deviceName: passkeyCredentials.deviceName,
        algorithm: passkeyCredentials.algorithm,
        transportsJson: passkeyCredentials.transportsJson,
        createdAt: passkeyCredentials.createdAt,
        lastUsedAt: passkeyCredentials.lastUsedAt,
      })
      .from(passkeyCredentials)
      .where(eq(passkeyCredentials.userId, sessionData.user.id))
      .orderBy(desc(passkeyCredentials.createdAt));

    return Response.json({
      passkeys: rows.map((row) => ({
        id: row.id,
        deviceName: row.deviceName,
        algorithm: row.algorithm,
        transports: parseTransports(row.transportsJson),
        createdAt: row.createdAt,
        lastUsedAt: row.lastUsedAt,
      })),
    });
  } catch (err) {
    console.error('[passkey/list GET]', err);
    return Response.json({ error: 'Could not load passkeys.' }, { status: 500 });
  }
};

export const DELETE: APIRoute = async ({ request, locals, url }) => {
  try {
    // /api/auth/* is in PUBLIC_PREFIXES; middleware skips populating locals.user.
    const auth = createAuth(locals.runtime.env, url.origin);
    const sessionData = await auth.api.getSession({ headers: request.headers });
    if (!sessionData?.user || !sessionData?.session) {
      return Response.json({ error: 'Unauthorized. Please sign in.' }, { status: 401 });
    }

    let id = url.searchParams.get('id')?.trim() || '';
    if (!id) {
      const parsed = DeletePasskeySchema.safeParse(await request.json().catch(() => null));
      if (!parsed.success) {
        return Response.json({ error: 'Passkey id is required.' }, { status: 400 });
      }
      id = parsed.data.id.trim();
    }

    const db = getDb(locals.runtime.env.DB);
    const deleted = await db
      .delete(passkeyCredentials)
      .where(
        and(
          eq(passkeyCredentials.id, id),
          eq(passkeyCredentials.userId, sessionData.user.id)
        )
      )
      .returning({ id: passkeyCredentials.id });

    if (deleted.length === 0) {
      return Response.json({ error: 'Passkey not found.' }, { status: 404 });
    }

    return Response.json({ ok: true, id: deleted[0].id });
  } catch (err) {
    console.error('[passkey/list DELETE]', err);
    return Response.json({ error: 'Could not revoke passkey.' }, { status: 500 });
  }
};
