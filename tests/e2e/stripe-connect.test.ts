import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'bun:test';
import { computeStripeSignature } from '@/lib/stripe';

const BASE = process.env.ERP_TEST_URL || 'http://localhost:8794';
const WEBHOOK_SECRET = process.env.E2E_STRIPE_CONNECT_WEBHOOK_SECRET || '';
const LIVE_SANDBOX = process.env.E2E_LIVE_STRIPE_SANDBOX === '1';

class TestClient {
  cookies = new Map<string, string>();

  cookieHeader() {
    return Array.from(this.cookies.entries())
      .map(([k, v]) => `${k}=${v}`)
      .join('; ');
  }

  saveCookies(res: Response) {
    const setCookies =
      (res.headers as unknown as { getSetCookie?: () => string[] }).getSetCookie?.() ?? [];
    for (const sc of setCookies) {
      const pair = sc.split(';')[0];
      const idx = pair.indexOf('=');
      if (idx > 0) {
        const k = pair.slice(0, idx).trim();
        const v = pair.slice(idx + 1).trim();
        if (!v) this.cookies.delete(k);
        else this.cookies.set(k, v);
      }
    }
  }

  async req(path: string, opts: RequestInit = {}) {
    const headers: Record<string, string> = { ...(opts.headers as Record<string, string>) };
    const ch = this.cookieHeader();
    if (ch) headers['cookie'] = ch;
    const res = await fetch(`${BASE}${path}`, { redirect: 'manual', ...opts, headers });
    this.saveCookies(res);
    return res;
  }

  async json<T = Record<string, unknown>>(path: string, body?: unknown, method = 'POST') {
    const res = await this.req(path, {
      method,
      headers: { 'content-type': 'application/json', origin: BASE },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let data: T;
    try {
      data = JSON.parse(text) as T;
    } catch {
      data = text as unknown as T;
    }
    return { status: res.status, data, res };
  }
}

async function signWebhook(body: string, secret: string, ts: number): Promise<string> {
  return `t=${ts},v1=${await computeStripeSignature(body, secret, ts)}`;
}

describe('Sunlark — Stripe Connect Direct Charges E2E', () => {
  const ts = Date.now();
  const director = new TestClient();
  const parent = new TestClient();
  const anon = new TestClient();

  let orgId = '';
  let childId = '';
  let invoiceId = '';
  let invoiceAmountCents = 0;
  let payToken = '';

  it('rejects unauthenticated Connect API access and exposes public webhook routes', async () => {
    expect((await anon.req('/api/tenant/stripe-connect')).status).toBe(401);
    expect((await anon.json('/api/tenant/stripe-connect', { action: 'onboard' })).status).toBe(401);

    const connectNoSig = await anon.json('/api/webhooks/stripe-connect', {});
    expect(connectNoSig.status).toBe(400);
    expect(String(connectNoSig.data.error)).toContain('Missing Stripe-Signature');

    const saasNoSig = await anon.json('/api/webhooks/stripe', {});
    expect(saasNoSig.status).toBe(400);
    expect(String(saasNoSig.data.error)).toContain('Missing Stripe-Signature');
  });

  it('renders Sunlark Payouts (0% default fee) on /settings and readiness check on /setup', async () => {
    const signup = await director.json('/api/auth/sign-up/email', {
      name: 'Connect E2E Director',
      email: `connect-dir+${ts}@sunlarkdemo.example`,
      password: 'StrongPassword123!',
    });
    expect(signup.status).toBe(200);

    const setup = await director.json<{ ok: boolean; organizationId: string }>(
      '/api/tenant/setup',
      {
        name: 'E2E Connect Academy',
        slug: `e2e-connect-${ts}`,
        legalName: 'E2E Connect Academy, LLC',
        licenseNumber: 'OH-2026-9910',
        licensedCapacity: 36,
        address: '100 E Broad St, Columbus, OH 43215',
        phone: '614-555-0199',
      }
    );
    expect(setup.status).toBe(200);
    orgId = setup.data.organizationId;
    expect(orgId).toBeTruthy();

    const settingsRes = await director.req('/settings');
    expect(settingsRes.status).toBe(200);
    const settingsHtml = await settingsRes.text();
    expect(settingsHtml).toContain('Sunlark Payouts (Recommended)');
    expect(settingsHtml).toContain('no Sunlark platform fee (0%)');
    expect(settingsHtml).toContain('Advanced / Self-Hosted: Bring Your Own Stripe Keys');
    expect(settingsHtml).not.toContain('Email Fallback (Resend)');
    expect(settingsHtml).not.toContain('Twilio SMS (Optional)');

    const setupPageRes = await director.req('/setup');
    expect(setupPageRes.status).toBe(200);
    expect(await setupPageRes.text()).toContain('Stripe Connect Direct Charges (Optional)');

    const status = await director.json<{
      connect: { connected: boolean; feeSummary: string };
    }>('/api/tenant/stripe-connect', undefined, 'GET');
    expect(status.status).toBe(200);
    expect(status.data.connect.connected).toBe(false);
    expect(status.data.connect.feeSummary).toBe('0% (no platform fee)');

    const invalid = await director.json('/api/tenant/stripe-connect', { action: 'invalid' });
    expect(invalid.status).toBe(400);

    const disconnect = await director.json('/api/tenant/stripe-connect', { action: 'disconnect' });
    expect(disconnect.status).toBe(200);
  });

  it('blocks parent accounts from reading or mutating Stripe Connect settings (403)', async () => {
    const parentEmail = `connect-parent+${ts}@sunlarkdemo.example`;
    const parentPassword = 'ParentPassword123!';

    const prov = await director.json<{ ok: boolean }>('/api/tenant/members', {
      name: 'E2E Parent User',
      email: parentEmail,
      password: parentPassword,
      role: 'parent',
    });
    expect(prov.status).toBe(200);

    const login = await parent.json('/api/auth/sign-in/email', {
      email: parentEmail,
      password: parentPassword,
    });
    expect(login.status).toBe(200);

    expect((await parent.req('/api/tenant/stripe-connect')).status).toBe(403);
    expect((await parent.json('/api/tenant/stripe-connect', { action: 'onboard' })).status).toBe(403);
  });

  it('completes signed Connect webhook flow: account.updated -> spoof 403 -> card settlement -> replay -> Paid receipt', async () => {
    if (!WEBHOOK_SECRET) {
      return;
    }

    // 1. Enroll a scholar and create an open tuition invoice + pay link
    const enroll = await director.json<{ ok: boolean; childId: string }>('/api/enrollment', {
      primaryGuardianName: 'Jordan Connect Parent',
      primaryPhone: `614555${String(ts).slice(-4)}`,
      primaryEmail: `jordan+${ts}@example.com`,
      paymentSource: 'private_pay',
      kioskPin: '4826',
      fullLegalName: 'Noah Connect Scholar',
      dob: '2024-05-10',
      ageGroup: 'toddler',
      classroom: 'Toddlers',
      startDate: '2026-12-01',
      allergies: 'None known',
      immunizationStatus: 'complete',
      emergencyContactName: 'Sam Parent',
      emergencyContactRel: 'Aunt',
      emergencyContactPhone: '614-555-0322',
      activationMode: 'dual_sign_activate',
      parentSignature: {
        signedName: 'Jordan Connect Parent',
        signerRelationship: 'Mother',
        signatureMethod: 'typed',
        signatureData: { typedText: 'Jordan Connect Parent', fontStyle: 'script' },
        esignConsentAccepted: true,
        handbookAcknowledged: true,
      },
      adminSignature: {
        signedName: 'Connect E2E Director',
        signerTitle: 'Center Director',
        signatureMethod: 'typed',
        signatureData: { typedText: 'Connect E2E Director', fontStyle: 'script' },
        esignConsentAccepted: true,
        reviewAcknowledged: true,
      },
    });
    expect(enroll.status).toBe(200);
    childId = enroll.data.childId;

    const charge = await director.json<{
      ok: boolean;
      invoiceId: string;
      totalAddedCents: number;
    }>('/api/billing/extra-hours', {
      childId,
      chargeType: 'drop_in',
      hours: 2,
      serviceDate: '2026-12-29',
      hourlyRateDollars: 20,
      notes: 'E2E Connect tuition charge',
    });
    expect(charge.status).toBe(200);
    invoiceId = charge.data.invoiceId;
    invoiceAmountCents = charge.data.totalAddedCents;
    expect(invoiceAmountCents).toBeGreaterThan(0);

    const payLink = await director.json<{ token: string; url: string }>('/api/billing/pay-link', {
      invoiceId,
      sendEmail: false,
    });
    expect(payLink.status).toBe(200);
    payToken = payLink.data.token;

    const openPayPage = await anon.req(`/pay/${payToken}`);
    expect(openPayPage.status).toBe(200);
    const openHtml = await openPayPage.text();
    expect(openHtml).toContain('Tuition Invoice');
    expect(openHtml).not.toContain('Paid in Full');

    // 2. Link a test Connect account ID in local D1 (charges_enabled = 0 initially)
    const testAcctId = `acct_e2e_${ts}`;
    const nowIso = new Date().toISOString();
    execFileSync(
      'bunx',
      [
        'wrangler',
        'd1',
        'execute',
        'sunlark-db',
        '--local',
        '--command',
        `INSERT INTO tenant_integrations (organization_id, stripe_connect_account_id, stripe_connect_charges_enabled, stripe_connect_payouts_enabled, stripe_connect_details_submitted, updated_at) VALUES ('${orgId}', '${testAcctId}', 0, 0, 0, '${nowIso}') ON CONFLICT(organization_id) DO UPDATE SET stripe_connect_account_id = '${testAcctId}', stripe_connect_charges_enabled = 0, stripe_connect_payouts_enabled = 0, stripe_connect_details_submitted = 0, updated_at = '${nowIso}';`,
      ],
      { stdio: 'pipe' }
    );

    const nowSec = Math.floor(Date.now() / 1000);

    // 3. Invalid signature must be rejected (401)
    const badSigRes = await anon.req('/api/webhooks/stripe-connect', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'stripe-signature': await signWebhook('{}', 'whsec_wrong', nowSec),
      },
      body: '{}',
    });
    expect(badSigRes.status).toBe(401);

    // 4. Signed account.updated activates Connect account
    const acctBody = JSON.stringify({
      id: `evt_e2e_acct_${ts}`,
      type: 'account.updated',
      created: nowSec,
      account: testAcctId,
      data: {
        object: {
          id: testAcctId,
          charges_enabled: true,
          payouts_enabled: true,
          details_submitted: true,
        },
      },
    });
    const acctRes = await anon.req('/api/webhooks/stripe-connect', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'stripe-signature': await signWebhook(acctBody, WEBHOOK_SECRET, nowSec),
      },
      body: acctBody,
    });
    expect(acctRes.status).toBe(200);
    const acctJson = (await acctRes.json()) as { synced?: boolean };
    expect(acctJson.synced).toBe(true);

    const liveStatus = await director.json<{
      stripeReady: boolean;
      connect: { chargesEnabled: boolean; payoutsEnabled: boolean; connected: boolean };
    }>('/api/tenant/stripe-connect', undefined, 'GET');
    expect(liveStatus.status).toBe(200);
    expect(liveStatus.data.connect.connected).toBe(true);
    expect(liveStatus.data.connect.chargesEnabled).toBe(true);
    expect(liveStatus.data.connect.payoutsEnabled).toBe(true);
    expect(liveStatus.data.stripeReady).toBe(true);

    const activeSettingsHtml = await (await director.req('/settings')).text();
    expect(activeSettingsHtml).toContain('Ready for Payouts');
    expect(activeSettingsHtml).toContain('Open Payouts Dashboard');

    // 5. Cross-account spoofed checkout.session.completed MUST be rejected (403)
    const spoofBody = JSON.stringify({
      id: `evt_e2e_spoof_${ts}`,
      type: 'checkout.session.completed',
      created: nowSec,
      account: 'acct_e2e_attacker',
      data: {
        object: {
          id: `cs_e2e_spoof_${ts}`,
          payment_status: 'paid',
          amount_total: invoiceAmountCents,
          payment_intent: `pi_e2e_spoof_${ts}`,
          payment_method_types: ['card'],
          metadata: {
            kind: 'tuition_invoice',
            organizationId: orgId,
            invoiceId,
            payToken,
          },
        },
      },
    });
    const spoofRes = await anon.req('/api/webhooks/stripe-connect', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'stripe-signature': await signWebhook(spoofBody, WEBHOOK_SECRET, nowSec),
      },
      body: spoofBody,
    });
    expect(spoofRes.status).toBe(403);
    expect(await (await anon.req(`/pay/${payToken}`)).text()).not.toContain('Paid in Full');

    // 6. Genuine signed checkout.session.completed settles the invoice & updates /pay/<token>
    const paidBody = JSON.stringify({
      id: `evt_e2e_paid_${ts}`,
      type: 'checkout.session.completed',
      created: nowSec,
      account: testAcctId,
      data: {
        object: {
          id: `cs_e2e_paid_${ts}`,
          payment_status: 'paid',
          amount_total: invoiceAmountCents,
          payment_intent: `pi_e2e_paid_${ts}`,
          payment_method_types: ['card'],
          metadata: {
            kind: 'tuition_invoice',
            organizationId: orgId,
            invoiceId,
            payToken,
          },
        },
      },
    });
    const paidSig = await signWebhook(paidBody, WEBHOOK_SECRET, nowSec);
    const paidRes = await anon.req('/api/webhooks/stripe-connect', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'stripe-signature': paidSig,
      },
      body: paidBody,
    });
    expect(paidRes.status).toBe(200);
    const paidJson = (await paidRes.json()) as { ok?: boolean; duplicate?: boolean };
    expect(paidJson.ok).toBe(true);
    expect(paidJson.duplicate).toBe(false);

    // 7. Exact replay is idempotent (duplicate: true)
    const replayRes = await anon.req('/api/webhooks/stripe-connect', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'stripe-signature': paidSig,
      },
      body: paidBody,
    });
    expect(replayRes.status).toBe(200);
    const replayJson = (await replayRes.json()) as { duplicate?: boolean };
    expect(replayJson.duplicate).toBe(true);

    // 8. Receipt page & accounting ledger reflect Paid in Full
    const receiptHtml = await (await anon.req(`/pay/${payToken}`)).text();
    expect(receiptHtml).toContain('Paid in Full');
    expect(receiptHtml).toContain('Payment Receipt');

    const booksCsv = await (await director.req('/api/books/export')).text();
    expect(booksCsv).toContain('Tuition Online (CARD)');
  });

  it('creates a real Stripe Sandbox onboarding link when E2E_LIVE_STRIPE_SANDBOX=1', async () => {
    if (!LIVE_SANDBOX) {
      return;
    }

    await director.json('/api/tenant/stripe-connect', { action: 'disconnect' });
    const onboard = await director.json<{ url: string; accountId: string }>(
      '/api/tenant/stripe-connect',
      { action: 'onboard' }
    );
    expect(onboard.status).toBe(200);
    expect(onboard.data.accountId).toMatch(/^acct_/);
    expect(onboard.data.url).toContain('stripe.com');
  });
});
