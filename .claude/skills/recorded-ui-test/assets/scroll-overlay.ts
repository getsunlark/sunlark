/**
 * Scroll cue for recorded Playwright runs.
 *
 * The screencast shows the page moving but not what moves it, so a list that
 * scrolls with no visible cause looks like a glitch. This is the scroll twin of
 * cursor-overlay.ts and key-overlay.ts: while any element or the page scrolls, an
 * orange position thumb appears on the edge of the scrolled area, with a small
 * "▼ scroll" or "▲ scroll" chip and a mouse icon. The cue fades about 1.1s after
 * the scrolling stops.
 *
 * It listens to real 'scroll' events in the capture phase, so wheel, keyboard and
 * scrollIntoView scrolls all show it. Cosmetic and recording-only: the layer uses
 * pointer-events:none and never touches the page's own handlers. Client-side
 * navigations can replace the document's children, so a MutationObserver
 * re-attaches the layer.
 *
 * Drive the scroll with real wheel input: page.mouse.wheel over the list, in small
 * steps. The viewer then sees the wheel that moves the content. A scrollIntoViewIfNeeded
 * jumps instantly, so the content moves with no visible cause.
 *
 * Copy this file next to your spec and import from it.
 */
import type { BrowserContext, Page } from '@playwright/test';

const OVERLAY = () => {
  const ID = '__pw_scroll_layer';
  const ACCENT = '#fd5c01';
  const HIDE_MS = 1100;

  const build = () => {
    if (document.getElementById(ID)) return;

    const layer = document.createElement('div');
    layer.id = ID;
    layer.setAttribute('aria-hidden', 'true');
    layer.style.cssText =
      'position:fixed;inset:0;z-index:2147483646;pointer-events:none;overflow:hidden';

    const thumb = document.createElement('div');
    thumb.style.cssText = [
      'position:absolute;width:7px;border-radius:4px',
      `background:${ACCENT}`,
      'box-shadow:0 0 0 2px rgba(255,255,255,.9),0 2px 8px rgba(0,0,0,.35)',
      'opacity:0;transition:opacity 180ms',
    ].join(';');

    const chip = document.createElement('div');
    chip.style.cssText = [
      'position:absolute;display:none;align-items:center;gap:7px',
      'padding:6px 11px;border-radius:999px;background:#0d111a;color:#fff',
      'font:700 14px/1 ui-monospace,SFMono-Regular,Menlo,monospace',
      'box-shadow:0 4px 14px #0008;border:1px solid #ffffff44',
    ].join(';');
    chip.innerHTML =
      '<svg width="14" height="20" viewBox="0 0 14 20" fill="none" stroke="#fff" stroke-width="1.6">' +
      '<rect x="1" y="1" width="12" height="18" rx="6"/>' +
      `<line x1="7" y1="4.5" x2="7" y2="8.5" stroke="${ACCENT}" stroke-width="2.2" stroke-linecap="round"/>` +
      '</svg><span></span>';
    const chipLabel = chip.querySelector('span') as HTMLSpanElement;

    layer.appendChild(thumb);
    layer.appendChild(chip);
    document.documentElement.appendChild(layer);

    // Client-side routers swap the document out from under us. Re-attach.
    new MutationObserver(() => {
      if (!document.getElementById(ID)) document.documentElement.appendChild(layer);
    }).observe(document.documentElement, { childList: true, subtree: false });

    // Last scrollTop seen per scrolling node, so each event can tell up from down.
    const last = new WeakMap<Element | Document, number>();
    let hideT: ReturnType<typeof setTimeout> | undefined;

    const isDoc = (el: Element | Document) =>
      el === document ||
      el === document.documentElement ||
      el === document.body ||
      el === document.scrollingElement;

    const show = (el: Element | Document, down: boolean) => {
      const doc = isDoc(el);
      const node = el as Element;
      const root = document.scrollingElement || document.documentElement;
      const r = doc
        ? { left: 0, top: 0, right: innerWidth, height: innerHeight }
        : node.getBoundingClientRect();
      const sh = doc ? root.scrollHeight : node.scrollHeight;
      const ch = doc ? innerHeight : node.clientHeight;
      const st = doc ? root.scrollTop : node.scrollTop;
      if (sh <= ch + 4 || r.height < 60) return;

      const th = Math.max(28, (ch * ch) / sh);
      const top = r.top + (st / (sh - ch)) * (r.height - th);

      thumb.style.left = r.right - 12 + 'px';
      thumb.style.top = top + 'px';
      thumb.style.height = th + 'px';
      thumb.style.opacity = '1';

      chip.style.display = 'flex';
      chipLabel.textContent = (down ? '▼' : '▲') + ' scroll';
      const cw = 96;
      chip.style.left = Math.max(8, Math.min(innerWidth - cw - 8, r.right - cw - 22)) + 'px';
      chip.style.top = Math.max(8, Math.min(innerHeight - 40, top + th / 2 - 15)) + 'px';

      clearTimeout(hideT);
      hideT = setTimeout(() => {
        thumb.style.opacity = '0';
        chip.style.display = 'none';
      }, HIDE_MS);
    };

    addEventListener(
      'scroll',
      e => {
        const el = e.target as Element | Document;
        const cur = isDoc(el)
          ? (document.scrollingElement || document.documentElement).scrollTop
          : (el as Element).scrollTop;
        const prev = last.get(el) ?? cur - 1;
        last.set(el, cur);
        if (cur === prev) return;
        show(el, cur > prev);
      },
      true
    );
  };

  // addInitScript runs at document-start, where `document.documentElement` can
  // still be null. Wait for it, or the whole script dies silently.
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
 * Install the scroll cue. Pass a BrowserContext BEFORE the first navigation, or a
 * Page that has already painted. Survives full-page and client-side navigations,
 * like installKeyOverlay.
 *
 * The thumb and chip fade about a second after the last scroll event, so hold a
 * beat after the final wheel step. The screencast only emits frames on visual
 * change, and the fade is what keeps the hold in the video.
 */
export async function installScrollOverlay(target: Page | BrowserContext): Promise<void> {
  await target.addInitScript(OVERLAY);
  if ('evaluate' in target) await target.evaluate(OVERLAY).catch(() => {});
}
