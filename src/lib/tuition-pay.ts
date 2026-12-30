import { and, eq } from 'drizzle-orm';
import type { AppDb } from '@/db';
import { tuitionPayLinks, type TuitionPayLinkRow } from '@/db/pay-links-schema';
import { invoices, payments, stripeEvents } from '@/db/schema';
import { postJournalEntry, receivableAccountForBillingType } from '@/lib/accounting';
import { fetchWithTimeout } from '@/lib/http';
import { todayIsoDate } from '@/lib/rules';
import { StripeApiError, formEncode } from '@/lib/stripe';

const STRIPE_API_BASE = 'https://api.stripe.com/v1';
const PAY_TOKEN_RE = /^[A-Za-z0-9_-]{32,128}$/;
const DEFAULT_REMINDER_COOLDOWN_MS = 24 * 60 * 60 * 1000;

// ============================================================================
// PAY TOKEN & LINK MANAGEMENT
// ============================================================================

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/**
 * Generates 32 cryptographically random bytes encoded as URL-safe base64url (43 chars).
 */
export function generatePayToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return bytesToBase64Url(bytes);
}

export function isValidPayToken(token: string | null | undefined): token is string {
  return typeof token === 'string' && PAY_TOKEN_RE.test(token);
}

/**
 * Resolves the canonical origin used for Stripe success_url / cancel_url and
 * emailed pay links. Never trusts Referer or request body URLs.
 */
export function resolveCanonicalOrigin(env: unknown, fallbackOrigin: string): string {
  const envMap = (env && typeof env === 'object' ? env : {}) as Record<string, string | undefined>;
  const raw = envMap.APP_URL?.trim();
  if (raw) {
    try {
      const parsed = new URL(raw);
      if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
        return parsed.origin;
      }
    } catch {
      // Ignore malformed APP_URL and fall back to request origin.
    }
  }
  return new URL(fallbackOrigin).origin;
}

/**
 * Idempotently returns an existing pay link for `(orgId, invoiceId)` or creates one.
 */
export async function ensureTuitionPayLink(
  db: AppDb,
  orgId: string,
  invoiceId: string,
  familyId: string
): Promise<TuitionPayLinkRow> {
  const [existing] = await db
    .select()
    .from(tuitionPayLinks)
    .where(eq(tuitionPayLinks.invoiceId, invoiceId))
    .limit(1);

  if (existing) {
    if (existing.organizationId !== orgId) {
      throw new Error('Invoice pay link belongs to a different organization.');
    }
    return existing;
  }

  const now = new Date().toISOString();
  const id = crypto.randomUUID();
  const token = generatePayToken();

  await db
    .insert(tuitionPayLinks)
    .values({
      id,
      organizationId: orgId,
      invoiceId,
      familyId,
      token,
      stripeCheckoutSessionId: null,
      stripeCheckoutUrl: null,
      lastReminderSentAt: null,
      reminderCount: 0,
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoNothing();

  const [created] = await db
    .select()
    .from(tuitionPayLinks)
    .where(eq(tuitionPayLinks.invoiceId, invoiceId))
    .limit(1);

  if (!created || created.organizationId !== orgId) {
    throw new Error('Failed to create or retrieve tuition pay link.');
  }
  return created;
}

// ============================================================================
// WORKERS-NATIVE STRIPE CHECKOUT SESSION (TUITION PAYMENT)
// ============================================================================

export interface TuitionCheckoutSessionInput {
  organizationId: string;
  invoiceId: string;
  invoiceNumber: string;
  familyId: string;
  payToken: string;
  amountCents: number;
  successUrl: string;
  cancelUrl: string;
  centerName?: string;
  customerEmail?: string | null;
  /** Connected Stripe account ID for Direct Charges (`Stripe-Account` header). */
  stripeAccountId?: string | null;
  /** Optional platform fee in cents (`payment_intent_data.application_fee_amount`). */
  applicationFeeCents?: number | null;
}

export function buildTuitionCheckoutFormParams(input: TuitionCheckoutSessionInput): URLSearchParams {
  if (!Number.isInteger(input.amountCents) || input.amountCents <= 0) {
    throw new Error('Tuition checkout amountCents must be a positive integer.');
  }

  const metadata: Record<string, string> = {
    kind: 'tuition_invoice',
    organizationId: input.organizationId,
    invoiceId: input.invoiceId,
    familyId: input.familyId,
    payToken: input.payToken,
  };

  const paymentIntentData: Record<string, unknown> = {
    metadata,
  };

  const hasConnectAccount = Boolean(input.stripeAccountId?.trim());
  if (
    input.applicationFeeCents !== undefined &&
    input.applicationFeeCents !== null &&
    input.applicationFeeCents > 0
  ) {
    if (!Number.isInteger(input.applicationFeeCents) || input.applicationFeeCents >= input.amountCents) {
      throw new Error('applicationFeeCents must be a positive integer less than amountCents.');
    }
    paymentIntentData.application_fee_amount = input.applicationFeeCents;
    metadata.connectMode = 'direct_charge';
    metadata.applicationFeeCents = String(input.applicationFeeCents);
  } else if (hasConnectAccount) {
    metadata.connectMode = 'direct_charge';
  }

  const productName = input.centerName
    ? `${input.centerName} — Tuition Invoice ${input.invoiceNumber}`
    : `Tuition Invoice ${input.invoiceNumber}`;

  const payload: Record<string, unknown> = {
    mode: 'payment',
    client_reference_id: input.invoiceId,
    success_url: input.successUrl,
    cancel_url: input.cancelUrl,
    line_items: [
      {
        quantity: 1,
        price_data: {
          currency: 'usd',
          unit_amount: input.amountCents,
          product_data: {
            name: productName,
          },
        },
      },
    ],
    metadata,
    payment_intent_data: paymentIntentData,
  };

  if (input.customerEmail?.trim()) {
    payload.customer_email = input.customerEmail.trim();
  }

  return formEncode(payload);
}

export async function createTuitionCheckoutSession(
  stripeSecretKey: string,
  input: TuitionCheckoutSessionInput,
  fetchImpl?: typeof fetch
): Promise<{ id: string; url: string }> {
  const key = stripeSecretKey.trim();
  if (!key) {
    throw new StripeApiError('Stripe secret key is not configured.', 400, 'STRIPE_NOT_CONFIGURED');
  }

  const body = buildTuitionCheckoutFormParams(input).toString();
  const headers: Record<string, string> = {
    Authorization: `Bearer ${key}`,
    'Content-Type': 'application/x-www-form-urlencoded',
  };
  const stripeAccountId = input.stripeAccountId?.trim();
  if (stripeAccountId) {
    headers['Stripe-Account'] = stripeAccountId;
  }

  const res = await fetchWithTimeout(
    `${STRIPE_API_BASE}/checkout/sessions`,
    {
      method: 'POST',
      headers,
      body,
    },
    15_000,
    fetchImpl
  );

  const data = (await res.json().catch(() => ({}))) as {
    id?: string;
    url?: string | null;
    error?: { message?: string; code?: string };
  };

  if (!res.ok) {
    throw new StripeApiError(
      data.error?.message || `Stripe Checkout API error (${res.status})`,
      res.status,
      data.error?.code
    );
  }

  if (!data.id || !data.url) {
    throw new StripeApiError('Stripe Checkout session did not return a payment URL.', 502, 'MISSING_SESSION_URL');
  }

  return { id: data.id, url: data.url };
}

// ============================================================================
// OVERDUE REMINDER FILTERING (PURE TESTABLE HELPER)
// ============================================================================

export interface RemindableInvoiceCandidate {
  id: string;
  status: string;
  dueDate: string;
  totalCents: number;
  paidCents: number;
  lastReminderSentAt?: string | null;
}

export interface FilterOverdueOptions {
  force?: boolean;
  cooldownHours?: number;
  today?: string;
}

/**
 * Selects open/partial invoices strictly past due (`dueDate < today`) with remaining
 * balance > 0, skipping any reminded within the cooldown window (default 24h)
 * unless `force: true`.
 */
export function filterOverdueInvoicesForReminder<T extends RemindableInvoiceCandidate>(
  rows: readonly T[],
  nowIso: string,
  options: FilterOverdueOptions = {}
): T[] {
  const today = options.today ?? nowIso.slice(0, 10);
  const nowMs = Date.parse(nowIso);
  const cooldownMs =
    options.cooldownHours !== undefined
      ? options.cooldownHours * 60 * 60 * 1000
      : DEFAULT_REMINDER_COOLDOWN_MS;

  return rows.filter((inv) => {
    if (inv.status !== 'open' && inv.status !== 'partial') return false;
    if (inv.dueDate >= today) return false;
    if (inv.totalCents - inv.paidCents <= 0) return false;

    if (!options.force && inv.lastReminderSentAt) {
      const lastMs = Date.parse(inv.lastReminderSentAt);
      if (Number.isFinite(lastMs) && Number.isFinite(nowMs) && nowMs - lastMs < cooldownMs) {
        return false;
      }
    }

    return true;
  });
}

// ============================================================================
// IDEMPOTENT DOUBLE-ENTRY TUITION SETTLEMENT
// ============================================================================

export interface SettleTuitionPaymentInput {
  organizationId: string;
  invoiceId: string;
  familyId?: string;
  amountCents: number;
  paymentMethod: 'card' | 'ach';
  referenceNumber: string;
  stripeEvent?: {
    id: string;
    type: string;
    created: number;
  };
  receivedBy?: string;
  notes?: string;
  entryDate?: string;
  memoLabel?: string;
}

export type SettleTuitionPaymentResult =
  | {
      ok: true;
      duplicate: true;
      reason: 'duplicate_event' | 'duplicate_reference' | 'already_paid';
      paymentId?: string;
    }
  | {
      ok: true;
      duplicate: false;
      paymentId: string;
      receiptNumber: string;
      appliedCents: number;
      overpaymentCents: number;
      newPaidCents: number;
      newStatus: 'paid' | 'partial';
      journalEntryId: string;
    }
  | {
      ok: false;
      error: 'invalid_amount' | 'invoice_not_found' | 'family_mismatch' | 'invoice_not_payable';
    };

/**
 * Idempotently settles an online tuition payment into D1:
 * 1. Deduplicates by `stripe_events.event_id` AND `payments.reference_number`.
 * 2. Re-reads invoice scoped strictly to `organizationId`.
 * 3. Validates positive integer amount and caps applied cents at remaining balance.
 * 4. Inserts `payments` row (`card` or `ach`), updates `invoices.paid_cents` / `status`.
 * 5. Posts a balanced double-entry journal entry (DR 1000 Cash / CR AR account).
 */
export async function settleTuitionPayment(
  db: AppDb,
  input: SettleTuitionPaymentInput
): Promise<SettleTuitionPaymentResult> {
  if (!Number.isInteger(input.amountCents) || input.amountCents <= 0) {
    return { ok: false, error: 'invalid_amount' };
  }

  const nowIso = new Date().toISOString();

  // 1. Webhook event idempotency check
  if (input.stripeEvent?.id) {
    const [existingEvent] = await db
      .select({ eventId: stripeEvents.eventId })
      .from(stripeEvents)
      .where(eq(stripeEvents.eventId, input.stripeEvent.id))
      .limit(1);
    if (existingEvent) {
      return { ok: true, duplicate: true, reason: 'duplicate_event' };
    }
  }

  // 2. Payment reference idempotency check (scoped to organizationId)
  if (input.referenceNumber) {
    const [existingPayment] = await db
      .select({ id: payments.id })
      .from(payments)
      .where(
        and(
          eq(payments.organizationId, input.organizationId),
          eq(payments.referenceNumber, input.referenceNumber)
        )
      )
      .limit(1);
    if (existingPayment) {
      if (input.stripeEvent) {
        await db
          .insert(stripeEvents)
          .values({
            eventId: input.stripeEvent.id,
            eventType: input.stripeEvent.type,
            eventCreated: input.stripeEvent.created,
            organizationId: input.organizationId,
            status: 'processed',
            processedAt: nowIso,
          })
          .onConflictDoNothing();
      }
      return {
        ok: true,
        duplicate: true,
        reason: 'duplicate_reference',
        paymentId: existingPayment.id,
      };
    }
  }

  // 3. Re-read invoice scoped to organizationId
  const [inv] = await db
    .select()
    .from(invoices)
    .where(and(eq(invoices.id, input.invoiceId), eq(invoices.organizationId, input.organizationId)))
    .limit(1);

  if (!inv) {
    return { ok: false, error: 'invoice_not_found' };
  }

  if (input.familyId && inv.familyId !== input.familyId) {
    return { ok: false, error: 'family_mismatch' };
  }

  if (inv.status === 'void' || inv.status === 'waived') {
    return { ok: false, error: 'invoice_not_payable' };
  }

  const remainingCents = Math.max(0, inv.totalCents - inv.paidCents);
  if (remainingCents <= 0) {
    if (input.stripeEvent) {
      await db
        .insert(stripeEvents)
        .values({
          eventId: input.stripeEvent.id,
          eventType: input.stripeEvent.type,
          eventCreated: input.stripeEvent.created,
          organizationId: input.organizationId,
          status: 'processed',
          processedAt: nowIso,
        })
        .onConflictDoNothing();
    }
    return { ok: true, duplicate: true, reason: 'already_paid' };
  }

  const appliedCents = Math.min(input.amountCents, remainingCents);
  const overpaymentCents = Math.max(0, input.amountCents - appliedCents);

  // 4. Generate collision-safe receipt number matching billing/payment.ts convention
  const orgPayments = await db
    .select({ receiptNumber: payments.receiptNumber })
    .from(payments)
    .where(eq(payments.organizationId, input.organizationId));
  const usedNumbers = new Set(orgPayments.map((p) => p.receiptNumber));
  const year = new Date(nowIso).getUTCFullYear();
  let receiptNumber = `RCP-${year}-${String(orgPayments.length + 1).padStart(4, '0')}`;
  if (usedNumbers.has(receiptNumber)) {
    receiptNumber = `RCP-${year}-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
  }

  const paymentId = crypto.randomUUID();
  const noteParts: string[] = [];
  if (input.notes?.trim()) noteParts.push(input.notes.trim());
  if (overpaymentCents > 0) {
    noteParts.push(
      `Stripe received $${(input.amountCents / 100).toFixed(2)}; applied $${(appliedCents / 100).toFixed(2)} to invoice balance ($${(overpaymentCents / 100).toFixed(2)} overpayment flagged).`
    );
  }

  await db.insert(payments).values({
    id: paymentId,
    organizationId: input.organizationId,
    receiptNumber,
    invoiceId: inv.id,
    familyId: inv.familyId,
    amountCents: appliedCents,
    paymentMethod: input.paymentMethod,
    referenceNumber: input.referenceNumber,
    receivedBy: input.receivedBy ?? 'Stripe Online Payment',
    paidAt: nowIso,
    notes: noteParts.length > 0 ? noteParts.join(' ') : null,
  });

  const newPaidCents = inv.paidCents + appliedCents;
  const newStatus: 'paid' | 'partial' = newPaidCents >= inv.totalCents ? 'paid' : 'partial';

  await db
    .update(invoices)
    .set({ paidCents: newPaidCents, status: newStatus })
    .where(and(eq(invoices.id, inv.id), eq(invoices.organizationId, input.organizationId)));

  // 5. Post balanced double-entry journal entry matching src/pages/api/billing/payment.ts
  const arAccount = receivableAccountForBillingType(inv.billingType);
  const label = input.memoLabel || 'Online Payment';
  const journalEntryId = await postJournalEntry(db, {
    organizationId: input.organizationId,
    entryDate: input.entryDate ?? todayIsoDate(),
    memo: `Payment ${receiptNumber} — ${label} (${input.paymentMethod.toUpperCase()})`,
    sourceType: 'payment',
    sourceId: paymentId,
    lines: [
      {
        accountCode: '1000',
        debitCents: appliedCents,
        description: `Deposit ${receiptNumber} via ${input.paymentMethod}`,
      },
      {
        accountCode: arAccount,
        creditCents: appliedCents,
        description: `Applied to ${inv.invoiceNumber}`,
      },
    ],
  });

  // 6. Record stripe_events dedup row after successful settlement
  if (input.stripeEvent) {
    await db
      .insert(stripeEvents)
      .values({
        eventId: input.stripeEvent.id,
        eventType: input.stripeEvent.type,
        eventCreated: input.stripeEvent.created,
        organizationId: input.organizationId,
        status: 'processed',
        processedAt: nowIso,
      })
      .onConflictDoNothing();
  }

  return {
    ok: true,
    duplicate: false,
    paymentId,
    receiptNumber,
    appliedCents,
    overpaymentCents,
    newPaidCents,
    newStatus,
    journalEntryId,
  };
}
