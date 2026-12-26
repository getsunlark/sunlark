import type { APIRoute } from 'astro';
import { and, desc, eq } from 'drizzle-orm';
import { z } from 'zod';
import { pushSubscriptions, type PushSubscriptionRow } from '@/db/push-schema';
import { getWorkerEnv } from '@/lib/cf-env';
import {
  buildPushPayload,
  detectPushPlatform,
  getPushDb,
  getVapidPublicKey,
  notifyUserPush,
  validatePushEndpoint,
  validatePushSubscriptionKeys,
} from '@/lib/web-push';

const SubscribeSchema = z.object({
  action: z.literal('subscribe').optional(),
  endpoint: z.string().min(1).max(2048),
  keys: z.object({
    p256dh: z.string().min(1).max(256),
    auth: z.string().min(1).max(128),
  }),
  declarativeSupported: z.boolean().optional(),
});

const DeleteSchema = z
  .object({
    id: z.string().min(1).max(128).optional(),
    endpoint: z.string().min(1).max(2048).optional(),
  })
  .refine((v) => Boolean(v.id || v.endpoint), {
    message: 'Provide subscription id or endpoint to remove.',
  });

function getEndpointHost(endpoint: string): string {
  try {
    return new URL(endpoint).hostname;
  } catch {
    return 'unknown';
  }
}

/**
 * Projects a DB subscription row to a safe UI DTO.
 * Never exposes p256dh, auth, or the secret-bearing full endpoint URL.
 */
function toPublicSubscription(row: PushSubscriptionRow) {
  return {
    id: row.id,
    platform: row.platform,
    userAgent: row.userAgent,
    declarativeSupported: row.declarativeSupported,
    endpointHost: getEndpointHost(row.endpoint),
    createdAt: row.createdAt,
    lastUsedAt: row.lastUsedAt,
  };
}

export const GET: APIRoute = async ({ locals }) => {
  if (!locals.user || !locals.organization) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const env = getWorkerEnv(locals);
  let publicKey: string | null = null;
  let configError: string | null = null;
  try {
    publicKey = getVapidPublicKey(env);
  } catch (err) {
    configError = err instanceof Error ? err.message : 'Invalid VAPID configuration';
  }

  const db = getPushDb(env.DB);
  const rows = await db
    .select()
    .from(pushSubscriptions)
    .where(
      and(
        eq(pushSubscriptions.organizationId, locals.organization.id),
        eq(pushSubscriptions.userId, locals.user.id)
      )
    )
    .orderBy(desc(pushSubscriptions.createdAt));

  return Response.json({
    configured: Boolean(publicKey) && !configError,
    publicKey: configError ? null : publicKey,
    ...(configError ? { error: configError } : {}),
    subscriptions: rows.map(toPublicSubscription),
  });
};

export const POST: APIRoute = async ({ request, locals }) => {
  if (!locals.user || !locals.organization) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  let body: Record<string, unknown>;
  try {
    const raw = await request.json();
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return Response.json({ error: 'Request body must be a JSON object.' }, { status: 400 });
    }
    body = raw as Record<string, unknown>;
  } catch {
    return Response.json({ error: 'Invalid JSON body.' }, { status: 400 });
  }

  const env = getWorkerEnv(locals);
  const db = getPushDb(env.DB);
  const orgId = locals.organization.id;
  const userId = locals.user.id;

  // Test notification branch
  if (body.action === 'test') {
    const payload = buildPushPayload({
      title: 'Sunlark Alerts Active',
      body: 'Push notifications are enabled and working on this device.',
      navigate: '/portal',
      tag: 'sunlark-push-test',
    });

    const summary = await notifyUserPush(env, db, orgId, userId, payload);
    if (!summary.configured) {
      return Response.json(
        { error: 'Push notifications are not configured in this environment.', ...summary },
        { status: 503 }
      );
    }

    return Response.json({ ok: true, ...summary });
  }

  // Subscribe / upsert branch
  const parsed = SubscribeSchema.safeParse(body);
  if (!parsed.success) {
    return Response.json(
      { error: 'Invalid push subscription payload.', details: parsed.error.flatten().fieldErrors },
      { status: 400 }
    );
  }

  const endpointCheck = validatePushEndpoint(parsed.data.endpoint);
  if (!endpointCheck.ok) {
    return Response.json({ error: endpointCheck.error }, { status: 400 });
  }

  const keyCheck = validatePushSubscriptionKeys(parsed.data.keys);
  if (!keyCheck.ok) {
    return Response.json({ error: keyCheck.error }, { status: 400 });
  }

  const userAgentHeader = request.headers.get('user-agent')?.slice(0, 512) ?? null;
  const platform = detectPushPlatform(userAgentHeader);
  const declarativeSupported = Boolean(parsed.data.declarativeSupported);
  const normalizedEndpoint = endpointCheck.url.toString();
  const now = new Date().toISOString();
  const id = crypto.randomUUID();

  await db
    .insert(pushSubscriptions)
    .values({
      id,
      organizationId: orgId,
      userId,
      endpoint: normalizedEndpoint,
      p256dh: parsed.data.keys.p256dh,
      auth: parsed.data.keys.auth,
      userAgent: userAgentHeader,
      platform,
      declarativeSupported,
      createdAt: now,
      lastUsedAt: null,
    })
    .onConflictDoUpdate({
      target: [pushSubscriptions.userId, pushSubscriptions.endpoint],
      set: {
        organizationId: orgId,
        p256dh: parsed.data.keys.p256dh,
        auth: parsed.data.keys.auth,
        userAgent: userAgentHeader,
        platform,
        declarativeSupported,
      },
    });

  const [saved] = await db
    .select()
    .from(pushSubscriptions)
    .where(
      and(
        eq(pushSubscriptions.organizationId, orgId),
        eq(pushSubscriptions.userId, userId),
        eq(pushSubscriptions.endpoint, normalizedEndpoint)
      )
    )
    .limit(1);

  return Response.json({
    ok: true,
    subscription: saved
      ? toPublicSubscription(saved)
      : {
          id,
          platform,
          userAgent: userAgentHeader,
          declarativeSupported,
          endpointHost: endpointCheck.url.hostname,
          createdAt: now,
          lastUsedAt: null,
        },
  });
};

export const DELETE: APIRoute = async ({ request, url, locals }) => {
  if (!locals.user || !locals.organization) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  let input: { id?: string; endpoint?: string } = {};
  const queryId = url.searchParams.get('id')?.trim();
  if (queryId) {
    input.id = queryId;
  } else {
    try {
      const raw = await request.json();
      const parsed = DeleteSchema.safeParse(raw);
      if (!parsed.success) {
        return Response.json(
          { error: parsed.error.issues[0]?.message || 'Provide subscription id or endpoint.' },
          { status: 400 }
        );
      }
      input = parsed.data;
    } catch {
      return Response.json({ error: 'Provide subscription id or endpoint.' }, { status: 400 });
    }
  }

  const db = getPushDb(getWorkerEnv(locals).DB);
  const orgId = locals.organization.id;
  const userId = locals.user.id;

  const condition = input.id
    ? and(
        eq(pushSubscriptions.organizationId, orgId),
        eq(pushSubscriptions.userId, userId),
        eq(pushSubscriptions.id, input.id)
      )
    : and(
        eq(pushSubscriptions.organizationId, orgId),
        eq(pushSubscriptions.userId, userId),
        eq(pushSubscriptions.endpoint, input.endpoint!)
      );

  const deletedRows = await db.delete(pushSubscriptions).where(condition).returning({ id: pushSubscriptions.id });

  return Response.json({ ok: true, deleted: deletedRows.length });
};
