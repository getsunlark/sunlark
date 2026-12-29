/**
 * PR #30 Proof Walkthrough — 45h Standard Week, Per-Child Rate Overrides & Simulated Invoice
 *
 * Claim: Adjusting weekly/drop-in hours on /estimate/sunlark-demo, saving and resetting
 * per-child rate overrides on /enrollment, and loading an enrolled family into the /billing
 * Invoice Simulator all compute accurate totals using the 45-hour weekly standard and
 * per-child rate precedence (and Reset restores center defaults rather than $0.00).
 *
 * State touched: Updates Leo Brooks's custom billing override on the local seeded
 * `sunlark-demo` org and resets it back to center defaults during the run.
 */
import fs from 'node:fs';
import {
  generateInspectionFrames,
  installCursorOverlay,
  launchWalkthroughContext,
  loginAsDirector,
  renderZoomVideo,
  startZoomRecording,
  waitForPageReady,
} from './walkthrough-helper';

const BASE = process.env.WALKTHROUGH_BASE || 'http://localhost:8796';
const RECORDING = Boolean(process.env.PW_VIDEO);
const RECORDING_DIR = process.env.WALKTHROUGH_DIR || 'test-results/pr30-simulated-invoice';
const OUT_MP4 = process.env.WALKTHROUGH_OUT || '/tmp/pr30-proof.mp4';
const SHEET_PNG = process.env.WALKTHROUGH_SHEET || '/tmp/pr30-sheet.png';
const LAST_PNG = process.env.WALKTHROUGH_LAST || '/tmp/pr30-last.png';

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) {
    throw new Error(`WALKTHROUGH ASSERT FAIL: ${msg}`);
  }
  console.log(`PASS: ${msg}`);
}

async function run() {
  const session = await launchWalkthroughContext({ recording: RECORDING });
  const { page } = session;
  page.on('pageerror', (err) => console.error('PAGEERROR:', err));

  try {
    // 1. Public Tuition & Invoice Estimator (/estimate/sunlark-demo)
    await page.goto(`${BASE}/estimate/sunlark-demo`, { waitUntil: 'domcontentloaded' });
    await waitForPageReady(page);

    const pubBody = (await page.textContent('body')) || '';
    assert(pubBody.includes('45h Standard Week'), 'Public estimator displays 45h standard week');
    assert(pubBody.includes('Simulated Estimate · Not a Bill'), 'Public estimator shows non-bill badge');

    const rec = RECORDING ? await startZoomRecording(page, RECORDING_DIR) : null;
    const hold = async (ms: number) => {
      if (rec) await rec.hold(ms);
    };

    await hold(900);

    // Click "2 Kids Mixed (Weekly + Drop-In)" preset
    const mixedBtn = page.locator('[data-preset="mixed_two"]');
    if (rec) {
      await rec.click(
        mixedBtn,
        async () => {
          const text = (await page.locator('[data-invoice-lines]').textContent()) || '';
          assert(text.includes('Drop-In Hourly Care'), 'Mixed preset renders Drop-In line item');
        },
        { zoom: false }
      );
    } else {
      await mixedBtn.click();
      await page.waitForTimeout(150);
    }
    const mixedLines = (await page.locator('[data-invoice-lines]').textContent()) || '';
    assert(mixedLines.includes('Weekly Infant Tuition'), 'Mixed preset includes Weekly Infant line');
    assert(mixedLines.includes('Drop-In Hourly Care'), 'Mixed preset includes Drop-In line');
    await hold(700);

    // Push Child 1 hours to 50h (5 extra hours over 45h standard week) via quick chip
    const child1Card = page.locator('[data-children-list] > div').first();
    const chip50 = child1Card.getByRole('button', { name: '50h', exact: true });
    if (rec) {
      await rec.click(
        chip50,
        async () => {
          const text = (await page.locator('[data-invoice-lines]').textContent()) || '';
          assert(text.includes('Extra Care Hours over 45h Week'), '50h triggers extra hours over 45h week');
        },
        { zoom: false }
      );
    } else {
      await chip50.click();
      await page.waitForTimeout(150);
    }

    const linesAfter50 = (await page.locator('[data-invoice-lines]').textContent()) || '';
    assert(linesAfter50.includes('Extra Care Hours over 45h Week'), 'Extra care line references 45h week');
    assert(linesAfter50.includes('5 hrs @ $16.00/hr'), '5 extra hours billed at $16.00/hr');
    // Infant $395 + 5*16=$80 + School-age Drop-In 15*11=$165 => $640.00
    const weeklyTotalText = ((await page.locator('[data-total-weekly]').textContent()) || '').trim();
    assert(weeklyTotalText === '$640.00', `Expected mixed 50h+15h total $640.00, got ${weeklyTotalText}`);

    if (rec) {
      const previewCard = page.locator('[data-total-weekly]').locator('xpath=ancestor::div[contains(@class,"sl-card")][1]');
      await rec.focus(previewCard, 1800, { zoom: 1.18, cursor: false });
      await rec.hold(1600);
    }

    // 2. Director Sign-In -> /enrollment Per-Child Custom Rate Overrides & Reset
    await loginAsDirector(page, BASE);
    await page.goto(`${BASE}/enrollment`, { waitUntil: 'domcontentloaded' });
    await waitForPageReady(page);
    if (rec) await installCursorOverlay(page);
    await hold(600);

    const leoCard = page.locator('.sl-card', { hasText: 'Leo Brooks' }).first();
    const overrideDetails = leoCard.locator('details', { hasText: 'Billing Plan & Custom Rate Overrides' });
    const overrideSummary = overrideDetails.locator('summary');
    if (rec) {
      await rec.click(overrideSummary, async () => {
        await overrideDetails.locator('input[name="customWeeklyDollars"]').waitFor({ state: 'visible' });
      }, { zoom: false });
    } else {
      await overrideSummary.click();
      await overrideDetails.locator('input[name="customWeeklyDollars"]').waitFor({ state: 'visible' });
    }

    const inclInput = overrideDetails.locator('input[name="weeklyIncludedHours"]');
    const wkInput = overrideDetails.locator('input[name="customWeeklyDollars"]');
    const hrInput = overrideDetails.locator('input[name="customHourlyDollars"]');
    const saveBtn = overrideDetails.getByRole('button', { name: 'Save Rates' });

    if (rec) {
      await rec.type(inclInput, '42', undefined, { zoom: false });
      await rec.type(wkInput, '295', undefined, { zoom: false });
      await rec.type(hrInput, '12.25', undefined, { zoom: false });
    } else {
      await inclInput.fill('42');
      await wkInput.fill('295');
      await hrInput.fill('12.25');
    }

    const saveReq = page.waitForResponse(
      (r) => r.url().includes('/api/enrollment') && r.request().method() === 'PATCH'
    );
    const saveNav = page.waitForEvent('load');
    if (rec) {
      await rec.click(saveBtn, undefined, { zoom: false });
    } else {
      await saveBtn.click();
    }
    const saveRes = await saveReq;
    assert(saveRes.status() === 200, `PATCH update_billing_config returned ${saveRes.status()}`);
    await saveNav;
    await waitForPageReady(page);
    if (rec) await installCursorOverlay(page);

    const leoCardAfterSave = page.locator('.sl-card', { hasText: 'Leo Brooks' }).first();
    const savedText = (await leoCardAfterSave.textContent()) || '';
    assert(
      savedText.includes('$295.00/wk (42h incl.) · $12.25/hr extra'),
      `Expected saved rate summary on Leo Brooks, got snippet: ${savedText.slice(0, 320)}`
    );

    if (rec) {
      await rec.focus(leoCardAfterSave, 1800, { zoom: 1.18, cursor: false });
      await rec.hold(1600);
    }

    // Now test Reset to Center Defaults (proves Critical #1 fix: restores center rate, NOT $0.00!)
    const resetDetails = leoCardAfterSave.locator('details', { hasText: 'Billing Plan & Custom Rate Overrides' });
    await resetDetails.locator('summary').click();
    const resetBtn = resetDetails.locator('[data-reset-rates]');
    const resetReq = page.waitForResponse(
      (r) => r.url().includes('/api/enrollment') && r.request().method() === 'PATCH'
    );
    const resetNav = page.waitForEvent('load');
    if (rec) {
      await rec.click(resetBtn, undefined, { zoom: false });
    } else {
      await resetBtn.click();
    }
    const resetRes = await resetReq;
    assert(resetRes.status() === 200, `PATCH reset rates returned ${resetRes.status()}`);
    await resetNav;
    await waitForPageReady(page);
    if (rec) await installCursorOverlay(page);

    const leoCardAfterReset = page.locator('.sl-card', { hasText: 'Leo Brooks' }).first();
    const resetText = (await leoCardAfterReset.textContent()) || '';
    assert(!resetText.includes('$0.00/wk'), 'Reset does NOT save $0.00/wk free tuition');
    assert(
      resetText.includes('$395.00/wk (45h incl.) · $16.00/hr extra'),
      `Reset restores center Infant rate $395.00/wk (45h incl.), got: ${resetText.slice(0, 320)}`
    );
    await hold(700);

    // 3. Director Billing (/billing) — Load Enrolled Family in Invoice Simulator
    await page.goto(`${BASE}/billing`, { waitUntil: 'domcontentloaded' });
    await waitForPageReady(page);
    if (rec) await installCursorOverlay(page);

    const simSection = page.locator('#invoice-simulator');
    await simSection.scrollIntoViewIfNeeded();
    await page.waitForTimeout(300);
    await hold(600);

    const picker = simSection.locator('[data-family-picker]');
    const mayaOpt = picker.locator('option', { hasText: 'Maya Brooks' }).first();
    const mayaValue = await mayaOpt.getAttribute('value');
    assert(Boolean(mayaValue), 'Found Maya Brooks in director family picker');
    await picker.selectOption(mayaValue!);
    await page.waitForTimeout(250);

    const billingSimLines = (await simSection.locator('[data-invoice-lines]').textContent()) || '';
    assert(billingSimLines.includes('Leo Brooks'), 'Director simulator preloaded Leo Brooks from Maya Brooks family');
    const billingSimTotal = ((await simSection.locator('[data-total-weekly]').textContent()) || '').trim();
    assert(billingSimTotal === '$395.00', `Expected preloaded Leo Brooks total $395.00, got ${billingSimTotal}`);

    if (rec) {
      const billingPreview = simSection
        .locator('[data-total-weekly]')
        .locator('xpath=ancestor::div[contains(@class,"sl-card")][1]');
      await rec.focus(billingPreview, 2000, { zoom: 1.18, cursor: false });
      await rec.hold(1800);
      await rec.stop();
    }

    console.log('All PR #30 walkthrough assertions PASSED.');
  } finally {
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
