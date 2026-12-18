import { describe, expect, it } from 'bun:test';
import {
  SUNLARK_BRAND,
  contrastRatio,
  getCanonicalRedirectUrl,
  getOrgInitials,
  hexToRgb,
  resolveTenantAccent,
} from '@/lib/brand';

describe('Sunlark brand contract and WCAG contrast helpers', () => {
  it('parses valid #RRGGBB hex colors and rejects invalid strings', () => {
    expect(hexToRgb('#0F4C5C')).toEqual({ r: 15, g: 76, b: 92 });
    expect(hexToRgb('  #34104f  ')).toEqual({ r: 52, g: 16, b: 79 });
    expect(hexToRgb('#FFFFFF')).toEqual({ r: 255, g: 255, b: 255 });

    expect(hexToRgb('')).toBeNull();
    expect(hexToRgb('0F4C5C')).toBeNull();
    expect(hexToRgb('#FFF')).toBeNull();
    expect(hexToRgb('#GGGGGG')).toBeNull();
    expect(hexToRgb('rebeccapurple')).toBeNull();
  });

  it('computes WCAG 2.1 contrast ratios accurately', () => {
    expect(contrastRatio('#000000', '#FFFFFF')).toBeCloseTo(21, 1);
    expect(contrastRatio('#0F4C5C', '#FFFFFF')).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio('#34104f', '#FFFFFF')).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio('#F4B942', '#FFFFFF')).toBeLessThan(4.5);
    expect(contrastRatio('invalid', '#FFFFFF')).toBe(0);
  });

  it('resolves tenant accent color with WCAG AA contrast >= 4.5:1 against white', () => {
    // Custom dark accent passes >= 4.5:1
    expect(resolveTenantAccent('#34104f')).toBe('#34104f');
    expect(resolveTenantAccent(' #34104f ')).toBe('#34104f');

    // Sunlark primary passes >= 4.5:1
    expect(resolveTenantAccent('#0F4C5C')).toBe('#0F4C5C');

    // Warm Honey Sun fails against white -> falls back to Sunlark primary
    expect(resolveTenantAccent('#F4B942')).toBe(SUNLARK_BRAND.primary);

    // Invalid or empty inputs fall back to Sunlark primary
    expect(resolveTenantAccent(null)).toBe(SUNLARK_BRAND.primary);
    expect(resolveTenantAccent(undefined)).toBe(SUNLARK_BRAND.primary);
    expect(resolveTenantAccent('')).toBe(SUNLARK_BRAND.primary);
    expect(resolveTenantAccent('not-a-color')).toBe(SUNLARK_BRAND.primary);
    expect(resolveTenantAccent('#FFF')).toBe(SUNLARK_BRAND.primary);
  });

  it('derives up to 2 uppercase initials from significant organization words', () => {
    expect(getOrgInitials('Sunlark Academy')).toBe('SA');
    expect(getOrgInitials('Sunlark Early Learning')).toBe('SE');
    expect(getOrgInitials('Oakridge Academy of Columbus')).toBe('OA');
    expect(getOrgInitials('Little Oaks Childcare & Preschool')).toBe('LO');
    expect(getOrgInitials('Brightstart')).toBe('B');
    expect(getOrgInitials('The')).toBe('T');
    expect(getOrgInitials('')).toBe('SL');
    expect(getOrgInitials('   ---   ')).toBe('SL');
  });

  it('redirects alias Sunlark domains to canonical https://getsunlark.com with 301 target', () => {
    const aliases = [
      'www.getsunlark.com',
      'sunlarkcare.com',
      'www.sunlarkcare.com',
      'usesunlark.com',
      'www.usesunlark.com',
    ];
    for (const host of aliases) {
      expect(getCanonicalRedirectUrl(new URL(`https://${host}/enroll/sunlark-demo?ref=flyer`))).toBe(
        'https://getsunlark.com/enroll/sunlark-demo?ref=flyer',
      );
      expect(getCanonicalRedirectUrl(new URL(`https://${host.toUpperCase()}/`))).toBe(
        'https://getsunlark.com/',
      );
    }

    expect(getCanonicalRedirectUrl(new URL('https://getsunlark.com/dashboard'))).toBeNull();
    expect(getCanonicalRedirectUrl(new URL('http://localhost:4321/'))).toBeNull();
    expect(getCanonicalRedirectUrl(new URL('https://legacy.example.com/'))).toBeNull();
  });
});
