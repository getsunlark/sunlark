/**
 * Subtitles for recorded Playwright runs.
 *
 * The screencast shows what changed but not why it matters, so a viewer who
 * did not write the spec watches clicks without knowing what to look at. This
 * is the narration twin of cursor-overlay.ts and key-overlay.ts: caption()
 * writes one line (and an optional chapter label) into a pointer-events:none
 * band across the top of the frame, and logs a CUE timestamp so
 * post-production can trim or speed segments from data instead of
 * hand-tuned times (see POST-PRODUCTION.md).
 *
 * The band sits over the top of the page on purpose: an app header rarely
 * changes during a walkthrough, while the bottom of the frame is where sticky
 * footers, toasts and pinned panels show the result the viewer should read.
 *
 * Recording-only: every export is a no-op unless PW_VIDEO is set, so the plain
 * regression run takes exactly the same path. Cosmetic: it never touches the
 * page's own handlers.
 *
 * Copy this file next to your spec and import from it.
 */
import type { Page } from '@playwright/test';

const RECORDING = !!process.env.PW_VIDEO;
const ACCENT = '#fd5c01';
let t0 = Date.now();

/** Zero the CUE clock. Call first thing in the test, before `goto`, so CUE times line up with the video. */
export function startCues(): void {
  t0 = Date.now();
}

/** Log `CUE <seconds>s <label>` for post-production to cut on. */
export function cue(label: string): void {
  if (RECORDING) console.log(`CUE ${((Date.now() - t0) / 1000).toFixed(2)}s ${label}`);
}

/**
 * Show `text` in the subtitle band. `chapter` sets the orange label beside it
 * and persists until changed; pass '' to clear it. The band is rebuilt on
 * demand, so after a full navigation the next caption() call brings it back,
 * but the current line does not survive the navigation: caption again after it.
 */
export async function caption(page: Page, text: string, chapter?: string): Promise<void> {
  if (!RECORDING) return;
  cue(`caption ${text.slice(0, 48)}`);
  await page.evaluate(
    ({ text, chapter, accent }) => {
      const ID = '__pw_caption_layer';
      let layer = document.getElementById(ID);
      if (!layer) {
        layer = document.createElement('div');
        layer.id = ID;
        layer.setAttribute('aria-hidden', 'true');
        layer.style.cssText = [
          'position:fixed;left:0;right:0;top:0;z-index:2147483646;pointer-events:none',
          'display:flex;align-items:center;justify-content:center;gap:14px;min-height:64px;box-sizing:border-box',
          'padding:10px 16px;background:rgba(17,17,17,.92)',
        ].join(';');
        layer.innerHTML =
          `<div data-chapter style="font:600 13px/1 system-ui,sans-serif;letter-spacing:.06em;text-transform:uppercase;color:#fff;background:${accent};border-radius:6px;padding:5px 10px;white-space:nowrap"></div>` +
          '<div data-text style="font:500 20px/1.4 system-ui,sans-serif;color:#fff;max-width:1100px"></div>';
        document.documentElement.appendChild(layer);
        // Keep anything Playwright scrolls to clear of the band.
        document.documentElement.style.scrollPaddingTop = '96px';
        // hold() drifts around the last pointer position.
        addEventListener(
          'mousemove',
          e => {
            (window as unknown as { __pwMouse: { x: number; y: number } }).__pwMouse = {
              x: e.clientX,
              y: e.clientY,
            };
          },
          true
        );
      }
      const ch = layer.querySelector<HTMLElement>('[data-chapter]')!;
      if (chapter !== undefined) ch.textContent = chapter;
      ch.style.display = ch.textContent ? '' : 'none';
      layer.querySelector<HTMLElement>('[data-text]')!.textContent = text;
    },
    { text, chapter, accent: ACCENT }
  );
}

/**
 * Hold for `ms` of wall time so the caption can be read, with the pointer
 * drifting a few pixels so the screencast keeps emitting frames (a motionless
 * wait adds none). The loop runs to a deadline, so the run's slowMo (paid on
 * every move) can't shorten or stretch the hold by more than one move.
 * Do not hold over a hover-activated control: the drift is real pointer
 * movement and will open it.
 */
export async function hold(page: Page, ms = 2500): Promise<void> {
  if (!RECORDING) return;
  const end = Date.now() + ms;
  const pos = await page.evaluate(
    () =>
      (window as unknown as { __pwMouse?: { x: number; y: number } }).__pwMouse ?? {
        x: innerWidth / 2,
        y: innerHeight / 2,
      }
  );
  for (let i = 0; Date.now() < end; i++) {
    const a = (i / 6) * Math.PI * 2;
    await page.mouse.move(pos.x + Math.cos(a) * 6, pos.y + Math.sin(a) * 4);
    const left = end - Date.now();
    if (left > 0) await page.waitForTimeout(Math.min(250, left));
  }
}
