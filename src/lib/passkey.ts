import { and, eq, lte } from 'drizzle-orm';
import type { AppDb } from '@/db';
import { session } from '@/db/schema';
import {
  passkeyChallenges,
  type PasskeyChallengePurpose,
  type PasskeyChallengeRow,
} from '@/db/passkey-schema';
import { createAuth } from '@/lib/auth';
import { getWorkerEnv, type WorkerLocals } from '@/lib/cf-env';

// ============================================================================
// CONSTANTS & ERROR TYPE
// ============================================================================

export const COSE_ALG_ES256 = -7;
export const COSE_ALG_RS256 = -257;
export const SUPPORTED_ALGORITHMS = [COSE_ALG_ES256, COSE_ALG_RS256] as const;

export const PASSKEY_CHALLENGE_TTL_MS = 5 * 60 * 1000; // 5 minutes
export const PASSKEY_SESSION_TTL_SECONDS = 7 * 24 * 60 * 60; // 7 days (matches magic-link.ts)

export const AUTH_FLAG_UP = 0x01; // User Present
export const AUTH_FLAG_UV = 0x04; // User Verified
export const AUTH_FLAG_AT = 0x40; // Attested Credential Data included
export const AUTH_FLAG_ED = 0x80; // Extension Data included

export const ALLOWED_TRANSPORTS = [
  'usb',
  'nfc',
  'ble',
  'smart-card',
  'hybrid',
  'internal',
] as const;
export type PasskeyTransport = (typeof ALLOWED_TRANSPORTS)[number];

export class PasskeyError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'PasskeyError';
    this.code = code;
  }
}

// ============================================================================
// ENCODING & CONSTANT-TIME HELPERS
// ============================================================================

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder('utf-8', { fatal: true });

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
    for (let j = 0; j < chunk.length; j++) {
      binary += String.fromCharCode(chunk[j]);
    }
  }
  return btoa(binary);
}

export function base64ToBytes(b64: string): Uint8Array {
  if (typeof b64 !== 'string' || b64.length === 0) {
    throw new PasskeyError('INVALID_BASE64', 'Expected non-empty base64 string.');
  }
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(b64) || b64.length % 4 !== 0) {
    throw new PasskeyError('INVALID_BASE64', 'Invalid base64 encoding.');
  }
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

export function bytesToBase64Url(bytes: Uint8Array): string {
  return bytesToBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function base64UrlToBytes(b64url: string): Uint8Array {
  if (typeof b64url !== 'string' || b64url.length === 0) {
    throw new PasskeyError('INVALID_BASE64URL', 'Expected non-empty base64url string.');
  }
  if (!/^[A-Za-z0-9_-]+$/.test(b64url)) {
    throw new PasskeyError('INVALID_BASE64URL', 'Invalid base64url characters.');
  }
  const remainder = b64url.length % 4;
  if (remainder === 1) {
    throw new PasskeyError('INVALID_BASE64URL', 'Invalid base64url length.');
  }
  const padded = b64url.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - remainder) % 4);
  return base64ToBytes(padded);
}

export function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

export function timingSafeStringEqual(a: string, b: string): boolean {
  return timingSafeEqual(utf8Encoder.encode(a), utf8Encoder.encode(b));
}

export function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

export function generateChallenge(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return bytesToBase64Url(bytes);
}

export function sanitizeTransports(input: unknown): PasskeyTransport[] {
  if (!Array.isArray(input)) return [];
  const allowed = new Set<string>(ALLOWED_TRANSPORTS);
  const out: PasskeyTransport[] = [];
  for (const item of input) {
    if (typeof item === 'string' && allowed.has(item) && !out.includes(item as PasskeyTransport)) {
      out.push(item as PasskeyTransport);
    }
  }
  return out;
}

export function sanitizeDeviceName(input: unknown): string {
  if (typeof input !== 'string') return 'Passkey';
  const cleaned = input.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 64);
  return cleaned.length > 0 ? cleaned : 'Passkey';
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

// ============================================================================
// MINIMAL STRICT CBOR DECODER (RFC 8949 subset for WebAuthn / COSE)
// ============================================================================

export type CborMapKey = number | string;
export type CborValue =
  | number
  | string
  | boolean
  | null
  | undefined
  | Uint8Array
  | CborValue[]
  | Map<CborMapKey, CborValue>;

const MAX_CBOR_DEPTH = 16;

interface CborCursor {
  bytes: Uint8Array;
  view: DataView;
  offset: number;
}

function readUint(cursor: CborCursor, size: number): number {
  if (cursor.offset + size > cursor.bytes.length) {
    throw new PasskeyError('CBOR_TRUNCATED', 'Unexpected end of CBOR input.');
  }
  let value: number;
  if (size === 1) {
    value = cursor.view.getUint8(cursor.offset);
  } else if (size === 2) {
    value = cursor.view.getUint16(cursor.offset, false);
  } else if (size === 4) {
    value = cursor.view.getUint32(cursor.offset, false);
  } else if (size === 8) {
    const big = cursor.view.getBigUint64(cursor.offset, false);
    if (big > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new PasskeyError('CBOR_INT_OVERFLOW', 'CBOR integer exceeds safe JS integer range.');
    }
    value = Number(big);
  } else {
    throw new PasskeyError('CBOR_INVALID', 'Invalid CBOR integer width.');
  }
  cursor.offset += size;
  return value;
}

function readArgument(cursor: CborCursor, addl: number): number {
  if (addl < 24) return addl;
  if (addl === 24) return readUint(cursor, 1);
  if (addl === 25) return readUint(cursor, 2);
  if (addl === 26) return readUint(cursor, 4);
  if (addl === 27) return readUint(cursor, 8);
  if (addl === 31) {
    throw new PasskeyError('CBOR_INDEFINITE', 'Indefinite-length CBOR items are not permitted.');
  }
  throw new PasskeyError('CBOR_RESERVED', `Reserved CBOR additional info: ${addl}.`);
}

function readCborItem(cursor: CborCursor, depth: number): CborValue {
  if (depth > MAX_CBOR_DEPTH) {
    throw new PasskeyError('CBOR_DEPTH', 'CBOR nesting depth exceeded.');
  }
  if (cursor.offset >= cursor.bytes.length) {
    throw new PasskeyError('CBOR_TRUNCATED', 'Unexpected end of CBOR input.');
  }
  const initial = cursor.bytes[cursor.offset++];
  const major = initial >> 5;
  const addl = initial & 0x1f;

  switch (major) {
    case 0: {
      // Unsigned integer
      return readArgument(cursor, addl);
    }
    case 1: {
      // Negative integer: -1 - n
      const arg = readArgument(cursor, addl);
      const neg = -1 - arg;
      if (!Number.isSafeInteger(neg)) {
        throw new PasskeyError('CBOR_INT_OVERFLOW', 'Negative CBOR integer out of safe range.');
      }
      return neg;
    }
    case 2: {
      // Byte string
      const len = readArgument(cursor, addl);
      if (cursor.offset + len > cursor.bytes.length) {
        throw new PasskeyError('CBOR_TRUNCATED', 'Truncated CBOR byte string.');
      }
      const slice = cursor.bytes.slice(cursor.offset, cursor.offset + len);
      cursor.offset += len;
      return slice;
    }
    case 3: {
      // UTF-8 text string
      const len = readArgument(cursor, addl);
      if (cursor.offset + len > cursor.bytes.length) {
        throw new PasskeyError('CBOR_TRUNCATED', 'Truncated CBOR text string.');
      }
      const slice = cursor.bytes.subarray(cursor.offset, cursor.offset + len);
      cursor.offset += len;
      try {
        return utf8Decoder.decode(slice);
      } catch {
        throw new PasskeyError('CBOR_INVALID_UTF8', 'Invalid UTF-8 in CBOR text string.');
      }
    }
    case 4: {
      // Array
      const len = readArgument(cursor, addl);
      if (len > cursor.bytes.length - cursor.offset) {
        throw new PasskeyError('CBOR_TRUNCATED', 'CBOR array length exceeds remaining bytes.');
      }
      const arr: CborValue[] = [];
      for (let i = 0; i < len; i++) {
        arr.push(readCborItem(cursor, depth + 1));
      }
      return arr;
    }
    case 5: {
      // Map
      const len = readArgument(cursor, addl);
      if (len * 2 > cursor.bytes.length - cursor.offset) {
        throw new PasskeyError('CBOR_TRUNCATED', 'CBOR map length exceeds remaining bytes.');
      }
      const map = new Map<CborMapKey, CborValue>();
      for (let i = 0; i < len; i++) {
        const key = readCborItem(cursor, depth + 1);
        if (typeof key !== 'number' && typeof key !== 'string') {
          throw new PasskeyError('CBOR_INVALID_KEY', 'Unsupported CBOR map key type.');
        }
        if (map.has(key)) {
          throw new PasskeyError('CBOR_DUPLICATE_KEY', `Duplicate CBOR map key: ${String(key)}.`);
        }
        const val = readCborItem(cursor, depth + 1);
        map.set(key, val);
      }
      return map;
    }
    case 7: {
      if (addl === 20) return false;
      if (addl === 21) return true;
      if (addl === 22) return null;
      if (addl === 23) return undefined;
      if (addl === 31) {
        throw new PasskeyError('CBOR_INDEFINITE', 'Indefinite-length CBOR break code is not permitted.');
      }
      throw new PasskeyError('CBOR_UNSUPPORTED', `Unsupported CBOR simple/float value (addl=${addl}).`);
    }
    default:
      throw new PasskeyError('CBOR_UNSUPPORTED', `Unsupported CBOR major type: ${major}.`);
  }
}

export function decodeCborPrefix(bytes: Uint8Array): { value: CborValue; bytesRead: number } {
  if (!(bytes instanceof Uint8Array) || bytes.length === 0) {
    throw new PasskeyError('CBOR_EMPTY', 'Empty CBOR input.');
  }
  const cursor: CborCursor = {
    bytes,
    view: new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength),
    offset: 0,
  };
  const value = readCborItem(cursor, 0);
  return { value, bytesRead: cursor.offset };
}

export function decodeCbor(bytes: Uint8Array): CborValue {
  const { value, bytesRead } = decodeCborPrefix(bytes);
  if (bytesRead !== bytes.length) {
    throw new PasskeyError('CBOR_TRAILING', `Unexpected ${bytes.length - bytesRead} trailing byte(s) in CBOR data.`);
  }
  return value;
}

// ============================================================================
// DER -> IEEE P1363 (raw r || s) ECDSA SIGNATURE CONVERSION
// ============================================================================

function readDerLength(bytes: Uint8Array, offset: number): { length: number; bytesRead: number } {
  if (offset >= bytes.length) {
    throw new PasskeyError('INVALID_DER_SIG', 'Truncated DER length.');
  }
  const first = bytes[offset];
  if (first < 0x80) {
    return { length: first, bytesRead: 1 };
  }
  if (first === 0x80) {
    throw new PasskeyError('INVALID_DER_SIG', 'Indefinite DER length is not permitted.');
  }
  const numBytes = first & 0x7f;
  if (numBytes > 2 || offset + 1 + numBytes > bytes.length) {
    throw new PasskeyError('INVALID_DER_SIG', 'Invalid DER length encoding.');
  }
  let length = 0;
  for (let i = 0; i < numBytes; i++) {
    length = (length << 8) | bytes[offset + 1 + i];
  }
  // Enforce canonical minimal DER length encoding
  if (length < 0x80 || (numBytes === 2 && length < 0x100)) {
    throw new PasskeyError('INVALID_DER_SIG', 'Non-canonical DER length encoding.');
  }
  return { length, bytesRead: 1 + numBytes };
}

function readDerIntegerToFixed(
  bytes: Uint8Array,
  offset: number,
  targetSize: number
): { value: Uint8Array; nextOffset: number } {
  if (offset >= bytes.length || bytes[offset] !== 0x02) {
    throw new PasskeyError('INVALID_DER_SIG', 'Expected ASN.1 INTEGER tag (0x02).');
  }
  const { length, bytesRead } = readDerLength(bytes, offset + 1);
  const start = offset + 1 + bytesRead;
  const end = start + length;
  if (length === 0 || end > bytes.length) {
    throw new PasskeyError('INVALID_DER_SIG', 'Invalid ASN.1 INTEGER length.');
  }

  let intBytes = bytes.subarray(start, end);
  // ASN.1 DER INTEGER is signed two's complement; ECDSA r and s must be positive.
  if ((intBytes[0] & 0x80) !== 0) {
    throw new PasskeyError('INVALID_DER_SIG', 'ECDSA signature integer cannot be negative.');
  }
  if (intBytes.length > 1 && intBytes[0] === 0x00) {
    if ((intBytes[1] & 0x80) === 0) {
      throw new PasskeyError('INVALID_DER_SIG', 'Non-canonical leading zero in ASN.1 INTEGER.');
    }
    intBytes = intBytes.subarray(1);
  }
  if (intBytes.length > targetSize) {
    throw new PasskeyError('INVALID_DER_SIG', `ECDSA signature integer exceeds ${targetSize} bytes.`);
  }

  const out = new Uint8Array(targetSize);
  out.set(intBytes, targetSize - intBytes.length);
  return { value: out, nextOffset: end };
}

/**
 * Strictly converts an ASN.1 DER-encoded ECDSA signature (`SEQUENCE { r, s }`)
 * into raw IEEE P1363 format (`r || s`, 64 bytes for P-256) required by Web Crypto.
 */
export function derToP1363(der: Uint8Array, coordinateSize = 32): Uint8Array {
  if (!(der instanceof Uint8Array) || der.length < 8 || der[0] !== 0x30) {
    throw new PasskeyError('INVALID_DER_SIG', 'Signature is not a valid ASN.1 DER SEQUENCE.');
  }
  const { length: seqLen, bytesRead } = readDerLength(der, 1);
  const seqStart = 1 + bytesRead;
  if (seqStart + seqLen !== der.length) {
    throw new PasskeyError('INVALID_DER_SIG', 'DER SEQUENCE length does not match buffer size.');
  }

  const r = readDerIntegerToFixed(der, seqStart, coordinateSize);
  const s = readDerIntegerToFixed(der, r.nextOffset, coordinateSize);
  if (s.nextOffset !== der.length) {
    throw new PasskeyError('INVALID_DER_SIG', 'Unexpected trailing bytes in DER signature.');
  }

  const out = new Uint8Array(coordinateSize * 2);
  out.set(r.value, 0);
  out.set(s.value, coordinateSize);
  return out;
}

// ============================================================================
// COSE PUBLIC KEY -> SPKI BASE64
// ============================================================================

export async function coseKeyToSpki(
  coseMap: Map<CborMapKey, CborValue>
): Promise<{ spkiB64: string; algorithm: number }> {
  const kty = coseMap.get(1);
  const alg = coseMap.get(3);

  if (kty === 2 && alg === COSE_ALG_ES256) {
    const crv = coseMap.get(-1);
    const x = coseMap.get(-2);
    const y = coseMap.get(-3);
    if (crv !== 1) {
      throw new PasskeyError('UNSUPPORTED_CURVE', 'Only P-256 (crv=1) EC2 keys are supported.');
    }
    if (!(x instanceof Uint8Array) || x.length !== 32 || !(y instanceof Uint8Array) || y.length !== 32) {
      throw new PasskeyError('INVALID_COSE_KEY', 'ES256 key requires 32-byte x and y coordinates.');
    }

    const cryptoKey = await crypto.subtle.importKey(
      'jwk',
      {
        kty: 'EC',
        crv: 'P-256',
        x: bytesToBase64Url(x),
        y: bytesToBase64Url(y),
        ext: true,
      },
      { name: 'ECDSA', namedCurve: 'P-256' },
      true,
      ['verify']
    );
    const spki = await crypto.subtle.exportKey('spki', cryptoKey);
    return { spkiB64: bytesToBase64(new Uint8Array(spki)), algorithm: COSE_ALG_ES256 };
  }

  if (kty === 3 && alg === COSE_ALG_RS256) {
    const n = coseMap.get(-1);
    const e = coseMap.get(-2);
    if (!(n instanceof Uint8Array) || n.length < 256 || !(e instanceof Uint8Array) || e.length === 0) {
      throw new PasskeyError('INVALID_COSE_KEY', 'RS256 key requires valid modulus (n >= 2048 bits) and exponent (e).');
    }

    const cryptoKey = await crypto.subtle.importKey(
      'jwk',
      {
        kty: 'RSA',
        alg: 'RS256',
        n: bytesToBase64Url(n),
        e: bytesToBase64Url(e),
        ext: true,
      },
      { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
      true,
      ['verify']
    );
    const spki = await crypto.subtle.exportKey('spki', cryptoKey);
    return { spkiB64: bytesToBase64(new Uint8Array(spki)), algorithm: COSE_ALG_RS256 };
  }

  throw new PasskeyError(
    'UNSUPPORTED_ALGORITHM',
    `Unsupported COSE public key (kty=${String(kty)}, alg=${String(alg)}). Only ES256 (-7) and RS256 (-257) are supported.`
  );
}

// ============================================================================
// AUTHENTICATOR DATA PARSER
// ============================================================================

export interface ParsedAuthData {
  rpIdHash: Uint8Array;
  flags: number;
  userPresent: boolean;
  userVerified: boolean;
  signCount: number;
  aaguid?: Uint8Array;
  credentialId?: Uint8Array;
  cosePublicKey?: Map<CborMapKey, CborValue>;
}

export function parseAuthenticatorData(
  authData: Uint8Array,
  expectAttestedCredential: boolean
): ParsedAuthData {
  if (!(authData instanceof Uint8Array) || authData.length < 37) {
    throw new PasskeyError('INVALID_AUTH_DATA', 'Authenticator data is too short (minimum 37 bytes).');
  }
  const view = new DataView(authData.buffer, authData.byteOffset, authData.byteLength);
  const rpIdHash = authData.slice(0, 32);
  const flags = authData[32];
  const signCount = view.getUint32(33, false);

  const parsed: ParsedAuthData = {
    rpIdHash,
    flags,
    userPresent: (flags & AUTH_FLAG_UP) !== 0,
    userVerified: (flags & AUTH_FLAG_UV) !== 0,
    signCount,
  };

  let offset = 37;

  if (expectAttestedCredential) {
    if ((flags & AUTH_FLAG_AT) === 0) {
      throw new PasskeyError('MISSING_ATTESTED_CRED', 'Registration authenticator data missing AT flag.');
    }
    if (authData.length < offset + 18) {
      throw new PasskeyError('INVALID_AUTH_DATA', 'Truncated attested credential data.');
    }
    parsed.aaguid = authData.slice(offset, offset + 16);
    offset += 16;

    const credIdLen = view.getUint16(offset, false);
    offset += 2;
    if (credIdLen === 0 || offset + credIdLen > authData.length) {
      throw new PasskeyError('INVALID_CREDENTIAL_ID', 'Invalid attested credential ID length.');
    }
    parsed.credentialId = authData.slice(offset, offset + credIdLen);
    offset += credIdLen;

    const coseDecoded = decodeCborPrefix(authData.subarray(offset));
    if (!(coseDecoded.value instanceof Map)) {
      throw new PasskeyError('INVALID_COSE_KEY', 'Attested COSE public key must be a CBOR map.');
    }
    parsed.cosePublicKey = coseDecoded.value;
    offset += coseDecoded.bytesRead;
  }

  if ((flags & AUTH_FLAG_ED) !== 0) {
    const extDecoded = decodeCborPrefix(authData.subarray(offset));
    if (!(extDecoded.value instanceof Map)) {
      throw new PasskeyError('INVALID_EXTENSIONS', 'Authenticator extension data must be a CBOR map.');
    }
    offset += extDecoded.bytesRead;
  }

  if (offset !== authData.length) {
    throw new PasskeyError(
      'INVALID_AUTH_DATA',
      `Unexpected ${authData.length - offset} trailing byte(s) in authenticator data.`
    );
  }

  return parsed;
}

// ============================================================================
// RP CONFIG & CLIENT DATA
// ============================================================================

export interface RpConfig {
  rpId: string;
  origin: string;
  rpName: string;
}

export function resolveRpConfig(env: Env, requestUrl: URL): RpConfig {
  const envMap = env as unknown as Record<string, string | undefined>;
  const isLocal = requestUrl.hostname === 'localhost' || requestUrl.hostname === '127.0.0.1';
  if (isLocal) {
    return {
      rpId: requestUrl.hostname,
      origin: requestUrl.origin,
      rpName: 'Sunlark',
    };
  }

  const configured = envMap.APP_URL || envMap.BETTER_AUTH_URL;
  if (configured) {
    const parsed = new URL(configured);
    // Keep rpId scoped to the apex `getsunlark.com` when running on `app.getsunlark.com`
    // (or any subdomain) so previously registered passkeys remain valid across the split.
    const host = parsed.hostname.toLowerCase();
    const rpId =
      host === 'getsunlark.com' || host.endsWith('.getsunlark.com')
        ? 'getsunlark.com'
        : parsed.hostname;
    return {
      rpId,
      origin: parsed.origin,
      rpName: 'Sunlark',
    };
  }

  return {
    rpId: requestUrl.hostname,
    origin: requestUrl.origin,
    rpName: 'Sunlark',
  };
}

interface ParsedClientData {
  type: string;
  challenge: string;
  origin: string;
  rawBytes: Uint8Array;
}

function parseClientDataJSON(clientDataB64Url: string): ParsedClientData {
  const rawBytes = base64UrlToBytes(clientDataB64Url);
  let jsonStr: string;
  try {
    jsonStr = utf8Decoder.decode(rawBytes);
  } catch {
    throw new PasskeyError('INVALID_CLIENT_DATA', 'clientDataJSON is not valid UTF-8.');
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonStr);
  } catch {
    throw new PasskeyError('INVALID_CLIENT_DATA', 'clientDataJSON is not valid JSON.');
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new PasskeyError('INVALID_CLIENT_DATA', 'clientDataJSON must be a JSON object.');
  }
  const obj = parsed as Record<string, unknown>;
  if (
    typeof obj.type !== 'string' ||
    typeof obj.challenge !== 'string' ||
    typeof obj.origin !== 'string'
  ) {
    throw new PasskeyError('INVALID_CLIENT_DATA', 'clientDataJSON missing required fields.');
  }
  return {
    type: obj.type,
    challenge: obj.challenge,
    origin: obj.origin,
    rawBytes,
  };
}

async function computeSha256(data: Uint8Array | string): Promise<Uint8Array> {
  const bytes = typeof data === 'string' ? utf8Encoder.encode(data) : data;
  const digest = await crypto.subtle.digest('SHA-256', toArrayBuffer(bytes));
  return new Uint8Array(digest);
}

// ============================================================================
// REGISTRATION & AUTHENTICATION VERIFICATION
// ============================================================================

export interface RegistrationResponsePayload {
  id?: string;
  rawId?: string;
  response: {
    clientDataJSON: string;
    attestationObject: string;
    transports?: string[];
  };
}

export interface VerifiedRegistration {
  credentialId: string;
  publicKeySpkiB64: string;
  algorithm: number;
  counter: number;
  aaguidHex: string;
  transports: PasskeyTransport[];
  userVerified: boolean;
}

export async function verifyRegistrationResponse(params: {
  payload: RegistrationResponsePayload;
  expectedChallenge: string;
  expectedOrigin: string;
  expectedRpId: string;
  requireUserVerification?: boolean;
}): Promise<VerifiedRegistration> {
  const { payload, expectedChallenge, expectedOrigin, expectedRpId, requireUserVerification } = params;

  const clientData = parseClientDataJSON(payload.response.clientDataJSON);
  if (clientData.type !== 'webauthn.create') {
    throw new PasskeyError('INVALID_TYPE', `Expected webauthn.create, got ${clientData.type}.`);
  }
  if (!timingSafeStringEqual(clientData.challenge, expectedChallenge)) {
    throw new PasskeyError('CHALLENGE_MISMATCH', 'Registration challenge does not match.');
  }
  if (clientData.origin !== expectedOrigin) {
    throw new PasskeyError('ORIGIN_MISMATCH', 'Registration origin does not match expected origin.');
  }

  const attestationBytes = base64UrlToBytes(payload.response.attestationObject);
  const decodedAttestation = decodeCbor(attestationBytes);
  if (!(decodedAttestation instanceof Map)) {
    throw new PasskeyError('INVALID_ATTESTATION', 'attestationObject must be a CBOR map.');
  }
  const authDataBytes = decodedAttestation.get('authData');
  if (!(authDataBytes instanceof Uint8Array)) {
    throw new PasskeyError('INVALID_ATTESTATION', 'attestationObject missing authData bytes.');
  }

  const authData = parseAuthenticatorData(authDataBytes, true);
  const expectedRpIdHash = await computeSha256(expectedRpId);
  if (!timingSafeEqual(authData.rpIdHash, expectedRpIdHash)) {
    throw new PasskeyError('RP_ID_MISMATCH', 'RP ID hash does not match expected domain.');
  }
  if (!authData.userPresent) {
    throw new PasskeyError('USER_NOT_PRESENT', 'Authenticator did not confirm user presence.');
  }
  if (requireUserVerification && !authData.userVerified) {
    throw new PasskeyError('USER_NOT_VERIFIED', 'Authenticator did not verify user.');
  }
  if (!authData.credentialId || !authData.cosePublicKey || !authData.aaguid) {
    throw new PasskeyError('MISSING_ATTESTED_CRED', 'Missing attested credential fields.');
  }

  const credentialId = bytesToBase64Url(authData.credentialId);
  if (payload.rawId && payload.rawId !== credentialId) {
    throw new PasskeyError('CREDENTIAL_ID_MISMATCH', 'rawId does not match attested credential ID.');
  }
  if (payload.id && payload.id !== credentialId) {
    throw new PasskeyError('CREDENTIAL_ID_MISMATCH', 'Credential id does not match attested credential ID.');
  }

  const { spkiB64, algorithm } = await coseKeyToSpki(authData.cosePublicKey);

  return {
    credentialId,
    publicKeySpkiB64: spkiB64,
    algorithm,
    counter: authData.signCount,
    aaguidHex: bytesToHex(authData.aaguid),
    transports: sanitizeTransports(payload.response.transports),
    userVerified: authData.userVerified,
  };
}

export interface AuthenticationResponsePayload {
  id: string;
  rawId?: string;
  response: {
    clientDataJSON: string;
    authenticatorData: string;
    signature: string;
    userHandle?: string | null;
  };
}

export interface VerifiedAuthentication {
  newCounter: number;
  userVerified: boolean;
}

export async function verifyAuthenticationResponse(params: {
  payload: AuthenticationResponsePayload;
  expectedChallenge: string;
  expectedOrigin: string;
  expectedRpId: string;
  publicKeySpkiB64: string;
  algorithm: number;
  storedCounter: number;
  requireUserVerification?: boolean;
}): Promise<VerifiedAuthentication> {
  const {
    payload,
    expectedChallenge,
    expectedOrigin,
    expectedRpId,
    publicKeySpkiB64,
    algorithm,
    storedCounter,
    requireUserVerification,
  } = params;

  const clientData = parseClientDataJSON(payload.response.clientDataJSON);
  if (clientData.type !== 'webauthn.get') {
    throw new PasskeyError('INVALID_TYPE', `Expected webauthn.get, got ${clientData.type}.`);
  }
  if (!timingSafeStringEqual(clientData.challenge, expectedChallenge)) {
    throw new PasskeyError('CHALLENGE_MISMATCH', 'Authentication challenge does not match.');
  }
  if (clientData.origin !== expectedOrigin) {
    throw new PasskeyError('ORIGIN_MISMATCH', 'Authentication origin does not match expected origin.');
  }

  const authDataBytes = base64UrlToBytes(payload.response.authenticatorData);
  const authData = parseAuthenticatorData(authDataBytes, false);

  const expectedRpIdHash = await computeSha256(expectedRpId);
  if (!timingSafeEqual(authData.rpIdHash, expectedRpIdHash)) {
    throw new PasskeyError('RP_ID_MISMATCH', 'RP ID hash does not match expected domain.');
  }
  if (!authData.userPresent) {
    throw new PasskeyError('USER_NOT_PRESENT', 'Authenticator did not confirm user presence.');
  }
  if (requireUserVerification && !authData.userVerified) {
    throw new PasskeyError('USER_NOT_VERIFIED', 'Authenticator did not verify user.');
  }

  // Strict monotonic signCount anti-replay check.
  // Synced passkeys legitimately keep counter at 0 on both sides.
  if (storedCounter > 0 || authData.signCount > 0) {
    if (authData.signCount <= storedCounter) {
      throw new PasskeyError(
        'SIGN_COUNT_ROLLBACK',
        'Authenticator signature counter did not advance; possible cloned credential.'
      );
    }
  }

  const clientDataHash = await computeSha256(clientData.rawBytes);
  const signedData = new Uint8Array(authDataBytes.length + clientDataHash.length);
  signedData.set(authDataBytes, 0);
  signedData.set(clientDataHash, authDataBytes.length);

  const sigBytes = base64UrlToBytes(payload.response.signature);
  const spkiBytes = base64ToBytes(publicKeySpkiB64);

  let valid = false;
  if (algorithm === COSE_ALG_ES256) {
    const rawSig = derToP1363(sigBytes, 32);
    const key = await crypto.subtle.importKey(
      'spki',
      toArrayBuffer(spkiBytes),
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['verify']
    );
    valid = await crypto.subtle.verify(
      { name: 'ECDSA', hash: 'SHA-256' },
      key,
      toArrayBuffer(rawSig),
      toArrayBuffer(signedData)
    );
  } else if (algorithm === COSE_ALG_RS256) {
    const key = await crypto.subtle.importKey(
      'spki',
      toArrayBuffer(spkiBytes),
      { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
      false,
      ['verify']
    );
    valid = await crypto.subtle.verify(
      { name: 'RSASSA-PKCS1-v1_5' },
      key,
      toArrayBuffer(sigBytes),
      toArrayBuffer(signedData)
    );
  } else {
    throw new PasskeyError('UNSUPPORTED_ALGORITHM', `Unsupported credential algorithm: ${algorithm}.`);
  }

  if (!valid) {
    throw new PasskeyError('INVALID_SIGNATURE', 'Passkey assertion signature verification failed.');
  }

  return {
    newCounter: authData.signCount,
    userVerified: authData.userVerified,
  };
}

// ============================================================================
// D1 ATOMIC SINGLE-USE CHALLENGE HELPERS
// ============================================================================

export async function createPasskeyChallenge(
  db: AppDb,
  params: { purpose: PasskeyChallengePurpose; userId?: string | null }
): Promise<{ id: string; challenge: string; expiresAt: string }> {
  const now = new Date();
  const nowIso = now.toISOString();
  const expiresAt = new Date(now.getTime() + PASSKEY_CHALLENGE_TTL_MS).toISOString();
  const id = crypto.randomUUID();
  const challenge = generateChallenge();

  // Opportunistically prune expired challenges (best-effort)
  try {
    await db.delete(passkeyChallenges).where(lte(passkeyChallenges.expiresAt, nowIso));
  } catch {
    // Non-fatal cleanup error
  }

  await db.insert(passkeyChallenges).values({
    id,
    challenge,
    userId: params.userId ?? null,
    purpose: params.purpose,
    expiresAt,
    createdAt: nowIso,
  });

  return { id, challenge, expiresAt };
}

/**
 * Atomically deletes and returns a single-use challenge row if it matches
 * the expected purpose (and optional userId) and has not expired.
 */
export async function consumePasskeyChallenge(
  db: AppDb,
  params: {
    challenge: string;
    purpose: PasskeyChallengePurpose;
    userId?: string;
    now?: Date;
  }
): Promise<PasskeyChallengeRow | null> {
  const conditions = [
    eq(passkeyChallenges.challenge, params.challenge),
    eq(passkeyChallenges.purpose, params.purpose),
  ];
  if (params.userId !== undefined) {
    conditions.push(eq(passkeyChallenges.userId, params.userId));
  }

  const deleted = await db
    .delete(passkeyChallenges)
    .where(and(...conditions))
    .returning();

  if (deleted.length === 0) return null;
  const row = deleted[0];
  const nowIso = (params.now ?? new Date()).toISOString();
  if (row.expiresAt <= nowIso) {
    return null;
  }
  return row;
}

/**
 * Extract the `challenge` string from a base64url `clientDataJSON` without
 * trusting it yet, so we can atomically consume the matching server challenge
 * row before running full verification.
 */
export function peekChallengeFromClientData(clientDataB64Url: string): string {
  return parseClientDataJSON(clientDataB64Url).challenge;
}

// ============================================================================
// BETTER AUTH SESSION MINTING (matches src/pages/api/auth/magic-link.ts)
// ============================================================================

function generateSecureHexToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return bytesToHex(bytes);
}

export async function mintBetterAuthSessionCookie(params: {
  db: AppDb;
  env: Env;
  request: Request;
  origin: string;
  userId: string;
  activeOrganizationId: string | null;
}): Promise<{ setCookie: string; sessionId: string }> {
  const { db, env, request, origin, userId, activeOrganizationId } = params;
  const envMap = env as unknown as Record<string, string | undefined>;
  const isLocal = origin.startsWith('http://localhost') || origin.startsWith('http://127.0.0.1');
  const secret = envMap.BETTER_AUTH_SECRET || (isLocal ? 'dev-fallback-secret-change-in-production-32chars' : '');
  if (!secret) {
    throw new Error('BETTER_AUTH_SECRET is required in production environments.');
  }

  const sessionToken = generateSecureHexToken();
  const sessionId = crypto.randomUUID();
  const nowDate = new Date();
  const sessionExpires = new Date(nowDate.getTime() + PASSKEY_SESSION_TTL_SECONDS * 1000);

  await db.insert(session).values({
    id: sessionId,
    token: sessionToken,
    userId,
    activeOrganizationId,
    expiresAt: sessionExpires,
    ipAddress: request.headers.get('cf-connecting-ip') || null,
    userAgent: request.headers.get('user-agent') || null,
    createdAt: nowDate,
    updatedAt: nowDate,
  });

  // Sign cookie token using Better Auth's HMAC-SHA256 format (`token.base64sig`)
  const key = await crypto.subtle.importKey(
    'raw',
    utf8Encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sigBuf = await crypto.subtle.sign('HMAC', key, utf8Encoder.encode(sessionToken));
  const sigBase64 = bytesToBase64(new Uint8Array(sigBuf));
  const signedCookieValue = encodeURIComponent(`${sessionToken}.${sigBase64}`);
  const isSecure = origin.startsWith('https://');
  const cookieName = isSecure ? '__Secure-better-auth.session_token' : 'better-auth.session_token';
  const setCookie = `${cookieName}=${signedCookieValue}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${PASSKEY_SESSION_TTL_SECONDS}${isSecure ? '; Secure' : ''}`;

  return { setCookie, sessionId };
}

/**
 * Resolve Better Auth session for `/api/auth/passkey/*` authenticated routes
 * (`/api/auth/*` is in PUBLIC_PREFIXES so middleware skips populating `locals.user`).
 */
export async function requireSession(
  locals: WorkerLocals,
  request: Request,
  origin: string
): Promise<
  | { ok: true; user: { id: string; email: string; name: string | null }; sessionId: string }
  | { ok: false; response: Response }
> {
  const auth = createAuth(getWorkerEnv(locals), origin);
  const sessionData = await auth.api.getSession({ headers: request.headers });
  if (!sessionData?.user || !sessionData?.session) {
    return {
      ok: false,
      response: Response.json({ error: 'Unauthorized. Please sign in.' }, { status: 401 }),
    };
  }
  return {
    ok: true,
    user: {
      id: sessionData.user.id,
      email: sessionData.user.email,
      name: sessionData.user.name ?? null,
    },
    sessionId: sessionData.session.id,
  };
}
