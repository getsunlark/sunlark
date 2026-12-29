import { describe, expect, it } from 'bun:test';
import {
  MAX_LOGO_BYTES,
  buildLogoR2Key,
  buildLogoResponseHeaders,
  buildLogoUrl,
  detectLogoMimeType,
  isValidLogoOrgId,
  validateLogoBytes,
} from '@/lib/logo';
import { DELETE, POST } from '@/pages/api/tenant/logo';
import { GET, HEAD } from '@/pages/api/tenant/logo/[orgId]';

function makePngBytes(totalLength = 16): Uint8Array {
  const bytes = new Uint8Array(Math.max(8, totalLength));
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  return bytes;
}

function makeJpegBytes(totalLength = 16): Uint8Array {
  const bytes = new Uint8Array(Math.max(3, totalLength));
  bytes.set([0xff, 0xd8, 0xff, 0xe0], 0);
  return bytes;
}

function makeWebpBytes(totalLength = 16): Uint8Array {
  const bytes = new Uint8Array(Math.max(12, totalLength));
  bytes.set([0x52, 0x49, 0x46, 0x46], 0); // RIFF
  bytes.set([0x10, 0x00, 0x00, 0x00], 4);
  bytes.set([0x57, 0x45, 0x42, 0x50], 8); // WEBP
  return bytes;
}

function createMockBucket() {
  const store = new Map<string, { body: Uint8Array; contentType?: string }>();
  return {
    store,
    bucket: {
      async get(key: string) {
        const entry = store.get(key);
        if (!entry) return null;
        return {
          body: new ReadableStream({
            start(controller) {
              controller.enqueue(entry.body);
              controller.close();
            },
          }),
          httpMetadata: entry.contentType ? { contentType: entry.contentType } : {},
        };
      },
      async put(key: string, value: Uint8Array | ArrayBuffer, opts?: { httpMetadata?: { contentType?: string } }) {
        const bytes = value instanceof Uint8Array ? value : new Uint8Array(value);
        store.set(key, {
          body: bytes,
          contentType: opts?.httpMetadata?.contentType,
        });
      },
      async delete(key: string) {
        store.delete(key);
      },
    },
  };
}

function createMockDb() {
  const queries: Array<{ sql: string; params: unknown[] }> = [];
  const db = {
    prepare(sql: string) {
      return {
        bind(...params: unknown[]) {
          return {
            async run() {
              queries.push({ sql, params });
              return { success: true, results: [], meta: {} };
            },
            async all() {
              queries.push({ sql, params });
              return { success: true, results: [], meta: {} };
            },
            async raw() {
              queries.push({ sql, params });
              return [];
            },
            async first() {
              queries.push({ sql, params });
              return null;
            },
          };
        },
      };
    },
  };
  return { db, queries };
}

function makeLocals(overrides: {
  organization?: { id: string } | null;
  memberRole?: string | null;
  bucket?: unknown;
  db?: unknown;
}) {
  return {
    organization: overrides.organization === undefined ? { id: 'eae7ff90-6bf0-4bba-8e39-c4a630f1b842' } : overrides.organization,
    memberRole: overrides.memberRole === undefined ? 'owner' : overrides.memberRole,
    runtime: {
      env: {
        DOCS_BUCKET: overrides.bucket,
        DB: overrides.db,
      },
    },
  } as unknown as App.Locals;
}

describe('Center logo validation, key/url builders, and security headers', () => {
  it('accepts valid PNG, JPEG, and WebP magic bytes', () => {
    expect(detectLogoMimeType(makePngBytes())).toBe('image/png');
    expect(detectLogoMimeType(makeJpegBytes())).toBe('image/jpeg');
    expect(detectLogoMimeType(makeWebpBytes())).toBe('image/webp');

    expect(validateLogoBytes(makePngBytes())).toEqual({ ok: true, mimeType: 'image/png' });
    expect(validateLogoBytes(makeJpegBytes())).toEqual({ ok: true, mimeType: 'image/jpeg' });
    expect(validateLogoBytes(makeWebpBytes())).toEqual({ ok: true, mimeType: 'image/webp' });
  });

  it('rejects SVG, XML, PDF, HTML, and truncated/malformed payloads', () => {
    const encoder = new TextEncoder();
    const payloads = [
      encoder.encode('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'),
      encoder.encode('<?xml version="1.0"?><svg></svg>'),
      encoder.encode('%PDF-1.7\n'),
      encoder.encode('<html><body>not an image</body></html>'),
      new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
      new Uint8Array([0xff, 0xd8]),
      encoder.encode('RIFF1234WAVE'),
      new Uint8Array([0x00, 0x01, 0x02, 0x03]),
    ];

    for (const payload of payloads) {
      expect(detectLogoMimeType(payload)).toBeNull();
      const res = validateLogoBytes(payload);
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.status).toBe(400);
      }
    }
  });

  it('enforces non-empty and 512 KB maximum size limits', () => {
    const empty = validateLogoBytes(new Uint8Array(0));
    expect(empty.ok).toBe(false);
    if (!empty.ok) expect(empty.status).toBe(400);

    const exactLimit = validateLogoBytes(makePngBytes(MAX_LOGO_BYTES));
    expect(exactLimit).toEqual({ ok: true, mimeType: 'image/png' });

    const oversized = validateLogoBytes(makePngBytes(MAX_LOGO_BYTES + 1));
    expect(oversized.ok).toBe(false);
    if (!oversized.ok) expect(oversized.status).toBe(413);
  });

  it('validates orgId strictly against /^[a-zA-Z0-9_-]{8,64}$/', () => {
    expect(isValidLogoOrgId('eae7ff90-6bf0-4bba-8e39-c4a630f1b842')).toBe(true);
    expect(isValidLogoOrgId('org_12345678')).toBe(true);
    expect(isValidLogoOrgId('a'.repeat(8))).toBe(true);
    expect(isValidLogoOrgId('a'.repeat(64))).toBe(true);

    expect(isValidLogoOrgId('')).toBe(false);
    expect(isValidLogoOrgId(null)).toBe(false);
    expect(isValidLogoOrgId(undefined)).toBe(false);
    expect(isValidLogoOrgId('short7')).toBe(false);
    expect(isValidLogoOrgId('a'.repeat(65))).toBe(false);
    expect(isValidLogoOrgId('../etc/passwd')).toBe(false);
    expect(isValidLogoOrgId('org/12345678')).toBe(false);
    expect(isValidLogoOrgId('org.12345678')).toBe(false);
    expect(isValidLogoOrgId('org 12345678')).toBe(false);
  });

  it('builds extensionless R2 keys and cache-busted logo URLs', () => {
    const orgId = 'eae7ff90-6bf0-4bba-8e39-c4a630f1b842';
    expect(buildLogoR2Key(orgId)).toBe(`logos/${orgId}`);
    expect(buildLogoUrl(orgId, 1700000000000)).toBe(`/api/tenant/logo/${orgId}?v=1700000000000`);
    expect(() => buildLogoR2Key('../bad')).toThrow();
    expect(() => buildLogoUrl('bad', 1)).toThrow();
  });

  it('sets strict security and immutable cache headers for logo responses', () => {
    const pngHeaders = buildLogoResponseHeaders('image/png');
    expect(pngHeaders.get('Content-Type')).toBe('image/png');
    expect(pngHeaders.get('X-Content-Type-Options')).toBe('nosniff');
    expect(pngHeaders.get('Content-Security-Policy')).toBe("default-src 'none'");
    expect(pngHeaders.get('Cache-Control')).toBe('public, max-age=31536000, immutable');

    expect(buildLogoResponseHeaders('image/svg+xml').get('Content-Type')).toBe('image/webp');
    expect(buildLogoResponseHeaders(undefined).get('Content-Type')).toBe('image/webp');
  });
});

describe('Logo API route handlers (/api/tenant/logo & /api/tenant/logo/[orgId])', () => {
  const orgId = 'eae7ff90-6bf0-4bba-8e39-c4a630f1b842';

  it('requires owner or admin role on POST and DELETE', async () => {
    for (const role of ['staff', 'parent', null]) {
      const postRes = await POST({
        request: new Request('https://example.com/api/tenant/logo', { method: 'POST' }),
        locals: makeLocals({ memberRole: role }),
      } as Parameters<typeof POST>[0]);
      expect(postRes.status).toBe(403);

      const delRes = await DELETE({
        locals: makeLocals({ memberRole: role }),
      } as Parameters<typeof DELETE>[0]);
      expect(delRes.status).toBe(403);
    }

    const noOrgRes = await POST({
      request: new Request('https://example.com/api/tenant/logo', { method: 'POST' }),
      locals: makeLocals({ organization: null, memberRole: 'owner' }),
    } as Parameters<typeof POST>[0]);
    expect(noOrgRes.status).toBe(403);
  });

  it('returns 503 when DOCS_BUCKET is not configured on POST', async () => {
    const res = await POST({
      request: new Request('https://example.com/api/tenant/logo', { method: 'POST' }),
      locals: makeLocals({ bucket: undefined }),
    } as Parameters<typeof POST>[0]);
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'Object storage (DOCS_BUCKET) is not configured.' });
  });

  it('uploads valid image, rejects SVG/oversized files, serves GET/HEAD, and deletes cleanly', async () => {
    const { store, bucket } = createMockBucket();
    const { db, queries } = createMockDb();
    const locals = makeLocals({ bucket, db });

    // Reject SVG upload even with image/svg+xml MIME
    const svgForm = new FormData();
    svgForm.append('file', new File(['<svg></svg>'], 'bad.svg', { type: 'image/svg+xml' }));
    const svgRes = await POST({
      request: new Request('https://example.com/api/tenant/logo', { method: 'POST', body: svgForm }),
      locals,
    } as Parameters<typeof POST>[0]);
    expect(svgRes.status).toBe(400);

    // Reject > 512 KB upload
    const bigForm = new FormData();
    const bigBytes = makePngBytes(MAX_LOGO_BYTES + 1);
    bigForm.append('file', new File([bigBytes.buffer as ArrayBuffer], 'big.png', { type: 'image/png' }));
    const bigRes = await POST({
      request: new Request('https://example.com/api/tenant/logo', { method: 'POST', body: bigForm }),
      locals,
    } as Parameters<typeof POST>[0]);
    expect(bigRes.status).toBe(413);

    // Accept valid WebP upload
    const webpForm = new FormData();
    const webpBytes = makeWebpBytes(64);
    webpForm.append('file', new File([webpBytes.buffer as ArrayBuffer], 'crest.webp', { type: 'image/webp' }));
    const okRes = await POST({
      request: new Request('https://example.com/api/tenant/logo', { method: 'POST', body: webpForm }),
      locals,
    } as Parameters<typeof POST>[0]);
    expect(okRes.status).toBe(200);
    const body = (await okRes.json()) as { ok: boolean; logoUrl: string };
    expect(body.ok).toBe(true);
    expect(body.logoUrl).toMatch(new RegExp(`^/api/tenant/logo/${orgId}\\?v=\\d+$`));
    expect(store.get(`logos/${orgId}`)?.contentType).toBe('image/webp');
    expect(queries.length).toBe(2);

    // GET & HEAD public endpoint
    const getRes = await GET({
      params: { orgId },
      locals,
    } as Parameters<typeof GET>[0]);
    expect(getRes.status).toBe(200);
    expect(getRes.headers.get('Content-Type')).toBe('image/webp');
    expect(getRes.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(getRes.headers.get('Content-Security-Policy')).toBe("default-src 'none'");
    expect(getRes.headers.get('Cache-Control')).toBe('public, max-age=31536000, immutable');
    const fetched = new Uint8Array(await getRes.arrayBuffer());
    expect(fetched).toEqual(webpBytes);

    const headRes = await HEAD({
      params: { orgId },
      locals,
    } as Parameters<typeof HEAD>[0]);
    expect(headRes.status).toBe(200);
    expect(headRes.body).toBeNull();
    expect(headRes.headers.get('Content-Type')).toBe('image/webp');

    // Invalid orgId -> 404
    const badIdRes = await GET({
      params: { orgId: '../bad' },
      locals,
    } as Parameters<typeof GET>[0]);
    expect(badIdRes.status).toBe(404);

    // DELETE removes object & clears DB
    const delRes = await DELETE({
      locals,
    } as Parameters<typeof DELETE>[0]);
    expect(delRes.status).toBe(200);
    expect(await delRes.json()).toEqual({ ok: true });
    expect(store.has(`logos/${orgId}`)).toBe(false);

    // Missing object after delete -> 404
    const missingRes = await GET({
      params: { orgId },
      locals,
    } as Parameters<typeof GET>[0]);
    expect(missingRes.status).toBe(404);
  });
});
