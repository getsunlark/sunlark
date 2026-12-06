import { chromium } from 'playwright';

const BASE = process.env.ERP_TEST_URL || 'http://localhost:8794';

function assert(cond, msg) {
  if (!cond) {
    console.error('UI TEST FAIL:', msg);
    process.exit(1);
  }
  console.log('UI TEST PASS:', msg);
}

async function run() {
  let browser;
  try {
    browser = await chromium.launch({ headless: true });
  } catch {
    browser = await chromium.launch({ headless: true, channel: 'chrome' });
  }

  try {
    // 1. Public /docs Plain-English Setup Guide
    const docCtx = await browser.newContext();
    const docPage = await docCtx.newPage();
    await docPage.goto(`${BASE}/docs`, { waitUntil: 'networkidle' });
    const docHeading = await docPage.locator('h1').textContent();
    assert(docHeading?.includes('How to Set Up'), '/docs renders plain-English setup guide');
    await docCtx.close();

    // 2. Parent Phone + 6-Digit Code Login -> /portal (Contact Confirm, Absence, Responsible Parties)
    const parentCtx = await browser.newContext();
    const parentPage = await parentCtx.newPage();
    parentPage.on('pageerror', (err) => console.error('PAGEERROR:', err));
    await parentPage.goto(`${BASE}/login`, { waitUntil: 'networkidle' });
    await parentPage.fill('#parent-phone', '614-555-0122');
    await parentPage.click('#otp-request-form button[type="submit"]');
    await parentPage.waitForSelector('#login-info:not(.hidden)');
    const infoText = (await parentPage.locator('#login-info').textContent()) || '';
    const match = infoText.match(/(\d{6})/);
    assert(Boolean(match), `Parent OTP screen generated 6-digit code in local dev (${infoText})`);

    await parentPage.fill('#parent-code', match[1]);
    await Promise.all([
      parentPage.waitForURL('**/portal'),
      parentPage.click('#otp-verify-form button[type="submit"]'),
    ]);
    assert(parentPage.url().includes('/portal'), 'Parent logged in via Phone + 6-Digit Code ONLY (no password!)');

    const portalBody = await parentPage.textContent('body');
    assert(portalBody?.includes('Leo Brooks'), 'Parent Portal shows scholar Leo Brooks');
    assert(portalBody?.includes('Attendance Standing'), 'Parent Portal shows Attendance Policy Alerts');

    // Submit Contact Confirmation in UI
    await parentPage.fill('#contact-form input[name="cellPhone"]', '614-555-0122');
    await parentPage.check('#contact-form input[name="confirmed"]');
    await Promise.all([
      parentPage.waitForNavigation({ waitUntil: 'networkidle' }),
      parentPage.click('#contact-form button[type="submit"]'),
    ]);
    assert((await parentPage.textContent('body'))?.includes('Confirmed'), 'Contact info & cell phone confirmed in UI');

    // Submit Absence Notification in UI
    await parentPage.fill('#absence-form input[name="reason"]', 'Family dentist appointment');
    await Promise.all([
      parentPage.waitForNavigation({ waitUntil: 'networkidle' }),
      parentPage.click('#absence-form button[type="submit"]'),
    ]);
    assert((await parentPage.textContent('body'))?.includes('Reported Absent'), 'Parent absence notification visible in UI');

    // Add Responsible Party in UI
    await parentPage.fill('#pickup-form input[name="fullName"]', 'Aunt Denise UI Test');
    await parentPage.fill('#pickup-form input[name="relationship"]', 'Aunt');
    await parentPage.fill('#pickup-form input[name="phone"]', '614-555-8899');
    await Promise.all([
      parentPage.waitForNavigation({ waitUntil: 'networkidle' }),
      parentPage.click('#pickup-form button[type="submit"]'),
    ]);
    assert((await parentPage.textContent('body'))?.includes('Aunt Denise UI Test'), 'Responsible party added in UI');
    await parentCtx.close();

    // 3. Admin Login -> Verify Dashboard shows Reported Absence Today + All Admin Tabs Render
    const adminCtx = await browser.newContext();
    const adminPage = await adminCtx.newPage();
    await adminPage.goto(`${BASE}/login`, { waitUntil: 'networkidle' });
    await adminPage.click('#tab-staff');
    await adminPage.fill('#login-form input[name="email"]', 'hannah@sunlarkdemo.example');
    await adminPage.fill('#login-form input[name="password"]', 'SunlarkDemo2026!');
    await Promise.all([
      adminPage.waitForURL('**/dashboard'),
      adminPage.click('#login-form button[type="submit"]'),
    ]);
    const dashText = await adminPage.textContent('body');
    assert(dashText?.includes('Reported Absence Today'), 'Admin Dashboard displays parent-reported absence alert');
    assert(dashText?.includes('Family dentist appointment'), 'Admin Dashboard shows exact absence reason');

    for (const path of ['/enrollment', '/attendance', '/billing', '/staff', '/books', '/settings']) {
      const r = await adminPage.goto(`${BASE}${path}`, { waitUntil: 'networkidle' });
      assert(r?.status() === 200, `Admin route ${path} renders 200 OK`);
    }

    // Generate Kiosk Pairing Code from /settings UI
    await adminPage.fill('#create-kiosk-form input[name="deviceName"]', 'Playwright UI Tablet');
    await adminPage.click('#create-kiosk-form button[type="submit"]');
    await adminPage.waitForSelector('#pair-code-box:not(.hidden)');
    const pairCode = ((await adminPage.locator('#pair-code-val').textContent()) || '').trim();
    assert(/^[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(pairCode), `Settings UI generated pairing code ${pairCode}`);
    await adminCtx.close();

    // 4. Isolated Kiosk PWA Browser Context -> Pair -> PIN Pad -> Blocked from /
    const kioskCtx = await browser.newContext();
    const kioskPage = await kioskCtx.newPage();
    await kioskPage.goto(`${BASE}/kiosk/`, { waitUntil: 'networkidle' });
    await kioskPage.fill('#pair-form input[name="pairingCode"]', pairCode);
    await Promise.all([
      kioskPage.waitForNavigation({ waitUntil: 'networkidle' }),
      kioskPage.click('#pair-form button[type="submit"]'),
    ]);
    assert((await kioskPage.textContent('body'))?.includes('Enter Your PIN'), 'Kiosk tablet paired and shows PIN pad');

    // Tap Family PIN 2468 on keypad buttons
    for (const digit of ['2', '4', '6', '8']) {
      await kioskPage.click(`.pin-key[data-key="${digit}"]`);
    }
    await kioskPage.waitForSelector('#action-panel:not(.hidden)');
    const kioskActorText = await kioskPage.textContent('#action-panel');
    assert(kioskActorText?.includes('Leo Brooks'), 'Kiosk PIN pad displays scholar Leo Brooks');
    assert(kioskActorText?.includes('Aunt Denise UI Test'), 'Kiosk pickup selector includes newly added Responsible Party');

    // Security: navigating Kiosk tablet to / MUST redirect to /login
    await kioskPage.goto(`${BASE}/`, { waitUntil: 'networkidle' });
    assert(kioskPage.url().includes('/login'), 'SECURITY UI: Kiosk tablet redirected to /login when attempting to open /');
    await kioskCtx.close();

    console.log('\n🎉 ALL PLAYWRIGHT BROWSER UI E2E TESTS PASSED!');
  } finally {
    await browser.close();
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
