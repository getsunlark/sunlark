import type { DocumentCategory, DocumentEntityType } from '@/db/vault-schema';

export const MAX_DOCUMENT_BYTES = 10 * 1024 * 1024; // 10 MiB

export const ALLOWED_MIME_TYPES = [
  'application/pdf',
  'image/jpeg',
  'image/png',
  'image/webp',
] as const;

export type AllowedMimeType = (typeof ALLOWED_MIME_TYPES)[number];

const ALLOWED_MIME_SET = new Set<string>(ALLOWED_MIME_TYPES);

export const MIME_TO_EXTENSION: Record<AllowedMimeType, string> = {
  'application/pdf': 'pdf',
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
};

export const DOCUMENT_CATEGORY_LABELS: Record<DocumentCategory, string> = {
  enrollment_application: 'Enrollment Application (DCY 01234)',
  shot_record: 'Immunization / Shot Record',
  health_plan_01236: 'Health Care Plan (JFS 01236)',
  custody_order: 'Custody / Court Order',
  attendance_agreement: 'Attendance Agreement',
  cpr_card: 'CPR / First Aid Card',
  bci_fbi: 'BCI / FBI Background Check',
  tb_immunization: 'TB / Staff Immunization',
  other: 'Other Document',
};

export interface VaultEnvBindings {
  DOCS_BUCKET?: R2Bucket;
  DOCUMENT_ENCRYPTION_KEY?: string;
}

// ============================================================================
// AES-256-GCM ENCRYPTION / DECRYPTION (WEB CRYPTO API)
// Wire format: [4-byte magic "KKV1"][12-byte random IV][ciphertext + 16-byte GCM tag]
// ============================================================================

const ENVELOPE_MAGIC = new Uint8Array([0x4b, 0x4b, 0x56, 0x31]); // "KKV1"
const IV_LENGTH = 12;
const GCM_TAG_MIN_LENGTH = 16;

function toOwnedUint8Array(input: Uint8Array | ArrayBuffer): Uint8Array<ArrayBuffer> {
  if (input instanceof ArrayBuffer) {
    const copy = new ArrayBuffer(input.byteLength);
    const view = new Uint8Array(copy);
    view.set(new Uint8Array(input));
    return view;
  }
  const copy = new ArrayBuffer(input.byteLength);
  const view = new Uint8Array(copy);
  view.set(input);
  return view;
}

function decodeHexKey(hex: string): Uint8Array<ArrayBuffer> | null {
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) return null;
  const buf = new ArrayBuffer(32);
  const out = new Uint8Array(buf);
  for (let i = 0; i < 32; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function decodeBase64Key(raw: string): Uint8Array<ArrayBuffer> | null {
  const normalized = raw.replace(/-/g, '+').replace(/_/g, '/');
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(normalized)) return null;
  try {
    const bin = atob(normalized);
    if (bin.length !== 32) return null;
    const buf = new ArrayBuffer(32);
    const out = new Uint8Array(buf);
    for (let i = 0; i < 32; i++) {
      out[i] = bin.charCodeAt(i);
    }
    return out;
  } catch {
    return null;
  }
}

async function importAes256Key(secret: string): Promise<CryptoKey> {
  const trimmed = secret.trim();
  if (!trimmed) {
    throw new Error('DOCUMENT_ENCRYPTION_KEY must be a non-empty string.');
  }

  let keyBytes = decodeHexKey(trimmed) ?? decodeBase64Key(trimmed);
  if (!keyBytes) {
    // Derive a deterministic 256-bit key from an arbitrary passphrase secret
    const encoded = new TextEncoder().encode(trimmed);
    const digest = await crypto.subtle.digest('SHA-256', encoded);
    keyBytes = toOwnedUint8Array(digest);
  }

  return crypto.subtle.importKey('raw', keyBytes, { name: 'AES-GCM', length: 256 }, false, [
    'encrypt',
    'decrypt',
  ]);
}

export async function encryptBytes(
  plaintext: Uint8Array | ArrayBuffer,
  keySecret: string
): Promise<Uint8Array<ArrayBuffer>> {
  const key = await importAes256Key(keySecret);
  const iv = crypto.getRandomValues(new Uint8Array(new ArrayBuffer(IV_LENGTH)));
  const plainBytes = toOwnedUint8Array(plaintext);

  const cipherBuf = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    key,
    plainBytes
  );
  const cipherBytes = new Uint8Array(cipherBuf);

  const outBuf = new ArrayBuffer(ENVELOPE_MAGIC.byteLength + IV_LENGTH + cipherBytes.byteLength);
  const out = new Uint8Array(outBuf);
  out.set(ENVELOPE_MAGIC, 0);
  out.set(iv, ENVELOPE_MAGIC.byteLength);
  out.set(cipherBytes, ENVELOPE_MAGIC.byteLength + IV_LENGTH);
  return out;
}

export async function decryptBytes(
  encrypted: Uint8Array | ArrayBuffer,
  keySecret: string
): Promise<Uint8Array<ArrayBuffer>> {
  const data = toOwnedUint8Array(encrypted);
  const minLen = ENVELOPE_MAGIC.byteLength + IV_LENGTH + GCM_TAG_MIN_LENGTH;
  if (data.byteLength < minLen) {
    throw new Error('Encrypted payload is truncated or invalid.');
  }

  for (let i = 0; i < ENVELOPE_MAGIC.byteLength; i++) {
    if (data[i] !== ENVELOPE_MAGIC[i]) {
      throw new Error('Encrypted payload header mismatch.');
    }
  }

  const ivOffset = ENVELOPE_MAGIC.byteLength;
  const cipherOffset = ivOffset + IV_LENGTH;
  const iv = toOwnedUint8Array(data.subarray(ivOffset, cipherOffset));
  const ciphertext = toOwnedUint8Array(data.subarray(cipherOffset));

  const key = await importAes256Key(keySecret);
  const plainBuf = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv },
    key,
    ciphertext
  );
  return toOwnedUint8Array(plainBuf);
}

// ============================================================================
// VALIDATION, SANITIZATION, R2 KEY BUILDER & SAFE ENV ACCESSORS
// ============================================================================

export type DocumentValidationResult =
  | { ok: true; mimeType: AllowedMimeType }
  | { ok: false; error: string };

export function validateDocumentFile(input: {
  mimeType: string;
  sizeBytes: number;
}): DocumentValidationResult {
  const normalizedMime = input.mimeType.split(';')[0]?.trim().toLowerCase() ?? '';
  if (!ALLOWED_MIME_SET.has(normalizedMime)) {
    return {
      ok: false,
      error: 'Unsupported file type. Only PDF, JPG, PNG, and WebP files are allowed.',
    };
  }

  if (!Number.isFinite(input.sizeBytes) || input.sizeBytes <= 0) {
    return {
      ok: false,
      error: 'Uploaded file is empty.',
    };
  }

  if (input.sizeBytes > MAX_DOCUMENT_BYTES) {
    return {
      ok: false,
      error: 'File exceeds the 10 MiB maximum size limit.',
    };
  }

  return { ok: true, mimeType: normalizedMime as AllowedMimeType };
}

export function sanitizeFileName(rawName: string, fallbackMimeType?: AllowedMimeType): string {
  // Strip any Unix or Windows directory prefix
  const baseName = rawName.replace(/\\/g, '/').split('/').pop() ?? '';

  // Remove control chars, null bytes, and path-traversal dots
  const stripped = baseName
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/\.\.+/g, '.')
    .trim();

  // Separate extension from stem
  const lastDot = stripped.lastIndexOf('.');
  let stem = lastDot > 0 ? stripped.slice(0, lastDot) : stripped;
  let ext = lastDot > 0 ? stripped.slice(lastDot + 1) : '';

  stem = stem
    .replace(/[^a-zA-Z0-9._-]+/g, '_')
    .replace(/^[_.-]+|[_.-]+$/g, '')
    .replace(/_+/g, '_');

  ext = ext.replace(/[^a-zA-Z0-9]+/g, '').toLowerCase().slice(0, 10);

  if (!ext && fallbackMimeType) {
    ext = MIME_TO_EXTENSION[fallbackMimeType];
  }

  if (!stem) {
    stem = 'document';
  }

  const maxStemLen = ext ? Math.max(1, 120 - ext.length - 1) : 120;
  stem = stem.slice(0, maxStemLen).replace(/[_.-]+$/, '') || 'document';

  return ext ? `${stem}.${ext}` : stem;
}

export function formatContentDisposition(
  disposition: 'inline' | 'attachment',
  fileName: string
): string {
  const safe = sanitizeFileName(fileName);
  const encoded = encodeURIComponent(safe);
  return `${disposition}; filename="${safe}"; filename*=UTF-8''${encoded}`;
}

const SAFE_KEY_SEGMENT_RE = /^[a-zA-Z0-9_-]{1,128}$/;

function assertKeySegment(label: string, value: string): string {
  const trimmed = value.trim();
  if (!trimmed || !SAFE_KEY_SEGMENT_RE.test(trimmed)) {
    throw new Error(`Invalid ${label} for R2 key.`);
  }
  return trimmed;
}

export function buildDocumentR2Key(
  organizationId: string,
  entityType: DocumentEntityType,
  entityId: string,
  docId: string
): string {
  const org = assertKeySegment('organizationId', organizationId);
  const type = assertKeySegment('entityType', entityType);
  const entity = assertKeySegment('entityId', entityId);
  const doc = assertKeySegment('docId', docId);
  return `${org}/${type}/${entity}/${doc}`;
}

export function getDocsBucket(env: unknown): R2Bucket | null {
  if (!env || typeof env !== 'object') return null;
  const candidate = (env as VaultEnvBindings).DOCS_BUCKET;
  if (
    candidate &&
    typeof candidate === 'object' &&
    typeof candidate.get === 'function' &&
    typeof candidate.put === 'function' &&
    typeof candidate.delete === 'function'
  ) {
    return candidate;
  }
  return null;
}

export function getEncryptionKey(env: unknown): string | null {
  if (!env || typeof env !== 'object') return null;
  const raw = (env as VaultEnvBindings).DOCUMENT_ENCRYPTION_KEY;
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}
