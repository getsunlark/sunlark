/**
 * Visible keystrokes for recorded Playwright runs.
 *
 * The screencast captures the PAGE, not the keyboard, so a spec that presses Esc
 * or F6 shows a dialog closing or focus moving with nothing visibly causing it.
 * This is the keyboard twin of cursor-overlay.ts: a pointer-events:none layer
 * that listens for the real keydown events Playwright dispatches and draws the
 * key (or chord) as a keycap near the bottom of the frame.
 *
 * Cosmetic and recording-only. It never touches the page's own handlers (capture
 * phase, no preventDefault) and shows nothing for password fields.
 *
 * Copy this file next to your spec and import from it.
 */
import type { BrowserContext, Page } from '@playwright/test';

const OVERLAY = () => {
  const ID = '__pw_key_layer';
  const SHOW_MS = 1500;
  const MAX_CHIPS = 3;
  const MODIFIERS = new Set(['Shift', 'Control', 'Alt', 'Meta']);
  const NAMES: Record<string, string> = {
    Escape: 'Esc',
    ' ': 'Space',
    Enter: '⏎',
    Backspace: '⌫',
    Delete: 'Del',
    ArrowUp: '↑',
    ArrowDown: '↓',
    ArrowLeft: '←',
    ArrowRight: '→',
  };
  const isMac = /Mac/i.test(navigator.platform);

  const label = (e: KeyboardEvent) => {
    const parts: string[] = [];
    if (e.ctrlKey) parts.push('Ctrl');
    if (e.altKey) parts.push(isMac ? '⌥' : 'Alt');
    if (e.shiftKey) parts.push('Shift');
    if (e.metaKey) parts.push(isMac ? '⌘' : 'Win');
    const key = NAMES[e.key] ?? (e.key.length === 1 ? e.key.toUpperCase() : e.key);
    parts.push(key);
    return parts.join(' + ');
  };

  const build = () => {
    if (document.getElementById(ID)) return;

    const layer = document.createElement('div');
    layer.id = ID;
    layer.setAttribute('aria-hidden', 'true');
    layer.style.cssText = [
      'position:fixed;left:0;right:0;bottom:96px;z-index:2147483647;pointer-events:none',
      'display:flex;justify-content:center;gap:10px',
    ].join(';');
    document.documentElement.appendChild(layer);

    // Client-side routers swap the document out from under us. Re-attach.
    new MutationObserver(() => {
      if (!document.getElementById(ID)) document.documentElement.appendChild(layer);
    }).observe(document.documentElement, { childList: true, subtree: false });

    addEventListener(
      'keydown',
      e => {
        // A bare modifier press is noise; the chord is shown when the real key lands.
        if (e.repeat || MODIFIERS.has(e.key)) return;
        // Never put what someone types into a password field on screen.
        const t = e.target as HTMLElement | null;
        if (t instanceof HTMLInputElement && t.type === 'password') return;

        const chip = document.createElement('div');
        chip.textContent = label(e);
        chip.style.cssText = [
          'padding:8px 16px;border-radius:10px;background:#0d111a;color:#fff',
          'font:700 18px/1 ui-monospace,SFMono-Regular,Menlo,monospace',
          'border:1px solid #ffffff44;border-bottom-width:4px',
          'box-shadow:0 6px 20px #0008',
          'transition:opacity 300ms,transform 300ms;opacity:0;transform:translateY(8px)',
        ].join(';');
        layer.appendChild(chip);
        while (layer.children.length > MAX_CHIPS) layer.firstElementChild?.remove();
        // next frame, so the transition runs and the screencast sees the change
        requestAnimationFrame(() => {
          chip.style.opacity = '1';
          chip.style.transform = 'none';
        });
        setTimeout(() => {
          chip.style.opacity = '0';
          setTimeout(() => chip.remove(), 320);
        }, SHOW_MS);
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
 * Install the keystroke overlay. Pass a BrowserContext BEFORE the first
 * navigation, or a Page that has already painted. Survives full-page and
 * client-side navigations, like installCursorOverlay.
 *
 * Playwright's keyboard.press dispatches real keydown events through CDP, so
 * this sees exactly what the page sees. Hold a beat after the press so the
 * keycap has time to render: the screencast only emits frames on visual change.
 */
export async function installKeyOverlay(target: Page | BrowserContext): Promise<void> {
  await target.addInitScript(OVERLAY);
  if ('evaluate' in target) await target.evaluate(OVERLAY).catch(() => {});
}
