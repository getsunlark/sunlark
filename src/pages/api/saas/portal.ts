import { getWorkerEnv } from '@/lib/cf-env';
import type { APIRoute } from 'astro';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { getDb } from '@/db';
import { subscriptions } from '@/db/schema';
import {
  createBillingPortalSession,
  isStripeConfigured,
  StripeApiError,
  type EnvRecord,
} from '@/lib/stripe';

const PortalSchema = z.object({
  returnPath: z.string().optional(),
});

function safeLocalPath(path: string | undefined, fallback: string): string {
  if (!path || !path.startsWith('/') || path.startsWith('//')) return fallback;
  return path;
}

export const POST: APIRoute = async ({ request, locals, url }) => {
  if (!locals.user || !locals.organization) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }
  if (locals.memberRole !== 'owner' && locals.memberRole !== 'admin') {
    return Response.json({ error: 'Forbidden: Director / Administrator access required.' }, { status: 403 });
  }

  const envMap = getWorkerEnv(locals) as unknown as EnvRecord;
  if (!isStripeConfigured(envMap)) {
    return Response.json(
      {
        error: 'Stripe billing is not yet configured in this environment.',
        code: 'STRIPE_NOT_CONFIGURED',
      },
      { status: 503 }
    );
  }

  let body: unknown = {};
  try {
    const text = await request.text();
    if (text.trim()) body = JSON.parse(text);
  } catch {
    return Response.json({ error: 'Invalid JSON request body.' }, { status: 400 });
  }

  const parsed = PortalSchema.safeParse(body);
  if (!parsed.success) {
    return Response.json({ error: 'Invalid portal request.' }, { status: 400 });
  }

  const db = getDb(getWorkerEnv(locals).DB);
  const [sub] = await db
    .select()
    .from(subscriptions)
    .where(eq(subscriptions.organizationId, locals.organization.id))
    .limit(1);

  if (!sub?.stripeCustomerId) {
    return Response.json(
      { error: 'No Stripe billing profile exists yet. Choose a plan first to start billing.' },
      { status: 400 }
    );
  }

  const origin = envMap.APP_URL || url.origin;
  const returnUrl = `${origin}${safeLocalPath(parsed.data.returnPath, '/settings/plan')}`;

  try {
    const portal = await createBillingPortalSession(envMap, {
      stripeCustomerId: sub.stripeCustomerId,
      returnUrl,
    });

    return Response.json({ ok: true, url: portal.url });
  } catch (err) {
    if (err instanceof StripeApiError) {
      return Response.json({ error: err.message, code: err.code }, { status: err.status >= 400 && err.status < 600 ? err.status : 502 });
    }
    console.error('[SaaS Portal] error:', err);
    return Response.json({ error: 'Failed to open Stripe Customer Portal.' }, { status: 500 });
  }
};
