export const SUNLARK_BRAND = {
  name: 'Sunlark',
  category: 'Childcare Operations & Family App',
  tagline: 'Warm classroom moments and inspection-ready daily care.',
  primary: '#0F4C5C',
  primaryHover: '#166275',
  accent: '#B84118',
  sun: '#F4B942',
  canvas: '#FDFBF6',
  ink: '#14262B',
  iconSvg: '/assets/sunlark-icon.svg',
  iconPng192: '/assets/sunlark-icon-192.png',
  faviconPng: '/assets/sunlark-favicon.png',
  wordmarkSvg: '/assets/sunlark-wordmark.svg',
  ogImage: '/assets/sunlark-og.png',
} as const;

const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;

const STOP_WORDS = new Set(['of', 'the', 'and', 'for', 'at', 'in', 'a', 'an', 'by', 'to']);

export function hexToRgb(hex: string): { r: number; g: number; b: number } | null {
  if (typeof hex !== 'string') return null;
  const trimmed = hex.trim();
  if (!HEX_COLOR_RE.test(trimmed)) return null;

  const value = trimmed.slice(1);
  return {
    r: Number.parseInt(value.slice(0, 2), 16),
    g: Number.parseInt(value.slice(2, 4), 16),
    b: Number.parseInt(value.slice(4, 6), 16),
  };
}

function relativeLuminance(rgb: { r: number; g: number; b: number }): number {
  const toLinear = (channel: number) => {
    const srgb = channel / 255;
    return srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * toLinear(rgb.r) + 0.7152 * toLinear(rgb.g) + 0.0722 * toLinear(rgb.b);
}

export function contrastRatio(hexA: string, hexB: string): number {
  const rgbA = hexToRgb(hexA);
  const rgbB = hexToRgb(hexB);
  if (!rgbA || !rgbB) return 0;

  const lumA = relativeLuminance(rgbA);
  const lumB = relativeLuminance(rgbB);
  const lighter = Math.max(lumA, lumB);
  const darker = Math.min(lumA, lumB);
  return (lighter + 0.05) / (darker + 0.05);
}

export function resolveTenantAccent(primaryColor?: string | null): string {
  if (!primaryColor) return SUNLARK_BRAND.primary;
  const trimmed = primaryColor.trim();
  if (!HEX_COLOR_RE.test(trimmed)) return SUNLARK_BRAND.primary;
  return contrastRatio(trimmed, '#FFFFFF') >= 4.5 ? trimmed : SUNLARK_BRAND.primary;
}

export function getOrgInitials(name: string): string {
  if (typeof name !== 'string') return 'SL';
  const words = name
    .trim()
    .split(/\s+/)
    .map((word) => word.replace(/^[^a-zA-Z0-9]+|[^a-zA-Z0-9]+$/g, ''))
    .filter((word) => word.length > 0 && /[a-zA-Z0-9]/.test(word));

  if (words.length === 0) return 'SL';

  const significant = words.filter((word) => !STOP_WORDS.has(word.toLowerCase()));
  const pool = significant.length > 0 ? significant : words;

  return pool
    .slice(0, 2)
    .map((word) => word[0].toUpperCase())
    .join('');
}

export const CANONICAL_HOST = 'getsunlark.com';

export const ALIAS_REDIRECT_HOSTS = new Set([
  'www.getsunlark.com',
  'sunlarkcare.com',
  'www.sunlarkcare.com',
  'usesunlark.com',
  'www.usesunlark.com',
]);

export function getCanonicalRedirectUrl(url: URL): string | null {
  if (!ALIAS_REDIRECT_HOSTS.has(url.hostname.toLowerCase())) {
    return null;
  }
  return `https://${CANONICAL_HOST}${url.pathname}${url.search}`;
}
