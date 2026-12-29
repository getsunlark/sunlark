import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright';
import { glideTo, installCursorOverlay } from '../../.claude/skills/recorded-ui-test/assets/cursor-overlay';
import { startZoomRecording, ZOOM_USE } from '../../.claude/skills/recorded-ui-test/assets/zoom-recorder';

export { glideTo, installCursorOverlay, startZoomRecording, ZOOM_USE };

export const DEMO_DIRECTOR_EMAIL = 'hannah@sunlarkdemo.example';
export const DEMO_DIRECTOR_PASSWORD = 'SunlarkDemo2026!';
export const DEMO_PARENT_EMAIL = 'maya.brooks@example.com';
export const DEMO_PARENT_PASSWORD = 'ParentDemo2026!';

export interface WalkthroughSession {
  browser: Browser;
  context: BrowserContext;
  page: Page;
  recording: boolean;
  close: () => Promise<void>;
}

/**
 * Launch headless Chromium sized for either Cursorful-style 4K->1080p recording
 * (when PW_VIDEO=1) or a fast 1280x720 regression pass.
 */
export async function launchWalkthroughContext(opts: { recording?: boolean } = {}): Promise<WalkthroughSession> {
  const recording = opts.recording ?? Boolean(process.env.PW_VIDEO);
  const launchArgs = recording ? ['--force-device-scale-factor=2.5'] : [];

  let browser: Browser;
  try {
    browser = await chromium.launch({
      headless: true,
      channel: recording ? 'chromium' : undefined,
      args: launchArgs,
    });
  } catch {
    browser = await chromium.launch({
      headless: true,
      args: launchArgs,
    });
  }

  const context = await browser.newContext({
    viewport: recording ? ZOOM_USE.viewport : { width: 1280, height: 720 },
    deviceScaleFactor: recording ? ZOOM_USE.deviceScaleFactor : 1,
    reducedMotion: 'reduce',
  });

  await hideSunlarkChrome(context);
  const page = await context.newPage();

  return {
    browser,
    context,
    page,
    recording,
    close: async () => {
      await context.close();
      await browser.close();
    },
  };
}

/**
 * Hide floating support widget & Astro dev toolbar before first paint.
 * Polls safely at document-start when document.head may still be null.
 */
export async function hideSunlarkChrome(context: BrowserContext): Promise<void> {
  await context.addInitScript(() => {
    const STYLE_ID = '__sl_walkthrough_hide_chrome';
    const CSS = `
      #sl-support-root,
      astro-dev-toolbar {
        display: none !important;
      }
    `;
    const inject = () => {
      if (document.getElementById(STYLE_ID)) return;
      const root = document.head || document.documentElement;
      if (!root) {
        setTimeout(inject, 10);
        return;
      }
      const style = document.createElement('style');
      style.id = STYLE_ID;
      style.textContent = CSS;
      root.appendChild(style);
    };
    inject();
    document.addEventListener('DOMContentLoaded', inject);
    document.addEventListener('astro:after-swap', inject);
  });
}

/** Wait for navigation completion and loaded web fonts so frame 0 renders crisply. */
export async function waitForPageReady(page: Page): Promise<void> {
  await page.waitForLoadState('networkidle').catch(() => {});
  await page.evaluate(() => document.fonts?.ready).catch(() => {});
}

/** Sign in as the seeded Sunlark demo Director (`hannah@sunlarkdemo.example`). */
export async function loginAsDirector(page: Page, baseUrl: string): Promise<void> {
  await page.goto(`${baseUrl}/login`, { waitUntil: 'domcontentloaded' });
  await waitForPageReady(page);
  await page.click('#tab-staff');
  await page.fill('#login-form input[name="email"]', DEMO_DIRECTOR_EMAIL);
  await page.fill('#login-form input[name="password"]', DEMO_DIRECTOR_PASSWORD);
  await Promise.all([
    page.waitForURL('**/dashboard', { timeout: 15_000 }),
    page.click('#login-form button[type="submit"]'),
  ]);
  await waitForPageReady(page);
}

/** Sign in as the seeded Sunlark demo Parent (`maya.brooks@example.com`). */
export async function loginAsParent(page: Page, baseUrl: string): Promise<void> {
  await page.goto(`${baseUrl}/login`, { waitUntil: 'domcontentloaded' });
  await waitForPageReady(page);
  await page.click('#tab-staff');
  await page.fill('#login-form input[name="email"]', DEMO_PARENT_EMAIL);
  await page.fill('#login-form input[name="password"]', DEMO_PARENT_PASSWORD);
  await Promise.all([
    page.waitForURL('**/portal', { timeout: 15_000 }),
    page.click('#login-form button[type="submit"]'),
  ]);
  await waitForPageReady(page);
}

/** Probe an MP4's duration (seconds) and resolution via ffprobe. */
export function probeVideo(mp4Path: string): { durationSec: number; width: number; height: number } {
  const raw = execFileSync(
    'ffprobe',
    [
      '-v',
      'error',
      '-select_streams',
      'v:0',
      '-show_entries',
      'stream=width,height:format=duration',
      '-of',
      'json',
      mp4Path,
    ],
    { encoding: 'utf8' }
  );
  const parsed = JSON.parse(raw) as {
    streams?: Array<{ width?: number; height?: number }>;
    format?: { duration?: string };
  };
  return {
    durationSec: Number(parsed.format?.duration ?? 0),
    width: Number(parsed.streams?.[0]?.width ?? 0),
    height: Number(parsed.streams?.[0]?.height ?? 0),
  };
}

/** Render captured 4K frames + timeline.json into a 1920x1080 30fps H.264 MP4. */
export function renderZoomVideo(
  recordingDir: string,
  outMp4Path: string
): { durationSec: number; width: number; height: number } {
  const renderer = path.resolve(
    import.meta.dir,
    '../../.claude/skills/recorded-ui-test/assets/render-zoom.mjs'
  );
  fs.mkdirSync(path.dirname(outMp4Path), { recursive: true });
  execFileSync('node', [renderer, recordingDir, outMp4Path], { stdio: 'inherit' });
  const info = probeVideo(outMp4Path);
  console.log(
    `Rendered ${outMp4Path} (${info.width}x${info.height}, ${info.durationSec.toFixed(1)}s)`
  );
  return info;
}

/** Generate a 5x5 contact sheet spanning the full video plus the true final frame. */
export function generateInspectionFrames(
  mp4Path: string,
  sheetPngPath: string,
  lastFramePngPath: string
): void {
  const { durationSec } = probeVideo(mp4Path);
  const fps = durationSec > 0 ? Math.max(0.2, 25 / durationSec) : 1;

  fs.mkdirSync(path.dirname(sheetPngPath), { recursive: true });
  execFileSync(
    'ffmpeg',
    [
      '-y',
      '-i',
      mp4Path,
      '-vf',
      `fps=${fps.toFixed(3)},scale=384:-1,tile=5x5`,
      '-frames:v',
      '1',
      sheetPngPath,
    ],
    { stdio: 'pipe' }
  );

  fs.mkdirSync(path.dirname(lastFramePngPath), { recursive: true });
  execFileSync(
    'ffmpeg',
    ['-y', '-sseof', '-0.1', '-i', mp4Path, '-frames:v', '1', '-q:v', '2', lastFramePngPath],
    { stdio: 'pipe' }
  );

  console.log(`Inspection frames written: ${sheetPngPath}, ${lastFramePngPath}`);
}
