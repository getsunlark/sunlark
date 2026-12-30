import type { APIRoute } from 'astro';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { getDb } from '@/db';
import { tenantIntegrations } from '@/db/pay-links-schema';
import { getWorkerEnv } from '@/lib/cf-env';
import {
  clearTenantConnectAccount,
  getTenantIntegrationStatus,
  saveTenantConnectAccount,
} from '@/lib/integrations';
import { StripeApiError } from '@/lib/stripe';
import {
  createConnectAccountLink,
  createConnectExpressAccount,
  createConnectLoginLink,
  isPlatformStripeConfigured,
  retrieveConnectAccount,
} from '@/lib/stripe-connect';
import { resolveCanonicalOrigin } from '@/lib/tuition-pay';

const ALLOWED_ROLES = new Set(['owner', 'admin', 'director']);

const ConnectActionSchema = z.object({
  action: z.enum(['onboard', 'dashboard', 'refresh', 'disconnect']),
});

function requireDirector(locals: App.Locals): Response | null {
  if (!locals.user || !locals.organization) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }
  if (!ALLOWED_ROLES.has(locals.memberRole ?? '')) {
    return Response.json(
      { error: 'Forbidden: Director / Administrator access required.' },
      { status: 403 }
    );
  }
  return null;
}

export const GET: APIRoute = async ({ locals, url }) => {
  const denied = requireDirector(locals);
  if (denied) return denied;

  const orgId = locals.organization!.id;

  try {
    const env = getWorkerEnv(locals);
    const db = getDb(env.DB);
    let status = await getTenantIntegrationStatus(env, db, orgId);

    if (
      url.searchParams.get('refresh') === '1' &&
      status.connect.connected &&
      status.connect.accountId &&
      status.connect.available
    ) {
      const account = await retrieveConnectAccount(env, status.connect.accountId);
      await saveTenantConnectAccount(db, orgId, account);
      status = await getTenantIntegrationStatus(env, db, orgId);
    }

    return Response.json({
      connect: status.connect,
      stripeReady: status.stripeReady,
      paymentMode: status.paymentMode,
    });
  } catch (err) {
    if (err instanceof StripeApiError) {
      console.error('[Stripe Connect GET] Stripe API error:', err.status, err.code, err.message);
      return Response.json(
        { error: 'Unable to sync payout account status from Stripe right now.' },
        { status: 502 }
      );
    }
    console.error('[Stripe Connect GET] Error:', err);
    return Response.json({ error: 'Failed to load payout account status.' }, { status: 500 });
  }
};

export const POST: APIRoute = async ({ request, locals, url }) => {
  const denied = requireDirector(locals);
  if (denied) return denied;

  const orgId = locals.organization!.id;

  try {
    const body = await request.json().catch(() => null);
    const parsed = ConnectActionSchema.safeParse(body);
    if (!parsed.success) {
      return Response.json(
        { error: 'Invalid Stripe Connect action.', details: parsed.error.flatten() },
        { status: 400 }
      );
    }

    const env = getWorkerEnv(locals);
    const db = getDb(env.DB);
    const { action } = parsed.data;

    if (action === 'disconnect') {
      await clearTenantConnectAccount(db, orgId);
      const status = await getTenantIntegrationStatus(env, db, orgId);
      return Response.json({
        connect: status.connect,
        stripeReady: status.stripeReady,
        paymentMode: status.paymentMode,
      });
    }

    if (!isPlatformStripeConfigured(env)) {
      return Response.json(
        { error: 'Stripe Connect is not configured in this environment.' },
        { status: 503 }
      );
    }

    const [row] = await db
      .select({ stripeConnectAccountId: tenantIntegrations.stripeConnectAccountId })
      .from(tenantIntegrations)
      .where(eq(tenantIntegrations.organizationId, orgId))
      .limit(1);

    let accountId = row?.stripeConnectAccountId?.trim() || null;

    if (action === 'onboard') {
      if (!accountId) {
        const created = await createConnectExpressAccount(env, {
          organizationId: orgId,
          centerName: locals.tenantSettings?.legalName || locals.organization!.name,
          email: locals.tenantSettings?.email || locals.user!.email,
        });
        await saveTenantConnectAccount(db, orgId, created);
        accountId = created.id;
      }

      const origin = resolveCanonicalOrigin(env, url.origin);
      const link = await createConnectAccountLink(env, {
        accountId,
        returnUrl: `${origin}/settings?connect=return#online-payments`,
        refreshUrl: `${origin}/settings?connect=refresh#online-payments`,
      });

      return Response.json({ url: link.url, accountId });
    }

    if (!accountId) {
      return Response.json(
        { error: 'No connected payout account found. Start onboarding first.' },
        { status: 400 }
      );
    }

    if (action === 'dashboard') {
      const origin = resolveCanonicalOrigin(env, url.origin);
      const loginLink = await createConnectLoginLink(
        env,
        accountId,
        undefined,
        `${origin}/settings?connect=refresh#online-payments`
      );
      return Response.json({ url: loginLink.url });
    }

    // action === 'refresh'
    const account = await retrieveConnectAccount(env, accountId);
    await saveTenantConnectAccount(db, orgId, account);
    const status = await getTenantIntegrationStatus(env, db, orgId);
    return Response.json({
      connect: status.connect,
      stripeReady: status.stripeReady,
      paymentMode: status.paymentMode,
    });
  } catch (err) {
    if (err instanceof StripeApiError) {
      console.error('[Stripe Connect POST] Stripe API error:', err.status, err.code, err.message);
      if (err.code === 'account_create_activation_required') {
        return Response.json(
          {
            error:
              'Your live Stripe platform account still needs activation before connecting centers. Complete activation at dashboard.stripe.com/account/onboarding and try again.',
          },
          { status: 503 }
        );
      }
      return Response.json(
        { error: 'Stripe could not complete that request right now. Please try again shortly.' },
        { status: 502 }
      );
    }
    console.error('[Stripe Connect POST] Error:', err);
    return Response.json({ error: 'Stripe Connect request failed.' }, { status: 500 });
  }
};
