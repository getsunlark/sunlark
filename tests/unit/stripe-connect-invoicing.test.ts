import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { resolve } from 'node:path';
import { eq } from 'drizzle-orm';
import { describe, expect, it, mock } from 'bun:test';
import { getDb } from '@/db';
import { families, invoices, journalEntries, journalLines, payments, stripeEvents } from '@/db/schema';
import { saveTenantConnectAccount } from '@/lib/integrations';
import { computeStripeSignature } from '@/lib/stripe';
import {
  computeStripeDaysUntilDue,
  ensureConnectedStripeCustomer,
  markStripeInvoicePaidOutOfBandIfSynced,
  syncAndSendTuitionInvoiceViaStripe,
  voidStripeInvoiceIfSynced,
} from '@/lib/stripe-connect-invoicing';
import { handleStripeConnectWebhook } from '@/pages/api/webhooks/stripe-connect';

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
    CREATE TABLE tenant_settings (organization_id TEXT PRIMARY KEY, legal_name TEXT NOT NULL);
    CREATE TABLE families (
      id TEXT PRIMARY KEY,
      organization_id TEXT NOT NULL,
      linked_user_id TEXT,
      primary_guardian_name TEXT NOT NULL,
      primary_relationship TEXT NOT NULL DEFAULT 'Mother',
      primary_phone TEXT NOT NULL,
      cell_phone TEXT,
      sms_opt_in INTEGER NOT NULL DEFAULT 0,
      contact_confirmed_at TEXT,
      primary_email TEXT,
      normalized_phone TEXT,
      normalized_email TEXT,
      secondary_guardian_name TEXT,
      secondary_phone TEXT,
      address TEXT,
      payment_source TEXT NOT NULL DEFAULT 'private_pay',
      billing_frequency TEXT NOT NULL DEFAULT 'weekly',
      pfcc_case_number TEXT,
      pfcc_weekly_copay_cents INTEGER NOT NULL DEFAULT 0,
      kiosk_pin TEXT NOT NULL DEFAULT '1234',
      status TEXT NOT NULL DEFAULT 'active',
      created_at TEXT NOT NULL
    );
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
    CREATE TABLE invoice_items (
      id TEXT PRIMARY KEY,
      organization_id TEXT NOT NULL,
      invoice_id TEXT NOT NULL,
      child_id TEXT,
      description TEXT NOT NULL,
      quantity INTEGER NOT NULL DEFAULT 1,
      unit_price_cents INTEGER NOT NULL,
      amount_cents INTEGER NOT NULL,
      account_code TEXT NOT NULL DEFAULT '4000'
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

    INSERT INTO organization (id, name, slug, created_at) VALUES ('org_1', 'Kingdom Kids', 'kingdom-kids', 1700000000000);
    INSERT INTO organization (id, name, slug, created_at) VALUES ('org_2', 'Other Center', 'other-center', 1700000000000);
    INSERT INTO tenant_settings (organization_id, legal_name) VALUES ('org_1', 'House of David Kingdom Kids Academy, LLC');

    INSERT INTO families (id, organization_id, primary_guardian_name, primary_phone, primary_email, created_at)
      VALUES ('fam_1', 'org_1', 'Clare Gallego Bajamundi', '7148220174', 'cgbplyler@gmail.com', '2026-12-17T00:00:00Z');
    INSERT INTO families (id, organization_id, primary_guardian_name, primary_phone, primary_email, created_at)
      VALUES ('fam_no_email', 'org_1', 'No Email Parent', '6145550199', NULL, '2026-12-17T00:00:00Z');

    INSERT INTO invoices (id, organization_id, invoice_number, family_id, period_start, period_end, due_date, billing_type, subtotal_cents, total_cents, paid_cents, status, created_at)
      VALUES ('inv_1', 'org_1', 'KING-2026-0005', 'fam_1', '2026-12-28', '2027-01-02', '2026-12-28', 'private_weekly', 36300, 36300, 0, 'open', '2026-12-31T23:48:12Z');
    INSERT INTO invoice_items (id, organization_id, invoice_id, description, quantity, unit_price_cents, amount_cents, account_code)
      VALUES ('item_1', 'org_1', 'inv_1', 'Weekly School-Age Tuition', 1, 27500, 27500, '4000');
    INSERT INTO invoice_items (id, organization_id, invoice_id, description, quantity, unit_price_cents, amount_cents, account_code)
      VALUES ('item_2', 'org_1', 'inv_1', 'Extra Care Hours (8 hrs)', 1, 8800, 8800, '4000');

    INSERT INTO invoices (id, organization_id, invoice_number, family_id, period_start, period_end, due_date, billing_type, subtotal_cents, total_cents, paid_cents, status, created_at)
      VALUES ('inv_no_email', 'org_1', 'KING-2026-0006', 'fam_no_email', '2026-12-28', '2027-01-02', '2027-01-05', 'private_weekly', 27500, 27500, 0, 'open', '2026-12-31T23:48:12Z');
    INSERT INTO invoice_items (id, organization_id, invoice_number_dummy, description, quantity, unit_price_cents, amount_cents, account_code)
      VALUES ('item_x', 'org_1', 'x', 'x', 1, 1, 1, '4000') ;
  `.replace(
    `INSERT INTO invoice_items (id, organization_id, invoice_number_dummy, description, quantity, unit_price_cents, amount_cents, account_code)
      VALUES ('item_x', 'org_1', 'x', 'x', 1, 1, 1, '4000') ;`,
    `INSERT INTO invoice_items (id, organization_id, invoice_id, description, quantity, unit_price_cents, amount_cents, account_code)
      VALUES ('item_ne', 'org_1', 'inv_no_email', 'Weekly Tuition', 1, 27500, 27500, '4000');`
  ));
  sqlite.exec(MIGRATION_0017);
  sqlite.exec(MIGRATION_0021);
  sqlite.exec(MIGRATION_0022);

  function makePrepared(sql: string, bound: unknown[] = []) {
    return {
      bind(...values: unknown[]) {
        return makePrepared(sql, values);
      },
      async first() {
        const stmt = sqlite.prepare(sql);
        return stmt.get(...(bound as Array<string | number | bigint | Uint8Array | null>)) ?? null;
      },
      async all() {
        const stmt = sqlite.prepare(sql);
        return {
          results: stmt.all(...(bound as Array<string | number | bigint | Uint8Array | null>)),
          success: true,
          meta: {},
        };
      },
      async raw() {
        const stmt = sqlite.prepare(sql);
        stmt.setReturnArrays(true);
        return stmt.all(...(bound as Array<string | number | bigint | Uint8Array | null>));
      },
      async run() {
        const stmt = sqlite.prepare(sql);
        const info = stmt.run(...(bound as Array<string | number | bigint | Uint8Array | null>));
        return { success: true, meta: { changes: Number(info.changes ?? 0) } };
      },
    };
  }

  const d1 = {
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
      return { count: 0, duration: 0 };
    },
  } as unknown as D1Database;

  return { sqlite, db: getDb(d1) };
}

interface RecordedRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: URLSearchParams;
}

describe('computeStripeDaysUntilDue', () => {
  it('returns 0 for past-due and same-day invoices, exact diff for future, clamped at 365', () => {
    expect(computeStripeDaysUntilDue('2026-12-28', '2027-01-01')).toBe(0);
    expect(computeStripeDaysUntilDue('2027-01-01', '2027-01-01')).toBe(0);
    expect(computeStripeDaysUntilDue('2027-01-08', '2027-01-01')).toBe(7);
    expect(computeStripeDaysUntilDue('2029-01-01', '2027-01-01')).toBe(365);
  });
});

describe('ensureConnectedStripeCustomer & syncAndSendTuitionInvoiceViaStripe', () => {
  it('creates customer, creates draft invoice, attaches items, finalizes, sends, and persists state', async () => {
    const { db } = createTestD1();
    await saveTenantConnectAccount(db, 'org_1', {
      id: 'acct_kk_live',
      charges_enabled: true,
      payouts_enabled: true,
      details_submitted: true,
    });

    const recorded: RecordedRequest[] = [];
    const fetchMock = mock(async (url: string | URL | Request, init?: RequestInit) => {
      const urlStr = String(url);
      const rawHeaders = (init?.headers ?? {}) as Record<string, string>;
      recorded.push({
        url: urlStr,
        method: init?.method || 'GET',
        headers: rawHeaders,
        body: new URLSearchParams(typeof init?.body === 'string' ? init.body : ''),
      });

      if (urlStr.endsWith('/customers')) {
        return Response.json({ id: 'cus_kk_1' });
      }
      if (urlStr.endsWith('/invoices')) {
        return Response.json({ id: 'in_kk_1', status: 'draft' });
      }
      if (urlStr.endsWith('/invoiceitems')) {
        return Response.json({ id: `ii_${recorded.length}` });
      }
      if (urlStr.endsWith('/invoices/in_kk_1/finalize')) {
        return Response.json({ id: 'in_kk_1', status: 'open', number: 'KK-0001' });
      }
      if (urlStr.endsWith('/invoices/in_kk_1/send')) {
        return Response.json({
          id: 'in_kk_1',
          status: 'open',
          number: 'KK-0001',
          hosted_invoice_url: 'https://invoice.stripe.com/i/acct_kk_live/test_1',
          invoice_pdf: 'https://pay.stripe.com/invoice/test_1/pdf',
        });
      }
      return Response.json({}, { status: 404 });
    });

    const env = {
      SUNLARK_EDITION: 'cloud',
      STRIPE_SECRET_KEY: 'sk_test_platform',
    };

    const res = await syncAndSendTuitionInvoiceViaStripe(env, db, 'org_1', 'inv_1', {
      fetchImpl: fetchMock as unknown as typeof fetch,
      nowIso: '2027-01-01T16:30:00.000Z',
    });

    expect(res.attempted).toBe(true);
    expect(res.sent).toBe(true);
    expect(res.stripeInvoiceId).toBe('in_kk_1');
    expect(res.hostedInvoiceUrl).toBe('https://invoice.stripe.com/i/acct_kk_live/test_1');

    // Verify all calls used Stripe-Account header
    for (const r of recorded) {
      expect(r.headers['Stripe-Account']).toBe('acct_kk_live');
      expect(r.headers['Authorization']).toBe('Bearer sk_test_platform');
    }

    // Verify order: customer -> draft invoice -> 2 items -> finalize -> send
    expect(recorded.map((r) => new URL(r.url).pathname)).toEqual([
      '/v1/customers',
      '/v1/invoices',
      '/v1/invoiceitems',
      '/v1/invoiceitems',
      '/v1/invoices/in_kk_1/finalize',
      '/v1/invoices/in_kk_1/send',
    ]);

    const invReq = recorded[1];
    expect(invReq.body.get('collection_method')).toBe('send_invoice');
    expect(invReq.body.get('auto_advance')).toBe('false');
    // Past due date (2026-12-28 vs 2027-01-01) clamped to 0
    expect(invReq.body.get('days_until_due')).toBe('0');
    // Default 0% fee must omit application_fee_amount
    expect(invReq.body.get('application_fee_amount')).toBeNull();
    expect(invReq.body.get('metadata[kind]')).toBe('tuition_invoice');
    expect(invReq.body.get('metadata[invoiceId]')).toBe('inv_1');

    // Verify invoiceitems use unit_amount_decimal (NOT removed unit_amount)
    const itemReq1 = recorded[2];
    const itemReq2 = recorded[3];
    expect(itemReq1.body.get('quantity')).toBe('1');
    expect(itemReq1.body.get('unit_amount_decimal')).toBe('27500');
    expect(itemReq1.body.get('unit_amount')).toBeNull();
    expect(itemReq2.body.get('quantity')).toBe('1');
    expect(itemReq2.body.get('unit_amount_decimal')).toBe('8800');
    expect(itemReq2.body.get('unit_amount')).toBeNull();

    const [updatedFam] = await db.select().from(families).where(eq(families.id, 'fam_1'));
    expect(updatedFam.stripeConnectCustomerId).toBe('cus_kk_1');

    const [updatedInv] = await db.select().from(invoices).where(eq(invoices.id, 'inv_1'));
    expect(updatedInv.stripeInvoiceId).toBe('in_kk_1');
    expect(updatedInv.stripeInvoiceNumber).toBe('KK-0001');
    expect(updatedInv.stripeInvoiceStatus).toBe('open');
    expect(updatedInv.stripeHostedInvoiceUrl).toBe('https://invoice.stripe.com/i/acct_kk_live/test_1');
    expect(updatedInv.stripeInvoicePdf).toBe('https://pay.stripe.com/invoice/test_1/pdf');
    expect(updatedInv.stripeSentAt).toBe('2027-01-01T16:30:00.000Z');
    expect(updatedInv.deliveryChannel).toBe('stripe_invoice');
    expect(updatedInv.lastDeliveredAt).toBe('2027-01-01T16:30:00.000Z');
    expect(updatedInv.stripeSyncError).toBeNull();
  });

  it('includes application_fee_amount when configured > 0% and handles missing email / Stripe 500 gracefully', async () => {
    const { db } = createTestD1();
    await saveTenantConnectAccount(db, 'org_1', {
      id: 'acct_fee_test',
      charges_enabled: true,
      payouts_enabled: true,
      details_submitted: true,
    });

    // Missing email case
    const noEmailRes = await syncAndSendTuitionInvoiceViaStripe(
      { SUNLARK_EDITION: 'cloud', STRIPE_SECRET_KEY: 'sk_test_platform' },
      db,
      'org_1',
      'inv_no_email',
      { fetchImpl: mock(() => Promise.resolve(Response.json({}))) as unknown as typeof fetch }
    );
    expect(noEmailRes.skipped).toBe(true);
    const [neInv] = await db.select().from(invoices).where(eq(invoices.id, 'inv_no_email'));
    expect(neInv.stripeInvoiceStatus).toBe('skipped_no_email');

    // Fee > 0 + 500 failure recovery
    const bodies: URLSearchParams[] = [];
    const failFetch = mock(async (url: string | URL | Request, init?: RequestInit) => {
      bodies.push(new URLSearchParams(typeof init?.body === 'string' ? init.body : ''));
      if (String(url).endsWith('/customers')) return Response.json({ id: 'cus_fee_1' });
      return Response.json({ error: { message: 'Stripe temporarily unavailable' } }, { status: 500 });
    });

    const failRes = await syncAndSendTuitionInvoiceViaStripe(
      {
        SUNLARK_EDITION: 'cloud',
        STRIPE_SECRET_KEY: 'sk_test_platform',
        STRIPE_CONNECT_FEE_BPS: '100',
      },
      db,
      'org_1',
      'inv_1',
      { fetchImpl: failFetch as unknown as typeof fetch }
    );
    expect(failRes.attempted).toBe(true);
    expect(failRes.sent).toBe(false);
    expect(failRes.status).toBe('sync_failed');
    expect(bodies[1].get('application_fee_amount')).toBe('363');

    const [failedInv] = await db.select().from(invoices).where(eq(invoices.id, 'inv_1'));
    expect(failedInv.stripeInvoiceStatus).toBe('sync_failed');
    expect(failedInv.stripeSyncError).toContain('Stripe temporarily unavailable');
  });

  it('recovers from stale customer (resource_missing) and handles resend, replace, void, and out-of-band paid', async () => {
    const { db } = createTestD1();
    await saveTenantConnectAccount(db, 'org_1', {
      id: 'acct_ops',
      charges_enabled: true,
      payouts_enabled: true,
      details_submitted: true,
    });
    await db
      .update(families)
      .set({ stripeConnectCustomerId: 'cus_stale' })
      .where(eq(families.id, 'fam_1'));

    let invoiceCreateAttempts = 0;
    const paths: string[] = [];
    const opFetch = mock(async (url: string | URL | Request) => {
      const path = new URL(String(url)).pathname;
      paths.push(path);

      if (path === '/v1/invoices') {
        invoiceCreateAttempts += 1;
        if (invoiceCreateAttempts === 1) {
          return Response.json(
            { error: { code: 'resource_missing', param: 'customer', message: 'No such customer: cus_stale' } },
            { status: 404 }
          );
        }
        return Response.json({ id: `in_new_${invoiceCreateAttempts}`, status: 'draft' });
      }
      if (path === '/v1/customers') return Response.json({ id: 'cus_fresh' });
      if (path === '/v1/invoiceitems') return Response.json({ id: 'ii_ok' });
      if (path.endsWith('/finalize')) return Response.json({ id: 'in_new_2', status: 'open', number: 'KK-2' });
      if (path.endsWith('/send')) return Response.json({ id: path.split('/')[3], status: 'open', number: 'KK-2' });
      if (path.endsWith('/void')) return Response.json({ id: path.split('/')[3], status: 'void' });
      if (path.endsWith('/pay')) return Response.json({ id: path.split('/')[3], status: 'paid' });
      return Response.json({}, { status: 404 });
    });

    const env = { SUNLARK_EDITION: 'cloud', STRIPE_SECRET_KEY: 'sk_test_platform' };

    const first = await syncAndSendTuitionInvoiceViaStripe(env, db, 'org_1', 'inv_1', {
      fetchImpl: opFetch as unknown as typeof fetch,
    });
    expect(first.sent).toBe(true);
    expect(first.stripeInvoiceId).toBe('in_new_2');
    expect(paths).toContain('/v1/customers');

    // Resend does NOT create a new invoice
    paths.length = 0;
    const resendRes = await syncAndSendTuitionInvoiceViaStripe(env, db, 'org_1', 'inv_1', {
      resend: true,
      fetchImpl: opFetch as unknown as typeof fetch,
    });
    expect(resendRes.resent).toBe(true);
    expect(resendRes.sent).toBe(true);
    expect(paths).toEqual(['/v1/invoices/in_new_2/send']);

    // Replace voids old and creates new
    paths.length = 0;
    const replaceRes = await syncAndSendTuitionInvoiceViaStripe(env, db, 'org_1', 'inv_1', {
      replaceExisting: true,
      fetchImpl: opFetch as unknown as typeof fetch,
    });
    expect(replaceRes.replaced).toBe(true);
    expect(replaceRes.sent).toBe(true);
    expect(paths[0]).toBe('/v1/invoices/in_new_2/void');
    expect(paths[1]).toBe('/v1/invoices');

    // Void helper
    const voidRes = await voidStripeInvoiceIfSynced(
      env,
      db,
      'org_1',
      'inv_1',
      opFetch as unknown as typeof fetch
    );
    expect(voidRes.voided).toBe(true);

    // Out-of-band paid helper
    await db
      .update(invoices)
      .set({ stripeInvoiceStatus: 'open', paidCents: 36300 })
      .where(eq(invoices.id, 'inv_1'));
    const paidRes = await markStripeInvoicePaidOutOfBandIfSynced(
      env,
      db,
      'org_1',
      'inv_1',
      opFetch as unknown as typeof fetch
    );
    expect(paidRes.markedPaid).toBe(true);

    // Direct ensureConnectedStripeCustomer reuses persisted cus_fresh
    paths.length = 0;
    const [fam] = await db.select().from(families).where(eq(families.id, 'fam_1'));
    const reused = await ensureConnectedStripeCustomer(
      db,
      'sk_test_platform',
      'acct_ops',
      'org_1',
      fam,
      opFetch as unknown as typeof fetch
    );
    expect(reused).toBe('cus_fresh');
    expect(paths).toEqual([]);
  });
});

describe('handleStripeConnectWebhook — invoice.* lifecycle events', () => {
  const SECRET = 'whsec_connect_invoicing_test';
  const NOW = 1_798_820_000;

  async function postEvent(db: ReturnType<typeof createTestD1>['db'], payload: Record<string, unknown>) {
    const rawBody = JSON.stringify(payload);
    const sig = `t=${NOW},v1=${await computeStripeSignature(rawBody, SECRET, NOW)}`;
    return handleStripeConnectWebhook({
      env: { STRIPE_CONNECT_WEBHOOK_SECRET: SECRET },
      db,
      rawBody,
      signatureHeader: sig,
      nowSeconds: NOW,
    });
  }

  it('handles invoice.sent, invoice.payment_failed, invoice.voided, invoice.paid (with replay & paid_out_of_band guard), and cross-tenant 403', async () => {
    const { db } = createTestD1();
    await saveTenantConnectAccount(db, 'org_1', {
      id: 'acct_kk_wh',
      charges_enabled: true,
      payouts_enabled: true,
      details_submitted: true,
    });
    await db
      .update(invoices)
      .set({ stripeInvoiceId: 'in_wh_1', stripeInvoiceStatus: 'open' })
      .where(eq(invoices.id, 'inv_1'));

    // 1. Cross-tenant account mismatch -> 403
    const spoof = await postEvent(db, {
      id: 'evt_spoof',
      type: 'invoice.paid',
      created: NOW,
      account: 'acct_attacker',
      data: {
        object: {
          id: 'in_wh_1',
          amount_paid: 36300,
          metadata: { kind: 'tuition_invoice', organizationId: 'org_1', invoiceId: 'inv_1' },
        },
      },
    });
    expect(spoof.status).toBe(403);

    // 2. invoice.sent updates delivery tracking
    const sent = await postEvent(db, {
      id: 'evt_sent',
      type: 'invoice.sent',
      created: NOW,
      account: 'acct_kk_wh',
      data: {
        object: {
          id: 'in_wh_1',
          status: 'open',
          number: 'KK-WH-1',
          hosted_invoice_url: 'https://invoice.stripe.com/i/wh_1',
        },
      },
    });
    expect(sent.status).toBe(200);
    let [inv] = await db.select().from(invoices).where(eq(invoices.id, 'inv_1'));
    expect(inv.deliveryChannel).toBe('stripe_invoice');
    expect(inv.stripeSentAt).toBeTruthy();
    expect(inv.stripeHostedInvoiceUrl).toBe('https://invoice.stripe.com/i/wh_1');

    // 3. invoice.payment_failed sets status + error message
    const failed = await postEvent(db, {
      id: 'evt_fail',
      type: 'invoice.payment_failed',
      created: NOW,
      account: 'acct_kk_wh',
      data: {
        object: {
          id: 'in_wh_1',
          last_finalization_error: { message: 'Card declined' },
        },
      },
    });
    expect(failed.status).toBe(200);
    [inv] = await db.select().from(invoices).where(eq(invoices.id, 'inv_1'));
    expect(inv.stripeInvoiceStatus).toBe('payment_failed');
    expect(inv.stripeSyncError).toBe('Card declined');

    // 4. invoice.paid with paid_out_of_band=true records dedup event without double payment
    const oob = await postEvent(db, {
      id: 'evt_oob',
      type: 'invoice.paid',
      created: NOW,
      account: 'acct_kk_wh',
      data: {
        object: {
          id: 'in_wh_1',
          amount_paid: 36300,
          paid_out_of_band: true,
        },
      },
    });
    expect(oob.status).toBe(200);
    expect(oob.body.reason).toBe('paid_out_of_band');
    expect((await db.select().from(payments)).length).toBe(0);
    expect((await db.select().from(stripeEvents).where(eq(stripeEvents.eventId, 'evt_oob'))).length).toBe(1);

    // 5. Genuine invoice.paid settles payment & posts balanced double-entry journal entry
    const paid = await postEvent(db, {
      id: 'evt_paid_online',
      type: 'invoice.paid',
      created: NOW,
      account: 'acct_kk_wh',
      data: {
        object: {
          id: 'in_wh_1',
          amount_paid: 36300,
          paid_out_of_band: false,
          payment_intent: 'pi_wh_1',
          metadata: { kind: 'tuition_invoice', organizationId: 'org_1', invoiceId: 'inv_1' },
        },
      },
    });
    expect(paid.status).toBe(200);
    expect(paid.body.duplicate).toBe(false);
    [inv] = await db.select().from(invoices).where(eq(invoices.id, 'inv_1'));
    expect(inv.status).toBe('paid');
    expect(inv.paidCents).toBe(36300);
    expect(inv.stripeInvoiceStatus).toBe('paid');

    const payRows = await db.select().from(payments);
    expect(payRows.length).toBe(1);
    const jeRows = await db.select().from(journalEntries);
    expect(jeRows.length).toBe(1);
    const jlRows = await db.select().from(journalLines);
    expect(jlRows.reduce((s, l) => s + l.debitCents, 0)).toBe(36300);
    expect(jlRows.reduce((s, l) => s + l.creditCents, 0)).toBe(36300);

    // 6. Replay of invoice.paid is idempotent
    const replay = await postEvent(db, {
      id: 'evt_paid_online',
      type: 'invoice.paid',
      created: NOW,
      account: 'acct_kk_wh',
      data: {
        object: {
          id: 'in_wh_1',
          amount_paid: 36300,
          paid_out_of_band: false,
          payment_intent: 'pi_wh_1',
          metadata: { kind: 'tuition_invoice', organizationId: 'org_1', invoiceId: 'inv_1' },
        },
      },
    });
    expect(replay.status).toBe(200);
    expect(replay.body.duplicate).toBe(true);
    expect((await db.select().from(payments)).length).toBe(1);

    // 7. invoice.voided updates stripeInvoiceStatus
    const voided = await postEvent(db, {
      id: 'evt_voided',
      type: 'invoice.voided',
      created: NOW,
      account: 'acct_kk_wh',
      data: { object: { id: 'in_wh_1' } },
    });
    expect(voided.status).toBe(200);
    [inv] = await db.select().from(invoices).where(eq(invoices.id, 'inv_1'));
    expect(inv.stripeInvoiceStatus).toBe('void');
  });
});
