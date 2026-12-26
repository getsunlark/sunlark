import { describe, expect, it, vi } from 'vitest';
import {
  base64UrlDecode,
  base64UrlEncode,
  buildPushPayload,
  deriveP256PublicKeyFromPrivate,
  detectPushPlatform,
  encryptWebPushPayload,
  getVapidPublicKey,
  notifyUserPush,
  sendWebPush,
  signVapidJwt,
  validatePushEndpoint,
} from '@/lib/web-push';
import { GET, POST, DELETE } from '@/pages/api/portal/push-subscription';

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

/**
 * Independent RFC 8291 / RFC 8188 aes128gcm decryptor used solely to verify
 * encryptWebPushPayload produces spec-compliant ciphertext.
 */
async function decryptAes128Gcm(
  encrypted: Uint8Array,
  receiverKeyPair: CryptoKeyPair,
  authSecret: Uint8Array<ArrayBuffer>
): Promise<Uint8Array> {
  const salt = encrypted.slice(0, 16);
  const view = new DataView(encrypted.buffer, encrypted.byteOffset, encrypted.byteLength);
  const rs = view.getUint32(16, false);
  expect(rs).toBe(4096);
  const idlen = encrypted[20]!;
  expect(idlen).toBe(65);
  const asPublicBytes = encrypted.slice(21, 21 + idlen);
  const ciphertext = encrypted.slice(21 + idlen);

  const uaPublicBytes = new Uint8Array(await crypto.subtle.exportKey('raw', receiverKeyPair.publicKey));
  const asPublicKey = await crypto.subtle.importKey(
    'raw',
    asPublicBytes,
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    []
  );

  const ecdhSecret = new Uint8Array(
    await crypto.subtle.deriveBits({ name: 'ECDH', public: asPublicKey }, receiverKeyPair.privateKey, 256)
  );

  const prefix = textEncoder.encode('WebPush: info\0');
  const keyInfo = new Uint8Array(new ArrayBuffer(prefix.byteLength + uaPublicBytes.byteLength + asPublicBytes.byteLength));
  keyInfo.set(prefix, 0);
  keyInfo.set(uaPublicBytes, prefix.byteLength);
  keyInfo.set(asPublicBytes, prefix.byteLength + uaPublicBytes.byteLength);

  const ecdhHkdfKey = await crypto.subtle.importKey('raw', ecdhSecret, 'HKDF', false, ['deriveBits']);
  const ikm = new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: 'HKDF', hash: 'SHA-256', salt: authSecret, info: keyInfo },
      ecdhHkdfKey,
      256
    )
  );

  const ikmHkdfKey = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  const cekBits = await crypto.subtle.deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt, info: textEncoder.encode('Content-Encoding: aes128gcm\0') },
    ikmHkdfKey,
    128
  );
  const nonceBits = await crypto.subtle.deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt, info: textEncoder.encode('Content-Encoding: nonce\0') },
    ikmHkdfKey,
    96
  );

  const cek = await crypto.subtle.importKey('raw', cekBits, { name: 'AES-GCM', length: 128 }, false, ['decrypt']);
  const padded = new Uint8Array(
    await crypto.subtle.decrypt({ name: 'AES-GCM', iv: new Uint8Array(nonceBits), tagLength: 128 }, cek, ciphertext)
  );

  // Strip trailing 0x00 padding then verify final record delimiter 0x02
  let end = padded.byteLength - 1;
  while (end >= 0 && padded[end] === 0) end -= 1;
  expect(padded[end]).toBe(0x02);
  return padded.slice(0, end);
}

async function generateVapidPair() {
  const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const jwk = await crypto.subtle.exportKey('jwk', kp.privateKey);
  const rawPub = new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey));
  return {
    privateKeyB64u: jwk.d!,
    publicKeyB64u: base64UrlEncode(rawPub),
    publicKeyCrypto: kp.publicKey,
    rawPub,
  };
}

/**
 * Minimal in-memory Drizzle-compatible DB double for testing notifyUserPush & API route logic.
 * Tracks rows and supports select/insert/update/delete chains without needing a live D1 binding.
 */
function createInMemoryPushDb(initialRows: Array<Record<string, unknown>> = []) {
  const rows: Array<Record<string, unknown>> = initialRows.map((r) => ({ ...r }));

  // Evaluates Drizzle SQL eq/and expressions by inspecting SQL chunks/params.
  function extractPairs(expr: unknown): Array<[string, unknown]> {
    if (!expr || typeof expr !== 'object') return [];
    const e = expr as { queryChunks?: unknown[] };
    const chunks = e.queryChunks ?? [];
    // Simple eq(col, val): [StringChunk(""), Column, StringChunk(" = "), Param, StringChunk("")]
    const colChunk = chunks.find((c) => c && typeof c === 'object' && 'name' in (c as object)) as
      | { name: string }
      | undefined;
    const paramChunk = chunks.find(
      (c) => c && typeof c === 'object' && 'value' in (c as object) && 'encoder' in (c as object)
    ) as { value: unknown } | undefined;
    if (colChunk && paramChunk) {
      return [[colChunk.name, paramChunk.value]];
    }
    return chunks.flatMap((c) => extractPairs(c));
  }

  const colToKey: Record<string, string> = {
    id: 'id',
    organization_id: 'organizationId',
    user_id: 'userId',
    endpoint: 'endpoint',
    p256dh: 'p256dh',
    auth: 'auth',
    user_agent: 'userAgent',
    platform: 'platform',
    declarative_supported: 'declarativeSupported',
    created_at: 'createdAt',
    last_used_at: 'lastUsedAt',
  };

  function matches(row: Record<string, unknown>, expr: unknown): boolean {
    const pairs = extractPairs(expr);
    return pairs.every(([col, val]) => {
      const key = colToKey[col] ?? col;
      return row[key] === val;
    });
  }

  const db = {
    rows,
    select() {
      return {
        from() {
          return {
            where(expr: unknown) {
              const filtered = rows.filter((r) => matches(r, expr));
              const result: Promise<typeof filtered> & {
                orderBy: () => typeof result;
                limit: (n: number) => Promise<typeof filtered>;
              } = Object.assign(Promise.resolve(filtered), {
                orderBy: () => result,
                limit: (n: number) => Promise.resolve(filtered.slice(0, n)),
              });
              return result;
            },
          };
        },
      };
    },
    insert() {
      return {
        values(val: Record<string, unknown>) {
          return {
            onConflictDoUpdate({ set }: { set: Record<string, unknown> }) {
              const idx = rows.findIndex((r) => r.userId === val.userId && r.endpoint === val.endpoint);
              if (idx >= 0) {
                rows[idx] = { ...rows[idx], ...set };
              } else {
                rows.push({ ...val });
              }
              return Promise.resolve();
            },
          };
        },
      };
    },
    update() {
      return {
        set(patch: Record<string, unknown>) {
          return {
            where(expr: unknown) {
              for (const row of rows) {
                if (matches(row, expr)) {
                  Object.assign(row, patch);
                }
              }
              return Promise.resolve();
            },
          };
        },
      };
    },
    delete() {
      return {
        where(expr: unknown) {
          const removed: Array<Record<string, unknown>> = [];
          for (let i = rows.length - 1; i >= 0; i--) {
            if (matches(rows[i]!, expr)) {
              removed.push(rows[i]!);
              rows.splice(i, 1);
            }
          }
          return {
            returning: () => Promise.resolve(removed.map((r) => ({ id: r.id }))),
            then: (onFulfilled: (v: unknown) => unknown, onRejected?: (e: unknown) => unknown) =>
              Promise.resolve(removed).then(onFulfilled, onRejected),
          };
        },
      };
    },
  };

  return db;
}

describe('P-256 pure-TS VAPID key derivation', () => {
  it('matches Web Crypto ECDSA P-256 key generation across multiple random keys', async () => {
    for (let i = 0; i < 5; i++) {
      const pair = await generateVapidPair();
      const derived = deriveP256PublicKeyFromPrivate(base64UrlDecode(pair.privateKeyB64u));
      expect(derived.uncompressed.byteLength).toBe(65);
      expect(derived.uncompressed[0]).toBe(0x04);
      expect(base64UrlEncode(derived.uncompressed)).toBe(pair.publicKeyB64u);
    }
  });

  it('derives public key from VAPID_PRIVATE_KEY alone and validates optional VAPID_PUBLIC_KEY override', async () => {
    const pair = await generateVapidPair();
    const other = await generateVapidPair();

    const envOnlyPrivate = { VAPID_PRIVATE_KEY: pair.privateKeyB64u } as unknown as Env;
    expect(getVapidPublicKey(envOnlyPrivate)).toBe(pair.publicKeyB64u);

    const envMatchingOverride = {
      VAPID_PRIVATE_KEY: pair.privateKeyB64u,
      VAPID_PUBLIC_KEY: pair.publicKeyB64u,
    } as unknown as Env;
    expect(getVapidPublicKey(envMatchingOverride)).toBe(pair.publicKeyB64u);

    const envMismatch = {
      VAPID_PRIVATE_KEY: pair.privateKeyB64u,
      VAPID_PUBLIC_KEY: other.publicKeyB64u,
    } as unknown as Env;
    expect(() => getVapidPublicKey(envMismatch)).toThrow(/does not match/i);

    expect(getVapidPublicKey({} as Env)).toBeNull();
  });
});

describe('RFC 8292 VAPID ES256 JWT signing', () => {
  it('produces a valid ES256 JWT verifiable with Web Crypto subtle.verify', async () => {
    const pair = await generateVapidPair();
    const signed = await signVapidJwt(
      'https://web.push.apple.com',
      { privateKeyB64u: pair.privateKeyB64u },
      'mailto:notices@getsunlark.com'
    );

    expect(signed.authorization.startsWith('vapid t=')).toBe(true);
    const match = signed.authorization.match(/^vapid t=([^,]+), k=([^\s]+)$/);
    expect(match).not.toBeNull();

    const jwt = match![1]!;
    const pubB64u = match![2]!;
    expect(pubB64u).toBe(pair.publicKeyB64u);

    const parts = jwt.split('.');
    expect(parts).toHaveLength(3);
    const header = JSON.parse(textDecoder.decode(base64UrlDecode(parts[0]!)));
    const payload = JSON.parse(textDecoder.decode(base64UrlDecode(parts[1]!)));

    expect(header).toEqual({ typ: 'JWT', alg: 'ES256' });
    expect(payload.aud).toBe('https://web.push.apple.com');
    expect(payload.sub).toBe('mailto:notices@getsunlark.com');
    expect(payload.exp).toBeGreaterThan(Math.floor(Date.now() / 1000));

    const sigBytes = base64UrlDecode(parts[2]!);
    expect(sigBytes.byteLength).toBe(64); // raw IEEE P1363 r||s

    const valid = await crypto.subtle.verify(
      { name: 'ECDSA', hash: 'SHA-256' },
      pair.publicKeyCrypto,
      sigBytes,
      textEncoder.encode(`${parts[0]}.${parts[1]}`)
    );
    expect(valid).toBe(true);
  });
});

describe('RFC 8291 aes128gcm payload encryption', () => {
  it('round-trips a Declarative Web Push JSON payload against an independent ECDH receiver', async () => {
    const receiverKp = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
    const uaPublicRaw = new Uint8Array(await crypto.subtle.exportKey('raw', receiverKp.publicKey));
    const authSecret = crypto.getRandomValues(new Uint8Array(new ArrayBuffer(16)));

    const payload = buildPushPayload({
      title: 'Check-In Confirmed',
      body: 'Maya checked in to Sunflower Room at 8:14 AM.',
      navigate: '/portal',
      tag: 'checkin-maya',
      silent: false,
      appBadge: 2,
    });
    const plaintext = JSON.stringify(payload);

    const encrypted = await encryptWebPushPayload(plaintext, {
      p256dh: base64UrlEncode(uaPublicRaw),
      auth: base64UrlEncode(authSecret),
    });

    // Header is 16 (salt) + 4 (rs) + 1 (idlen) + 65 (asPublicKey) = 86 bytes
    expect(encrypted.byteLength).toBe(86 + textEncoder.encode(plaintext).byteLength + 1 + 16);
    const decrypted = await decryptAes128Gcm(encrypted, receiverKp, authSecret);
    expect(JSON.parse(textDecoder.decode(decrypted))).toEqual(payload);
  });
});

describe('Declarative Web Push payload builder & validation', () => {
  it('emits Safari 18.4+ web_push 8030 envelope', () => {
    const payload = buildPushPayload({
      title: 'New Message',
      body: 'Director sent a note.',
      navigate: '/portal?tab=messages',
      tag: 'msg-1',
      appBadge: 3,
    });

    expect(payload).toEqual({
      web_push: 8030,
      notification: {
        title: 'New Message',
        body: 'Director sent a note.',
        navigate: '/portal?tab=messages',
        tag: 'msg-1',
        app_badge: 3,
      },
    });
  });

  it('accepts safe HTTPS navigate URLs and rejects unsafe schemes or protocol-relative paths', () => {
    expect(buildPushPayload({ title: 'Hi', body: 'There', navigate: 'https://getsunlark.com/portal' }).notification.navigate).toBe(
      'https://getsunlark.com/portal'
    );
    expect(() => buildPushPayload({ title: 'Hi', body: 'There', navigate: 'javascript:alert(1)' })).toThrow();
    expect(() => buildPushPayload({ title: 'Hi', body: 'There', navigate: 'http://example.com/p' })).toThrow();
    expect(() => buildPushPayload({ title: 'Hi', body: 'There', navigate: '//evil.example/p' })).toThrow();
    expect(() => buildPushPayload({ title: 'Hi', body: 'There', navigate: 'data:text/html,<script>' })).toThrow();
  });

  it('detects device platforms accurately from user-agent strings', () => {
    expect(detectPushPlatform('Mozilla/5.0 (iPhone; CPU iPhone OS 18_4 like Mac OS X)')).toBe('ios');
    expect(detectPushPlatform('Mozilla/5.0 (iPad; CPU OS 18_4 like Mac OS X)')).toBe('ios');
    expect(detectPushPlatform('Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36')).toBe('android');
    expect(detectPushPlatform('Mozilla/5.0 (Macintosh; Intel Mac OS X 14_7) AppleWebKit/605.1.15')).toBe('desktop');
    expect(detectPushPlatform('Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/134.0.0.0')).toBe('desktop');
    expect(detectPushPlatform('')).toBe('unknown');
  });
});

describe('Push endpoint SSRF validation & sendWebPush', () => {
  it('allows standard HTTPS push endpoints and rejects HTTP, localhost, and private IPs', () => {
    expect(validatePushEndpoint('https://fcm.googleapis.com/fcm/send/abc').ok).toBe(true);
    expect(validatePushEndpoint('https://web.push.apple.com/QAbc123').ok).toBe(true);
    expect(validatePushEndpoint('https://updates.push.services.mozilla.com/wpush/v2/abc').ok).toBe(true);

    expect(validatePushEndpoint('http://fcm.googleapis.com/fcm/send/abc').ok).toBe(false);
    expect(validatePushEndpoint('https://localhost/push').ok).toBe(false);
    expect(validatePushEndpoint('https://127.0.0.1/push').ok).toBe(false);
    expect(validatePushEndpoint('https://10.0.0.5/push').ok).toBe(false);
    expect(validatePushEndpoint('https://172.16.0.1/push').ok).toBe(false);
    expect(validatePushEndpoint('https://192.168.1.10/push').ok).toBe(false);
    expect(validatePushEndpoint('https://169.254.169.254/latest/meta-data').ok).toBe(false);
    expect(validatePushEndpoint('https://[::1]/push').ok).toBe(false);
    expect(validatePushEndpoint('https://user:pass@fcm.googleapis.com/push').ok).toBe(false);
  });

  it('sends aes128gcm POST with VAPID Authorization header', async () => {
    const vapid = await generateVapidPair();
    const receiverKp = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
    const uaPub = new Uint8Array(await crypto.subtle.exportKey('raw', receiverKp.publicKey));
    const auth = crypto.getRandomValues(new Uint8Array(new ArrayBuffer(16)));

    const fetchMock = vi.fn().mockResolvedValue(new Response('', { status: 201 }));
    const env = { VAPID_PRIVATE_KEY: vapid.privateKeyB64u, EMAIL_FROM: 'alerts@getsunlark.com' } as unknown as Env;

    const result = await sendWebPush(
      env,
      {
        endpoint: 'https://fcm.googleapis.com/fcm/send/test-token',
        p256dh: base64UrlEncode(uaPub),
        auth: base64UrlEncode(auth),
      },
      { title: 'Hello', body: 'World', navigate: '/portal' },
      { fetchImpl: fetchMock as unknown as typeof fetch }
    );

    expect(result).toEqual({ ok: true, status: 201, gone: false });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [, init] = fetchMock.mock.calls[0]!;
    expect(init.method).toBe('POST');
    expect(init.headers['Content-Encoding']).toBe('aes128gcm');
    expect(init.headers.TTL).toBe('86400');
    expect(init.headers.Authorization).toMatch(/^vapid t=[^,]+, k=/);
  });
});

describe('notifyUserPush scoping and 404/410 auto-pruning', () => {
  it('only sends to matching org+user, updates lastUsedAt on success, and prunes 404/410 subscriptions', async () => {
    const vapid = await generateVapidPair();
    const receiverKp = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
    const uaPub = base64UrlEncode(new Uint8Array(await crypto.subtle.exportKey('raw', receiverKp.publicKey)));
    const auth = base64UrlEncode(crypto.getRandomValues(new Uint8Array(new ArrayBuffer(16))));

    const db = createInMemoryPushDb([
      {
        id: 'sub-ok',
        organizationId: 'org-1',
        userId: 'user-1',
        endpoint: 'https://fcm.googleapis.com/fcm/send/ok',
        p256dh: uaPub,
        auth,
        userAgent: 'Android Chrome',
        platform: 'android',
        declarativeSupported: false,
        createdAt: '2026-01-01T00:00:00.000Z',
        lastUsedAt: null,
      },
      {
        id: 'sub-410',
        organizationId: 'org-1',
        userId: 'user-1',
        endpoint: 'https://web.push.apple.com/gone-410',
        p256dh: uaPub,
        auth,
        userAgent: 'iPhone Safari',
        platform: 'ios',
        declarativeSupported: true,
        createdAt: '2026-01-01T00:00:00.000Z',
        lastUsedAt: null,
      },
      {
        id: 'sub-404',
        organizationId: 'org-1',
        userId: 'user-1',
        endpoint: 'https://updates.push.services.mozilla.com/gone-404',
        p256dh: uaPub,
        auth,
        userAgent: 'Firefox Desktop',
        platform: 'desktop',
        declarativeSupported: false,
        createdAt: '2026-01-01T00:00:00.000Z',
        lastUsedAt: null,
      },
      {
        id: 'sub-other-org',
        organizationId: 'org-2',
        userId: 'user-1',
        endpoint: 'https://fcm.googleapis.com/fcm/send/other-org',
        p256dh: uaPub,
        auth,
        userAgent: 'Android Chrome',
        platform: 'android',
        declarativeSupported: false,
        createdAt: '2026-01-01T00:00:00.000Z',
        lastUsedAt: null,
      },
      {
        id: 'sub-other-user',
        organizationId: 'org-1',
        userId: 'user-2',
        endpoint: 'https://fcm.googleapis.com/fcm/send/other-user',
        p256dh: uaPub,
        auth,
        userAgent: 'Android Chrome',
        platform: 'android',
        declarativeSupported: false,
        createdAt: '2026-01-01T00:00:00.000Z',
        lastUsedAt: null,
      },
    ]);

    const fetchMock = vi.fn().mockImplementation(async (url: string) => {
      if (url.endsWith('/gone-410')) return new Response('', { status: 410 });
      if (url.endsWith('/gone-404')) return new Response('', { status: 404 });
      return new Response('', { status: 201 });
    });

    const env = { VAPID_PRIVATE_KEY: vapid.privateKeyB64u } as unknown as Env;
    const summary = await notifyUserPush(
      env,
      db as unknown as Parameters<typeof notifyUserPush>[1],
      'org-1',
      'user-1',
      { title: 'Pickup Alert', body: 'Ready for pickup.', navigate: '/portal' },
      { fetchImpl: fetchMock as unknown as typeof fetch }
    );

    expect(summary).toEqual({ configured: true, attempted: 3, sent: 1, failed: 2, pruned: 2 });
    const remainingIds = db.rows.map((r) => r.id).sort();
    expect(remainingIds).toEqual(['sub-ok', 'sub-other-org', 'sub-other-user']);
    const okRow = db.rows.find((r) => r.id === 'sub-ok')!;
    expect(typeof okRow.lastUsedAt).toBe('string');
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });
});

vi.mock('@/lib/web-push', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/web-push')>();
  return {
    ...actual,
    getPushDb: vi.fn((d1: unknown) => d1),
  };
});

describe('/api/portal/push-subscription API route', () => {
  it('returns 401 for unauthenticated GET, POST, and DELETE requests', async () => {
    const locals = { runtime: { env: {} } };
    expect((await GET({ locals } as unknown as Parameters<typeof GET>[0])).status).toBe(401);
    expect(
      (
        await POST({
          request: new Request('https://sunlark.test/api/portal/push-subscription', {
            method: 'POST',
            body: JSON.stringify({}),
          }),
          locals,
        } as unknown as Parameters<typeof POST>[0])
      ).status
    ).toBe(401);
    expect(
      (
        await DELETE({
          request: new Request('https://sunlark.test/api/portal/push-subscription', {
            method: 'DELETE',
            body: JSON.stringify({ id: 'x' }),
          }),
          url: new URL('https://sunlark.test/api/portal/push-subscription'),
          locals,
        } as unknown as Parameters<typeof DELETE>[0])
      ).status
    ).toBe(401);
  });

  it('rejects non-HTTPS and private IP endpoints on POST and never leaks p256dh/auth on GET', async () => {
    const vapid = await generateVapidPair();
    const receiverKp = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
    const uaPub = base64UrlEncode(new Uint8Array(await crypto.subtle.exportKey('raw', receiverKp.publicKey)));
    const auth = base64UrlEncode(crypto.getRandomValues(new Uint8Array(new ArrayBuffer(16))));

    const db = createInMemoryPushDb();
    const locals = {
      user: { id: 'user-a' },
      organization: { id: 'org-a' },
      runtime: {
        env: {
          DB: db,
          VAPID_PRIVATE_KEY: vapid.privateKeyB64u,
        },
      },
    };

    // Reject HTTP endpoint
    const httpRes = await POST({
      request: new Request('https://sunlark.test/api/portal/push-subscription', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          endpoint: 'http://fcm.googleapis.com/fcm/send/insecure',
          keys: { p256dh: uaPub, auth },
        }),
      }),
      locals,
    } as unknown as Parameters<typeof POST>[0]);
    expect(httpRes.status).toBe(400);

    // Reject private IP endpoint
    const ssrfRes = await POST({
      request: new Request('https://sunlark.test/api/portal/push-subscription', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          endpoint: 'https://192.168.1.50/push',
          keys: { p256dh: uaPub, auth },
        }),
      }),
      locals,
    } as unknown as Parameters<typeof POST>[0]);
    expect(ssrfRes.status).toBe(400);

    // Accept valid HTTPS endpoint
    const okRes = await POST({
      request: new Request('https://sunlark.test/api/portal/push-subscription', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'user-agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_4 like Mac OS X)',
        },
        body: JSON.stringify({
          endpoint: 'https://web.push.apple.com/secret-token-123',
          keys: { p256dh: uaPub, auth },
          declarativeSupported: true,
        }),
      }),
      locals,
    } as unknown as Parameters<typeof POST>[0]);
    expect(okRes.status).toBe(200);
    const okBody = (await okRes.json()) as { subscription: Record<string, unknown> };
    expect(okBody.subscription.platform).toBe('ios');
    expect(okBody.subscription.declarativeSupported).toBe(true);
    expect(okBody.subscription.endpointHost).toBe('web.push.apple.com');
    expect('p256dh' in okBody.subscription).toBe(false);
    expect('auth' in okBody.subscription).toBe(false);
    expect('endpoint' in okBody.subscription).toBe(false);

    // GET never exposes secrets
    const getRes = await GET({ locals } as unknown as Parameters<typeof GET>[0]);
    expect(getRes.status).toBe(200);
    const getBody = (await getRes.json()) as {
      configured: boolean;
      publicKey: string;
      subscriptions: Array<Record<string, unknown>>;
    };
    expect(getBody.configured).toBe(true);
    expect(getBody.publicKey).toBe(vapid.publicKeyB64u);
    expect(getBody.subscriptions).toHaveLength(1);
    const serialized = JSON.stringify(getBody.subscriptions);
    expect(serialized).not.toContain(uaPub);
    expect(serialized).not.toContain(auth);
    expect(serialized).not.toContain('secret-token-123');
    expect(getBody.subscriptions[0]!.endpointHost).toBe('web.push.apple.com');

    // DELETE strictly scoped to org+user
    const delOther = await DELETE({
      request: new Request('https://sunlark.test/api/portal/push-subscription', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: getBody.subscriptions[0]!.id }),
      }),
      url: new URL('https://sunlark.test/api/portal/push-subscription'),
      locals: { ...locals, organization: { id: 'org-b' } },
    } as unknown as Parameters<typeof DELETE>[0]);
    expect(((await delOther.json()) as { deleted: number }).deleted).toBe(0);

    const delOwn = await DELETE({
      request: new Request('https://sunlark.test/api/portal/push-subscription', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: getBody.subscriptions[0]!.id }),
      }),
      url: new URL('https://sunlark.test/api/portal/push-subscription'),
      locals,
    } as unknown as Parameters<typeof DELETE>[0]);
    expect(((await delOwn.json()) as { deleted: number }).deleted).toBe(1);
  });
});
