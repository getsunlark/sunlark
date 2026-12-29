import { getWorkerEnv } from '@/lib/cf-env';
import type { APIRoute } from 'astro';
import { eq } from 'drizzle-orm';
import { getDb } from '@/db';
import { subscriptions } from '@/db/schema';
import { getOrgEntitlements, getSunlarkEdition } from '@/lib/entitlements';
import {
  fetchStripeSubscription,
  isStripeConfigured,
  listStripeCustomerSubscriptions,
  StripeApiError,
  type EnvRecord,
  type StripeSubscriptionObject,
} from '@/lib/stripe';
import { syncSubscriptionAtomically } from '@/pages/api/webhooks/stripe';

export const POST: APIRoute = async ({ locals }) => {
  if (!locals.user || !locals.organization) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }
  if (locals.memberRole !== 'owner' && locals.memberRole !== 'admin') {
    return Response.json({ error: 'Forbidden: Director / Administrator access required.' }, { status: 403 });
  }

  const d1 = getWorkerEnv(locals).DB;
  const db = getDb(d1);
  const envMap = getWorkerEnv(locals) as unknown as EnvRecord;
  const orgId = locals.organization.id;

  const [sub] = await db
    .select()
    .from(subscriptions)
    .where(eq(subscriptions.organizationId, orgId))
    .limit(1);

  const edition = getSunlarkEdition(getWorkerEnv(locals));
  let synced = false;

  if (edition === 'cloud' && isStripeConfigured(envMap) && (sub?.stripeSubscriptionId || sub?.stripeCustomerId)) {
    try {
      let liveSub: StripeSubscriptionObject | null = null;
      if (sub.stripeSubscriptionId) {
        liveSub = await fetchStripeSubscription(envMap, sub.stripeSubscriptionId);
      } else if (sub.stripeCustomerId) {
        const list = await listStripeCustomerSubscriptions(envMap, sub.stripeCustomerId);
        liveSub =
          list.data.find((s) => s.status === 'active' || s.status === 'trialing' || s.status === 'past_due') ??
          list.data[0] ??
          null;
      }

      if (liveSub) {
        const eventCreated = Math.max(
          Math.floor(Date.now() / 1000),
          sub?.lastStripeEventCreated ?? 0
        );
        await syncSubscriptionAtomically(d1, {
          organizationId: orgId,
          subscription: liveSub,
          eventCreated,
          env: envMap,
        });
        synced = true;
      }
    } catch (err) {
      if (err instanceof StripeApiError) {
        return Response.json({ error: err.message, code: err.code }, { status: err.status >= 400 && err.status < 600 ? err.status : 502 });
      }
      console.error('[SaaS Sync] error:', err);
      return Response.json({ error: 'Failed to sync subscription from Stripe.' }, { status: 500 });
    }
  }

  const entitlements = await getOrgEntitlements(db, orgId, getWorkerEnv(locals));
  return Response.json({
    ok: true,
    synced,
    entitlements,
  });
};
