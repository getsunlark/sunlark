import { and, eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/d1';
import * as pushSchema from '@/db/push-schema';
import { pushSubscriptions, type PushPlatform } from '@/db/push-schema';
import { fetchWithTimeout } from '@/lib/http';

// ============================================================================
// ZERO-DEPENDENCY, WORKERS-NATIVE W3C WEB PUSH
// RFC 8030 (Push) + RFC 8291 (aes128gcm) + RFC 8292 (VAPID ES256)
// + Safari 18.4+ Declarative Web Push envelope
// ============================================================================

const RECORD_SIZE = 4096;
const AUTH_TAG_BYTES = 16;
const DELIMITER_FINAL = 0x02;
const MAX_PLAINTEXT_BYTES = RECORD_SIZE - 1 - AUTH_TAG_BYTES; // 4079 bytes
const DEFAULT_TTL_SECONDS = 86400; // 24h
const DEFAULT_VAPID_EXP_SECONDS = 12 * 60 * 60; // 12h (RFC 8292 max is 24h)
const DEFAULT_NAVIGATE_PATH = '/portal';

const textEncoder = new TextEncoder();

// NIST P-256 (secp256r1) domain parameters
const P256_P = 0xffffffff00000001000000000000000000000000ffffffffffffffffffffffffn;
const P256_N = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
const P256_GX = 0x6b17d1f2e12c4247f8bce6e563a440f277037d812deb33a0f4a13945d898c296n;
const P256_GY = 0x4fe342e2fe1a7f9b8ee7eb4a7c0f9e162bce33576b315ececbb6406837bf51f5n;

type JacobianPoint = readonly [bigint, bigint, bigint];
const INFINITY: JacobianPoint = [0n, 1n, 0n];

function mod(value: bigint, m: bigint = P256_P): bigint {
  const r = value % m;
  return r >= 0n ? r : r + m;
}

function modPow(base: bigint, exp: bigint, m: bigint = P256_P): bigint {
  let result = 1n;
  let b = mod(base, m);
  let e = exp;
  while (e > 0n) {
    if (e & 1n) result = (result * b) % m;
    b = (b * b) % m;
    e >>= 1n;
  }
  return result;
}

function pointDouble([x1, y1, z1]: JacobianPoint): JacobianPoint {
  if (y1 === 0n || z1 === 0n) return INFINITY;
  const delta = mod(z1 * z1);
  const gamma = mod(y1 * y1);
  const beta = mod(x1 * gamma);
  const alpha = mod(3n * (x1 - delta) * (x1 + delta));
  const x3 = mod(alpha * alpha - 8n * beta);
  const z3 = mod((y1 + z1) * (y1 + z1) - gamma - delta);
  const y3 = mod(alpha * (4n * beta - x3) - 8n * gamma * gamma);
  return [x3, y3, z3];
}

function pointAdd(p1: JacobianPoint, p2: JacobianPoint): JacobianPoint {
  const [x1, y1, z1] = p1;
  const [x2, y2, z2] = p2;
  if (z1 === 0n) return p2;
  if (z2 === 0n) return p1;

  const z1z1 = mod(z1 * z1);
  const z2z2 = mod(z2 * z2);
  const u1 = mod(x1 * z2z2);
  const u2 = mod(x2 * z1z1);
  const s1 = mod(y1 * z2 * z2z2);
  const s2 = mod(y2 * z1 * z1z1);

  if (u1 === u2) {
    return s1 === s2 ? pointDouble(p1) : INFINITY;
  }

  const h = mod(u2 - u1);
  const i = mod(4n * h * h);
  const j = mod(h * i);
  const r = mod(2n * (s2 - s1));
  const v = mod(u1 * i);
  const x3 = mod(r * r - j - 2n * v);
  const y3 = mod(r * (v - x3) - 2n * s1 * j);
  const z3 = mod(((z1 + z2) * (z1 + z2) - z1z1 - z2z2) * h);
  return [x3, y3, z3];
}

function bytesToBigInt(bytes: Uint8Array): bigint {
  let result = 0n;
  for (let i = 0; i < bytes.length; i++) {
    result = (result << 8n) | BigInt(bytes[i]!);
  }
  return result;
}

function bigIntTo32Bytes(value: bigint): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(new ArrayBuffer(32));
  let v = value;
  for (let i = 31; i >= 0; i--) {
    out[i] = Number(v & 0xffn);
    v >>= 8n;
  }
  return out;
}

/**
 * Pure-TypeScript NIST P-256 scalar multiplication k * G returning affine coordinates
 * and the 65-byte uncompressed point (0x04 || x || y).
 */
export function deriveP256PublicKeyFromPrivate(privateKeyBytes: Uint8Array): {
  x: Uint8Array<ArrayBuffer>;
  y: Uint8Array<ArrayBuffer>;
  uncompressed: Uint8Array<ArrayBuffer>;
} {
  if (privateKeyBytes.byteLength !== 32) {
    throw new Error(`Invalid P-256 private key length: expected 32 bytes, got ${privateKeyBytes.byteLength}`);
  }
  const k = bytesToBigInt(privateKeyBytes);
  if (k <= 0n || k >= P256_N) {
    throw new Error('Invalid P-256 private key scalar: out of curve order range');
  }

  let acc: JacobianPoint = INFINITY;
  let addend: JacobianPoint = [P256_GX, P256_GY, 1n];
  let scalar = k;
  while (scalar > 0n) {
    if (scalar & 1n) acc = pointAdd(acc, addend);
    addend = pointDouble(addend);
    scalar >>= 1n;
  }

  const [xJ, yJ, zJ] = acc;
  if (zJ === 0n) {
    throw new Error('Derived P-256 public key is the point at infinity');
  }

  const zInv = modPow(zJ, P256_P - 2n);
  const zInv2 = mod(zInv * zInv);
  const zInv3 = mod(zInv2 * zInv);
  const x = bigIntTo32Bytes(mod(xJ * zInv2));
  const y = bigIntTo32Bytes(mod(yJ * zInv3));

  const uncompressed = new Uint8Array(new ArrayBuffer(65));
  uncompressed[0] = 0x04;
  uncompressed.set(x, 1);
  uncompressed.set(y, 33);

  return { x, y, uncompressed };
}

// ============================================================================
// BASE64URL & BINARY HELPERS
// ============================================================================

export function base64UrlEncode(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function base64UrlDecode(input: string): Uint8Array<ArrayBuffer> {
  if (typeof input !== 'string' || input.length === 0) {
    throw new Error('Invalid base64url string');
  }
  if (!/^[A-Za-z0-9\-_]+={0,2}$/.test(input)) {
    throw new Error('Base64url string contains invalid characters');
  }
  const normalized = input.replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
  const binary = atob(padded);
  const out = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function concatBytes(...arrays: Uint8Array[]): Uint8Array<ArrayBuffer> {
  let total = 0;
  for (const arr of arrays) total += arr.byteLength;
  const out = new Uint8Array(new ArrayBuffer(total));
  let offset = 0;
  for (const arr of arrays) {
    out.set(arr, offset);
    offset += arr.byteLength;
  }
  return out;
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  let diff = 0;
  for (let i = 0; i < a.byteLength; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}

function readOptionalEnv(env: Env, key: string): string | undefined {
  const raw = (env as unknown as Record<string, string | undefined>)[key];
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  return trimmed.length > 0 ? trimmed : undefined;
}

// ============================================================================
// DRIZZLE HELPER (standalone until src/db/index.ts wires push-schema)
// ============================================================================

export function getPushDb(d1: D1Database) {
  return drizzle(d1, { schema: pushSchema });
}

export type PushDb = ReturnType<typeof getPushDb>;

// ============================================================================
// VAPID CONFIGURATION
// ============================================================================

export interface VapidConfig {
  privateKeyB64u: string;
  publicKeyB64u: string;
  subject: string;
}

function parseUncompressedPublicKey(b64u: string): Uint8Array<ArrayBuffer> {
  const bytes = base64UrlDecode(b64u);
  if (bytes.byteLength !== 65 || bytes[0] !== 0x04) {
    throw new Error('Invalid VAPID public key: expected 65-byte uncompressed P-256 point');
  }
  return bytes;
}

function resolveVapidSubject(env: Env): string {
  const explicit = readOptionalEnv(env, 'VAPID_SUBJECT');
  if (explicit) {
    if (explicit.startsWith('mailto:') || explicit.startsWith('https://')) {
      return explicit;
    }
    throw new Error('VAPID_SUBJECT must start with mailto: or https://');
  }
  const emailFrom = readOptionalEnv(env, 'EMAIL_FROM') || 'notices@getsunlark.com';
  return emailFrom.startsWith('mailto:') ? emailFrom : `mailto:${emailFrom}`;
}

export function getVapidConfig(env: Env): VapidConfig | null {
  const privateKeyRaw = readOptionalEnv(env, 'VAPID_PRIVATE_KEY');
  const publicKeyOverrideRaw = readOptionalEnv(env, 'VAPID_PUBLIC_KEY');

  if (!privateKeyRaw) {
    return null;
  }

  const privateBytes = base64UrlDecode(privateKeyRaw);
  const derived = deriveP256PublicKeyFromPrivate(privateBytes);
  const derivedPublicB64u = base64UrlEncode(derived.uncompressed);

  if (publicKeyOverrideRaw) {
    const overrideBytes = parseUncompressedPublicKey(publicKeyOverrideRaw);
    if (!bytesEqual(overrideBytes, derived.uncompressed)) {
      throw new Error('VAPID_PUBLIC_KEY does not match the public key derived from VAPID_PRIVATE_KEY');
    }
    return {
      privateKeyB64u: base64UrlEncode(privateBytes),
      publicKeyB64u: base64UrlEncode(overrideBytes),
      subject: resolveVapidSubject(env),
    };
  }

  return {
    privateKeyB64u: base64UrlEncode(privateBytes),
    publicKeyB64u: derivedPublicB64u,
    subject: resolveVapidSubject(env),
  };
}

/**
 * Returns the unpadded base64url-encoded 65-byte uncompressed P-256 VAPID public key,
 * or null if Web Push is not configured.
 */
export function getVapidPublicKey(env: Env): string | null {
  const publicKeyOverrideRaw = readOptionalEnv(env, 'VAPID_PUBLIC_KEY');
  const privateKeyRaw = readOptionalEnv(env, 'VAPID_PRIVATE_KEY');

  if (!privateKeyRaw) {
    if (!publicKeyOverrideRaw) return null;
    const overrideBytes = parseUncompressedPublicKey(publicKeyOverrideRaw);
    return base64UrlEncode(overrideBytes);
  }

  const config = getVapidConfig(env);
  return config ? config.publicKeyB64u : null;
}

// ============================================================================
// ENDPOINT, KEY, AND PLATFORM VALIDATION
// ============================================================================

function isBlockedIpv4(octets: number[]): boolean {
  const [a, b] = octets;
  if (a === undefined || b === undefined) return true;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 private
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 private
  if (a === 192 && b === 0 && octets[2] === 2) return true; // TEST-NET-1
  if (a >= 224) return true; // multicast & reserved
  return false;
}

function isBlockedIpv6(rawHost: string): boolean {
  const host = rawHost.replace(/^\[|\]$/g, '').toLowerCase();
  if (host === '::' || host === '::1') return true;
  if (host.startsWith('fc') || host.startsWith('fd')) return true; // fc00::/7 ULA
  if (/^fe[89ab]/.test(host)) return true; // fe80::/10 link-local
  // IPv4-mapped IPv6 addresses (e.g., ::ffff:127.0.0.1 or ::ffff:7f00:1)
  const v4MappedDotted = host.match(/^::ffff:(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4MappedDotted) {
    const octets = v4MappedDotted.slice(1).map((part) => Number.parseInt(part, 10));
    return isBlockedIpv4(octets);
  }
  if (host.startsWith('::ffff:')) {
    return true;
  }
  return false;
}

export function validatePushEndpoint(
  endpoint: string
): { ok: true; url: URL } | { ok: false; error: string } {
  if (typeof endpoint !== 'string' || endpoint.trim().length === 0) {
    return { ok: false, error: 'Push endpoint is required.' };
  }
  if (endpoint.length > 2048) {
    return { ok: false, error: 'Push endpoint URL is too long.' };
  }

  let url: URL;
  try {
    url = new URL(endpoint.trim());
  } catch {
    return { ok: false, error: 'Push endpoint must be a valid URL.' };
  }

  if (url.protocol !== 'https:') {
    return { ok: false, error: 'Push endpoint must use HTTPS.' };
  }
  if (url.username || url.password) {
    return { ok: false, error: 'Push endpoint must not include credentials.' };
  }

  const hostname = url.hostname.toLowerCase().replace(/\.+$/, '');
  if (!hostname) {
    return { ok: false, error: 'Push endpoint must include a hostname.' };
  }
  if (
    hostname === 'localhost' ||
    hostname.endsWith('.localhost') ||
    hostname.endsWith('.local') ||
    hostname.endsWith('.internal')
  ) {
    return { ok: false, error: 'Push endpoint cannot target local or internal hosts.' };
  }

  if (hostname.includes(':')) {
    if (isBlockedIpv6(hostname)) {
      return { ok: false, error: 'Push endpoint cannot target private or loopback IPv6 addresses.' };
    }
  } else {
    const ipv4Match = hostname.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
    if (ipv4Match) {
      const octets = ipv4Match.slice(1).map((part) => Number.parseInt(part, 10));
      if (octets.some((o) => o < 0 || o > 255) || isBlockedIpv4(octets)) {
        return { ok: false, error: 'Push endpoint cannot target private or loopback IPv4 addresses.' };
      }
    }
  }

  return { ok: true, url };
}

export function validatePushSubscriptionKeys(keys: {
  p256dh: string;
  auth: string;
}): { ok: true; p256dh: Uint8Array<ArrayBuffer>; auth: Uint8Array<ArrayBuffer> } | { ok: false; error: string } {
  let p256dh: Uint8Array<ArrayBuffer>;
  let auth: Uint8Array<ArrayBuffer>;
  try {
    p256dh = base64UrlDecode(keys.p256dh);
  } catch {
    return { ok: false, error: 'Invalid p256dh key encoding.' };
  }
  if (p256dh.byteLength !== 65 || p256dh[0] !== 0x04) {
    return { ok: false, error: 'Invalid p256dh key: must be a 65-byte uncompressed P-256 public key.' };
  }

  try {
    auth = base64UrlDecode(keys.auth);
  } catch {
    return { ok: false, error: 'Invalid auth secret encoding.' };
  }
  if (auth.byteLength !== 16) {
    return { ok: false, error: 'Invalid auth secret: must be 16 bytes.' };
  }

  return { ok: true, p256dh, auth };
}

export function detectPushPlatform(userAgent: string | null | undefined): PushPlatform {
  if (!userAgent) return 'unknown';
  const ua = userAgent.toLowerCase();
  if (/iphone|ipad|ipod/.test(ua)) return 'ios';
  if (/android/.test(ua)) return 'android';
  if (/windows nt|macintosh|mac os x|linux|cros|x11/.test(ua)) return 'desktop';
  return 'unknown';
}

// ============================================================================
// SAFARI 18.4+ DECLARATIVE WEB PUSH PAYLOAD
// ============================================================================

export interface PushNotificationInput {
  title: string;
  body: string;
  navigate?: string;
  tag?: string;
  silent?: boolean;
  appBadge?: number;
}

export interface DeclarativePushPayload {
  web_push: 8030;
  notification: {
    title: string;
    body: string;
    navigate: string;
    tag?: string;
    silent?: boolean;
    app_badge?: number;
  };
}

export function validateNavigateTarget(navigate: string): string {
  const trimmed = navigate.trim();
  if (!trimmed) {
    throw new Error('Notification navigate target cannot be empty.');
  }
  // Reject control characters or backslashes (browser normalization tricks)
  if (/[\u0000-\u001f\u007f\\]/.test(trimmed)) {
    throw new Error('Notification navigate target contains invalid characters.');
  }

  // Relative same-origin path (reject protocol-relative '//...')
  if (trimmed.startsWith('/')) {
    if (trimmed.startsWith('//')) {
      throw new Error('Protocol-relative navigate URLs are not allowed.');
    }
    return trimmed;
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('Notification navigate target must be a relative path or HTTPS URL.');
  }
  if (parsed.protocol !== 'https:') {
    throw new Error(`Unsafe notification navigate protocol: ${parsed.protocol}`);
  }
  return parsed.toString();
}

export function buildPushPayload(input: PushNotificationInput): DeclarativePushPayload {
  const title = input.title.trim();
  const body = input.body.trim();
  if (!title) throw new Error('Push notification title is required.');
  if (!body) throw new Error('Push notification body is required.');

  const navigate = validateNavigateTarget(input.navigate ?? DEFAULT_NAVIGATE_PATH);

  const notification: DeclarativePushPayload['notification'] = {
    title,
    body,
    navigate,
  };

  if (typeof input.tag === 'string' && input.tag.trim().length > 0) {
    notification.tag = input.tag.trim();
  }
  if (typeof input.silent === 'boolean') {
    notification.silent = input.silent;
  }
  if (typeof input.appBadge === 'number' && Number.isInteger(input.appBadge) && input.appBadge >= 0) {
    notification.app_badge = input.appBadge;
  }

  return {
    web_push: 8030,
    notification,
  };
}

// ============================================================================
// RFC 8291 aes128gcm PAYLOAD ENCRYPTION
// ============================================================================

export interface PushSubscriptionKeys {
  p256dh: string;
  auth: string;
}

export async function encryptWebPushPayload(
  plaintext: string | Uint8Array,
  subscription: PushSubscriptionKeys
): Promise<Uint8Array<ArrayBuffer>> {
  const keyValidation = validatePushSubscriptionKeys(subscription);
  if (!keyValidation.ok) {
    throw new Error(keyValidation.error);
  }
  const { p256dh: uaPublicBytes, auth: authSecret } = keyValidation;

  const plaintextBytes =
    typeof plaintext === 'string'
      ? textEncoder.encode(plaintext)
      : new Uint8Array(plaintext.slice());

  if (plaintextBytes.byteLength > MAX_PLAINTEXT_BYTES) {
    throw new Error(
      `Web Push payload too large (${plaintextBytes.byteLength} bytes; max ${MAX_PLAINTEXT_BYTES} bytes)`
    );
  }

  // Generate ephemeral application server (as) ECDH P-256 keypair
  const asKeyPair = await crypto.subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' },
    true,
    ['deriveBits']
  );
  const asPublicRaw = new Uint8Array(await crypto.subtle.exportKey('raw', asKeyPair.publicKey));

  // Import receiver (ua) public key & compute ECDH shared secret
  const uaPublicKey = await crypto.subtle.importKey(
    'raw',
    uaPublicBytes,
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    []
  );
  const ecdhSecret = new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: 'ECDH', public: uaPublicKey },
      asKeyPair.privateKey,
      256
    )
  );

  // Random 16-byte salt
  const salt = crypto.getRandomValues(new Uint8Array(new ArrayBuffer(16)));

  // Step 1: PRK_key = HMAC-SHA-256(auth_secret, ecdh_secret)
  //         IKM = HKDF-Expand(PRK_key, "WebPush: info\0" || ua_public || as_public, 32)
  const keyInfo = concatBytes(textEncoder.encode('WebPush: info\0'), uaPublicBytes, asPublicRaw);
  const ecdhHkdfKey = await crypto.subtle.importKey('raw', ecdhSecret, 'HKDF', false, ['deriveBits']);
  const ikm = new Uint8Array(
    await crypto.subtle.deriveBits(
      {
        name: 'HKDF',
        hash: 'SHA-256',
        salt: authSecret,
        info: keyInfo,
      },
      ecdhHkdfKey,
      256
    )
  );

  // Step 2: PRK = HMAC-SHA-256(salt, IKM)
  //         CEK = HKDF-Expand(PRK, "Content-Encoding: aes128gcm\0", 16)
  //         NONCE = HKDF-Expand(PRK, "Content-Encoding: nonce\0", 12)
  const ikmHkdfKey = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  const [cekBits, nonceBits] = await Promise.all([
    crypto.subtle.deriveBits(
      {
        name: 'HKDF',
        hash: 'SHA-256',
        salt,
        info: textEncoder.encode('Content-Encoding: aes128gcm\0'),
      },
      ikmHkdfKey,
      128
    ),
    crypto.subtle.deriveBits(
      {
        name: 'HKDF',
        hash: 'SHA-256',
        salt,
        info: textEncoder.encode('Content-Encoding: nonce\0'),
      },
      ikmHkdfKey,
      96
    ),
  ]);

  const cek = await crypto.subtle.importKey(
    'raw',
    cekBits,
    { name: 'AES-GCM', length: 128 },
    false,
    ['encrypt']
  );

  // Single final record: plaintext || 0x02
  const padded = new Uint8Array(new ArrayBuffer(plaintextBytes.byteLength + 1));
  padded.set(plaintextBytes, 0);
  padded[plaintextBytes.byteLength] = DELIMITER_FINAL;

  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: new Uint8Array(nonceBits), tagLength: AUTH_TAG_BYTES * 8 },
      cek,
      padded
    )
  );

  // RFC 8188 header: [16B salt][4B rs=4096 BE][1B idlen=65][65B asPublicKey][ciphertext]
  const header = new Uint8Array(new ArrayBuffer(16 + 4 + 1 + asPublicRaw.byteLength));
  header.set(salt, 0);
  const view = new DataView(header.buffer);
  view.setUint32(16, RECORD_SIZE, false);
  header[20] = asPublicRaw.byteLength;
  header.set(asPublicRaw, 21);

  return concatBytes(header, ciphertext);
}

// ============================================================================
// RFC 8292 VAPID ES256 JWT SIGNING
// ============================================================================

export async function signVapidJwt(
  endpointOrigin: string,
  vapidKeys: { privateKeyB64u: string; publicKeyB64u?: string },
  subject: string
): Promise<{ authorization: string; cryptoKey?: string }> {
  let origin: string;
  try {
    const parsed = new URL(endpointOrigin);
    if (parsed.protocol !== 'https:') {
      throw new Error('VAPID audience origin must use HTTPS.');
    }
    origin = parsed.origin;
  } catch (err) {
    if (err instanceof Error && err.message.includes('HTTPS')) throw err;
    throw new Error('Invalid VAPID audience origin URL.');
  }

  if (!subject.startsWith('mailto:') && !subject.startsWith('https://')) {
    throw new Error('VAPID subject must start with mailto: or https://');
  }

  const privateBytes = base64UrlDecode(vapidKeys.privateKeyB64u);
  const derived = deriveP256PublicKeyFromPrivate(privateBytes);
  const derivedPubB64u = base64UrlEncode(derived.uncompressed);

  if (vapidKeys.publicKeyB64u) {
    const providedPubBytes = parseUncompressedPublicKey(vapidKeys.publicKeyB64u);
    if (!bytesEqual(providedPubBytes, derived.uncompressed)) {
      throw new Error('Provided VAPID public key does not match private key.');
    }
  }

  const signingKey = await crypto.subtle.importKey(
    'jwk',
    {
      kty: 'EC',
      crv: 'P-256',
      d: base64UrlEncode(privateBytes),
      x: base64UrlEncode(derived.x),
      y: base64UrlEncode(derived.y),
      ext: false,
    },
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign']
  );

  const headerB64u = base64UrlEncode(textEncoder.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const exp = Math.floor(Date.now() / 1000) + DEFAULT_VAPID_EXP_SECONDS;
  const payloadB64u = base64UrlEncode(
    textEncoder.encode(JSON.stringify({ aud: origin, exp, sub: subject }))
  );
  const signingInput = `${headerB64u}.${payloadB64u}`;

  // Web Crypto ECDSA P-256 signature is raw IEEE P1363 (r || s, 64 bytes) — exact JWS ES256 format.
  const signature = new Uint8Array(
    await crypto.subtle.sign(
      { name: 'ECDSA', hash: 'SHA-256' },
      signingKey,
      textEncoder.encode(signingInput)
    )
  );

  const jwt = `${signingInput}.${base64UrlEncode(signature)}`;
  return {
    authorization: `vapid t=${jwt}, k=${derivedPubB64u}`,
  };
}

// ============================================================================
// DELIVERY & PER-USER FAN-OUT
// ============================================================================

export interface PushSubscriptionTarget {
  endpoint: string;
  p256dh: string;
  auth: string;
}

export interface SendWebPushResult {
  ok: boolean;
  status: number;
  gone: boolean;
  error?: string;
}

function normalizePayload(payload: DeclarativePushPayload | PushNotificationInput): DeclarativePushPayload {
  if ('web_push' in payload && payload.web_push === 8030 && 'notification' in payload) {
    // Re-validate navigate even when callers pass a pre-built envelope
    validateNavigateTarget(payload.notification.navigate);
    return payload;
  }
  return buildPushPayload(payload as PushNotificationInput);
}

export async function sendWebPush(
  env: Env,
  subscription: PushSubscriptionTarget,
  payload: DeclarativePushPayload | PushNotificationInput,
  options?: { ttlSeconds?: number; fetchImpl?: typeof fetch }
): Promise<SendWebPushResult> {
  let vapid: VapidConfig | null;
  try {
    vapid = getVapidConfig(env);
  } catch (err) {
    return {
      ok: false,
      status: 0,
      gone: false,
      error: err instanceof Error ? err.message : 'Invalid VAPID configuration',
    };
  }

  if (!vapid) {
    return {
      ok: false,
      status: 0,
      gone: false,
      error: 'Web Push VAPID key is not configured',
    };
  }

  const endpointCheck = validatePushEndpoint(subscription.endpoint);
  if (!endpointCheck.ok) {
    return { ok: false, status: 0, gone: false, error: endpointCheck.error };
  }

  let bodyBytes: Uint8Array<ArrayBuffer>;
  let authHeader: string;
  try {
    const normalized = normalizePayload(payload);
    const json = JSON.stringify(normalized);
    bodyBytes = await encryptWebPushPayload(json, subscription);
    const signed = await signVapidJwt(endpointCheck.url.origin, vapid, vapid.subject);
    authHeader = signed.authorization;
  } catch (err) {
    return {
      ok: false,
      status: 0,
      gone: false,
      error: err instanceof Error ? err.message : 'Failed to prepare Web Push request',
    };
  }

  const ttl = options?.ttlSeconds ?? DEFAULT_TTL_SECONDS;

  try {
    const res = await fetchWithTimeout(
      endpointCheck.url.toString(),
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/octet-stream',
          'Content-Encoding': 'aes128gcm',
          TTL: String(ttl),
          Urgency: 'normal',
          Authorization: authHeader,
        },
        body: bodyBytes,
      },
      15_000,
      options?.fetchImpl
    );

    const gone = res.status === 404 || res.status === 410;
    return {
      ok: res.ok,
      status: res.status,
      gone,
      ...(res.ok ? {} : { error: `Push service responded with HTTP ${res.status}` }),
    };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      gone: false,
      error: err instanceof Error ? err.message : 'Network error sending Web Push',
    };
  }
}

export interface NotifyUserPushResult {
  configured: boolean;
  attempted: number;
  sent: number;
  failed: number;
  pruned: number;
}

export async function notifyUserPush(
  env: Env,
  db: PushDb,
  orgId: string,
  userId: string,
  payload: DeclarativePushPayload | PushNotificationInput,
  options?: { ttlSeconds?: number; fetchImpl?: typeof fetch }
): Promise<NotifyUserPushResult> {
  const vapid = getVapidConfig(env);
  if (!vapid) {
    return { configured: false, attempted: 0, sent: 0, failed: 0, pruned: 0 };
  }

  const subs = await db
    .select()
    .from(pushSubscriptions)
    .where(and(eq(pushSubscriptions.organizationId, orgId), eq(pushSubscriptions.userId, userId)));

  if (subs.length === 0) {
    return { configured: true, attempted: 0, sent: 0, failed: 0, pruned: 0 };
  }

  const normalized = normalizePayload(payload);
  const outcomes = await Promise.allSettled(
    subs.map(async (sub) => ({
      sub,
      result: await sendWebPush(
        env,
        { endpoint: sub.endpoint, p256dh: sub.p256dh, auth: sub.auth },
        normalized,
        options
      ),
    }))
  );

  let sent = 0;
  let failed = 0;
  let pruned = 0;
  const now = new Date().toISOString();

  await Promise.allSettled(
    outcomes.map(async (outcome) => {
      if (outcome.status === 'rejected') {
        failed += 1;
        return;
      }
      const { sub, result } = outcome.value;
      if (result.ok) {
        sent += 1;
        await db
          .update(pushSubscriptions)
          .set({ lastUsedAt: now })
          .where(
            and(
              eq(pushSubscriptions.id, sub.id),
              eq(pushSubscriptions.organizationId, orgId),
              eq(pushSubscriptions.userId, userId)
            )
          );
      } else if (result.gone) {
        failed += 1;
        pruned += 1;
        await db
          .delete(pushSubscriptions)
          .where(
            and(
              eq(pushSubscriptions.id, sub.id),
              eq(pushSubscriptions.organizationId, orgId),
              eq(pushSubscriptions.userId, userId)
            )
          );
      } else {
        failed += 1;
      }
    })
  );

  return {
    configured: true,
    attempted: subs.length,
    sent,
    failed,
    pruned,
  };
}

export type { PushPlatform };
