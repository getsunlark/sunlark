/**
 * Workers-native Stripe Connect Express Direct Invoicing client & lifecycle sync.
 * Zero Node `stripe` SDK dependency — uses fetchWithTimeout + formEncode + Stripe-Account header.
 */
import { and, eq } from 'drizzle-orm';
import type { AppDb } from '@/db';
import { families, invoiceItems, invoices, organization, tenantSettings } from '@/db/schema';
import { fetchWithTimeout } from '@/lib/http';
import { resolveTenantTuitionCheckoutConfig } from '@/lib/integrations';
import { StripeApiError, formEncode } from '@/lib/stripe';
import { computeApplicationFeeCents, type ConnectFeeConfig } from '@/lib/stripe-connect';

const STRIPE_API_BASE = 'https://api.stripe.com/v1';
const MS_PER_DAY = 24 * 60 * 60 * 1000;

export interface ConnectedStripeInvoiceResult {
  id: string;
  number: string | null;
  status: string;
  hostedInvoiceUrl: string | null;
  invoicePdf: string | null;
}

export interface StripeSyncOutcome {
  attempted: boolean;
  sent?: boolean;
  resent?: boolean;
  replaced?: boolean;
  skipped?: boolean;
  status?: 'not_connect' | 'not_payable' | 'already_synced' | 'sent' | 'skipped_no_email' | 'sync_failed';
  reason?: string;
  stripeInvoiceId?: string | null;
  stripeInvoiceNumber?: string | null;
  stripeInvoiceStatus?: string | null;
  hostedInvoiceUrl?: string | null;
  invoicePdf?: string | null;
  error?: string;
}

export interface StripeSyncBatchSummary {
  attempted: number;
  sent: number;
  failed: number;
  skipped: number;
  errors: Array<{ invoiceId: string; invoiceNumber?: string; error: string }>;
}

export function createEmptyStripeSyncSummary(): StripeSyncBatchSummary {
  return { attempted: 0, sent: 0, failed: 0, skipped: 0, errors: [] };
}

export function recordStripeSyncResult(
  summary: StripeSyncBatchSummary,
  invoiceId: string,
  outcome: StripeSyncOutcome,
  invoiceNumber?: string
): void {
  if (!outcome.attempted) return;
  summary.attempted += 1;
  if (outcome.sent) {
    summary.sent += 1;
  } else if (outcome.skipped) {
    summary.skipped += 1;
  } else {
    summary.failed += 1;
    summary.errors.push({
      invoiceId,
      ...(invoiceNumber ? { invoiceNumber } : {}),
      error: outcome.error || outcome.reason || 'Stripe sync failed.',
    });
  }
}

/**
 * Pure helper computing `days_until_due` for Stripe `send_invoice`.
 * Stripe rejects past due dates with 400; overdue/same-day invoices return `0` (due upon receipt).
 */
export function computeStripeDaysUntilDue(dueDateIso: string, todayIso?: string): number {
  const refIso = todayIso ?? new Date().toISOString().slice(0, 10);
  const dueMs = Date.parse(`${dueDateIso}T00:00:00Z`);
  const refMs = Date.parse(`${refIso}T00:00:00Z`);
  if (!Number.isFinite(dueMs) || !Number.isFinite(refMs)) {
    return 0;
  }
  const diffDays = Math.round((dueMs - refMs) / MS_PER_DAY);
  if (diffDays <= 0) {
    return 0;
  }
  return Math.min(365, diffDays);
}

interface RawStripeErrorBody {
  error?: {
    message?: string;
    code?: string;
    param?: string;
  };
}

/**
 * Calls the Stripe REST API directly on a connected Express account (`Stripe-Account`).
 */
export async function stripeConnectRequest<T = Record<string, unknown>>(
  secretKey: string,
  stripeAccountId: string,
  method: 'GET' | 'POST' | 'DELETE',
  path: string,
  body?: Record<string, unknown>,
  idempotencyKey?: string,
  fetchImpl?: typeof fetch
): Promise<T> {
  const key = secretKey.trim();
  const acct = stripeAccountId.trim();
  if (!key) {
    throw new StripeApiError('Stripe secret key is not configured.', 400, 'STRIPE_NOT_CONFIGURED');
  }
  if (!acct) {
    throw new StripeApiError('Connected Stripe account ID is missing.', 400, 'CONNECT_ACCOUNT_MISSING');
  }

  const headers: Record<string, string> = {
    Authorization: `Bearer ${key}`,
    'Stripe-Account': acct,
  };
  if (idempotencyKey) {
    headers['Idempotency-Key'] = idempotencyKey;
  }

  let encodedBody: string | undefined;
  if (body && method !== 'GET') {
    headers['Content-Type'] = 'application/x-www-form-urlencoded';
    encodedBody = formEncode(body).toString();
  }

  const res = await fetchWithTimeout(
    `${STRIPE_API_BASE}${path}`,
    {
      method,
      headers,
      ...(encodedBody !== undefined ? { body: encodedBody } : {}),
    },
    15_000,
    fetchImpl
  );

  const data = (await res.json().catch(() => ({}))) as T & RawStripeErrorBody;
  if (!res.ok) {
    const err = new StripeApiError(
      data.error?.message || `Stripe API error (${res.status})`,
      res.status,
      data.error?.code
    ) as StripeApiError & { param?: string };
    if (data.error?.param) {
      err.param = data.error.param;
    }
    throw err;
  }

  return data as T;
}

export interface ConnectFamilyRecord {
  id: string;
  primaryGuardianName: string;
  primaryEmail: string | null;
  primaryPhone?: string | null;
  stripeConnectCustomerId?: string | null;
}

/**
 * Ensures a Stripe Customer exists on the connected account for `family` and persists
 * `stripeConnectCustomerId` on `families`.
 */
export async function ensureConnectedStripeCustomer(
  db: AppDb,
  secretKey: string,
  stripeAccountId: string,
  orgId: string,
  family: ConnectFamilyRecord,
  fetchImpl?: typeof fetch,
  forceCreate = false
): Promise<string> {
  const email = family.primaryEmail?.trim();
  if (!email) {
    throw new StripeApiError('Family has no email address on file.', 400, 'MISSING_FAMILY_EMAIL');
  }

  if (!forceCreate && family.stripeConnectCustomerId?.trim()) {
    return family.stripeConnectCustomerId.trim();
  }

  const idemKey = forceCreate
    ? `sunlark-cust-${stripeAccountId}-${family.id}-${crypto.randomUUID().slice(0, 8)}`
    : `sunlark-cust-${stripeAccountId}-${family.id}`;

  const created = await stripeConnectRequest<{ id?: string }>(
    secretKey,
    stripeAccountId,
    'POST',
    '/customers',
    {
      name: family.primaryGuardianName,
      email,
      ...(family.primaryPhone?.trim() ? { phone: family.primaryPhone.trim() } : {}),
      metadata: {
        organizationId: orgId,
        familyId: family.id,
      },
    },
    idemKey,
    fetchImpl
  );

  if (!created.id) {
    throw new StripeApiError('Stripe did not return a customer ID.', 502, 'MISSING_CUSTOMER_ID');
  }

  await db
    .update(families)
    .set({ stripeConnectCustomerId: created.id })
    .where(and(eq(families.id, family.id), eq(families.organizationId, orgId)));

  return created.id;
}

export interface CreateAndSendConnectedInvoiceParams {
  secretKey: string;
  stripeAccountId: string;
  feeConfig: ConnectFeeConfig;
  organizationId: string;
  centerName: string;
  customerId: string;
  invoice: {
    id: string;
    invoiceNumber: string;
    periodStart: string;
    periodEnd: string;
    dueDate: string;
    totalCents: number;
    paidCents: number;
  };
  items: ReadonlyArray<{
    id: string;
    description: string;
    quantity: number;
    unitPriceCents: number;
    amountCents: number;
  }>;
  familyId: string;
  idempotencySalt?: string;
  todayIso?: string;
}

interface RawStripeInvoice {
  id?: string;
  number?: string | null;
  status?: string | null;
  hosted_invoice_url?: string | null;
  invoice_pdf?: string | null;
}

/**
 * Creates a draft invoice on the connected account, attaches all itemized charges
 * (plus any prior-payment credit), finalizes, and sends it via Stripe Invoicing.
 */
export async function createAndSendConnectedInvoice(
  params: CreateAndSendConnectedInvoiceParams,
  fetchImpl?: typeof fetch
): Promise<ConnectedStripeInvoiceResult> {
  const {
    secretKey,
    stripeAccountId,
    feeConfig,
    organizationId,
    centerName,
    customerId,
    invoice,
    items,
    familyId,
    todayIso,
  } = params;
  const salt = params.idempotencySalt?.trim() || invoice.id;

  const remainingCents = invoice.totalCents - invoice.paidCents;
  if (remainingCents <= 0) {
    throw new StripeApiError('Invoice has no remaining balance.', 400, 'NO_BALANCE_DUE');
  }

  const applicationFeeCents = computeApplicationFeeCents(remainingCents, feeConfig);
  const daysUntilDue = computeStripeDaysUntilDue(invoice.dueDate, todayIso);

  // Step A: Create draft invoice
  const draft = await stripeConnectRequest<RawStripeInvoice>(
    secretKey,
    stripeAccountId,
    'POST',
    '/invoices',
    {
      customer: customerId,
      collection_method: 'send_invoice',
      days_until_due: daysUntilDue,
      auto_advance: false,
      description: `${centerName} — Tuition Invoice ${invoice.invoiceNumber} (${invoice.periodStart} to ${invoice.periodEnd})`,
      metadata: {
        kind: 'tuition_invoice',
        organizationId,
        invoiceId: invoice.id,
        familyId,
        invoiceNumber: invoice.invoiceNumber,
      },
      ...(applicationFeeCents > 0 ? { application_fee_amount: applicationFeeCents } : {}),
    },
    `sunlark-inv-create-${salt}`,
    fetchImpl
  );

  if (!draft.id) {
    throw new StripeApiError('Stripe did not return an invoice ID.', 502, 'MISSING_INVOICE_ID');
  }

  // Step B: Attach invoice line items
  for (const item of items) {
    const qtyMatches =
      Number.isInteger(item.quantity) &&
      item.quantity > 0 &&
      item.quantity * item.unitPriceCents === item.amountCents;

    const linePayload: Record<string, unknown> = {
      customer: customerId,
      invoice: draft.id,
      currency: 'usd',
      description: item.description,
      metadata: {
        organizationId,
        invoiceId: invoice.id,
        itemId: item.id,
      },
      ...(qtyMatches
        ? { quantity: item.quantity, unit_amount_decimal: String(item.unitPriceCents) }
        : { amount: item.amountCents }),
    };

    await stripeConnectRequest(
      secretKey,
      stripeAccountId,
      'POST',
      '/invoiceitems',
      linePayload,
      `sunlark-inv-item2-${salt}-${item.id}`,
      fetchImpl
    );
  }

  if (invoice.paidCents > 0) {
    await stripeConnectRequest(
      secretKey,
      stripeAccountId,
      'POST',
      '/invoiceitems',
      {
        customer: customerId,
        invoice: draft.id,
        currency: 'usd',
        amount: -invoice.paidCents,
        description: 'Prior payments applied',
        metadata: {
          organizationId,
          invoiceId: invoice.id,
          kind: 'prior_payment_credit',
        },
      },
      `sunlark-inv-credit-${salt}`,
      fetchImpl
    );
  }

  // Step C: Finalize invoice (generates hosted_invoice_url, PDF, and Stripe invoice number)
  await stripeConnectRequest<RawStripeInvoice>(
    secretKey,
    stripeAccountId,
    'POST',
    `/invoices/${encodeURIComponent(draft.id)}/finalize`,
    {},
    `sunlark-inv-finalize-${salt}`,
    fetchImpl
  );

  // Step D: Send invoice email via Stripe Invoicing
  const sent = await stripeConnectRequest<RawStripeInvoice>(
    secretKey,
    stripeAccountId,
    'POST',
    `/invoices/${encodeURIComponent(draft.id)}/send`,
    {},
    `sunlark-inv-send-${salt}`,
    fetchImpl
  );

  return {
    id: sent.id || draft.id,
    number: sent.number ?? null,
    status: sent.status || 'open',
    hostedInvoiceUrl: sent.hosted_invoice_url ?? null,
    invoicePdf: sent.invoice_pdf ?? null,
  };
}

/**
 * Resends an existing finalized Stripe invoice without a stale idempotency key.
 */
export async function resendConnectedInvoice(
  secretKey: string,
  stripeAccountId: string,
  stripeInvoiceId: string,
  fetchImpl?: typeof fetch
): Promise<ConnectedStripeInvoiceResult> {
  const sent = await stripeConnectRequest<RawStripeInvoice>(
    secretKey,
    stripeAccountId,
    'POST',
    `/invoices/${encodeURIComponent(stripeInvoiceId)}/send`,
    {},
    undefined,
    fetchImpl
  );

  return {
    id: sent.id || stripeInvoiceId,
    number: sent.number ?? null,
    status: sent.status || 'open',
    hostedInvoiceUrl: sent.hosted_invoice_url ?? null,
    invoicePdf: sent.invoice_pdf ?? null,
  };
}

/**
 * Voids an open Stripe invoice on the connected account. Tolerates already-voided / 404 errors.
 */
export async function voidConnectedInvoice(
  secretKey: string,
  stripeAccountId: string,
  stripeInvoiceId: string,
  fetchImpl?: typeof fetch
): Promise<{ ok: boolean; alreadyVoided?: boolean; error?: string }> {
  try {
    await stripeConnectRequest(
      secretKey,
      stripeAccountId,
      'POST',
      `/invoices/${encodeURIComponent(stripeInvoiceId)}/void`,
      {},
      undefined,
      fetchImpl
    );
    return { ok: true };
  } catch (err) {
    if (err instanceof StripeApiError) {
      const msgLower = err.message.toLowerCase();
      if (err.status === 404 || err.code === 'resource_missing' || msgLower.includes('already void') || msgLower.includes('marked void')) {
        return { ok: true, alreadyVoided: true };
      }
      return { ok: false, error: err.message };
    }
    return { ok: false, error: err instanceof Error ? err.message : 'Failed to void Stripe invoice.' };
  }
}

/**
 * Marks an open Stripe invoice paid out-of-band (e.g., cash, check, Zelle). Tolerates already-paid errors.
 */
export async function markConnectedInvoicePaidOutOfBand(
  secretKey: string,
  stripeAccountId: string,
  stripeInvoiceId: string,
  fetchImpl?: typeof fetch
): Promise<{ ok: boolean; alreadyPaid?: boolean; error?: string }> {
  try {
    await stripeConnectRequest(
      secretKey,
      stripeAccountId,
      'POST',
      `/invoices/${encodeURIComponent(stripeInvoiceId)}/pay`,
      { paid_out_of_band: true },
      undefined,
      fetchImpl
    );
    return { ok: true };
  } catch (err) {
    if (err instanceof StripeApiError) {
      const msgLower = err.message.toLowerCase();
      if (msgLower.includes('already paid') || msgLower.includes('invoice is already paid')) {
        return { ok: true, alreadyPaid: true };
      }
      return { ok: false, error: err.message };
    }
    return { ok: false, error: err instanceof Error ? err.message : 'Failed to mark Stripe invoice paid.' };
  }
}

function isMissingCustomerError(err: unknown): boolean {
  if (!(err instanceof StripeApiError)) return false;
  if (err.code !== 'resource_missing') return false;
  const param = (err as StripeApiError & { param?: string }).param;
  return param === 'customer' || err.message.toLowerCase().includes('no such customer');
}

export interface SyncTuitionInvoiceOptions {
  resend?: boolean;
  replaceExisting?: boolean;
  fetchImpl?: typeof fetch;
  nowIso?: string;
}

/**
 * High-level orchestrator: creates/finalizes/sends (or resends/replaces) a tuition
 * invoice on the organization's connected Stripe Express account and updates D1 state.
 * Never throws on Stripe errors so local Sunlark billing and double-entry Books stay intact.
 */
export async function syncAndSendTuitionInvoiceViaStripe(
  env: unknown,
  db: AppDb,
  orgId: string,
  invoiceId: string,
  options: SyncTuitionInvoiceOptions = {}
): Promise<StripeSyncOutcome> {
  const nowIso = options.nowIso ?? new Date().toISOString();
  const todayIso = nowIso.slice(0, 10);

  let config;
  try {
    config = await resolveTenantTuitionCheckoutConfig(env, db, orgId);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unable to resolve Stripe Connect config.';
    return { attempted: false, status: 'not_connect', error: message };
  }

  if (config.mode !== 'connect') {
    return { attempted: false, status: 'not_connect' };
  }

  const [[inv], [orgRow], [settingsRow]] = await Promise.all([
    db
      .select()
      .from(invoices)
      .where(and(eq(invoices.id, invoiceId), eq(invoices.organizationId, orgId)))
      .limit(1),
    db
      .select({ name: organization.name })
      .from(organization)
      .where(eq(organization.id, orgId))
      .limit(1),
    db
      .select({ legalName: tenantSettings.legalName })
      .from(tenantSettings)
      .where(eq(tenantSettings.organizationId, orgId))
      .limit(1),
  ]);

  if (!inv || (inv.status !== 'open' && inv.status !== 'partial') || inv.totalCents - inv.paidCents <= 0) {
    return { attempted: false, status: 'not_payable' };
  }

  const [fam] = await db
    .select()
    .from(families)
    .where(and(eq(families.id, inv.familyId), eq(families.organizationId, orgId)))
    .limit(1);

  if (!fam) {
    return { attempted: false, status: 'not_payable', reason: 'family_not_found' };
  }

  // Already synced: either no-op or resend
  if (inv.stripeInvoiceId && !options.replaceExisting) {
    if (!options.resend) {
      return {
        attempted: false,
        status: 'already_synced',
        stripeInvoiceId: inv.stripeInvoiceId,
        stripeInvoiceNumber: inv.stripeInvoiceNumber,
        stripeInvoiceStatus: inv.stripeInvoiceStatus,
        hostedInvoiceUrl: inv.stripeHostedInvoiceUrl,
        invoicePdf: inv.stripeInvoicePdf,
      };
    }

    try {
      const resent = await resendConnectedInvoice(
        config.secretKey,
        config.stripeAccountId,
        inv.stripeInvoiceId,
        options.fetchImpl
      );
      await db
        .update(invoices)
        .set({
          stripeInvoiceNumber: resent.number ?? inv.stripeInvoiceNumber,
          stripeInvoiceStatus: resent.status || inv.stripeInvoiceStatus || 'open',
          stripeHostedInvoiceUrl: resent.hostedInvoiceUrl ?? inv.stripeHostedInvoiceUrl,
          stripeInvoicePdf: resent.invoicePdf ?? inv.stripeInvoicePdf,
          stripeSentAt: nowIso,
          stripeSyncError: null,
          deliveryChannel: 'stripe_invoice',
          lastDeliveredAt: nowIso,
        })
        .where(and(eq(invoices.id, inv.id), eq(invoices.organizationId, orgId)));

      return {
        attempted: true,
        sent: true,
        resent: true,
        status: 'sent',
        stripeInvoiceId: resent.id,
        stripeInvoiceNumber: resent.number ?? inv.stripeInvoiceNumber,
        stripeInvoiceStatus: resent.status || 'open',
        hostedInvoiceUrl: resent.hostedInvoiceUrl ?? inv.stripeHostedInvoiceUrl,
        invoicePdf: resent.invoicePdf ?? inv.stripeInvoicePdf,
      };
    } catch (err) {
      const msg = (err instanceof Error ? err.message : 'Stripe invoice resend failed.').slice(0, 300);
      console.warn('[Stripe Connect Invoicing] Resend failed:', inv.invoiceNumber, msg);
      await db
        .update(invoices)
        .set({
          stripeSyncError: msg,
        })
        .where(and(eq(invoices.id, inv.id), eq(invoices.organizationId, orgId)));
      return {
        attempted: true,
        sent: false,
        resent: true,
        status: 'sync_failed',
        stripeInvoiceId: inv.stripeInvoiceId,
        error: msg,
      };
    }
  }

  // Require guardian email before calling Stripe Invoicing
  if (!fam.primaryEmail?.trim()) {
    const reason = 'Family has no email address on file.';
    await db
      .update(invoices)
      .set({
        stripeInvoiceStatus: 'skipped_no_email',
        stripeSyncError: reason,
      })
      .where(and(eq(invoices.id, inv.id), eq(invoices.organizationId, orgId)));

    return {
      attempted: true,
      sent: false,
      skipped: true,
      status: 'skipped_no_email',
      reason,
      error: reason,
    };
  }

  const items = await db
    .select()
    .from(invoiceItems)
    .where(and(eq(invoiceItems.invoiceId, inv.id), eq(invoiceItems.organizationId, orgId)));

  if (items.length === 0) {
    return { attempted: false, status: 'not_payable', reason: 'no_line_items' };
  }

  const centerName = settingsRow?.legalName?.trim() || orgRow?.name?.trim() || 'Sunlark Center';
  let replaced = false;
  let idempotencySalt = inv.id;

  if (inv.stripeInvoiceId && options.replaceExisting) {
    await voidConnectedInvoice(
      config.secretKey,
      config.stripeAccountId,
      inv.stripeInvoiceId,
      options.fetchImpl
    );
    replaced = true;
    idempotencySalt = `${inv.id}-r-${items.length}-${crypto.randomUUID().slice(0, 8)}`;
  }

  const runCreate = async (customerId: string) =>
    createAndSendConnectedInvoice(
      {
        secretKey: config.secretKey,
        stripeAccountId: config.stripeAccountId,
        feeConfig: config.feeConfig,
        organizationId: orgId,
        centerName,
        customerId,
        invoice: {
          id: inv.id,
          invoiceNumber: inv.invoiceNumber,
          periodStart: inv.periodStart,
          periodEnd: inv.periodEnd,
          dueDate: inv.dueDate,
          totalCents: inv.totalCents,
          paidCents: inv.paidCents,
        },
        items: items.map((i) => ({
          id: i.id,
          description: i.description,
          quantity: i.quantity,
          unitPriceCents: i.unitPriceCents,
          amountCents: i.amountCents,
        })),
        familyId: fam.id,
        idempotencySalt,
        todayIso,
      },
      options.fetchImpl
    );

  try {
    let customerId = await ensureConnectedStripeCustomer(
      db,
      config.secretKey,
      config.stripeAccountId,
      orgId,
      fam,
      options.fetchImpl
    );

    let created: ConnectedStripeInvoiceResult;
    try {
      created = await runCreate(customerId);
    } catch (err) {
      if (isMissingCustomerError(err)) {
        await db
          .update(families)
          .set({ stripeConnectCustomerId: null })
          .where(and(eq(families.id, fam.id), eq(families.organizationId, orgId)));
        customerId = await ensureConnectedStripeCustomer(
          db,
          config.secretKey,
          config.stripeAccountId,
          orgId,
          { ...fam, stripeConnectCustomerId: null },
          options.fetchImpl,
          true
        );
        created = await runCreate(customerId);
      } else {
        throw err;
      }
    }

    await db
      .update(invoices)
      .set({
        stripeInvoiceId: created.id,
        stripeInvoiceNumber: created.number,
        stripeInvoiceStatus: created.status || 'open',
        stripeHostedInvoiceUrl: created.hostedInvoiceUrl,
        stripeInvoicePdf: created.invoicePdf,
        stripeSentAt: nowIso,
        stripeSyncError: null,
        deliveryChannel: 'stripe_invoice',
        lastDeliveredAt: nowIso,
      })
      .where(and(eq(invoices.id, inv.id), eq(invoices.organizationId, orgId)));

    return {
      attempted: true,
      sent: true,
      ...(replaced ? { replaced: true } : {}),
      status: 'sent',
      stripeInvoiceId: created.id,
      stripeInvoiceNumber: created.number,
      stripeInvoiceStatus: created.status || 'open',
      hostedInvoiceUrl: created.hostedInvoiceUrl,
      invoicePdf: created.invoicePdf,
    };
  } catch (err) {
    const msg = (err instanceof Error ? err.message : 'Stripe invoice sync failed.').slice(0, 300);
    console.warn('[Stripe Connect Invoicing] Sync failed:', inv.invoiceNumber, msg);
    await db
      .update(invoices)
      .set({
        stripeInvoiceStatus: 'sync_failed',
        stripeSyncError: msg,
      })
      .where(and(eq(invoices.id, inv.id), eq(invoices.organizationId, orgId)));

    return {
      attempted: true,
      sent: false,
      ...(replaced ? { replaced: true } : {}),
      status: 'sync_failed',
      error: msg,
    };
  }
}

/**
 * Voids the linked Stripe invoice on the connected account when an unpaid Sunlark invoice is voided.
 */
export async function voidStripeInvoiceIfSynced(
  env: unknown,
  db: AppDb,
  orgId: string,
  invoiceId: string,
  fetchImpl?: typeof fetch
): Promise<{ attempted: boolean; voided: boolean; error?: string }> {
  const [inv] = await db
    .select({
      id: invoices.id,
      stripeInvoiceId: invoices.stripeInvoiceId,
      stripeInvoiceStatus: invoices.stripeInvoiceStatus,
    })
    .from(invoices)
    .where(and(eq(invoices.id, invoiceId), eq(invoices.organizationId, orgId)))
    .limit(1);

  if (!inv?.stripeInvoiceId || inv.stripeInvoiceStatus === 'void' || inv.stripeInvoiceStatus === 'paid') {
    return { attempted: false, voided: false };
  }

  let config;
  try {
    config = await resolveTenantTuitionCheckoutConfig(env, db, orgId);
  } catch (err) {
    return {
      attempted: false,
      voided: false,
      error: err instanceof Error ? err.message : 'Unable to resolve Stripe config.',
    };
  }

  if (config.mode !== 'connect') {
    return { attempted: false, voided: false };
  }

  const res = await voidConnectedInvoice(
    config.secretKey,
    config.stripeAccountId,
    inv.stripeInvoiceId,
    fetchImpl
  );

  if (res.ok) {
    await db
      .update(invoices)
      .set({
        stripeInvoiceStatus: 'void',
        stripeSyncError: null,
      })
      .where(and(eq(invoices.id, inv.id), eq(invoices.organizationId, orgId)));
    return { attempted: true, voided: true };
  }

  const msg = (res.error || 'Failed to void Stripe invoice.').slice(0, 300);
  await db
    .update(invoices)
    .set({ stripeSyncError: msg })
    .where(and(eq(invoices.id, inv.id), eq(invoices.organizationId, orgId)));
  return { attempted: true, voided: false, error: msg };
}

/**
 * Marks a linked Stripe invoice paid out-of-band when an offline payment settles the Sunlark invoice.
 */
export async function markStripeInvoicePaidOutOfBandIfSynced(
  env: unknown,
  db: AppDb,
  orgId: string,
  invoiceId: string,
  fetchImpl?: typeof fetch
): Promise<{ attempted: boolean; markedPaid: boolean; error?: string }> {
  const [inv] = await db
    .select({
      id: invoices.id,
      stripeInvoiceId: invoices.stripeInvoiceId,
      stripeInvoiceStatus: invoices.stripeInvoiceStatus,
      totalCents: invoices.totalCents,
      paidCents: invoices.paidCents,
    })
    .from(invoices)
    .where(and(eq(invoices.id, invoiceId), eq(invoices.organizationId, orgId)))
    .limit(1);

  if (
    !inv?.stripeInvoiceId ||
    inv.paidCents < inv.totalCents ||
    inv.stripeInvoiceStatus === 'paid' ||
    inv.stripeInvoiceStatus === 'void'
  ) {
    return { attempted: false, markedPaid: false };
  }

  let config;
  try {
    config = await resolveTenantTuitionCheckoutConfig(env, db, orgId);
  } catch (err) {
    return {
      attempted: false,
      markedPaid: false,
      error: err instanceof Error ? err.message : 'Unable to resolve Stripe config.',
    };
  }

  if (config.mode !== 'connect') {
    return { attempted: false, markedPaid: false };
  }

  const res = await markConnectedInvoicePaidOutOfBand(
    config.secretKey,
    config.stripeAccountId,
    inv.stripeInvoiceId,
    fetchImpl
  );

  if (res.ok) {
    await db
      .update(invoices)
      .set({
        stripeInvoiceStatus: 'paid',
        stripeSyncError: null,
      })
      .where(and(eq(invoices.id, inv.id), eq(invoices.organizationId, orgId)));
    return { attempted: true, markedPaid: true };
  }

  const msg = (res.error || 'Failed to mark Stripe invoice paid.').slice(0, 300);
  await db
    .update(invoices)
    .set({ stripeSyncError: msg })
    .where(and(eq(invoices.id, inv.id), eq(invoices.organizationId, orgId)));
  return { attempted: true, markedPaid: false, error: msg };
}
