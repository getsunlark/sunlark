import { describe, expect, it } from 'bun:test';
import {
  computeStripeSignature,
  createCheckoutSession,
  extractSubscriptionPeriod,
  formEncode,
  isStripeAutomaticTaxEnabled,
  resolvePriceId,
  verifyStripeWebhookSignature,
} from '@/lib/stripe';
import {
  processStripeWebhookEvent,
  type StripeWebhookEvent,
} from '@/pages/api/webhooks/stripe';

// Lightweight in-memory mock of Cloudflare D1Database for webhook atomicity & ordering tests
function createMockD1() {
  const stripeEvents = new Map<string, { event_id: string; status: string; event_created: number }>();
  const subscriptions = new Map<string, Record<string, unknown>>();
  const addonEntitlements = new Map<string, Record<string, unknown>>();
  const usageLedger: Array<Record<string, unknown>> = [];
  const batchCalls: Array<Array<{ sql: string; args: unknown[] }>> = [];

  function execStatement(sql: string, args: unknown[]) {
    const normalized = sql.replace(/\s+/g, ' ').trim();

    if (normalized.startsWith('SELECT event_id FROM stripe_events')) {
      const row = stripeEvents.get(String(args[0]));
      return row ?? null;
    }

    if (normalized.startsWith('SELECT * FROM subscriptions WHERE organization_id')) {
      return subscriptions.get(String(args[0])) ?? null;
    }

    if (normalized.startsWith('SELECT organization_id FROM subscriptions WHERE stripe_subscription_id')) {
      for (const sub of subscriptions.values()) {
        if (sub.stripe_subscription_id === args[0]) {
          return { organization_id: sub.organization_id };
        }
      }
      return null;
    }

    if (normalized.startsWith('SELECT organization_id FROM subscriptions WHERE stripe_customer_id')) {
      for (const sub of subscriptions.values()) {
        if (sub.stripe_customer_id === args[0]) {
          return { organization_id: sub.organization_id };
        }
      }
      return null;
    }

    if (normalized.startsWith('SELECT credits_monthly_allotment FROM addon_entitlements')) {
      const row = addonEntitlements.get(`${args[0]}_sms`);
      if (row && (row.status === 'active' || row.status === 'past_due')) {
        return { credits_monthly_allotment: row.credits_monthly_allotment };
      }
      return null;
    }

    if (normalized.startsWith('INSERT OR IGNORE INTO stripe_events')) {
      const eventId = String(args[0]);
      if (!stripeEvents.has(eventId)) {
        const status = normalized.includes("'ignored_stale'") ? 'ignored_stale' : 'processed';
        stripeEvents.set(eventId, {
          event_id: eventId,
          status,
          event_created: Number(args[2]),
        });
      }
      return { success: true };
    }

    if (normalized.startsWith('INSERT INTO subscriptions')) {
      const orgId = String(args[0]);
      const existing = subscriptions.get(orgId);
      const isCheckout = normalized.includes("'active', ?, ?");
      if (isCheckout) {
        const eventCreated = Number(args[6]);
        if (!existing || eventCreated >= Number(existing.last_stripe_event_created ?? 0)) {
          subscriptions.set(orgId, {
            organization_id: orgId,
            plan_key: args[1],
            status: 'active',
            stripe_customer_id: args[2] ?? existing?.stripe_customer_id ?? null,
            stripe_subscription_id: args[3] ?? existing?.stripe_subscription_id ?? null,
            trial_started_at: args[4],
            trial_ends_at: args[5],
            grace_period_ends_at: null,
            last_stripe_event_created: eventCreated,
          });
        }
      } else {
        const eventCreated = Number(args[12]);
        if (!existing || eventCreated >= Number(existing.last_stripe_event_created ?? 0)) {
          subscriptions.set(orgId, {
            organization_id: orgId,
            plan_key: args[1],
            status: args[2],
            stripe_customer_id: args[3] ?? existing?.stripe_customer_id ?? null,
            stripe_subscription_id: args[4] ?? existing?.stripe_subscription_id ?? null,
            stripe_price_id: args[5] ?? existing?.stripe_price_id ?? null,
            trial_started_at: args[6],
            trial_ends_at: args[7],
            current_period_start: args[8] ?? existing?.current_period_start ?? null,
            current_period_end: args[9] ?? existing?.current_period_end ?? null,
            grace_period_ends_at: args[10],
            cancel_at_period_end: args[11],
            last_stripe_event_created: eventCreated,
          });
        }
      }
      return { success: true };
    }

    if (normalized.startsWith("UPDATE subscriptions SET status = 'past_due'")) {
      const [graceEndsAt, eventCreated, , orgId] = args;
      const existing = subscriptions.get(String(orgId));
      if (existing && Number(eventCreated) >= Number(existing.last_stripe_event_created ?? 0)) {
        existing.status = 'past_due';
        existing.grace_period_ends_at = existing.grace_period_ends_at ?? graceEndsAt;
        existing.last_stripe_event_created = Number(eventCreated);
      }
      return { success: true };
    }

    if (normalized.startsWith("UPDATE subscriptions SET status = 'active'")) {
      const [eventCreated, , orgId] = args;
      const existing = subscriptions.get(String(orgId));
      if (existing && Number(eventCreated) >= Number(existing.last_stripe_event_created ?? 0)) {
        existing.status = 'active';
        existing.grace_period_ends_at = null;
        existing.last_stripe_event_created = Number(eventCreated);
      }
      return { success: true };
    }

    if (normalized.startsWith('INSERT INTO addon_entitlements')) {
      const [id, orgId, addonKey, status, itemId, priceId, qty, creditsRem, monthlyAllot, quotaBytes] = args;
      addonEntitlements.set(String(id), {
        id,
        organization_id: orgId,
        addon_key: addonKey,
        status,
        stripe_subscription_item_id: itemId,
        stripe_price_id: priceId,
        quantity: qty,
        credits_remaining: creditsRem,
        credits_monthly_allotment: monthlyAllot,
        quota_bytes: quotaBytes,
      });
      return { success: true };
    }

    if (normalized.startsWith("UPDATE addon_entitlements SET status = 'active', credits_remaining")) {
      const [allotment, , orgId] = args;
      const row = addonEntitlements.get(`${orgId}_sms`);
      if (row) {
        row.status = 'active';
        row.credits_remaining = allotment;
      }
      return { success: true };
    }

    if (normalized.startsWith("UPDATE addon_entitlements SET status = 'inactive'")) {
      const [, orgId, addonKey] = args;
      const row = addonEntitlements.get(`${orgId}_${addonKey}`);
      if (row) row.status = 'inactive';
      return { success: true };
    }

    if (normalized.startsWith('INSERT INTO usage_ledger')) {
      usageLedger.push({
        id: args[0],
        organization_id: args[1],
        delta: args[2],
        balance_after: args[3],
        reference_id: args[4],
      });
      return { success: true };
    }

    return { success: true };
  }

  const d1 = {
    prepare(sql: string) {
      let boundArgs: unknown[] = [];
      const stmt = {
        sql,
        get args() {
          return boundArgs;
        },
        bind(...args: unknown[]) {
          boundArgs = args;
          return stmt;
        },
        async first() {
          return execStatement(sql, boundArgs);
        },
        async run() {
          return execStatement(sql, boundArgs);
        },
      };
      return stmt;
    },
    async batch(stmts: Array<{ sql: string; args: unknown[] }>) {
      batchCalls.push(stmts.map((s) => ({ sql: s.sql, args: s.args })));
      return stmts.map((s) => execStatement(s.sql, s.args));
    },
  } as unknown as D1Database;

  return { d1, stripeEvents, subscriptions, addonEntitlements, usageLedger, batchCalls };
}

describe('Stripe Web Crypto HMAC Verification & Helpers', () => {
  const secret = 'whsec_test_secret_sunlark_12345';
  const payload = JSON.stringify({ id: 'evt_1', type: 'customer.subscription.updated', created: 1700000000 });

  it('accepts a valid Web Crypto HMAC-SHA256 signature within the 300s window', async () => {
    const ts = 1700000000;
    const v1 = await computeStripeSignature(payload, secret, ts);
    const res = await verifyStripeWebhookSignature({
      rawBody: payload,
      signatureHeader: `t=${ts},v1=${v1}`,
      webhookSecret: secret,
      nowSeconds: ts + 45,
    });
    expect(res.valid).toBe(true);
    expect(res.timestamp).toBe(ts);
  });

  it('supports multiple v1 signatures during secret rotation', async () => {
    const ts = 1700000000;
    const validSig = await computeStripeSignature(payload, secret, ts);
    const oldSig = await computeStripeSignature(payload, 'whsec_old_rotated_secret', ts);
    const res = await verifyStripeWebhookSignature({
      rawBody: payload,
      signatureHeader: `t=${ts},v1=${oldSig},v1=${validSig}`,
      webhookSecret: secret,
      nowSeconds: ts + 10,
    });
    expect(res.valid).toBe(true);
  });

  it('rejects tampered payloads, wrong secrets, missing headers, and >300s replays', async () => {
    const ts = 1700000000;
    const validSig = await computeStripeSignature(payload, secret, ts);

    // Tampered body
    const tampered = await verifyStripeWebhookSignature({
      rawBody: payload + ' ',
      signatureHeader: `t=${ts},v1=${validSig}`,
      webhookSecret: secret,
      nowSeconds: ts + 10,
    });
    expect(tampered.valid).toBe(false);
    expect(tampered.reason).toBe('signature_mismatch');

    // Replay > 300s old
    const replayed = await verifyStripeWebhookSignature({
      rawBody: payload,
      signatureHeader: `t=${ts},v1=${validSig}`,
      webhookSecret: secret,
      nowSeconds: ts + 301,
    });
    expect(replayed.valid).toBe(false);
    expect(replayed.reason).toBe('timestamp_out_of_tolerance');

    // Missing header
    const missing = await verifyStripeWebhookSignature({
      rawBody: payload,
      signatureHeader: null,
      webhookSecret: secret,
      nowSeconds: ts,
    });
    expect(missing.valid).toBe(false);
    expect(missing.reason).toBe('missing_header');
  });

  it('encodes nested Stripe form parameters and extracts item-level period dates (Stripe 2025-03-31+)', () => {
    const encoded = formEncode({
      mode: 'subscription',
      allow_promotion_codes: true,
      line_items: [{ price: 'price_dev_core_monthly', quantity: 1 }],
      subscription_data: { metadata: { organization_id: 'org-1' } },
    });
    expect(encoded.get('line_items[0][price]')).toBe('price_dev_core_monthly');
    expect(encoded.get('subscription_data[metadata][organization_id]')).toBe('org-1');
    expect(encoded.get('allow_promotion_codes')).toBe('true');

    const period = extractSubscriptionPeriod({
      id: 'sub_1',
      customer: 'cus_1',
      status: 'active',
      items: {
        data: [
          {
            id: 'si_1',
            current_period_start: 1700000000,
            current_period_end: 1702592000,
          },
        ],
      },
    });
    expect(period.currentPeriodStart).toBe(new Date(1700000000 * 1000).toISOString());
    expect(period.currentPeriodEnd).toBe(new Date(1702592000 * 1000).toISOString());
  });

  it('resolves plan and addon price IDs from env vars with clean dev fallbacks', () => {
    expect(resolvePriceId('price_dev_core_monthly')).toEqual({ kind: 'plan', key: 'core_monthly' });
    expect(resolvePriceId('price_dev_addon_sms')).toEqual({ kind: 'addon', key: 'sms' });
    expect(
      resolvePriceId('price_live_custom_vault', { STRIPE_PRICE_ADDON_VAULT: 'price_live_custom_vault' })
    ).toEqual({ kind: 'addon', key: 'vault' });
  });
});

describe('Stripe Webhook Processor — Idempotency, Ordering & d1.batch() Atomicity', () => {
  it('commits subscription + addons + stripe_events in a single atomic d1.batch() call', async () => {
    const mock = createMockD1();
    const evt: StripeWebhookEvent = {
      id: 'evt_sub_created_1',
      type: 'customer.subscription.created',
      created: 1700001000,
      data: {
        object: {
          id: 'sub_live_1',
          object: 'subscription',
          customer: 'cus_live_1',
          status: 'active',
          metadata: { organization_id: 'org-1' },
          items: {
            data: [
              { id: 'si_plan', price: { id: 'price_dev_core_monthly' }, quantity: 1 },
              { id: 'si_sms', price: { id: 'price_dev_addon_sms' }, quantity: 1 },
              { id: 'si_vault', price: { id: 'price_dev_addon_vault' }, quantity: 1 },
            ],
          },
        },
      },
    };

    const res = await processStripeWebhookEvent(mock.d1, evt);
    expect(res).toEqual({ ok: true, ignored: undefined, organizationId: 'org-1' });
    expect(mock.batchCalls.length).toBe(1);
    expect(mock.subscriptions.get('org-1')?.status).toBe('active');
    expect(mock.subscriptions.get('org-1')?.plan_key).toBe('core_monthly');
    expect(mock.addonEntitlements.get('org-1_sms')?.credits_remaining).toBe(500);
    expect(mock.addonEntitlements.get('org-1_vault')?.status).toBe('active');
  });

  it('ignores duplicate event.id deliveries idempotently without re-running batch', async () => {
    const mock = createMockD1();
    const evt: StripeWebhookEvent = {
      id: 'evt_dup_1',
      type: 'customer.subscription.updated',
      created: 1700002000,
      data: {
        object: {
          id: 'sub_1',
          object: 'subscription',
          customer: 'cus_1',
          status: 'active',
          metadata: { organization_id: 'org-1' },
          items: { data: [{ id: 'si_1', price: { id: 'price_dev_starter_monthly' }, quantity: 1 }] },
        },
      },
    };

    const first = await processStripeWebhookEvent(mock.d1, evt);
    const second = await processStripeWebhookEvent(mock.d1, evt);

    expect(first.duplicate).toBeUndefined();
    expect(second.duplicate).toBe(true);
    expect(mock.batchCalls.length).toBe(1);
  });

  it('rejects out-of-order stale events (event.created < last_stripe_event_created)', async () => {
    const mock = createMockD1();

    // Newer event arrives first (active)
    await processStripeWebhookEvent(mock.d1, {
      id: 'evt_newer',
      type: 'customer.subscription.updated',
      created: 1700005000,
      data: {
        object: {
          id: 'sub_1',
          object: 'subscription',
          customer: 'cus_1',
          status: 'active',
          metadata: { organization_id: 'org-1' },
          items: { data: [{ id: 'si_1', price: { id: 'price_dev_core_annual' }, quantity: 1 }] },
        },
      },
    });

    // Older stale event arrives late (past_due) -> must NOT downgrade org-1!
    const staleRes = await processStripeWebhookEvent(mock.d1, {
      id: 'evt_older_late',
      type: 'customer.subscription.updated',
      created: 1700004000,
      data: {
        object: {
          id: 'sub_1',
          object: 'subscription',
          customer: 'cus_1',
          status: 'past_due',
          metadata: { organization_id: 'org-1' },
          items: { data: [{ id: 'si_1', price: { id: 'price_dev_core_monthly' }, quantity: 1 }] },
        },
      },
    });

    expect(staleRes.ignored).toBe('stale_event');
    expect(mock.subscriptions.get('org-1')?.status).toBe('active');
    expect(mock.subscriptions.get('org-1')?.plan_key).toBe('core_annual');
    expect(mock.stripeEvents.get('evt_older_late')?.status).toBe('ignored_stale');
  });

  it('sets 7-day compliance-safe grace period on invoice.payment_failed and refills SMS on invoice.payment_succeeded', async () => {
    const mock = createMockD1();
    const t0 = new Date('2026-12-05T12:00:00.000Z');

    // Start with active subscription + SMS add-on
    await processStripeWebhookEvent(
      mock.d1,
      {
        id: 'evt_init',
        type: 'customer.subscription.created',
        created: 1700001000,
        data: {
          object: {
            id: 'sub_1',
            object: 'subscription',
            customer: 'cus_1',
            status: 'active',
            metadata: { organization_id: 'org-1' },
            items: {
              data: [
                { id: 'si_plan', price: { id: 'price_dev_core_monthly' }, quantity: 1 },
                { id: 'si_sms', price: { id: 'price_dev_addon_sms' }, quantity: 1 },
              ],
            },
          },
        },
      },
      {},
      t0
    );

    // Simulate SMS usage down to 12 credits
    const smsRow = mock.addonEntitlements.get('org-1_sms')!;
    smsRow.credits_remaining = 12;

    // Payment fails -> past_due + 7-day grace
    await processStripeWebhookEvent(
      mock.d1,
      {
        id: 'evt_fail',
        type: 'invoice.payment_failed',
        created: 1700002000,
        data: { object: { customer: 'cus_1', subscription: 'sub_1' } },
      },
      {},
      t0
    );

    expect(mock.subscriptions.get('org-1')?.status).toBe('past_due');
    expect(mock.subscriptions.get('org-1')?.grace_period_ends_at).toBe('2026-12-12T12:00:00.000Z');

    // Payment succeeds -> restored active, grace cleared, SMS credits refilled to 500
    await processStripeWebhookEvent(
      mock.d1,
      {
        id: 'evt_paid',
        type: 'invoice.payment_succeeded',
        created: 1700003000,
        data: { object: { customer: 'cus_1', subscription: 'sub_1' } },
      },
      {},
      t0
    );

    expect(mock.subscriptions.get('org-1')?.status).toBe('active');
    expect(mock.subscriptions.get('org-1')?.grace_period_ends_at).toBeNull();
    expect(mock.addonEntitlements.get('org-1_sms')?.credits_remaining).toBe(500);
    expect(mock.usageLedger.length).toBe(1);
    expect(mock.usageLedger[0].delta).toBe(500);
  });

  it('handles canonical invoice.paid event identically to invoice.payment_succeeded', async () => {
    const mock = createMockD1();
    const t0 = new Date('2026-12-05T12:00:00.000Z');

    await processStripeWebhookEvent(
      mock.d1,
      {
        id: 'evt_init_paid',
        type: 'customer.subscription.created',
        created: 1700001000,
        data: {
          object: {
            id: 'sub_paid',
            object: 'subscription',
            customer: 'cus_paid',
            status: 'active',
            metadata: { organization_id: 'org-paid' },
            items: {
              data: [
                { id: 'si_plan', price: { id: 'price_dev_core_monthly' }, quantity: 1 },
                { id: 'si_sms', price: { id: 'price_dev_addon_sms' }, quantity: 1 },
              ],
            },
          },
        },
      },
      {},
      t0
    );

    mock.addonEntitlements.get('org-paid_sms')!.credits_remaining = 5;

    await processStripeWebhookEvent(
      mock.d1,
      {
        id: 'evt_fail_paid',
        type: 'invoice.payment_failed',
        created: 1700002000,
        data: { object: { customer: 'cus_paid', subscription: 'sub_paid' } },
      },
      {},
      t0
    );
    expect(mock.subscriptions.get('org-paid')?.status).toBe('past_due');

    await processStripeWebhookEvent(
      mock.d1,
      {
        id: 'evt_invoice_paid',
        type: 'invoice.paid',
        created: 1700003000,
        data: { object: { customer: 'cus_paid', subscription: 'sub_paid' } },
      },
      {},
      t0
    );
    expect(mock.subscriptions.get('org-paid')?.status).toBe('active');
    expect(mock.subscriptions.get('org-paid')?.grace_period_ends_at).toBeNull();
    expect(mock.addonEntitlements.get('org-paid_sms')?.credits_remaining).toBe(500);
  });

  it('enables automatic_tax and customer_update on SaaS Checkout only when STRIPE_AUTOMATIC_TAX=true', async () => {
    expect(isStripeAutomaticTaxEnabled({})).toBe(false);
    expect(isStripeAutomaticTaxEnabled({ STRIPE_AUTOMATIC_TAX: 'false' })).toBe(false);
    expect(isStripeAutomaticTaxEnabled({ STRIPE_AUTOMATIC_TAX: 'true' })).toBe(true);

    const seen: Array<{ body: string; idempotencyKey: string | null }> = [];
    const fakeFetch = async (_url: RequestInfo | URL, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      seen.push({
        body: typeof init?.body === 'string' ? init.body : '',
        idempotencyKey: headers['Idempotency-Key'] ?? null,
      });
      return new Response(
        JSON.stringify({ id: 'cs_test_tax', url: 'https://checkout.stripe.com/c/pay/cs_test_tax' }),
        { status: 200 }
      );
    };

    await createCheckoutSession(
      { STRIPE_SECRET_KEY: 'sk_test_123' },
      {
        organizationId: 'org-1',
        priceIds: ['price_core'],
        successUrl: 'https://getsunlark.com/settings/plan?ok=1',
        cancelUrl: 'https://getsunlark.com/settings/plan?cancel=1',
        stripeCustomerId: 'cus_1',
      },
      fakeFetch as unknown as typeof fetch
    );
    const defaultParams = new URLSearchParams(seen[0].body);
    expect(defaultParams.get('automatic_tax[enabled]')).toBeNull();
    expect(defaultParams.get('customer_update[address]')).toBeNull();

    await createCheckoutSession(
      { STRIPE_SECRET_KEY: 'sk_test_123', STRIPE_AUTOMATIC_TAX: 'true' },
      {
        organizationId: 'org-1',
        priceIds: ['price_core'],
        successUrl: 'https://getsunlark.com/settings/plan?ok=1',
        cancelUrl: 'https://getsunlark.com/settings/plan?cancel=1',
        stripeCustomerId: 'cus_1',
        idempotencyKey: 'saas-checkout-org-1-v1',
      },
      fakeFetch as unknown as typeof fetch
    );
    const taxParams = new URLSearchParams(seen[1].body);
    expect(taxParams.get('automatic_tax[enabled]')).toBe('true');
    expect(taxParams.get('customer_update[address]')).toBe('auto');
    expect(seen[1].idempotencyKey).toBe('saas-checkout-org-1-v1');
  });
});
