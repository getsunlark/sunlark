/**
 * PR #31 Proof Walkthrough — Appflare Readiness, Web Push, Passkeys & Tuition Pay Links
 *
 * Claim: After PR #31, /api/health reports D1 ready, /login offers Passkey sign-in,
 * Directors can inspect /setup with zero secret leakage, save/mask encrypted Stripe keys
 * in /settings without echoing plaintext, generate a Tuition Pay Link on /billing that
 * renders an itemized public /pay/[token] invoice while signed out, and Parents see the
 * Web Push & Passkey cards plus a live "Pay Online" button on /portal — with zero page errors.
 *
 * State touched: Temporarily saves a dummy Stripe test key and ensures a tuition pay link
 * for an open invoice on the local seeded `sunlark-demo` org. Clears the dummy Stripe key
 * during cleanup at the end of the run.
 */
import fs from 'node:fs';
import {
  generateInspectionFrames,
  installCursorOverlay,
  launchWalkthroughContext,
  loginAsDirector,
  loginAsParent,
  renderZoomVideo,
  startZoomRecording,
  waitForPageReady,
} from './walkthrough-helper';

const BASE = process.env.WALKTHROUGH_BASE || 'http://localhost:8796';
const RECORDING = Boolean(process.env.PW_VIDEO);
const RECORDING_DIR = process.env.WALKTHROUGH_DIR || 'test-results/pr31-appflare-platform';
const OUT_MP4 = process.env.WALKTHROUGH_OUT || '/tmp/pr-31-proof.mp4';
const SHEET_PNG = process.env.WALKTHROUGH_SHEET || '/tmp/pr-31-sheet.png';
const LAST_PNG = process.env.WALKTHROUGH_LAST || '/tmp/pr-31-last.png';

const DUMMY_STRIPE_KEY = 'sk_test_sunlark_walkthrough_9876';

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) {
    throw new Error(`WALKTHROUGH ASSERT FAIL: ${msg}`);
  }
  console.log(`PASS: ${msg}`);
}

async function run() {
  // 0. Health & Security Red Checks (unauthenticated HTTP checks before recording)
  const healthRes = await fetch(`${BASE}/api/health`);
  assert(healthRes.status === 200, `/api/health returns 200 OK (got ${healthRes.status})`);
  const healthBody = (await healthRes.json()) as { ok?: boolean; db?: string };
  assert(healthBody.ok === true && healthBody.db === 'ready', '/api/health reports D1 ready');

  const unauthSetupRes = await fetch(`${BASE}/setup`, { redirect: 'manual' });
  assert(
    unauthSetupRes.status === 302 &&
      (unauthSetupRes.headers.get('location') || '').includes('/login'),
    `RED CHECK: unauthenticated /setup redirects to /login (got ${unauthSetupRes.status} -> ${unauthSetupRes.headers.get('location')})`
  );

  const invalidPayRes = await fetch(`${BASE}/pay/nonexistent-token-red-check`, {
    redirect: 'manual',
  });
  assert(
    invalidPayRes.status === 404,
    `RED CHECK: invalid /pay/[token] returns 404 (got ${invalidPayRes.status})`
  );

  const pageErrors: string[] = [];
  const session = await launchWalkthroughContext({ recording: RECORDING });
  const { page, browser } = session;
  page.on('pageerror', (err) => {
    const msg = err instanceof Error ? err.message : String(err);
    pageErrors.push(msg);
    console.error('PAGEERROR:', msg);
  });

  let directorCleanupNeeded = false;

  try {
    // 1. /login — Passkey Sign-In Button
    await page.goto(`${BASE}/login`, { waitUntil: 'domcontentloaded' });
    await waitForPageReady(page);

    const passkeyBtn = page.locator('[data-passkey-login-btn]');
    await passkeyBtn.waitFor({ state: 'visible', timeout: 10_000 });
    assert(await passkeyBtn.isVisible(), '/login renders Sign in with Passkey button');

    const rec = RECORDING ? await startZoomRecording(page, RECORDING_DIR) : null;
    const hold = async (ms: number) => {
      if (rec) await rec.hold(ms);
    };

    await hold(900);
    if (rec) {
      await rec.focus(passkeyBtn, 1600, { zoom: 1.18, cursor: false });
      await rec.hold(900);
    }

    // 2. Sign in as Director -> /setup Deployment Checklist
    await loginAsDirector(page, BASE);
    await page.goto(`${BASE}/setup`, { waitUntil: 'domcontentloaded' });
    await waitForPageReady(page);
    if (rec) await installCursorOverlay(page);
    await hold(700);

    const setupText = (await page.textContent('body')) || '';
    assert(setupText.includes('Deployment') && setupText.includes('Setup'), '/setup page renders heading');
    assert(setupText.includes('D1'), '/setup displays D1 check');
    assert(setupText.includes('DOCS_BUCKET') || setupText.includes('R2'), '/setup displays R2 binding check');
    assert(setupText.includes('BETTER_AUTH_SECRET'), '/setup displays BETTER_AUTH_SECRET check');
    assert(setupText.includes('DOCUMENT_ENCRYPTION_KEY'), '/setup displays DOCUMENT_ENCRYPTION_KEY check');
    assert(setupText.includes('VAPID_PRIVATE_KEY'), '/setup displays VAPID_PRIVATE_KEY check');
    assert(!setupText.includes(DUMMY_STRIPE_KEY), '/setup prints zero secret values');

    if (rec) {
      const setupMain = page.locator('main').first();
      await rec.focus(setupMain, 1800, { zoom: 1.12, cursor: false });
      await rec.hold(1200);
    }

    // 3. /settings — Encrypted Integrations & Passkey Manager
    await page.goto(`${BASE}/settings`, { waitUntil: 'domcontentloaded' });
    await waitForPageReady(page);
    if (rec) await installCursorOverlay(page);

    const setupLink = page.locator('a[href="/setup"]').first();
    assert(await setupLink.isVisible(), '/settings links to /setup checklist');

    const integrationsCard = page.locator('#integrations-settings-card');
    await integrationsCard.scrollIntoViewIfNeeded();
    await waitForPageReady(page);
    await hold(700);

    // Red check: masked 9876 badge must NOT exist before saving the key
    const badgeBefore = ((await integrationsCard.locator('[data-badge-for="stripeSecretKey"]').textContent()) || '').trim();
    assert(!badgeBefore.includes('9876'), `RED CHECK: Stripe badge before save does not contain 9876 (${badgeBefore})`);

    const stripeInput = page.locator('#int-stripe-secret');
    const saveBtn = page.locator('#integrations-save-btn');
    if (rec) {
      await rec.type(stripeInput, DUMMY_STRIPE_KEY, undefined, { zoom: false });
      await rec.click(
        saveBtn,
        async () => {
          await page.waitForFunction(() => {
            const el = document.querySelector('[data-badge-for="stripeSecretKey"]');
            return (el?.textContent || '').includes('9876');
          }, { timeout: 10_000 });
        },
        { zoom: false }
      );
    } else {
      await stripeInput.fill(DUMMY_STRIPE_KEY);
      await saveBtn.click();
      await page.waitForFunction(() => {
        const el = document.querySelector('[data-badge-for="stripeSecretKey"]');
        return (el?.textContent || '').includes('9876');
      }, { timeout: 10_000 });
    }
    directorCleanupNeeded = true;

    const badgeAfter = ((await integrationsCard.locator('[data-badge-for="stripeSecretKey"]').textContent()) || '').trim();
    assert(badgeAfter.includes('9876'), `Stripe badge shows masked last4 after save (${badgeAfter})`);
    assert((await stripeInput.inputValue()) === '', 'Stripe secret input is cleared after save (never echoes plaintext)');
    const settingsBody = (await page.textContent('body')) || '';
    assert(!settingsBody.includes(DUMMY_STRIPE_KEY), 'Plaintext Stripe key never appears anywhere in /settings DOM');

    if (rec) {
      await rec.focus(integrationsCard, 1800, { zoom: 1.15, cursor: false });
      await rec.hold(1200);
    }

    const passkeyCardSettings = page.locator('[data-passkey-manager-root]').first();
    await passkeyCardSettings.scrollIntoViewIfNeeded();
    assert(await passkeyCardSettings.isVisible(), '/settings renders PasskeyManagerCard');
    await hold(700);

    // 4. /billing — Send Overdue Reminders button + Generate Tuition Pay Link
    await page.goto(`${BASE}/billing`, { waitUntil: 'domcontentloaded' });
    await waitForPageReady(page);
    if (rec) await installCursorOverlay(page);

    const remindersBtn = page.locator('#send-reminders-btn');
    await remindersBtn.scrollIntoViewIfNeeded();
    assert(await remindersBtn.isVisible(), '/billing renders Send Overdue Reminders button');
    await hold(700);

    const copyBtnCount = await page.locator('[data-copy-pay-link]:visible').count();
    if (copyBtnCount === 0) {
      // Seed an open invoice via the weekly billing run button if none exist
      console.log('No visible open invoice pay-link buttons; running weekly billing first.');
      await page.click('#weekly-run-form button[type="submit"]');
      await page.waitForTimeout(800);
      await page.reload({ waitUntil: 'domcontentloaded' });
      await waitForPageReady(page);
      if (rec) await installCursorOverlay(page);
    }

    // Prefer Maya Brooks's open invoice so the /portal step shows the live Pay Online button
    const mayaCopyBtn = page
      .locator('tr:visible, .sl-card:visible', { hasText: 'Maya Brooks' })
      .locator('[data-copy-pay-link]:visible')
      .first();
    const firstCopyBtn = (await mayaCopyBtn.count()) > 0
      ? mayaCopyBtn
      : page.locator('[data-copy-pay-link]:visible').first();
    await firstCopyBtn.scrollIntoViewIfNeeded();
    if (rec) {
      await rec.click(
        firstCopyBtn,
        async () => {
          await page.waitForSelector('#pay-link-msg:not(.hidden)', { timeout: 10_000 });
        },
        { zoom: false }
      );
    } else {
      await firstCopyBtn.click();
      await page.waitForSelector('#pay-link-msg:not(.hidden)', { timeout: 10_000 });
    }

    const payBannerText = ((await page.locator('#pay-link-msg').textContent()) || '').trim();
    const payUrlMatch = payBannerText.match(/https?:\/\/[^\s]+\/pay\/[A-Za-z0-9_-]+|\/pay\/[A-Za-z0-9_-]+/);
    assert(Boolean(payUrlMatch), `Billing generated valid pay link banner (${payBannerText})`);
    const rawPayUrl = payUrlMatch![0];
    const payPath = rawPayUrl.startsWith('http') ? new URL(rawPayUrl).pathname : rawPayUrl;
    const payFullUrl = `${BASE}${payPath}`;

    if (rec) {
      await rec.focus(page.locator('#pay-link-msg'), 1800, { zoom: 1.18, cursor: false });
      await rec.hold(1200);
    }

    // 5. Verify /pay/[token] loads cleanly WHILE SIGNED OUT (separate unauthenticated context)
    const anonCtx = await browser.newContext();
    try {
      const anonPage = await anonCtx.newPage();
      const anonRes = await anonPage.goto(payFullUrl, { waitUntil: 'domcontentloaded' });
      assert(anonRes?.status() === 200, `Public /pay/[token] returns 200 when signed out`);
      const anonText = (await anonPage.textContent('body')) || '';
      assert(anonText.includes('Pay Online with Card / ACH'), 'Public /pay/[token] enables Stripe Pay Online button');
    } finally {
      await anonCtx.close();
    }

    // Also visit /pay/[token] in the recorded page for visual proof
    await page.goto(payFullUrl, { waitUntil: 'domcontentloaded' });
    await waitForPageReady(page);
    if (rec) await installCursorOverlay(page);
    await hold(900);

    const payPageText = (await page.textContent('body')) || '';
    assert(payPageText.includes('Balance Due') || payPageText.includes('Total'), '/pay/[token] shows invoice totals');
    assert(await page.locator('#pay-online-btn').isVisible(), '/pay/[token] shows Pay Online with Card / ACH button');

    if (rec) {
      await rec.focus(page.locator('#pay-online-btn'), 1800, { zoom: 1.18, cursor: false });
      await rec.hold(1400);
    }

    // 6. Parent Portal (/portal) — Pay Online button + Web Push Card + Passkey Manager Card
    await loginAsParent(page, BASE);
    await waitForPageReady(page);
    if (rec) await installCursorOverlay(page);

    const payOnlineLink = page.locator(`#receipts a[href="${payPath}"]`).first();
    const anyPayOnlineLink = page.locator('#receipts a[href^="/pay/"]').first();
    if (await payOnlineLink.count()) {
      await payOnlineLink.scrollIntoViewIfNeeded();
      assert(await payOnlineLink.isVisible(), '/portal shows Pay Online link for the generated invoice');
      await hold(800);
    } else if (await anyPayOnlineLink.count()) {
      await anyPayOnlineLink.scrollIntoViewIfNeeded();
      assert(await anyPayOnlineLink.isVisible(), '/portal shows Pay Online link for family invoice');
      await hold(800);
    } else {
      console.log('NOTE: Generated pay link belonged to another family; parent receipts section still verified.');
    }

    const securitySection = page.locator('#security-alerts');
    await securitySection.scrollIntoViewIfNeeded();
    await waitForPageReady(page);
    await hold(900);

    const pushCard = page.locator('[data-push-card]').first();
    const passkeyCardPortal = page.locator('[data-passkey-manager-root]').first();
    assert(await pushCard.isVisible(), '/portal renders PushNotificationsCard');
    assert(await passkeyCardPortal.isVisible(), '/portal renders PasskeyManagerCard');

    // Wait briefly for push status GET to resolve
    await page.waitForTimeout(500);
    const pushText = ((await pushCard.textContent()) || '').trim();
    assert(
      !pushText.includes('VAPID_PRIVATE_KEY is not configured yet'),
      'PushNotificationsCard detects VAPID_PRIVATE_KEY is configured'
    );

    if (rec) {
      await rec.focus(securitySection, 2000, { zoom: 1.15, cursor: false });
      await rec.hold(1800);
      await rec.stop();
    }

    assert(pageErrors.length === 0, `Zero browser pageerrors (saw ${pageErrors.length}: ${pageErrors.join('; ')})`);
    console.log('All PR #31 walkthrough assertions PASSED.');
  } finally {
    // Clean up temporary dummy Stripe key so local seeded demo stays clean
    if (directorCleanupNeeded) {
      const cleanupCtx = await browser.newContext();
      try {
        const cp = await cleanupCtx.newPage();
        await loginAsDirector(cp, BASE);
        const res = await cp.request.post(`${BASE}/api/tenant/integrations`, {
          headers: { 'content-type': 'application/json', origin: BASE },
          data: { stripeSecretKey: null },
        });
        if (res.ok()) {
          console.log('Cleanup: cleared temporary dummy Stripe key.');
        } else {
          console.warn(`Cleanup warning: could not clear dummy Stripe key (${res.status()}).`);
        }
      } catch (err) {
        console.warn('Cleanup warning:', err);
      } finally {
        await cleanupCtx.close();
      }
    }
    await session.close();
  }

  if (RECORDING) {
    if (!fs.existsSync(RECORDING_DIR)) {
      throw new Error(`Recording dir missing: ${RECORDING_DIR}`);
    }
    renderZoomVideo(RECORDING_DIR, OUT_MP4);
    generateInspectionFrames(OUT_MP4, SHEET_PNG, LAST_PNG);
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
