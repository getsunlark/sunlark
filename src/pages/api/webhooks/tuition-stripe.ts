import type { APIRoute } from 'astro';
import { eq } from 'drizzle-orm';
import { getDb, type AppDb } from '@/db';
import { tuitionPayLinks } from '@/db/pay-links-schema';
import { getWorkerEnv } from '@/lib/cf-env';
import {
  IntegrationDecryptError,
  MissingEncryptionKeyError,
  resolveTenantStripeCredentials,
} from '@/lib/integrations';
import { verifyStripeWebhookSignature } from '@/lib/stripe';
import { settleTuitionPayment } from '@/lib/tuition-pay';

interface TuitionStripeEvent {
  id: string;
  type: string;
  created: number;
  data?: {
    object?: {
      id?: string;
      payment_status?: string;
      amount_total?: number;
      payment_intent?: string | { id?: string } | null;
      payment_method_types?: string[];
      metadata?: Record<string, string>;
    };
  };
}

export interface HandleTuitionWebhookResult {
  status: number;
  body: Record<string, unknown>;
}

/**
 * Verifies a Stripe tuition webhook strictly against the tenant's webhook secret
 * (falling back to env STRIPE_WEBHOOK_SECRET), enforces `metadata.kind === 'tuition_invoice'`
 * and `organizationId` integrity, and settles idempotently into D1.
 */
export async function handleTuitionStripeWebhook(params: {
  env: unknown;
  db: AppDb;
  rawBody: string;
  signatureHeader: string | null | undefined;
  nowSeconds?: number;
}): Promise<HandleTuitionWebhookResult> {
  const { env, db, rawBody, signatureHeader, nowSeconds } = params;

  if (!signatureHeader) {
    return {
      status: 400,
      body: { error: 'Missing Stripe-Signature header.', reason: 'missing_header' },
    };
  }

  let event: TuitionStripeEvent;
  try {
    event = JSON.parse(rawBody) as TuitionStripeEvent;
    if (!event?.id || !event?.type || typeof event.created !== 'number') {
      return { status: 400, body: { error: 'Malformed Stripe event payload.' } };
    }
  } catch {
    return { status: 400, body: { error: 'Invalid JSON payload.' } };
  }

  const obj = event.data?.object ?? {};
  const metadata = obj.metadata ?? {};
  const claimedOrgId = metadata.organizationId?.trim() || null;

  // Look up the webhook secret ONLY by claimed organizationId (or env fallback).
  // No mutations happen until the HMAC-SHA256 signature is cryptographically verified.
  let webhookSecret: string | null = null;
  try {
    if (claimedOrgId) {
      const creds = await resolveTenantStripeCredentials(env, db, claimedOrgId);
      webhookSecret = creds.webhookSecret;
    } else {
      const envMap = (env && typeof env === 'object' ? env : {}) as Record<string, string | undefined>;
      webhookSecret = envMap.STRIPE_WEBHOOK_SECRET?.trim() || null;
    }
  } catch (err) {
    if (err instanceof IntegrationDecryptError || err instanceof MissingEncryptionKeyError) {
      return { status: 503, body: { error: err.message } };
    }
    throw err;
  }

  if (!webhookSecret) {
    return {
      status: 503,
      body: { error: 'Stripe webhook secret is not configured.' },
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

  // Only handle tuition Checkout completion events (card + ACH async settlement)
  const isCompleted = event.type === 'checkout.session.completed';
  const isAsyncPaid = event.type === 'checkout.session.async_payment_succeeded';
  if (!isCompleted && !isAsyncPaid) {
    return { status: 200, body: { ok: true, ignored: 'unhandled_event_type' } };
  }

  if (metadata.kind !== 'tuition_invoice') {
    return { status: 200, body: { ok: true, ignored: 'not_tuition_invoice' } };
  }

  // Card/instant payments report payment_status === 'paid' on checkout.session.completed.
  // Delayed ACH settles later via checkout.session.async_payment_succeeded.
  if (isCompleted && obj.payment_status !== 'paid') {
    return { status: 200, body: { ok: true, ignored: 'awaiting_async_payment' } };
  }

  const invoiceId = metadata.invoiceId?.trim();
  const familyId = metadata.familyId?.trim();
  const payToken = metadata.payToken?.trim();

  if (!claimedOrgId || !invoiceId) {
    return {
      status: 400,
      body: { error: 'Missing required tuition metadata (organizationId / invoiceId).' },
    };
  }

  // Cross-check payToken if present to prevent mismatched org/invoice metadata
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

    const result = await handleTuitionStripeWebhook({
      env,
      db,
      rawBody,
      signatureHeader,
    });
    return Response.json(result.body, { status: result.status });
  } catch (err) {
    console.error('[Tuition Stripe Webhook] Error:', err);
    return Response.json({ error: 'Webhook processing failed.' }, { status: 500 });
  }
};
