export const MAX_LOGO_BYTES = 512 * 1024; // 512 KB

export const ALLOWED_LOGO_MIME_TYPES = [
  'image/png',
  'image/jpeg',
  'image/webp',
] as const;

export type AllowedLogoMimeType = (typeof ALLOWED_LOGO_MIME_TYPES)[number];

export const LOGO_ORG_ID_RE = /^[a-zA-Z0-9_-]{8,64}$/;

export function isValidLogoOrgId(orgId: string | undefined | null): orgId is string {
  return typeof orgId === 'string' && LOGO_ORG_ID_RE.test(orgId);
}

export function buildLogoR2Key(orgId: string): string {
  if (!isValidLogoOrgId(orgId)) {
    throw new Error('Invalid organization ID for logo key.');
  }
  return `logos/${orgId}`;
}

export function buildLogoUrl(orgId: string, version: number = Date.now()): string {
  if (!isValidLogoOrgId(orgId)) {
    throw new Error('Invalid organization ID for logo URL.');
  }
  return `/api/tenant/logo/${orgId}?v=${version}`;
}

/**
 * Strictly detects PNG, JPEG, or WebP from leading magic bytes.
 * Rejects SVG, HTML, PDF, and any unrecognized binary payloads.
 */
export function detectLogoMimeType(bytes: Uint8Array): AllowedLogoMimeType | null {
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes.byteLength >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return 'image/png';
  }

  // JPEG: FF D8 FF
  if (
    bytes.byteLength >= 3 &&
    bytes[0] === 0xff &&
    bytes[1] === 0xd8 &&
    bytes[2] === 0xff
  ) {
    return 'image/jpeg';
  }

  // WebP: "RIFF" <4 bytes size> "WEBP"
  if (
    bytes.byteLength >= 12 &&
    bytes[0] === 0x52 && // R
    bytes[1] === 0x49 && // I
    bytes[2] === 0x46 && // F
    bytes[3] === 0x46 && // F
    bytes[8] === 0x57 && // W
    bytes[9] === 0x45 && // E
    bytes[10] === 0x42 && // B
    bytes[11] === 0x50 // P
  ) {
    return 'image/webp';
  }

  return null;
}

export type LogoValidationResult =
  | { ok: true; mimeType: AllowedLogoMimeType }
  | { ok: false; status: 400 | 413; error: string };

export function validateLogoBytes(bytes: Uint8Array): LogoValidationResult {
  if (bytes.byteLength === 0) {
    return {
      ok: false,
      status: 400,
      error: 'Uploaded logo file is empty.',
    };
  }

  if (bytes.byteLength > MAX_LOGO_BYTES) {
    return {
      ok: false,
      status: 413,
      error: 'Logo exceeds the 512 KB maximum size limit.',
    };
  }

  const detected = detectLogoMimeType(bytes);
  if (!detected) {
    return {
      ok: false,
      status: 400,
      error: 'Unsupported image format. Only PNG, JPEG, and WebP logos are allowed.',
    };
  }

  return { ok: true, mimeType: detected };
}

export function buildLogoResponseHeaders(contentType?: string | null): Headers {
  const normalized = contentType?.split(';')[0]?.trim().toLowerCase() ?? '';
  const safeContentType = (ALLOWED_LOGO_MIME_TYPES as readonly string[]).includes(normalized)
    ? normalized
    : 'image/webp';

  const headers = new Headers();
  headers.set('Content-Type', safeContentType);
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('Content-Security-Policy', "default-src 'none'");
  headers.set('Cache-Control', 'public, max-age=31536000, immutable');
  return headers;
}
