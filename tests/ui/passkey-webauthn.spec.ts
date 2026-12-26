import { chromium, type Browser, type BrowserContext, type CDPSession, type Page } from 'playwright';

const BASE = process.env.ERP_TEST_URL || 'http://localhost:8794';
const DIRECTOR_EMAIL = 'hannah@sunlarkdemo.example';
const DIRECTOR_PASSWORD = 'SunlarkDemo2026!';
const DEVICE_NAME = 'CI Virtual Authenticator';

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) {
    console.error(`FAIL: ${msg}`);
    throw new Error(msg);
  }
  console.log(`PASS: ${msg}`);
}

function parseActiveCount(text: string | null): number {
  const match = (text || '').match(/(\d+)/);
  return match ? Number(match[1]) : 0;
}

async function signOut(page: Page): Promise<void> {
  const signOutBtn = page.locator('#btn-signout');
  if (await signOutBtn.isVisible().catch(() => false)) {
    await Promise.all([
      page.waitForURL('**/login**', { timeout: 15_000 }),
      signOutBtn.click(),
    ]);
  } else {
    await page.evaluate(async () => {
      await fetch('/api/auth/sign-out', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
    });
    await page.goto(`${BASE}/login`, { waitUntil: 'networkidle' });
  }
  await page.waitForLoadState('networkidle');
}

async function run(): Promise<void> {
  let browser: Browser | undefined;
  let context: BrowserContext | undefined;
  let cdp: CDPSession | undefined;
  let authenticatorId: string | undefined;

  try {
    try {
      browser = await chromium.launch({ headless: true });
    } catch {
      browser = await chromium.launch({ headless: true, channel: 'chrome' });
    }

    context = await browser.newContext({
      viewport: { width: 1280, height: 720 },
    });

    const page = await context.newPage();
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => {
      const msg = err instanceof Error ? err.message : String(err);
      pageErrors.push(msg);
      console.error('PAGEERROR:', err);
    });

    // Attach CDP virtual CTAP2 internal authenticator with resident key & UV
    cdp = await context.newCDPSession(page);
    await cdp.send('WebAuthn.enable');
    const virtualAuth = await cdp.send('WebAuthn.addVirtualAuthenticator', {
      options: {
        protocol: 'ctap2',
        transport: 'internal',
        hasResidentKey: true,
        hasUserVerification: true,
        isUserVerified: true,
        automaticPresenceSimulation: true,
      },
    });
    authenticatorId = virtualAuth.authenticatorId;
    assert(Boolean(authenticatorId), `CDP virtual authenticator added (${authenticatorId})`);

    // 1. Sign in as Director at /login
    await page.goto(`${BASE}/login`, { waitUntil: 'networkidle' });
    await page.click('#tab-staff');
    await page.fill('#login-form input[name="email"]', DIRECTOR_EMAIL);
    await page.fill('#login-form input[name="password"]', DIRECTOR_PASSWORD);
    await Promise.all([
      page.waitForURL('**/dashboard', { timeout: 15_000 }),
      page.click('#login-form button[type="submit"]'),
    ]);
    await page.waitForLoadState('networkidle');
    assert(page.url().includes('/dashboard'), 'Director signed in with email/password to /dashboard');

    // 2. Navigate to /settings and register "CI Virtual Authenticator"
    await page.goto(`${BASE}/settings`, { waitUntil: 'networkidle' });
    const managerRoot = page.locator('[data-passkey-manager-root]');
    await managerRoot.waitFor({ state: 'visible', timeout: 10_000 });
    await managerRoot.scrollIntoViewIfNeeded();
    await page.locator('[data-pk-loading]').waitFor({ state: 'hidden', timeout: 10_000 });

    const countEl = page.locator('[data-pk-count]');
    const listEl = page.locator('[data-pk-list]');
    const initialCount = parseActiveCount(await countEl.textContent());
    const initialMatchingRows = await listEl.locator('li', { hasText: DEVICE_NAME }).count();

    const deviceInput = page.locator('[data-pk-device-input]');
    const addBtn = page.locator('[data-pk-add-btn]');
    assert(await addBtn.isEnabled(), 'Passkey creation supported and Add Passkey button is enabled');

    await deviceInput.fill(DEVICE_NAME);
    const [regVerifyRes] = await Promise.all([
      page.waitForResponse(
        (res) => res.url().includes('/api/auth/passkey/register-verify') && res.request().method() === 'POST',
        { timeout: 15_000 },
      ),
      page.locator('[data-pk-add-form] button[type="submit"]').click(),
    ]);
    assert(regVerifyRes.status() === 201, `Passkey registration verified with HTTP 201 (got ${regVerifyRes.status()})`);

    const enrolledRow = listEl.locator('li', { hasText: DEVICE_NAME }).first();
    await enrolledRow.waitFor({ state: 'visible', timeout: 10_000 });
    assert(await enrolledRow.isVisible(), `"${DEVICE_NAME}" appears in [data-pk-list]`);

    const expectedCountAfterAdd = initialCount + 1;
    await page.waitForFunction(
      (expected) => {
        const el = document.querySelector('[data-pk-count]');
        const m = (el?.textContent || '').match(/(\d+)/);
        return m ? Number(m[1]) === expected : false;
      },
      expectedCountAfterAdd,
      { timeout: 10_000 },
    );
    const afterAddCountText = ((await countEl.textContent()) || '').trim();
    assert(
      parseActiveCount(afterAddCountText) === expectedCountAfterAdd,
      `Passkey count updated to "${afterAddCountText}" (was ${initialCount})`,
    );
    assert(await page.locator('[data-pk-error]').isHidden(), 'No error shown after enrolling passkey');

    // 3. Sign out on the same page and verify /dashboard redirects to /login
    await signOut(page);
    await page.goto(`${BASE}/dashboard`, { waitUntil: 'networkidle' });
    assert(page.url().includes('/login'), 'Signed-out /dashboard request redirects to /login');

    // 4. Sign in with the registered passkey via real navigator.credentials.get()
    const passkeyLoginBtn = page.locator('[data-passkey-login-btn]');
    await passkeyLoginBtn.waitFor({ state: 'visible', timeout: 10_000 });
    assert(await passkeyLoginBtn.isEnabled(), 'Passkey sign-in button is enabled on /login');

    const [loginVerifyRes] = await Promise.all([
      page.waitForResponse(
        (res) => res.url().includes('/api/auth/passkey/login-verify') && res.request().method() === 'POST',
        { timeout: 15_000 },
      ),
      passkeyLoginBtn.click(),
    ]);
    assert(loginVerifyRes.status() === 200, `Passkey sign-in verified with HTTP 200 (got ${loginVerifyRes.status()})`);

    try {
      await page.waitForURL('**/dashboard', { timeout: 15_000 });
    } catch (navErr) {
      const errText = ((await page.locator('[data-passkey-login-error]').textContent()) || '').trim();
      if (errText) {
        console.error(`Passkey login error banner: ${errText}`);
      }
      throw navErr;
    }
    await page.waitForLoadState('networkidle');
    assert(page.url().includes('/dashboard'), 'Passkey sign-in navigated to /dashboard with Better Auth session cookie');

    // 5. Return to /settings and verify "Last used" timestamp (not "Never" / "Not used yet")
    await page.goto(`${BASE}/settings`, { waitUntil: 'networkidle' });
    await managerRoot.waitFor({ state: 'visible', timeout: 10_000 });
    await managerRoot.scrollIntoViewIfNeeded();
    await page.locator('[data-pk-loading]').waitFor({ state: 'hidden', timeout: 10_000 });

    const usedRow = listEl.locator('li', { hasText: DEVICE_NAME }).first();
    await usedRow.waitFor({ state: 'visible', timeout: 10_000 });
    const usedRowText = ((await usedRow.textContent()) || '').trim();
    assert(
      usedRowText.includes('Last used') && !usedRowText.includes('Never') && !usedRowText.includes('Not used yet'),
      `"${DEVICE_NAME}" displays a Last used timestamp (${usedRowText.replace(/\s+/g, ' ')})`,
    );

    // 6. Revoke using two-tap confirmation UI ("Remove" -> "Confirm remove?")
    const removeBtn = usedRow.locator('button');
    const firstLabel = ((await removeBtn.textContent()) || '').trim();
    assert(firstLabel === 'Remove', `Initial revoke button label is "Remove" (got "${firstLabel}")`);

    // Tap 1: enter confirmation state without deleting
    await removeBtn.click();
    const confirmLabel = ((await removeBtn.textContent()) || '').trim();
    assert(confirmLabel === 'Confirm remove?', `First tap switches button to "Confirm remove?" (got "${confirmLabel}")`);
    assert(
      (await listEl.locator('li', { hasText: DEVICE_NAME }).count()) === initialMatchingRows + 1,
      'Passkey is not deleted after first tap alone',
    );

    // Tap 2: confirm deletion
    const [deleteRes] = await Promise.all([
      page.waitForResponse(
        (res) => res.url().includes('/api/auth/passkey/list') && res.request().method() === 'DELETE',
        { timeout: 15_000 },
      ),
      removeBtn.click(),
    ]);
    assert(deleteRes.status() === 200, `Passkey revoke DELETE succeeded with HTTP 200 (got ${deleteRes.status()})`);

    await page.waitForFunction(
      ({ expectedTotal, expectedMatching, deviceName }) => {
        const countNode = document.querySelector('[data-pk-count]');
        const m = (countNode?.textContent || '').match(/(\d+)/);
        const total = m ? Number(m[1]) : -1;
        const items = Array.from(document.querySelectorAll('[data-pk-list] li'));
        const matching = items.filter((li) => (li.textContent || '').includes(deviceName)).length;
        return total === expectedTotal && matching === expectedMatching;
      },
      { expectedTotal: initialCount, expectedMatching: initialMatchingRows, deviceName: DEVICE_NAME },
      { timeout: 10_000 },
    );
    assert(
      (await listEl.locator('li', { hasText: DEVICE_NAME }).count()) === initialMatchingRows,
      `"${DEVICE_NAME}" disappeared from [data-pk-list] after two-tap revoke`,
    );
    if (initialCount === 0) {
      assert(await page.locator('[data-pk-empty]').isVisible(), 'Empty state is shown after revoking the last passkey');
    }

    // 7. Sign out again and verify revoked credential is rejected on /login
    await signOut(page);
    const loginErrEl = page.locator('[data-passkey-login-error]');
    await passkeyLoginBtn.waitFor({ state: 'visible', timeout: 10_000 });

    const [revokedVerifyRes] = await Promise.all([
      page.waitForResponse(
        (res) => res.url().includes('/api/auth/passkey/login-verify') && res.request().method() === 'POST',
        { timeout: 15_000 },
      ),
      passkeyLoginBtn.click(),
    ]);
    assert(
      revokedVerifyRes.status() === 401,
      `Revoked passkey rejected by /login-verify with HTTP 401 (got ${revokedVerifyRes.status()})`,
    );

    await loginErrEl.waitFor({ state: 'visible', timeout: 10_000 });
    const loginErrText = ((await loginErrEl.textContent()) || '').trim();
    assert(loginErrText.length > 0, `Passkey error shown in [data-passkey-login-error]: "${loginErrText}"`);
    assert(
      page.url().includes('/login') && !page.url().includes('/dashboard'),
      `URL remained on /login after revoked passkey attempt (${page.url()})`,
    );

    assert(pageErrors.length === 0, `Zero pageerrors occurred (count=${pageErrors.length})`);
    console.log('\nPASS: ALL WEBAUTHN PASSKEY E2E CHECKS PASSED!');
  } finally {
    if (cdp && authenticatorId) {
      await cdp.send('WebAuthn.removeVirtualAuthenticator', { authenticatorId }).catch(() => {});
    }
    await context?.close().catch(() => {});
    await browser?.close().catch(() => {});
  }
}

run().catch((err) => {
  console.error('FAIL:', err instanceof Error ? err.message : err);
  process.exit(1);
});
