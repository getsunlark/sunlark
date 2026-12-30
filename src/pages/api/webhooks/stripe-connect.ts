import type { APIRoute } from 'astro';
import { eq } from 'drizzle-orm';
import { getDb, type AppDb } from '@/db';
import { tenantIntegrations, tuitionPayLinks } from '@/db/pay-links-schema';
import { getWorkerEnv } from '@/lib/cf-env';
import { syncTenantConnectAccountByStripeId } from '@/lib/integrations';
import { verifyStripeWebhookSignature } from '@/lib/stripe';
import { settleTuitionPayment } from '@/lib/tuition-pay';

interface StripeConnectEvent {
  id: string;
  type: string;
  created: number;
  account?: string;
  data?: {
    object?: {
      id?: string;
      charges_enabled?: boolean;
      payouts_enabled?: boolean;
      details_submitted?: boolean;
      payment_status?: string;
      amount_total?: number;
      payment_intent?: string | { id?: string } | null;
      payment_method_types?: string[];
      metadata?: Record<string, string>;
    };
  };
}

export interface HandleStripeConnectWebhookResult {
  status: number;
  body: Record<string, unknown>;
}

/**
 * Handles Stripe Connect webhooks ("Events on Connected accounts") signed by
 * `STRIPE_CONNECT_WEBHOOK_SECRET`:
 * - `account.updated`: syncs Express account charges/payouts/details status into D1.
 * - `checkout.session.completed` & `checkout.session.async_payment_succeeded`:
 *   strictly verifies `event.account === tenant.stripeConnectAccountId` before
 *   settling tuition payments idempotently via `settleTuitionPayment`.
 */
export async function handleStripeConnectWebhook(params: {
  env: unknown;
  db: AppDb;
  rawBody: string;
  signatureHeader: string | null | undefined;
  nowSeconds?: number;
}): Promise<HandleStripeConnectWebhookResult> {
  const { env, db, rawBody, signatureHeader, nowSeconds } = params;

  if (!signatureHeader) {
    return {
      status: 400,
      body: { error: 'Missing Stripe-Signature header.', reason: 'missing_header' },
    };
  }

  const envMap = (env && typeof env === 'object' ? env : {}) as Record<string, string | undefined>;
  const webhookSecret = envMap.STRIPE_CONNECT_WEBHOOK_SECRET?.trim() || null;
  if (!webhookSecret) {
    return {
      status: 503,
      body: { error: 'Stripe Connect webhook secret is not configured.' },
    };
  }

  const verified = await verifyStripeWebhookSignature({
    rawBody,
    signatureHeader,
    webhookSecret,
    nowSeconds,
  });

  if (!verified.valid) {
    return {
      status: 401,
      body: { error: 'Invalid Stripe webhook signature.', reason: verified.reason },
    };
  }

  let event: StripeConnectEvent;
  try {
    event = JSON.parse(rawBody) as StripeConnectEvent;
    if (!event?.id || !event?.type || typeof event.created !== 'number') {
      return { status: 400, body: { error: 'Malformed Stripe event payload.' } };
    }
  } catch {
    return { status: 400, body: { error: 'Invalid JSON payload.' } };
  }

  const obj = event.data?.object ?? {};

  if (event.type === 'account.updated') {
    const accountId = event.account?.trim() || obj.id?.trim() || '';
    if (!accountId) {
      return { status: 400, body: { error: 'Missing connected account ID.' } };
    }

    const synced = await syncTenantConnectAccountByStripeId(db, {
      id: accountId,
      charges_enabled: Boolean(obj.charges_enabled),
      payouts_enabled: Boolean(obj.payouts_enabled),
      details_submitted: Boolean(obj.details_submitted),
    });

    if (!synced.found) {
      return { status: 200, body: { ok: true, ignored: 'unknown_connect_account' } };
    }

    return {
      status: 200,
      body: { ok: true, synced: true, organizationId: synced.organizationId },
    };
  }

  const isCompleted = event.type === 'checkout.session.completed';
  const isAsyncPaid = event.type === 'checkout.session.async_payment_succeeded';
  if (!isCompleted && !isAsyncPaid) {
    return { status: 200, body: { ok: true, ignored: 'unhandled_event_type' } };
  }

  const eventAccount = event.account?.trim() || '';
  if (!eventAccount) {
    return { status: 400, body: { error: 'Missing top-level connected account ID.' } };
  }

  const metadata = obj.metadata ?? {};
  if (metadata.kind !== 'tuition_invoice') {
    return { status: 200, body: { ok: true, ignored: 'not_tuition_invoice' } };
  }

  if (isCompleted && obj.payment_status !== 'paid') {
    return { status: 200, body: { ok: true, ignored: 'awaiting_async_payment' } };
  }

  const claimedOrgId = metadata.organizationId?.trim();
  const invoiceId = metadata.invoiceId?.trim();
  const familyId = metadata.familyId?.trim();
  const payToken = metadata.payToken?.trim();

  if (!claimedOrgId || !invoiceId) {
    return {
      status: 400,
      body: { error: 'Missing required tuition metadata (organizationId / invoiceId).' },
    };
  }

  // Critical multi-tenant check: connected account on the signed Stripe event
  // must match the organization's saved Stripe Connect account ID.
  const [tenantRow] = await db
    .select({ stripeConnectAccountId: tenantIntegrations.stripeConnectAccountId })
    .from(tenantIntegrations)
    .where(eq(tenantIntegrations.organizationId, claimedOrgId))
    .limit(1);

  if (!tenantRow?.stripeConnectAccountId || tenantRow.stripeConnectAccountId !== eventAccount) {
    return {
      status: 403,
      body: { error: 'Connected account does not match organization.' },
    };
  }

  if (payToken) {
    const [link] = await db
      .select({
        organizationId: tuitionPayLinks.organizationId,
        invoiceId: tuitionPayLinks.invoiceId,
      })
      .from(tuitionPayLinks)
      .where(eq(tuitionPayLinks.token, payToken))
      .limit(1);

    if (link && (link.organizationId !== claimedOrgId || link.invoiceId !== invoiceId)) {
      return {
        status: 403,
        body: { error: 'Organization or invoice mismatch for pay token.' },
      };
    }
  }

  const amountTotal = obj.amount_total;
  if (typeof amountTotal !== 'number' || !Number.isInteger(amountTotal) || amountTotal <= 0) {
    return { status: 400, body: { error: 'Invalid payment amount.' } };
  }

  const methodTypes = Array.isArray(obj.payment_method_types) ? obj.payment_method_types : [];
  const paymentMethod: 'card' | 'ach' =
    isAsyncPaid || (methodTypes.length === 1 && methodTypes[0] === 'us_bank_account')
      ? 'ach'
      : 'card';

  const paymentIntentId =
    typeof obj.payment_intent === 'string'
      ? obj.payment_intent
      : typeof obj.payment_intent === 'object' && obj.payment_intent?.id
        ? obj.payment_intent.id
        : null;
  const referenceNumber = paymentIntentId || obj.id || event.id;

  const settled = await settleTuitionPayment(db, {
    organizationId: claimedOrgId,
    invoiceId,
    familyId: familyId || undefined,
    amountCents: amountTotal,
    paymentMethod,
    referenceNumber,
    stripeEvent: {
      id: event.id,
      type: event.type,
      created: event.created,
    },
    receivedBy: paymentMethod === 'ach' ? 'Stripe ACH Online' : 'Stripe Card Online',
    memoLabel: `Tuition Online (${paymentMethod.toUpperCase()})`,
  });

  if (!settled.ok) {
    if (settled.error === 'invoice_not_found' || settled.error === 'family_mismatch') {
      return {
        status: 403,
        body: { error: 'Organization or invoice mismatch.', reason: settled.error },
      };
    }
    return { status: 400, body: { error: 'Cannot settle invoice.', reason: settled.error } };
  }

  return { status: 200, body: settled };
}

export const POST: APIRoute = async ({ request, locals }) => {
  try {
    const rawBody = await request.text();
    const signatureHeader = request.headers.get('stripe-signature');
    const env = getWorkerEnv(locals);
    const db = getDb(env.DB);

    const result = await handleStripeConnectWebhook({
      env,
      db,
      rawBody,
      signatureHeader,
    });
    return Response.json(result.body, { status: result.status });
  } catch (err) {
    console.error('[Stripe Connect Webhook] Error:', err);
    return Response.json({ error: 'Webhook processing failed.' }, { status: 500 });
  }
};
