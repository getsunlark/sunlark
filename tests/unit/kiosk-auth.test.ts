import { describe, expect, it } from 'bun:test';
import {
  buildKioskCookieHeader,
  clearKioskCookieHeader,
  generateKioskSigningCode,
  generatePairingCode,
  generateRandomToken,
  KIOSK_COOKIE_NAME,
  normalizeKioskSigningCode,
  parseCookie,
  sha256Hex,
} from '@/lib/kiosk-auth';

describe('Zero-Trust Kiosk Auth Utilities', () => {
  it('generates unambiguous 8-character pairing codes (XXXX-XXXX)', () => {
    const code = generatePairingCode();
    expect(code).toMatch(/^[23456789A-HJ-NP-Z]{4}-[23456789A-HJ-NP-Z]{4}$/);
  });

  it('generates unambiguous 6-character kiosk signing codes (XXX-XXX) and normalizes input', () => {
    const c1 = generateKioskSigningCode();
    const c2 = generateKioskSigningCode();
    expect(c1).toMatch(/^[23456789A-HJ-NP-Z]{3}-[23456789A-HJ-NP-Z]{3}$/);
    expect(c2).toMatch(/^[23456789A-HJ-NP-Z]{3}-[23456789A-HJ-NP-Z]{3}$/);
    expect(c1).not.toBe(c2);
    expect(normalizeKioskSigningCode(` ${c1.toLowerCase()} `)).toBe(c1.replace('-', ''));
  });

  it('hashes tokens deterministically with SHA-256', async () => {
    const token = generateRandomToken(32);
    expect(token).toHaveLength(64);
    const h1 = await sha256Hex(token);
    const h2 = await sha256Hex(token);
    expect(h1).toBe(h2);
    expect(h1).toHaveLength(64);
  });

  it('builds and parses HttpOnly SameSite=Strict kiosk cookies cleanly', () => {
    const header = buildKioskCookieHeader('dev-123', 'tok-abc', true);
    expect(header).toContain(`${KIOSK_COOKIE_NAME}=dev-123.tok-abc`);
    expect(header).toContain('HttpOnly');
    expect(header).toContain('SameSite=Strict');
    expect(header).toContain('Secure');

    const extracted = parseCookie(`other=1; ${KIOSK_COOKIE_NAME}=dev-123.tok-abc; foo=bar`, KIOSK_COOKIE_NAME);
    expect(extracted).toBe('dev-123.tok-abc');
    expect(clearKioskCookieHeader()).toContain('Max-Age=0');
  });
});
