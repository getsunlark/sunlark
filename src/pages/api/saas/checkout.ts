import { getWorkerEnv } from '@/lib/cf-env';
import type { APIRoute } from 'astro';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { getDb } from '@/db';
import { subscriptions } from '@/db/schema';
import { getPostHogServer } from '@/lib/posthog-server';
import {
  createCheckoutSession,
  getStripePriceIds,
  isStripeConfigured,
  StripeApiError,
  type EnvRecord,
} from '@/lib/stripe';

const CheckoutSchema = z
  .object({
    planKey: z.enum(['starter_monthly', 'core_monthly', 'core_annual']).optional(),
    addonKey: z.enum(['sms', 'vault', 'autopay']).optional(),
    successPath: z.string().optional(),
    cancelPath: z.string().optional(),
  })
  .refine((d) => Boolean(d.planKey || d.addonKey), {
    message: 'Either planKey or addonKey is required.',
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

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: 'Invalid JSON request body.' }, { status: 400 });
  }

  const parsed = CheckoutSchema.safeParse(body);
  if (!parsed.success) {
    return Response.json(
      { error: 'Invalid checkout request.', details: parsed.error.flatten() },
      { status: 400 }
    );
  }

  const { planKey, addonKey, successPath, cancelPath } = parsed.data;
  const priceIdsConfig = getStripePriceIds(envMap);
  const linePriceIds: string[] = [];
  if (planKey) linePriceIds.push(priceIdsConfig.plans[planKey]);
  if (addonKey) linePriceIds.push(priceIdsConfig.addons[addonKey]);

  const db = getDb(getWorkerEnv(locals).DB);
  const [existingSub] = await db
    .select()
    .from(subscriptions)
    .where(eq(subscriptions.organizationId, locals.organization.id))
    .limit(1);

  const origin = envMap.APP_URL || url.origin;
  const successUrl = `${origin}${safeLocalPath(successPath, '/settings/plan?checkout=success')}`;
  const cancelUrl = `${origin}${safeLocalPath(cancelPath, '/settings/plan?checkout=canceled')}`;

  try {
    const session = await createCheckoutSession(envMap, {
      organizationId: locals.organization.id,
      priceIds: linePriceIds,
      successUrl,
      cancelUrl,
      stripeCustomerId: existingSub?.stripeCustomerId ?? null,
      customerEmail: existingSub?.stripeCustomerId ? null : locals.user.email,
      trialDays: !existingSub?.stripeSubscriptionId && planKey ? 14 : undefined,
      planKey,
      addonKey,
    });

    if (!session.url) {
      return Response.json({ error: 'Stripe did not return a checkout URL.' }, { status: 502 });
    }

    const posthog = getPostHogServer(locals);
    if (posthog) {
      posthog.capture({
        event: 'checkout_session_created',
        properties: {
          plan_key: planKey ?? null,
          addon_key: addonKey ?? null,
          has_existing_subscription: Boolean(existingSub?.stripeSubscriptionId),
          trial_days: !existingSub?.stripeSubscriptionId && planKey ? 14 : 0,
        },
        groups: { organization: locals.organization.id },
      });
      await posthog.flush().catch(() => {});
    }

    return Response.json({
      ok: true,
      url: session.url,
      sessionId: session.id,
    });
  } catch (err) {
    if (err instanceof StripeApiError) {
      return Response.json({ error: err.message, code: err.code }, { status: err.status >= 400 && err.status < 600 ? err.status : 502 });
    }
    console.error('[SaaS Checkout] error:', err);
    return Response.json({ error: 'Failed to create Stripe checkout session.' }, { status: 500 });
  }
};
