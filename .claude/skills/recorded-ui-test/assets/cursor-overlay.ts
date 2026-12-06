/**
 * Visible cursor for recorded Playwright runs.
 *
 * Playwright's screencast captures the PAGE, not the OS compositor, so the real
 * pointer never appears in the video. Input is driven through CDP, which
 * dispatches genuine mousemove/mousedown events into the page, so an overlay
 * listening for those tracks the automation exactly.
 *
 * Style follows Cursorful / Screen Studio: a macOS-like arrow that glides on an
 * ease-in-out curve and dips slightly on press. No ripple, no pulse: the
 * auto-zoom in zoom-recorder.ts already tells the viewer where to look.
 *
 * Cosmetic and recording-only: renders into a pointer-events:none layer, so it
 * can never intercept a click or change what the test exercises.
 *
 * Copy this file next to your spec and import from it.
 */
import type { Page, Locator } from '@playwright/test';

/** Glide duration. glideTo waits this long so the cursor arrives before the click. */
export const GLIDE_MS = 700;

const OVERLAY = (glideMs: number) => {
  const ID = '__pw_cursor_layer';

  const build = () => {
    if (document.getElementById(ID)) return;

    const layer = document.createElement('div');
    layer.id = ID;
    layer.style.cssText =
      'position:fixed;inset:0;z-index:2147483647;pointer-events:none;overflow:hidden';

    // The outer element moves, the inner one presses, so the two transforms never fight.
    const mover = document.createElement('div');
    mover.style.cssText = [
      'position:absolute;top:0;left:0;width:0;height:0',
      `transition:transform ${glideMs}ms cubic-bezier(.45,0,.2,1)`,
      'transform:translate(-100px,-100px)',
    ].join(';');
    const arrow = document.createElement('div');
    // Hotspot is the arrow tip at (0,0). Drawn at CSS px, so it stays sharp at any DPR.
    // Raw colours on purpose: the overlay draws into any page, where app tokens may not exist.
    /* eslint-disable om/no-raw-color */
    arrow.innerHTML =
      '<svg width="26" height="26" viewBox="0 0 26 26" xmlns="http://www.w3.org/2000/svg">' +
      '<path d="M3 2 L3 21 L8 16.5 L11.5 24 L15 22.5 L11.5 15 L18 15 Z" fill="#111" ' +
      'stroke="#fff" stroke-width="1.8" stroke-linejoin="round"/></svg>';
    /* eslint-enable om/no-raw-color */
    arrow.style.cssText = [
      'position:absolute;top:-2px;left:-3px;transform-origin:3px 2px',
      'filter:drop-shadow(0 2px 3px rgba(0,0,0,.35))',
      'transition:transform 120ms ease-out',
    ].join(';');
    mover.appendChild(arrow);
    layer.appendChild(mover);
    document.documentElement.appendChild(layer);

    // Client-side routers (Astro's view transitions, Next's app router) swap the
    // document out from under us, taking the layer with it. Re-attach rather than
    // requiring every caller to know its framework's navigation event.
    new MutationObserver(() => {
      if (!document.getElementById(ID)) document.documentElement.appendChild(layer);
    }).observe(document.documentElement, { childList: true, subtree: false });

    addEventListener(
      'mousemove',
      e => {
        mover.style.transform = `translate(${e.clientX}px, ${e.clientY}px)`;
      },
      true
    );
    addEventListener('mousedown', () => (arrow.style.transform = 'scale(.82)'), true);
    addEventListener('mouseup', () => (arrow.style.transform = ''), true);
  };

  // addInitScript runs at document-start, where `document.documentElement` can
  // still be null. Appending there throws, which kills the whole init script —
  // the layer is never built AND the observer above is never registered, so the
  // overlay silently fails to survive any navigation. Wait for the element.
  if (document.documentElement) build();
  else {
    const timer = setInterval(() => {
      if (document.documentElement) {
        clearInterval(timer);
        build();
      }
    }, 4);
  }
};

/**
 * Install the overlay on this page and every subsequent navigation.
 *
 * Call once, after the content surface has painted. It survives both full-page
 * navigations (via addInitScript) and client-side route swaps (via a
 * MutationObserver that re-attaches the layer), so it does not need re-calling
 * when the interaction under test navigates.
 */
export async function installCursorOverlay(page: Page): Promise<void> {
  // addInitScript covers future navigations; the immediate evaluate covers the
  // document already loaded when this is called.
  await page.addInitScript(OVERLAY, GLIDE_MS);
  await page.evaluate(OVERLAY, GLIDE_MS).catch(() => {});
}

/**
 * Glide the pointer to a target before acting on it, so the recording shows
 * travel rather than a jump cut.
 *
 * The pointer jumps in ONE mousemove and the overlay's CSS transition draws the
 * eased glide. Many small `steps` look like a linear crawl with a wobble at the
 * end, which is the jiggle this replaced.
 *
 * NOT purely cosmetic: this dispatches a real pointer event, so it can OPEN a
 * hover-activated menu on its own. A spec that calls this only while recording
 * therefore takes a different path from the plain run, and can pass with its
 * triggering click removed. When breaking an assertion to prove it goes red,
 * remove the glide as well as the click.
 *
 * Throws when the target has no box (off-screen, display:none, detached). That
 * is deliberate: a silent no-op here yields a video where the cursor teleports
 * for one step and you never learn why.
 */
export async function glideTo(page: Page, target: Locator): Promise<void> {
  const box = await target.boundingBox();
  if (!box) {
    throw new Error(`glideTo: target has no bounding box (off-screen or not rendered): ${target}`);
  }
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  const drawn = await page.evaluate(() => !!document.getElementById('__pw_cursor_layer'));
  if (drawn) await page.waitForTimeout(GLIDE_MS + 90);
}
