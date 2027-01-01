import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { resolve } from 'node:path';
import { eq } from 'drizzle-orm';
import { describe, expect, it, mock } from 'bun:test';
import { getDb } from '@/db';
import { invoices, journalEntries, journalLines, payments, stripeEvents } from '@/db/schema';
import { saveTenantIntegrations } from '@/lib/integrations';
import { computeStripeSignature } from '@/lib/stripe';
import {
  buildTuitionCheckoutFormParams,
  createTuitionCheckoutSession,
  ensureTuitionPayLink,
  filterOverdueInvoicesForReminder,
  generatePayToken,
  isValidPayToken,
  resolveCanonicalOrigin,
  settleTuitionPayment,
} from '@/lib/tuition-pay';
import { handleTuitionStripeWebhook } from '@/pages/api/webhooks/tuition-stripe';

const MIGRATION_0017 = readFileSync(
  resolve(process.cwd(), 'migrations/0017_tuition_pay_links_and_integrations.sql'),
  'utf8'
);
const MIGRATION_0021 = readFileSync(
  resolve(process.cwd(), 'migrations/0021_stripe_connect.sql'),
  'utf8'
);
const MIGRATION_0022 = readFileSync(
  resolve(process.cwd(), 'migrations/0022_stripe_connect_invoicing.sql'),
  'utf8'
);

function createTestD1() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(`
    PRAGMA foreign_keys = OFF;
    CREATE TABLE organization (id TEXT PRIMARY KEY, name TEXT NOT NULL, slug TEXT NOT NULL UNIQUE, logo TEXT, created_at INTEGER NOT NULL, metadata TEXT);
    CREATE TABLE families (id TEXT PRIMARY KEY, organization_id TEXT NOT NULL, primary_guardian_name TEXT NOT NULL);
    CREATE TABLE invoices (
      id TEXT PRIMARY KEY,
      organization_id TEXT NOT NULL,
      invoice_number TEXT NOT NULL,
      family_id TEXT NOT NULL,
      period_start TEXT NOT NULL,
      period_end TEXT NOT NULL,
      due_date TEXT NOT NULL,
      billing_type TEXT NOT NULL,
      subtotal_cents INTEGER NOT NULL DEFAULT 0,
      fees_cents INTEGER NOT NULL DEFAULT 0,
      credits_cents INTEGER NOT NULL DEFAULT 0,
      total_cents INTEGER NOT NULL DEFAULT 0,
      paid_cents INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'open',
      notes TEXT,
      created_at TEXT NOT NULL
    );
    CREATE TABLE payments (
      id TEXT PRIMARY KEY,
      organization_id TEXT NOT NULL,
      receipt_number TEXT NOT NULL,
      invoice_id TEXT NOT NULL,
      family_id TEXT NOT NULL,
      amount_cents INTEGER NOT NULL,
      payment_method TEXT NOT NULL,
      reference_number TEXT,
      received_by TEXT NOT NULL,
      paid_at TEXT NOT NULL,
      notes TEXT,
      UNIQUE(organization_id, receipt_number)
    );
    CREATE TABLE journal_entries (
      id TEXT PRIMARY KEY,
      organization_id TEXT NOT NULL,
      entry_date TEXT NOT NULL,
      memo TEXT NOT NULL,
      source_type TEXT NOT NULL,
      source_id TEXT,
      created_at TEXT NOT NULL
    );
    CREATE TABLE journal_lines (
      id TEXT PRIMARY KEY,
      organization_id TEXT NOT NULL,
      entry_id TEXT NOT NULL,
      account_code TEXT NOT NULL,
      debit_cents INTEGER NOT NULL DEFAULT 0,
      credit_cents INTEGER NOT NULL DEFAULT 0,
      description TEXT
    );
    CREATE TABLE stripe_events (
      event_id TEXT PRIMARY KEY,
      event_type TEXT NOT NULL,
      event_created INTEGER NOT NULL,
      organization_id TEXT,
      status TEXT NOT NULL DEFAULT 'processed',
      processed_at TEXT NOT NULL
    );

    INSERT INTO organization (id, name, slug, created_at) VALUES ('org_1', 'Sunrise Learning', 'sunrise', 1700000000000);
    INSERT INTO organization (id, name, slug, created_at) VALUES ('org_2', 'Other Center', 'other', 1700000000000);
    INSERT INTO families (id, organization_id, primary_guardian_name) VALUES ('fam_1', 'org_1', 'Jordan Parent');
    INSERT INTO families (id, organization_id, primary_guardian_name) VALUES ('fam_2', 'org_2', 'Other Parent');
    INSERT INTO invoices (id, organization_id, invoice_number, family_id, period_start, period_end, due_date, billing_type, subtotal_cents, total_cents, paid_cents, status, created_at)
      VALUES ('inv_1', 'org_1', 'INV-2026-0001', 'fam_1', '2026-05-01', '2026-05-07', '2026-05-08', 'private_weekly', 37500, 37500, 0, 'open', '2026-05-01T00:00:00Z');
    INSERT INTO invoices (id, organization_id, invoice_number, family_id, period_start, period_end, due_date, billing_type, subtotal_cents, total_cents, paid_cents, status, created_at)
      VALUES ('inv_copay', 'org_1', 'INV-2026-0002', 'fam_1', '2026-05-01', '2026-05-07', '2026-05-08', 'pfcc_copay', 10000, 10000, 0, 'open', '2026-05-01T00:00:00Z');
    INSERT INTO invoices (id, organization_id, invoice_number, family_id, period_start, period_end, due_date, billing_type, subtotal_cents, total_cents, paid_cents, status, created_at)
      VALUES ('inv_other', 'org_2', 'INV-2026-0001', 'fam_2', '2026-05-01', '2026-05-07', '2026-05-08', 'private_weekly', 20000, 20000, 0, 'open', '2026-05-01T00:00:00Z');
  `);
  sqlite.exec(MIGRATION_0017);
  sqlite.exec(MIGRATION_0021);
  sqlite.exec(MIGRATION_0022);

  function makePrepared(sql: string, bound: unknown[] = []) {
    return {
      bind(...args: unknown[]) {
        return makePrepared(sql, args);
      },
      async all() {
        const stmt = sqlite.prepare(sql);
        const results = stmt.all(...(bound as never[]));
        return { results, success: true, meta: {} };
      },
      async raw() {
        const stmt = sqlite.prepare(sql);
        stmt.setReturnArrays(true);
        return stmt.all(...(bound as never[]));
      },
      async first(colName?: string) {
        const stmt = sqlite.prepare(sql);
        const row = stmt.get(...(bound as never[])) as Record<string, unknown> | undefined;
        if (!row) return null;
        return colName ? row[colName] : row;
      },
      async run() {
        const stmt = sqlite.prepare(sql);
        const info = stmt.run(...(bound as never[]));
        return { results: [], success: true, meta: { changes: info.changes } };
      },
    };
  }

  return {
    prepare(sql: string) {
      return makePrepared(sql);
    },
    async batch(stmts: Array<{ run: () => Promise<unknown> }>) {
      const out = [];
      for (const s of stmts) out.push(await s.run());
      return out;
    },
    async exec(sql: string) {
      sqlite.exec(sql);
      return { count: 1, duration: 0 };
    },
  } as unknown as D1Database;
}

describe('Tuition Pay Links, Checkout Payload & Reminder Filtering', () => {
  it('generates cryptographically random URL-safe base64url tokens (32 bytes -> 43 chars)', () => {
    const tokens = new Set<string>();
    for (let i = 0; i < 20; i++) {
      const t = generatePayToken();
      expect(t).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(isValidPayToken(t)).toBe(true);
      tokens.add(t);
    }
    expect(tokens.size).toBe(20);
    expect(isValidPayToken('short')).toBe(false);
    expect(isValidPayToken('../traversal')).toBe(false);
  });

  it('creates tuition pay links idempotently and blocks cross-org access', async () => {
    const db = getDb(createTestD1());
    const first = await ensureTuitionPayLink(db, 'org_1', 'inv_1', 'fam_1');
    const second = await ensureTuitionPayLink(db, 'org_1', 'inv_1', 'fam_1');

    expect(second.id).toBe(first.id);
    expect(second.token).toBe(first.token);

    await expect(ensureTuitionPayLink(db, 'org_2', 'inv_1', 'fam_2')).rejects.toThrow(
      /different organization/i
    );
  });

  it('constructs valid Stripe Checkout form payload with required metadata and exact amountCents', async () => {
    const params = buildTuitionCheckoutFormParams({
      organizationId: 'org_1',
      invoiceId: 'inv_1',
      invoiceNumber: 'INV-2026-0001',
      familyId: 'fam_1',
      payToken: 'a'.repeat(43),
      amountCents: 22500,
      successUrl: 'https://getsunlark.com/pay/' + 'a'.repeat(43) + '?paid=1',
      cancelUrl: 'https://getsunlark.com/pay/' + 'a'.repeat(43) + '?canceled=1',
      centerName: 'Sunrise Learning',
      customerEmail: 'parent@example.com',
    });

    expect(params.get('mode')).toBe('payment');
    expect(params.get('line_items[0][price_data][currency]')).toBe('usd');
    expect(params.get('line_items[0][price_data][unit_amount]')).toBe('22500');
    expect(params.get('metadata[kind]')).toBe('tuition_invoice');
    expect(params.get('metadata[organizationId]')).toBe('org_1');
    expect(params.get('metadata[invoiceId]')).toBe('inv_1');
    expect(params.get('metadata[familyId]')).toBe('fam_1');
    expect(params.get('metadata[payToken]')).toBe('a'.repeat(43));
    expect(params.get('success_url')).toContain('?paid=1');
    expect(params.get('cancel_url')).toContain('?canceled=1');
    expect(params.get('customer_email')).toBe('parent@example.com');

    const mockFetch = mock(async (_url: RequestInfo | URL, init?: RequestInit) => {
      expect(String(_url)).toBe('https://api.stripe.com/v1/checkout/sessions');
      expect(init?.method).toBe('POST');
      expect((init?.headers as Record<string, string>).Authorization).toBe('Bearer sk_test_abc');
      return new Response(
        JSON.stringify({ id: 'cs_test_123', url: 'https://checkout.stripe.com/c/pay/cs_test_123' }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    });

    const session = await createTuitionCheckoutSession(
      'sk_test_abc',
      {
        organizationId: 'org_1',
        invoiceId: 'inv_1',
        invoiceNumber: 'INV-2026-0001',
        familyId: 'fam_1',
        payToken: 'a'.repeat(43),
        amountCents: 22500,
        successUrl: 'https://getsunlark.com/pay/' + 'a'.repeat(43) + '?paid=1',
        cancelUrl: 'https://getsunlark.com/pay/' + 'a'.repeat(43) + '?canceled=1',
      },
      mockFetch as unknown as typeof fetch
    );
    expect(session).toEqual({ id: 'cs_test_123', url: 'https://checkout.stripe.com/c/pay/cs_test_123' });

    expect(resolveCanonicalOrigin({ APP_URL: 'https://app.getsunlark.com/extra' }, 'https://evil.test')).toBe(
      'https://app.getsunlark.com'
    );
  });

  it('filters overdue open/partial invoices and enforces 24h reminder cooldown unless force=true', () => {
    const nowIso = '2026-05-15T15:00:00.000Z';
    const sample = [
      { id: 'overdue-never', status: 'open', dueDate: '2026-05-10', totalCents: 30000, paidCents: 0, lastReminderSentAt: null },
      { id: 'overdue-old', status: 'partial', dueDate: '2026-05-12', totalCents: 30000, paidCents: 10000, lastReminderSentAt: '2026-05-14T14:59:00.000Z' },
      { id: 'overdue-recent', status: 'open', dueDate: '2026-05-10', totalCents: 30000, paidCents: 0, lastReminderSentAt: '2026-05-15T01:00:00.000Z' },
      { id: 'due-today', status: 'open', dueDate: '2026-05-15', totalCents: 30000, paidCents: 0, lastReminderSentAt: null },
      { id: 'future', status: 'open', dueDate: '2026-05-20', totalCents: 30000, paidCents: 0, lastReminderSentAt: null },
      { id: 'paid', status: 'paid', dueDate: '2026-05-01', totalCents: 30000, paidCents: 30000, lastReminderSentAt: null },
      { id: 'void', status: 'void', dueDate: '2026-05-01', totalCents: 30000, paidCents: 0, lastReminderSentAt: null },
      { id: 'zero-bal', status: 'open', dueDate: '2026-05-01', totalCents: 30000, paidCents: 30000, lastReminderSentAt: null },
    ];

    expect(filterOverdueInvoicesForReminder(sample, nowIso).map((x) => x.id)).toEqual([
      'overdue-never',
      'overdue-old',
    ]);
    expect(filterOverdueInvoicesForReminder(sample, nowIso, { force: true }).map((x) => x.id)).toEqual([
      'overdue-never',
      'overdue-old',
      'overdue-recent',
    ]);
  });
});

describe('Idempotent Double-Entry Settlement & Tuition Stripe Webhook', () => {
  it('settles partial then full payments with balanced journal entries and deduplicates retries', async () => {
    const db = getDb(createTestD1());

    // Partial payment of $150.00 on $375.00 invoice
    const p1 = await settleTuitionPayment(db, {
      organizationId: 'org_1',
      invoiceId: 'inv_1',
      familyId: 'fam_1',
      amountCents: 15000,
      paymentMethod: 'card',
      referenceNumber: 'pi_partial_1',
      stripeEvent: { id: 'evt_1', type: 'checkout.session.completed', created: 1700000100 },
    });
    expect(p1.ok).toBe(true);
    if (!p1.ok || p1.duplicate) throw new Error('expected fresh settlement');
    expect(p1.newStatus).toBe('partial');
    expect(p1.newPaidCents).toBe(15000);

    // Duplicate event rejected idempotently
    const dupEvt = await settleTuitionPayment(db, {
      organizationId: 'org_1',
      invoiceId: 'inv_1',
      amountCents: 15000,
      paymentMethod: 'card',
      referenceNumber: 'pi_partial_new_ref',
      stripeEvent: { id: 'evt_1', type: 'checkout.session.completed', created: 1700000100 },
    });
    expect(dupEvt).toEqual({ ok: true, duplicate: true, reason: 'duplicate_event' });

    // Duplicate referenceNumber rejected idempotently
    const dupRef = await settleTuitionPayment(db, {
      organizationId: 'org_1',
      invoiceId: 'inv_1',
      amountCents: 15000,
      paymentMethod: 'card',
      referenceNumber: 'pi_partial_1',
      stripeEvent: { id: 'evt_2', type: 'checkout.session.completed', created: 1700000101 },
    });
    expect(dupRef.ok).toBe(true);
    expect(dupRef.duplicate).toBe(true);

    // Second payment overpays slightly ($250 vs $225 remaining) -> caps at $225 and marks paid
    const p2 = await settleTuitionPayment(db, {
      organizationId: 'org_1',
      invoiceId: 'inv_1',
      amountCents: 25000,
      paymentMethod: 'ach',
      referenceNumber: 'pi_final_2',
      stripeEvent: { id: 'evt_3', type: 'checkout.session.async_payment_succeeded', created: 1700000200 },
    });
    expect(p2.ok).toBe(true);
    if (!p2.ok || p2.duplicate) throw new Error('expected second settlement');
    expect(p2.appliedCents).toBe(22500);
    expect(p2.overpaymentCents).toBe(2500);
    expect(p2.newStatus).toBe('paid');

    // Verify invoice state
    const [inv] = await db.select().from(invoices).where(eq(invoices.id, 'inv_1'));
    expect(inv.status).toBe('paid');
    expect(inv.paidCents).toBe(37500);

    // Verify double-entry invariant: SUM(debits) === SUM(credits) === 37500
    const lines = await db.select().from(journalLines).where(eq(journalLines.organizationId, 'org_1'));
    const totalDebits = lines.reduce((s, l) => s + l.debitCents, 0);
    const totalCredits = lines.reduce((s, l) => s + l.creditCents, 0);
    expect(totalDebits).toBe(37500);
    expect(totalCredits).toBe(37500);
    expect(lines.filter((l) => l.accountCode === '1000').reduce((s, l) => s + l.debitCents, 0)).toBe(37500);
    expect(lines.filter((l) => l.accountCode === '1100').reduce((s, l) => s + l.creditCents, 0)).toBe(37500);

    // Verify PFCC copay uses AR account 1120
    await settleTuitionPayment(db, {
      organizationId: 'org_1',
      invoiceId: 'inv_copay',
      amountCents: 10000,
      paymentMethod: 'card',
      referenceNumber: 'pi_copay_1',
    });
    const copayLines = await db.select().from(journalLines).where(eq(journalLines.accountCode, '1120'));
    expect(copayLines.reduce((s, l) => s + l.creditCents, 0)).toBe(10000);

    // Cross-org invoice rejected
    const badOrg = await settleTuitionPayment(db, {
      organizationId: 'org_2',
      invoiceId: 'inv_1',
      amountCents: 1000,
      paymentMethod: 'card',
      referenceNumber: 'pi_cross_org',
    });
    expect(badOrg).toEqual({ ok: false, error: 'invoice_not_found' });

    const allPayments = await db.select().from(payments);
    expect(allPayments).toHaveLength(3);
    const allEntries = await db.select().from(journalEntries);
    expect(allEntries).toHaveLength(3);
  });

  it('verifies HMAC-SHA256 signatures, handles ACH async settlement, and rejects org mismatch', async () => {
    const db = getDb(createTestD1());
    const env = { DOCUMENT_ENCRYPTION_KEY: 'webhook-test-enc-key' };
    const tenantWhSecret = 'whsec_tenant_org1_secret';
    const nowSeconds = 1700000500;

    await saveTenantIntegrations(env, db, 'org_1', {
      stripeWebhookSecret: tenantWhSecret,
    });
    const link = await ensureTuitionPayLink(db, 'org_1', 'inv_1', 'fam_1');

    const eventPayload = {
      id: 'evt_tuition_paid_1',
      type: 'checkout.session.completed',
      created: nowSeconds,
      data: {
        object: {
          id: 'cs_live_1',
          payment_status: 'paid',
          amount_total: 37500,
          payment_intent: 'pi_live_1',
          payment_method_types: ['card'],
          metadata: {
            kind: 'tuition_invoice',
            organizationId: 'org_1',
            invoiceId: 'inv_1',
            familyId: 'fam_1',
            payToken: link.token,
          },
        },
      },
    };
    const rawBody = JSON.stringify(eventPayload);
    const validSig = `t=${nowSeconds},v1=${await computeStripeSignature(rawBody, tenantWhSecret, nowSeconds)}`;
    const wrongSig = `t=${nowSeconds},v1=${await computeStripeSignature(rawBody, 'whsec_attacker', nowSeconds)}`;

    // Missing header -> 400
    const missingRes = await handleTuitionStripeWebhook({
      env,
      db,
      rawBody,
      signatureHeader: null,
      nowSeconds,
    });
    expect(missingRes.status).toBe(400);

    // Invalid signature -> 401
    const invalidRes = await handleTuitionStripeWebhook({
      env,
      db,
      rawBody,
      signatureHeader: wrongSig,
      nowSeconds,
    });
    expect(invalidRes.status).toBe(401);

    // Org mismatch (org_1 signed event claiming org_1 with org_2's invoice) -> 403
    const mismatchBody = JSON.stringify({
      ...eventPayload,
      id: 'evt_mismatch',
      data: {
        object: {
          ...eventPayload.data.object,
          metadata: {
            kind: 'tuition_invoice',
            organizationId: 'org_1',
            invoiceId: 'inv_other',
            familyId: 'fam_2',
            payToken: link.token,
          },
        },
      },
    });
    const mismatchSig = `t=${nowSeconds},v1=${await computeStripeSignature(mismatchBody, tenantWhSecret, nowSeconds)}`;
    const mismatchRes = await handleTuitionStripeWebhook({
      env,
      db,
      rawBody: mismatchBody,
      signatureHeader: mismatchSig,
      nowSeconds,
    });
    expect(mismatchRes.status).toBe(403);

    // Valid payment settles invoice & records stripe_events
    const okRes = await handleTuitionStripeWebhook({
      env,
      db,
      rawBody,
      signatureHeader: validSig,
      nowSeconds,
    });
    expect(okRes.status).toBe(200);
    expect(okRes.body.ok).toBe(true);
    expect(okRes.body.duplicate).toBe(false);

    const [invAfter] = await db.select().from(invoices).where(eq(invoices.id, 'inv_1'));
    expect(invAfter.status).toBe('paid');
    const [evtRow] = await db
      .select()
      .from(stripeEvents)
      .where(eq(stripeEvents.eventId, 'evt_tuition_paid_1'));
    expect(evtRow?.status).toBe('processed');

    // Replay returns 200 duplicate: true
    const replayRes = await handleTuitionStripeWebhook({
      env,
      db,
      rawBody,
      signatureHeader: validSig,
      nowSeconds,
    });
    expect(replayRes.status).toBe(200);
    expect(replayRes.body.duplicate).toBe(true);

    // ACH: checkout.session.completed unpaid is ignored; async_payment_succeeded settles as 'ach'
    const achPendingBody = JSON.stringify({
      id: 'evt_ach_pending',
      type: 'checkout.session.completed',
      created: nowSeconds,
      data: {
        object: {
          id: 'cs_ach_1',
          payment_status: 'unpaid',
          amount_total: 10000,
          payment_intent: 'pi_ach_1',
          payment_method_types: ['us_bank_account'],
          metadata: {
            kind: 'tuition_invoice',
            organizationId: 'org_1',
            invoiceId: 'inv_copay',
            familyId: 'fam_1',
          },
        },
      },
    });
    const achPendingRes = await handleTuitionStripeWebhook({
      env,
      db,
      rawBody: achPendingBody,
      signatureHeader: `t=${nowSeconds},v1=${await computeStripeSignature(achPendingBody, tenantWhSecret, nowSeconds)}`,
      nowSeconds,
    });
    expect(achPendingRes.status).toBe(200);
    expect(achPendingRes.body.ignored).toBe('awaiting_async_payment');

    const achPaidBody = JSON.stringify({
      id: 'evt_ach_paid',
      type: 'checkout.session.async_payment_succeeded',
      created: nowSeconds + 100,
      data: {
        object: {
          id: 'cs_ach_1',
          payment_status: 'paid',
          amount_total: 10000,
          payment_intent: 'pi_ach_1',
          payment_method_types: ['us_bank_account'],
          metadata: {
            kind: 'tuition_invoice',
            organizationId: 'org_1',
            invoiceId: 'inv_copay',
            familyId: 'fam_1',
          },
        },
      },
    });
    const achPaidRes = await handleTuitionStripeWebhook({
      env,
      db,
      rawBody: achPaidBody,
      signatureHeader: `t=${nowSeconds + 100},v1=${await computeStripeSignature(achPaidBody, tenantWhSecret, nowSeconds + 100)}`,
      nowSeconds: nowSeconds + 100,
    });
    expect(achPaidRes.status).toBe(200);
    expect(achPaidRes.body.duplicate).toBe(false);

    const [copayAfter] = await db.select().from(invoices).where(eq(invoices.id, 'inv_copay'));
    expect(copayAfter.status).toBe('paid');
    const [achPayment] = await db
      .select()
      .from(payments)
      .where(eq(payments.referenceNumber, 'pi_ach_1'));
    expect(achPayment.paymentMethod).toBe('ach');
  });
});
