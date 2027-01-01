import type { APIRoute } from 'astro';
import { and, eq } from 'drizzle-orm';
import { getDb, type AppDb } from '@/db';
import { tenantIntegrations, tuitionPayLinks } from '@/db/pay-links-schema';
import { invoices, stripeEvents } from '@/db/schema';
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
      status?: string;
      number?: string | null;
      charges_enabled?: boolean;
      payouts_enabled?: boolean;
      details_submitted?: boolean;
      payment_status?: string;
      amount_total?: number;
      amount_paid?: number;
      paid_out_of_band?: boolean;
      hosted_invoice_url?: string | null;
      invoice_pdf?: string | null;
      charge?: string | { id?: string } | null;
      payment_intent?: string | { id?: string } | null;
      payment_method_types?: string[];
      payment_settings?: {
        payment_method_types?: string[] | null;
      } | null;
      last_finalization_error?: {
        message?: string;
      } | null;
      metadata?: Record<string, string>;
    };
  };
}

export interface HandleStripeConnectWebhookResult {
  status: number;
  body: Record<string, unknown>;
}

const INVOICE_LIFECYCLE_EVENTS = new Set([
  'invoice.paid',
  'invoice.payment_succeeded',
  'invoice.sent',
  'invoice.payment_failed',
  'invoice.voided',
  'invoice.marked_uncollectible',
]);

function inferInvoicePaymentMethod(obj: NonNullable<StripeConnectEvent['data']>['object']): 'card' | 'ach' {
  const settingsTypes = obj?.payment_settings?.payment_method_types;
  if (
    Array.isArray(settingsTypes) &&
    settingsTypes.length === 1 &&
    settingsTypes[0] === 'us_bank_account'
  ) {
    return 'ach';
  }
  const directTypes = obj?.payment_method_types;
  if (
    Array.isArray(directTypes) &&
    directTypes.length === 1 &&
    directTypes[0] === 'us_bank_account'
  ) {
    return 'ach';
  }
  if (obj?.metadata?.paymentMethod === 'ach') {
    return 'ach';
  }
  return 'card';
}

/**
 * Resolves and verifies the owning `(organizationId, invoice)` for a Stripe Connect
 * `invoice.*` event. Always rejects with `status: 403` if `event.account` does not match
 * the tenant's saved `stripe_connect_account_id`.
 */
async function resolveVerifiedInvoiceForConnectEvent(
  db: AppDb,
  eventAccount: string,
  obj: NonNullable<NonNullable<StripeConnectEvent['data']>['object']>
): Promise<
  | { ok: true; organizationId: string; invoice: typeof invoices.$inferSelect }
  | { ok: false; ignored: string }
  | { ok: false; status: number; error: string }
> {
  const metadata = obj.metadata ?? {};
  const claimedOrgId = metadata.organizationId?.trim() || '';
  const metaInvoiceId = metadata.invoiceId?.trim() || '';
  const stripeInvoiceId = obj.id?.trim() || '';

  // Path 1: Metadata explicitly claims kind=tuition_invoice
  if (metadata.kind === 'tuition_invoice' && claimedOrgId && metaInvoiceId) {
    const [tenantRow] = await db
      .select({ stripeConnectAccountId: tenantIntegrations.stripeConnectAccountId })
      .from(tenantIntegrations)
      .where(eq(tenantIntegrations.organizationId, claimedOrgId))
      .limit(1);

    if (!tenantRow?.stripeConnectAccountId || tenantRow.stripeConnectAccountId !== eventAccount) {
      return { status: 403, ok: false, error: 'Connected account does not match organization.' };
    }

    const [inv] = await db
      .select()
      .from(invoices)
      .where(and(eq(invoices.id, metaInvoiceId), eq(invoices.organizationId, claimedOrgId)))
      .limit(1);

    if (!inv) {
      return { status: 403, ok: false, error: 'Invoice not found for organization.' };
    }
    return { ok: true, organizationId: claimedOrgId, invoice: inv };
  }

  // If metadata has another kind (not tuition_invoice), ignore it.
  if (metadata.kind && metadata.kind !== 'tuition_invoice') {
    return { ok: false, ignored: 'not_tuition_invoice' };
  }

  // Path 2: Fallback lookup by stripe_invoice_id scoped to the org owning event.account
  if (!stripeInvoiceId) {
    return { ok: false, ignored: 'missing_invoice_id' };
  }

  const [ownerTenant] = await db
    .select({ organizationId: tenantIntegrations.organizationId })
    .from(tenantIntegrations)
    .where(eq(tenantIntegrations.stripeConnectAccountId, eventAccount))
    .limit(1);

  if (!ownerTenant) {
    return { ok: false, ignored: 'unknown_connect_account' };
  }

  const [inv] = await db
    .select()
    .from(invoices)
    .where(
      and(
        eq(invoices.stripeInvoiceId, stripeInvoiceId),
        eq(invoices.organizationId, ownerTenant.organizationId)
      )
    )
    .limit(1);

  if (!inv) {
    return { ok: false, ignored: 'unknown_stripe_invoice' };
  }

  return { ok: true, organizationId: ownerTenant.organizationId, invoice: inv };
}

/**
 * Handles Stripe Connect webhooks ("Events on Connected accounts") signed by
 * `STRIPE_CONNECT_WEBHOOK_SECRET`:
 * - `account.updated`: syncs Express account charges/payouts/details status into D1.
 * - `checkout.session.completed` & `checkout.session.async_payment_succeeded`:
 *   strictly verifies `event.account === tenant.stripeConnectAccountId` before
 *   settling tuition payments idempotently via `settleTuitionPayment`.
 * - `invoice.paid`, `invoice.payment_succeeded`, `invoice.sent`,
 *   `invoice.payment_failed`, `invoice.voided`, `invoice.marked_uncollectible`:
 *   two-way lifecycle sync for Stripe Connect Direct Invoices.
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

  // Handle Stripe Connect Invoice lifecycle events
  if (INVOICE_LIFECYCLE_EVENTS.has(event.type)) {
    const eventAccount = event.account?.trim() || '';
    if (!eventAccount) {
      return { status: 400, body: { error: 'Missing top-level connected account ID.' } };
    }

    const resolved = await resolveVerifiedInvoiceForConnectEvent(db, eventAccount, obj);
    if (!resolved.ok) {
      if ('ignored' in resolved) {
        return { status: 200, body: { ok: true, ignored: resolved.ignored } };
      }
      return { status: resolved.status, body: { error: resolved.error } };
    }

    const { organizationId, invoice: inv } = resolved;
    const nowIso = new Date().toISOString();
    const sharedPatch: Partial<typeof invoices.$inferInsert> = {
      ...(obj.id ? { stripeInvoiceId: inv.stripeInvoiceId || obj.id } : {}),
      ...(obj.number ? { stripeInvoiceNumber: obj.number } : {}),
      ...(obj.hosted_invoice_url ? { stripeHostedInvoiceUrl: obj.hosted_invoice_url } : {}),
      ...(obj.invoice_pdf ? { stripeInvoicePdf: obj.invoice_pdf } : {}),
    };

    if (event.type === 'invoice.sent') {
      await db
        .update(invoices)
        .set({
          ...sharedPatch,
          stripeInvoiceStatus: obj.status || 'open',
          stripeSentAt: nowIso,
          lastDeliveredAt: nowIso,
          deliveryChannel: 'stripe_invoice',
          stripeSyncError: null,
        })
        .where(and(eq(invoices.id, inv.id), eq(invoices.organizationId, organizationId)));
      return { status: 200, body: { ok: true, event: event.type, invoiceId: inv.id } };
    }

    if (event.type === 'invoice.payment_failed') {
      const errorMsg = (
        obj.last_finalization_error?.message || 'Stripe payment attempt failed'
      ).slice(0, 300);
      await db
        .update(invoices)
        .set({
          ...sharedPatch,
          stripeInvoiceStatus: 'payment_failed',
          stripeSyncError: errorMsg,
        })
        .where(and(eq(invoices.id, inv.id), eq(invoices.organizationId, organizationId)));
      return { status: 200, body: { ok: true, event: event.type, invoiceId: inv.id } };
    }

    if (event.type === 'invoice.voided' || event.type === 'invoice.marked_uncollectible') {
      const nextStripeStatus = event.type === 'invoice.voided' ? 'void' : 'uncollectible';
      await db
        .update(invoices)
        .set({
          ...sharedPatch,
          stripeInvoiceStatus: nextStripeStatus,
        })
        .where(and(eq(invoices.id, inv.id), eq(invoices.organizationId, organizationId)));
      return {
        status: 200,
        body: { ok: true, event: event.type, invoiceId: inv.id, stripeInvoiceStatus: nextStripeStatus },
      };
    }

    // invoice.paid or invoice.payment_succeeded
    await db
      .update(invoices)
      .set({
        ...sharedPatch,
        stripeInvoiceStatus: 'paid',
        stripeSyncError: null,
      })
      .where(and(eq(invoices.id, inv.id), eq(invoices.organizationId, organizationId)));

    // Prevent double-recording when Sunlark marked an offline cash/check/Zelle payment paid out-of-band
    if (obj.paid_out_of_band === true) {
      await db
        .insert(stripeEvents)
        .values({
          eventId: event.id,
          eventType: event.type,
          eventCreated: event.created,
          organizationId,
          status: 'processed',
          processedAt: nowIso,
        })
        .onConflictDoNothing();
      return {
        status: 200,
        body: { ok: true, duplicate: true, reason: 'paid_out_of_band', invoiceId: inv.id },
      };
    }

    const amountPaid = obj.amount_paid;
    if (typeof amountPaid !== 'number' || !Number.isInteger(amountPaid) || amountPaid <= 0) {
      return { status: 200, body: { ok: true, ignored: 'zero_amount_paid', invoiceId: inv.id } };
    }

    const paymentIntentId =
      typeof obj.payment_intent === 'string'
        ? obj.payment_intent
        : typeof obj.payment_intent === 'object' && obj.payment_intent?.id
          ? obj.payment_intent.id
          : null;
    const chargeId =
      typeof obj.charge === 'string'
        ? obj.charge
        : typeof obj.charge === 'object' && obj.charge?.id
          ? obj.charge.id
          : null;
    const referenceNumber = paymentIntentId || chargeId || obj.id || event.id;
    const paymentMethod = inferInvoicePaymentMethod(obj);

    const settled = await settleTuitionPayment(db, {
      organizationId,
      invoiceId: inv.id,
      familyId: obj.metadata?.familyId?.trim() || inv.familyId,
      amountCents: amountPaid,
      paymentMethod,
      referenceNumber,
      stripeEvent: {
        id: event.id,
        type: event.type,
        created: event.created,
      },
      receivedBy: 'Stripe Invoice Online',
      memoLabel: 'Stripe Connect Invoice',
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
