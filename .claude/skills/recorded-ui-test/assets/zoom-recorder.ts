/**
 * Records a Playwright run for Cursorful-style auto-zoom.
 *
 * Writes `<dir>/frames/*.jpg` (a CDP screencast at full device-pixel size) and
 * `<dir>/timeline.json` (frame timestamps plus every click / typing burst with
 * its target box). `render-zoom.mjs` turns that directory into the MP4.
 *
 * Why not Playwright's own `video` option: it encodes VP8 at ~1 Mbit/s, which
 * smears text at 1080p and leaves nothing to zoom into. With `ZOOM_USE` the
 * source is 3840x2160, so a 2x zoom is still one source pixel per output pixel. It also keeps holds: the screencast only emits
 * on repaint, and each frame's duration runs until the next one arrives.
 *
 * Copy this file and cursor-overlay.ts next to your spec.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { Locator, Page } from '@playwright/test';
import { GLIDE_MS, glideTo, installCursorOverlay } from './cursor-overlay';

/**
 * `test.use(ZOOM_USE)` in any spec that records. A 1536x864 CSS viewport shown at
 * 1920x1080 is the 125% browser zoom the talk wants, and 2.5x device pixels give
 * a 3840x2160 source. Headless Chrome's screencast ignores `deviceScaleFactor`
 * and sends CSS-pixel frames; only the launch flag plus new headless (channel
 * 'chromium', not the headless shell) makes it send device pixels.
 */
export const ZOOM_USE = {
  channel: 'chromium',
  viewport: { width: 1536, height: 864 },
  deviceScaleFactor: 2.5,
  launchOptions: { args: ['--force-device-scale-factor=2.5'] },
};

type Settle = () => Promise<unknown>;
export interface ZoomEvent {
  kind: 'click' | 'type' | 'focus';
  /** Seconds, same clock as frame timestamps. When the action starts. */
  t: number;
  /** When the result has settled. The camera holds until shortly after this. */
  settle: number;
  /** Target box in CSS px. */
  box: { x: number; y: number; width: number; height: number };
  /** Explicit zoom (1 = wide). Omit to fit the box. */
  z?: number;
}
/** A stretch the renderer plays `factor` times faster (a spinner, a load). */
export interface SpeedSegment {
  t0: number;
  t1: number;
  factor: number;
}
type Box = ZoomEvent['box'];

const now = () => Date.now() / 1000;

export async function startZoomRecording(page: Page, dir: string) {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(path.join(dir, 'frames'), { recursive: true });
  await installCursorOverlay(page);

  const viewport = page.viewportSize();
  if (!viewport) throw new Error('startZoomRecording: page has no viewport');
  const dpr = await page.evaluate(() => devicePixelRatio);
  const frames: { file: string; t: number }[] = [];
  const events: ZoomEvent[] = [];
  const speed: SpeedSegment[] = [];
  const marks: { t: number; label: string }[] = [];

  const cdp = await page.context().newCDPSession(page);
  cdp.on('Page.screencastFrame', ({ data, sessionId }) => {
    // Stamp on arrival with the same clock as the events. CDP's own
    // metadata.timestamp is not guaranteed to share an epoch with Date.now().
    const file = `frames/${String(frames.length).padStart(6, '0')}.jpg`;
    fs.writeFileSync(path.join(dir, file), Buffer.from(data, 'base64'));
    frames.push({ file, t: now() });
    cdp.send('Page.screencastFrameAck', { sessionId }).catch(() => {});
  });
  await cdp.send('Page.startScreencast', {
    format: 'jpeg',
    quality: 92,
    maxWidth: Math.round(viewport.width * dpr),
    maxHeight: Math.round(viewport.height * dpr),
  });
  // Nudge one repaint so the opening frame exists even on a static page.
  await page.mouse.move(viewport.width / 2, viewport.height / 2);
  await page.waitForTimeout(300);

  const boxOf = async (target: Locator) => {
    const box = await target.boundingBox();
    if (!box) throw new Error(`zoom-recorder: target has no bounding box: ${target}`);
    return box;
  };
  /** Union of several targets, so one shot can frame e.g. a photo and the lines read from it. */
  const unionOf = async (targets: Locator | Locator[]): Promise<Box> => {
    const boxes = await Promise.all([targets].flat().map(boxOf));
    const x = Math.min(...boxes.map(b => b.x));
    const y = Math.min(...boxes.map(b => b.y));
    const r = Math.max(...boxes.map(b => b.x + b.width));
    const b = Math.max(...boxes.map(b => b.y + b.height));
    return { x, y, width: r - x, height: b - y };
  };

  return {
    /**
     * Glide, click, wait for `settle`, and log a zoom region around the target.
     * `zoom: false` clicks without moving the camera: use it when the click is
     * incidental and the shot belongs to what it reveals (follow with `focus`).
     * `at` clicks at an offset inside the target instead of its centre, e.g. a
     * row's title rather than a hover-tooltip chip in its middle.
     */
    async click(
      target: Locator,
      settle?: Settle,
      opts: { zoom?: boolean; at?: { x: number; y: number } } = {}
    ) {
      const box = await boxOf(target);
      if (opts.at) {
        await page.mouse.move(box.x + opts.at.x, box.y + opts.at.y);
        await page.waitForTimeout(GLIDE_MS + 90);
      } else await glideTo(page, target);
      const t = now();
      await target.click(opts.at ? { position: opts.at } : undefined);
      await settle?.();
      if (opts.zoom !== false) events.push({ kind: 'click', t, settle: now(), box });
    },
    /** Glide, click into the field, type at a readable pace, and log one region for the burst. */
    async type(target: Locator, text: string, settle?: Settle, opts: { zoom?: boolean } = {}) {
      const box = await boxOf(target);
      await glideTo(page, target);
      const t = now();
      await target.click();
      await page.keyboard.type(text, { delay: 110 });
      await settle?.();
      if (opts.zoom !== false) events.push({ kind: 'type', t, settle: now(), box });
    },
    /**
     * Zoom onto a result without acting on it, e.g. the number that proves the claim.
     * Several targets frame their union. `zoom` overrides the fitted level (1 = wide).
     * `cursor: false` leaves the pointer where it is (a parked pointer can open a hover card).
     */
    async focus(
      target: Locator | Locator[],
      holdMs = 1500,
      opts: { zoom?: number; cursor?: boolean } = {}
    ) {
      const box = await unionOf(target);
      if (opts.cursor !== false) {
        // Park the cursor just below-right so it points at the result without covering it.
        await page.mouse.move(box.x + box.width + 6, box.y + box.height + 4);
        await page.waitForTimeout(GLIDE_MS + 90);
      }
      const t = now();
      await page.waitForTimeout(holdMs);
      events.push({ kind: 'focus', t, settle: now(), box, z: opts.zoom });
    },
    /** Pull back to the whole screen and hold, e.g. to establish a page before zooming in. */
    async wide(holdMs = 1500) {
      const t = now();
      await page.waitForTimeout(holdMs);
      events.push({ kind: 'focus', t, settle: now(), box: { x: 0, y: 0, ...viewport }, z: 1 });
    },
    /** Run `fn` (a load, a spinner, a long answer) and play it `factor` times faster. */
    async fast<T>(fn: () => Promise<T>, factor = 4): Promise<T> {
      const t0 = now();
      try {
        return await fn();
      } finally {
        speed.push({ t0, t1: now(), factor });
      }
    },
    /** A cue (e.g. a caption start). The renderer writes marks.json in output seconds. */
    mark: (label: string) => void marks.push({ t: now(), label }),
    /** A still hold. Unlike Playwright video, it lands in the output even with no repaint. */
    hold: (ms = 1500) => page.waitForTimeout(ms),
    async stop() {
      await cdp.send('Page.stopScreencast').catch(() => {});
      const timeline = { viewport, dpr, end: now(), frames, events, speed, marks };
      fs.writeFileSync(path.join(dir, 'timeline.json'), JSON.stringify(timeline, null, 1));
      return path.join(dir, 'timeline.json');
    },
  };
}
