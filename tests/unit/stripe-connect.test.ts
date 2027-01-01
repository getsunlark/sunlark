import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { resolve } from 'node:path';
import { eq } from 'drizzle-orm';
import { describe, expect, it, mock } from 'bun:test';
import { getDb } from '@/db';
import { tenantIntegrations } from '@/db/pay-links-schema';
import { invoices, payments, stripeEvents } from '@/db/schema';
import {
  getTenantIntegrationStatus,
  resolveTenantTuitionCheckoutConfig,
  saveTenantConnectAccount,
  saveTenantIntegrations,
  setTenantConnectFeeOverride,
} from '@/lib/integrations';
import { computeStripeSignature } from '@/lib/stripe';
import {
  applyConnectFeeOverrides,
  computeApplicationFeeCents,
  createConnectAccountLink,
  createConnectExpressAccount,
  createConnectLoginLink,
  formatConnectFeeSummary,
  resolveConnectFeeConfig,
  retrieveConnectAccount,
} from '@/lib/stripe-connect';
import {
  buildTuitionCheckoutFormParams,
  createTuitionCheckoutSession,
  ensureTuitionPayLink,
} from '@/lib/tuition-pay';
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

    INSERT INTO organization (id, name, slug, created_at) VALUES ('org_1', 'Kingdom Kids', 'kingdom-kids', 1700000000000);
    INSERT INTO organization (id, name, slug, created_at) VALUES ('org_2', 'Second Center', 'second-center', 1700000000000);
    INSERT INTO families (id, organization_id, primary_guardian_name) VALUES ('fam_1', 'org_1', 'Jordan Parent');
    INSERT INTO families (id, organization_id, primary_guardian_name) VALUES ('fam_2', 'org_2', 'Taylor Parent');
    INSERT INTO invoices (id, organization_id, invoice_number, family_id, period_start, period_end, due_date, billing_type, subtotal_cents, total_cents, paid_cents, status, created_at)
      VALUES ('inv_1', 'org_1', 'INV-2026-0001', 'fam_1', '2026-05-01', '2026-05-07', '2026-05-08', 'private_weekly', 30000, 30000, 0, 'open', '2026-05-01T00:00:00Z');
    INSERT INTO invoices (id, organization_id, invoice_number, family_id, period_start, period_end, due_date, billing_type, subtotal_cents, total_cents, paid_cents, status, created_at)
      VALUES ('inv_ach', 'org_1', 'INV-2026-0002', 'fam_1', '2026-05-01', '2026-05-07', '2026-05-08', 'private_weekly', 20000, 20000, 0, 'open', '2026-05-01T00:00:00Z');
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

describe('Stripe Connect Fee Config & Calculation', () => {
  it('defaults to 0% (0 bps) + $0.00 and computes accurate fees when configured', () => {
    const cfg = resolveConnectFeeConfig({});
    expect(cfg).toEqual({ bps: 0, fixedCents: 0, minCents: 0, maxCents: null });
    expect(computeApplicationFeeCents(30000, cfg)).toBe(0);
    expect(formatConnectFeeSummary(cfg)).toBe('0% (no platform fee)');

    const pctCfg = resolveConnectFeeConfig({ STRIPE_CONNECT_FEE_BPS: '100' });
    expect(computeApplicationFeeCents(30000, pctCfg)).toBe(300);
    expect(formatConnectFeeSummary(pctCfg)).toBe('1.0%');
  });

  it('supports flat, hybrid, min/max caps, zero fee, and strict < amountCents invariant', () => {
    const flatCfg = resolveConnectFeeConfig({
      STRIPE_CONNECT_FEE_BPS: '0',
      STRIPE_CONNECT_FEE_FIXED_CENTS: '200',
    });
    expect(computeApplicationFeeCents(30000, flatCfg)).toBe(200);
    expect(formatConnectFeeSummary(flatCfg)).toBe('$2.00');

    const hybridCfg = resolveConnectFeeConfig({
      STRIPE_CONNECT_FEE_BPS: '75',
      STRIPE_CONNECT_FEE_FIXED_CENTS: '50',
      STRIPE_CONNECT_FEE_MIN_CENTS: '100',
      STRIPE_CONNECT_FEE_MAX_CENTS: '1500',
    });
    expect(computeApplicationFeeCents(5000, hybridCfg)).toBe(100); // 38+50=88 -> min 100
    expect(computeApplicationFeeCents(30000, hybridCfg)).toBe(275); // 225+50
    expect(computeApplicationFeeCents(500000, hybridCfg)).toBe(1500); // capped at max 1500
    expect(formatConnectFeeSummary(hybridCfg)).toBe('0.75% + $0.50 (min $1.00, max $15.00)');

    const zeroCfg = resolveConnectFeeConfig({
      STRIPE_CONNECT_FEE_BPS: '0',
      STRIPE_CONNECT_FEE_FIXED_CENTS: '0',
    });
    expect(computeApplicationFeeCents(30000, zeroCfg)).toBe(0);
    expect(formatConnectFeeSummary(zeroCfg)).toBe('0% (no platform fee)');

    const hugeFixedCfg = resolveConnectFeeConfig({
      STRIPE_CONNECT_FEE_BPS: '0',
      STRIPE_CONNECT_FEE_FIXED_CENTS: '500',
    });
    expect(computeApplicationFeeCents(100, hugeFixedCfg)).toBe(99);
    expect(computeApplicationFeeCents(0, hugeFixedCfg)).toBe(0);
  });

  it('safely falls back on invalid env values and clamps out-of-range integers', () => {
    const cfg = resolveConnectFeeConfig({
      STRIPE_CONNECT_FEE_BPS: 'not-a-number',
      STRIPE_CONNECT_FEE_FIXED_CENTS: '-50',
      STRIPE_CONNECT_FEE_MIN_CENTS: '999999',
      STRIPE_CONNECT_FEE_MAX_CENTS: 'abc',
    });
    expect(cfg).toEqual({ bps: 0, fixedCents: 0, minCents: 100_000, maxCents: null });
  });
  it('supports per-tenant 0% design partner fee overrides even when global env sets bps/fixed/min', async () => {
    const base = resolveConnectFeeConfig({
      STRIPE_CONNECT_FEE_BPS: '100',
      STRIPE_CONNECT_FEE_FIXED_CENTS: '50',
      STRIPE_CONNECT_FEE_MIN_CENTS: '100',
    });
    const partnerCfg = applyConnectFeeOverrides(base, {
      bpsOverride: 0,
      fixedCentsOverride: 0,
    });
    expect(partnerCfg).toEqual({ bps: 0, fixedCents: 0, minCents: 0, maxCents: null });
    expect(computeApplicationFeeCents(30000, partnerCfg)).toBe(0);
    expect(formatConnectFeeSummary(partnerCfg)).toBe('0% (no platform fee)');

    const db = getDb(createTestD1());
    const env = {
      SUNLARK_EDITION: 'cloud',
      STRIPE_SECRET_KEY: 'sk_live_platform_test',
      STRIPE_CONNECT_FEE_BPS: '100',
      STRIPE_CONNECT_FEE_FIXED_CENTS: '50',
      STRIPE_CONNECT_FEE_MIN_CENTS: '100',
    };
    await saveTenantConnectAccount(db, 'org_1', {
      id: 'acct_partner_1',
      charges_enabled: true,
      payouts_enabled: true,
      details_submitted: true,
    });
    await setTenantConnectFeeOverride(db, 'org_1', { bpsOverride: 0, fixedCentsOverride: 0 });

    const status = await getTenantIntegrationStatus(env, db, 'org_1');
    expect(status.connect.feeSummary).toBe('0% (no platform fee)');

    const checkoutCfg = await resolveTenantTuitionCheckoutConfig(env, db, 'org_1');
    expect(checkoutCfg.mode).toBe('connect');
    if (checkoutCfg.mode === 'connect') {
      expect(computeApplicationFeeCents(30000, checkoutCfg.feeConfig)).toBe(0);
    }

    // Non-overridden org still gets global env rate
    await saveTenantConnectAccount(db, 'org_2', {
      id: 'acct_standard_2',
      charges_enabled: true,
      payouts_enabled: true,
      details_submitted: true,
    });
    const stdCfg = await resolveTenantTuitionCheckoutConfig(env, db, 'org_2');
    expect(stdCfg.mode).toBe('connect');
    if (stdCfg.mode === 'connect') {
      expect(computeApplicationFeeCents(30000, stdCfg.feeConfig)).toBe(350);
    }
  });
});

describe('Stripe Connect Express REST Client (Accounts v2)', () => {
  it('calls v2 core/accounts, core/account_links (onboarding + dashboard), and v1 retrieve', async () => {
    const env = { STRIPE_SECRET_KEY: 'sk_live_platform_test' };
    const seen: Array<{
      url: string;
      method: string;
      auth: string | null;
      contentType: string | null;
      stripeVersion: string | null;
      idempotencyKey: string | null;
      body: string;
    }> = [];

    const mockFetch = mock(async (url: RequestInfo | URL, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      seen.push({
        url: String(url),
        method: init?.method || 'GET',
        auth: headers.Authorization ?? null,
        contentType: headers['Content-Type'] ?? null,
        stripeVersion: headers['Stripe-Version'] ?? null,
        idempotencyKey: headers['Idempotency-Key'] ?? null,
        body: typeof init?.body === 'string' ? init.body : '',
      });
      const urlStr = String(url);
      if (urlStr.endsWith('/v2/core/account_links')) {
        const parsedBody = JSON.parse(String(init?.body ?? '{}')) as {
          use_case?: { type?: string };
        };
        if (parsedBody.use_case?.type === 'account_dashboard') {
          return new Response(
            JSON.stringify({ url: 'https://connect.stripe.com/express/acct_1' }),
            { status: 200 }
          );
        }
        return new Response(
          JSON.stringify({
            url: 'https://connect.stripe.com/setup/e/acct_1',
            expires_at: '2026-12-30T01:00:00.000Z',
          }),
          { status: 200 }
        );
      }
      if (urlStr.endsWith('/v2/core/accounts')) {
        return new Response(
          JSON.stringify({
            id: 'acct_test_1234',
            contact_email: 'director@kingdomkids.test',
            configuration: {
              merchant: {
                capabilities: {
                  card_payments: { status: 'restricted' },
                  stripe_balance: { payouts: { status: 'restricted' } },
                },
              },
            },
          }),
          { status: 200 }
        );
      }
      return new Response(
        JSON.stringify({
          id: 'acct_test_1234',
          charges_enabled: true,
          payouts_enabled: false,
          details_submitted: true,
        }),
        { status: 200 }
      );
    });

    const created = await createConnectExpressAccount(
      env,
      {
        organizationId: 'org_1',
        centerName: 'Kingdom Kids',
        email: 'director@kingdomkids.test',
      },
      mockFetch as unknown as typeof fetch
    );
    expect(created.id).toBe('acct_test_1234');
    expect(created.charges_enabled).toBe(false);
    expect(created.payouts_enabled).toBe(false);
    expect(seen[0].url).toBe('https://api.stripe.com/v2/core/accounts');
    expect(seen[0].method).toBe('POST');
    expect(seen[0].auth).toBe('Bearer sk_live_platform_test');
    expect(seen[0].contentType).toBe('application/json');
    expect(seen[0].stripeVersion).toBe('2026-11-18.endive');
    expect(seen[0].idempotencyKey).toBe('connect-acct-org_1');
    const createBody = JSON.parse(seen[0].body) as Record<string, unknown>;
    expect(createBody.dashboard).toBe('express');
    expect(createBody.display_name).toBe('Kingdom Kids');
    expect(createBody.contact_email).toBe('director@kingdomkids.test');
    expect(createBody.defaults).toEqual({
      responsibilities: { fees_collector: 'stripe', losses_collector: 'stripe' },
    });
    expect(createBody.configuration).toEqual({
      merchant: { capabilities: { card_payments: { requested: true } } },
    });
    expect(createBody.identity).toEqual({ country: 'US' });
    expect(createBody.metadata).toEqual({ organization_id: 'org_1', platform: 'sunlark' });

    const link = await createConnectAccountLink(
      env,
      {
        accountId: 'acct_test_1234',
        returnUrl: 'https://getsunlark.com/settings?connect=return#online-payments',
        refreshUrl: 'https://getsunlark.com/settings?connect=refresh#online-payments',
      },
      mockFetch as unknown as typeof fetch
    );
    expect(link.url).toContain('connect.stripe.com');
    expect(seen[1].url).toBe('https://api.stripe.com/v2/core/account_links');
    expect(seen[1].stripeVersion).toBe('2026-11-18.endive');
    expect(JSON.parse(seen[1].body)).toEqual({
      account: 'acct_test_1234',
      use_case: {
        type: 'account_onboarding',
        account_onboarding: {
          return_url: 'https://getsunlark.com/settings?connect=return#online-payments',
          refresh_url: 'https://getsunlark.com/settings?connect=refresh#online-payments',
        },
      },
    });

    const login = await createConnectLoginLink(
      env,
      'acct_test_1234',
      mockFetch as unknown as typeof fetch,
      'https://getsunlark.com/settings?connect=refresh#online-payments'
    );
    expect(login.url).toContain('/express/acct_1');
    expect(seen[2].url).toBe('https://api.stripe.com/v2/core/account_links');
    expect(JSON.parse(seen[2].body)).toEqual({
      account: 'acct_test_1234',
      use_case: {
        type: 'account_dashboard',
        account_dashboard: {
          refresh_url: 'https://getsunlark.com/settings?connect=refresh#online-payments',
        },
      },
    });

    const retrieved = await retrieveConnectAccount(
      env,
      'acct_test_1234',
      mockFetch as unknown as typeof fetch
    );
    expect(retrieved.charges_enabled).toBe(true);
    expect(seen[3].url).toBe('https://api.stripe.com/v1/accounts/acct_test_1234');
    expect(seen[3].method).toBe('GET');
  });
});

describe('Direct Charge Checkout & Cloud Edition Isolation', () => {
  it('sets application_fee_amount and Stripe-Account header only for Direct Charges', async () => {
    const baseInput = {
      organizationId: 'org_1',
      invoiceId: 'inv_1',
      invoiceNumber: 'INV-2026-0001',
      familyId: 'fam_1',
      payToken: 'a'.repeat(43),
      amountCents: 30000,
      successUrl: 'https://getsunlark.com/pay/' + 'a'.repeat(43) + '?paid=1',
      cancelUrl: 'https://getsunlark.com/pay/' + 'a'.repeat(43) + '?canceled=1',
    };

    const connectParams = buildTuitionCheckoutFormParams({
      ...baseInput,
      stripeAccountId: 'acct_center_1',
      applicationFeeCents: 300,
    });
    expect(connectParams.get('payment_intent_data[application_fee_amount]')).toBe('300');
    expect(connectParams.get('metadata[connectMode]')).toBe('direct_charge');
    expect(connectParams.get('metadata[applicationFeeCents]')).toBe('300');

    const zeroFeeParams = buildTuitionCheckoutFormParams({
      ...baseInput,
      stripeAccountId: 'acct_center_1',
      applicationFeeCents: 0,
    });
    expect(zeroFeeParams.get('payment_intent_data[application_fee_amount]')).toBeNull();
    expect(zeroFeeParams.get('metadata[connectMode]')).toBe('direct_charge');

    const byoParams = buildTuitionCheckoutFormParams(baseInput);
    expect(byoParams.get('payment_intent_data[application_fee_amount]')).toBeNull();
    expect(byoParams.get('metadata[connectMode]')).toBeNull();

    const capturedHeaders: Array<Record<string, string>> = [];
    const mockFetch = mock(async (_url: RequestInfo | URL, init?: RequestInit) => {
      capturedHeaders.push({ ...(init?.headers as Record<string, string>) });
      return new Response(
        JSON.stringify({ id: 'cs_dc_1', url: 'https://checkout.stripe.com/c/pay/cs_dc_1' }),
        { status: 200 }
      );
    });

    await createTuitionCheckoutSession(
      'sk_live_platform',
      { ...baseInput, stripeAccountId: 'acct_center_1', applicationFeeCents: 300 },
      mockFetch as unknown as typeof fetch
    );
    expect(capturedHeaders[0]['Stripe-Account']).toBe('acct_center_1');

    await createTuitionCheckoutSession(
      'sk_live_byo',
      baseInput,
      mockFetch as unknown as typeof fetch
    );
    expect(capturedHeaders[1]['Stripe-Account']).toBeUndefined();
  });

  it('isolates platform STRIPE_SECRET_KEY in cloud edition and resolves connect > byo > none', async () => {
    const db = getDb(createTestD1());
    const cloudEnv = {
      SUNLARK_EDITION: 'cloud',
      DOCUMENT_ENCRYPTION_KEY: 'enc-key-cloud-test',
      STRIPE_SECRET_KEY: 'sk_live_platform_9999',
      STRIPE_WEBHOOK_SECRET: 'whsec_platform_8888',
    };

    // No Connect, no BYO -> cloud must NOT fall back to platform key or leak its last4
    const unconfiguredStatus = await getTenantIntegrationStatus(cloudEnv, db, 'org_1');
    expect(unconfiguredStatus.edition).toBe('cloud');
    expect(unconfiguredStatus.paymentMode).toBe('none');
    expect(unconfiguredStatus.stripeReady).toBe(false);
    expect(unconfiguredStatus.stripeSecretKey).toEqual({
      configured: false,
      last4: null,
      source: 'none',
    });
    expect(unconfiguredStatus.stripeWebhookSecret).toEqual({
      configured: false,
      last4: null,
      source: 'none',
    });
    expect(unconfiguredStatus.connect.available).toBe(true);
    expect(await resolveTenantTuitionCheckoutConfig(cloudEnv, db, 'org_1')).toEqual({
      mode: 'none',
    });

    // Save BYO key while Connect is incomplete -> uses BYO
    await saveTenantConnectAccount(db, 'org_1', {
      id: 'acct_pending_1',
      charges_enabled: false,
      payouts_enabled: false,
      details_submitted: false,
    });
    await saveTenantIntegrations(cloudEnv, db, 'org_1', {
      stripeSecretKey: 'sk_live_tenant_byo_4444',
    });
    const byoCfg = await resolveTenantTuitionCheckoutConfig(cloudEnv, db, 'org_1');
    expect(byoCfg).toEqual({ mode: 'byo', secretKey: 'sk_live_tenant_byo_4444' });

    // Once Connect charges_enabled = true -> Connect Direct Charge wins
    await saveTenantConnectAccount(db, 'org_1', {
      id: 'acct_pending_1',
      charges_enabled: true,
      payouts_enabled: true,
      details_submitted: true,
    });
    const connectCfg = await resolveTenantTuitionCheckoutConfig(cloudEnv, db, 'org_1');
    expect(connectCfg.mode).toBe('connect');
    if (connectCfg.mode === 'connect') {
      expect(connectCfg.stripeAccountId).toBe('acct_pending_1');
      expect(connectCfg.secretKey).toBe('sk_live_platform_9999');
    }

    const readyStatus = await getTenantIntegrationStatus(cloudEnv, db, 'org_1');
    expect(readyStatus.paymentMode).toBe('connect');
    expect(readyStatus.stripeReady).toBe(true);
    expect(readyStatus.connect.ready).toBe(true);
  });
});

describe('Stripe Connect Webhook Handler', () => {
  it('verifies signatures, syncs account.updated, rejects account mismatch, and settles card/ACH idempotently', async () => {
    const db = getDb(createTestD1());
    const secret = 'whsec_connect_test_secret';
    const env = { STRIPE_CONNECT_WEBHOOK_SECRET: secret };
    const nowSeconds = 1700001000;

    await saveTenantConnectAccount(db, 'org_1', {
      id: 'acct_org_1',
      charges_enabled: false,
      payouts_enabled: false,
      details_submitted: false,
    });
    await saveTenantConnectAccount(db, 'org_2', {
      id: 'acct_org_2',
      charges_enabled: true,
      payouts_enabled: true,
      details_submitted: true,
    });

    const sign = async (body: string, key = secret, ts = nowSeconds) =>
      `t=${ts},v1=${await computeStripeSignature(body, key, ts)}`;

    // Missing header -> 400
    expect(
      (
        await handleStripeConnectWebhook({
          env,
          db,
          rawBody: '{}',
          signatureHeader: null,
          nowSeconds,
        })
      ).status
    ).toBe(400);

    // Missing secret -> 503
    expect(
      (
        await handleStripeConnectWebhook({
          env: {},
          db,
          rawBody: '{}',
          signatureHeader: await sign('{}'),
          nowSeconds,
        })
      ).status
    ).toBe(503);

    // Invalid signature -> 401
    expect(
      (
        await handleStripeConnectWebhook({
          env,
          db,
          rawBody: '{}',
          signatureHeader: await sign('{}', 'whsec_wrong'),
          nowSeconds,
        })
      ).status
    ).toBe(401);

    // account.updated activates org_1
    const acctBody = JSON.stringify({
      id: 'evt_acct_1',
      type: 'account.updated',
      created: nowSeconds,
      account: 'acct_org_1',
      data: {
        object: {
          id: 'acct_org_1',
          charges_enabled: true,
          payouts_enabled: true,
          details_submitted: true,
        },
      },
    });
    const acctRes = await handleStripeConnectWebhook({
      env,
      db,
      rawBody: acctBody,
      signatureHeader: await sign(acctBody),
      nowSeconds,
    });
    expect(acctRes.status).toBe(200);
    expect(acctRes.body.synced).toBe(true);

    const [org1Row] = await db
      .select()
      .from(tenantIntegrations)
      .where(eq(tenantIntegrations.organizationId, 'org_1'));
    expect(org1Row.stripeConnectChargesEnabled).toBe(1);
    expect(org1Row.stripeConnectPayoutsEnabled).toBe(1);
    expect(org1Row.stripeConnectDetailsSubmitted).toBe(1);
    expect(org1Row.stripeConnectOnboardedAt).toBeTruthy();

    // Unknown account.updated -> 200 ignored
    const unknownAcctBody = JSON.stringify({
      id: 'evt_acct_unknown',
      type: 'account.updated',
      created: nowSeconds,
      data: {
        object: { id: 'acct_unknown_999', charges_enabled: true },
      },
    });
    const unknownAcctRes = await handleStripeConnectWebhook({
      env,
      db,
      rawBody: unknownAcctBody,
      signatureHeader: await sign(unknownAcctBody),
      nowSeconds,
    });
    expect(unknownAcctRes.status).toBe(200);
    expect(unknownAcctRes.body.ignored).toBe('unknown_connect_account');

    const link = await ensureTuitionPayLink(db, 'org_1', 'inv_1', 'fam_1');

    // SECURITY: acct_org_2 claiming org_1 metadata MUST be rejected with 403 and zero mutations
    const spoofBody = JSON.stringify({
      id: 'evt_spoof_1',
      type: 'checkout.session.completed',
      created: nowSeconds,
      account: 'acct_org_2',
      data: {
        object: {
          id: 'cs_spoof_1',
          payment_status: 'paid',
          amount_total: 30000,
          payment_intent: 'pi_spoof_1',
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
    });
    const spoofRes = await handleStripeConnectWebhook({
      env,
      db,
      rawBody: spoofBody,
      signatureHeader: await sign(spoofBody),
      nowSeconds,
    });
    expect(spoofRes.status).toBe(403);

    const [invAfterSpoof] = await db.select().from(invoices).where(eq(invoices.id, 'inv_1'));
    expect(invAfterSpoof.status).toBe('open');
    expect(invAfterSpoof.paidCents).toBe(0);

    // Valid card settlement for org_1
    const paidBody = JSON.stringify({
      id: 'evt_dc_paid_1',
      type: 'checkout.session.completed',
      created: nowSeconds,
      account: 'acct_org_1',
      data: {
        object: {
          id: 'cs_dc_paid_1',
          payment_status: 'paid',
          amount_total: 30000,
          payment_intent: 'pi_dc_paid_1',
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
    });
    const paidSig = await sign(paidBody);
    const paidRes = await handleStripeConnectWebhook({
      env,
      db,
      rawBody: paidBody,
      signatureHeader: paidSig,
      nowSeconds,
    });
    expect(paidRes.status).toBe(200);
    expect(paidRes.body.duplicate).toBe(false);

    const [invAfterPaid] = await db.select().from(invoices).where(eq(invoices.id, 'inv_1'));
    expect(invAfterPaid.status).toBe('paid');
    const [evtRow] = await db
      .select()
      .from(stripeEvents)
      .where(eq(stripeEvents.eventId, 'evt_dc_paid_1'));
    expect(evtRow?.status).toBe('processed');

    // Replay returns 200 duplicate: true
    const replayRes = await handleStripeConnectWebhook({
      env,
      db,
      rawBody: paidBody,
      signatureHeader: paidSig,
      nowSeconds,
    });
    expect(replayRes.status).toBe(200);
    expect(replayRes.body.duplicate).toBe(true);

    // ACH async_payment_succeeded settles as paymentMethod='ach'
    const achBody = JSON.stringify({
      id: 'evt_dc_ach_1',
      type: 'checkout.session.async_payment_succeeded',
      created: nowSeconds + 10,
      account: 'acct_org_1',
      data: {
        object: {
          id: 'cs_dc_ach_1',
          payment_status: 'paid',
          amount_total: 20000,
          payment_intent: 'pi_dc_ach_1',
          payment_method_types: ['us_bank_account'],
          metadata: {
            kind: 'tuition_invoice',
            organizationId: 'org_1',
            invoiceId: 'inv_ach',
            familyId: 'fam_1',
          },
        },
      },
    });
    const achRes = await handleStripeConnectWebhook({
      env,
      db,
      rawBody: achBody,
      signatureHeader: await sign(achBody, secret, nowSeconds + 10),
      nowSeconds: nowSeconds + 10,
    });
    expect(achRes.status).toBe(200);
    expect(achRes.body.duplicate).toBe(false);

    const [achPayment] = await db
      .select()
      .from(payments)
      .where(eq(payments.referenceNumber, 'pi_dc_ach_1'));
    expect(achPayment.paymentMethod).toBe('ach');
  });
});
