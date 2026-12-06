import { describe, expect, it } from 'bun:test';
import {
  ALLOWED_MIME_TYPES,
  buildDocumentR2Key,
  decryptBytes,
  encryptBytes,
  formatContentDisposition,
  getDocsBucket,
  getEncryptionKey,
  MAX_DOCUMENT_BYTES,
  sanitizeFileName,
  validateDocumentFile,
} from '@/lib/vault';

describe('Private Document Vault Utilities', () => {
  describe('AES-256-GCM encryptBytes / decryptBytes', () => {
    it('round-trips UTF-8 text with a passphrase secret and uses random IVs', async () => {
      const secret = 'sunlark-test-vault-passphrase-2026!';
      const original = new TextEncoder().encode('Confidential Ohio JFS 01236 Health Care Plan');

      const enc1 = await encryptBytes(original, secret);
      const enc2 = await encryptBytes(original, secret);

      // Same plaintext encrypted twice must yield different ciphertexts due to random 12-byte IV
      expect(Buffer.from(enc1).equals(Buffer.from(enc2))).toBe(false);
      // Must include 4-byte magic + 12-byte IV + 16-byte GCM auth tag overhead
      expect(enc1.byteLength).toBe(original.byteLength + 4 + 12 + 16);

      const dec1 = await decryptBytes(enc1, secret);
      const dec2 = await decryptBytes(enc2, secret);
      expect(new TextDecoder().decode(dec1)).toBe('Confidential Ohio JFS 01236 Health Care Plan');
      expect(new TextDecoder().decode(dec2)).toBe('Confidential Ohio JFS 01236 Health Care Plan');
    });

    it('round-trips binary payloads with a 64-char hex key and a 32-byte base64 key', async () => {
      const hexKey = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
      const b64Key = btoa('0123456789abcdef0123456789abcdef');
      const binary = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x00, 0xff, 0x80, 0x7f, 0x42]);

      const encHex = await encryptBytes(binary, hexKey);
      const decHex = await decryptBytes(encHex, hexKey);
      expect(Array.from(decHex)).toEqual(Array.from(binary));

      const encB64 = await encryptBytes(binary, b64Key);
      const decB64 = await decryptBytes(encB64, b64Key);
      expect(Array.from(decB64)).toEqual(Array.from(binary));
    });

    it('fails decryption with the wrong key or tampered ciphertext', async () => {
      const payload = new TextEncoder().encode('Custody Order #2026-DR-1042');
      const encrypted = await encryptBytes(payload, 'correct-secret-key');

      await expect(decryptBytes(encrypted, 'wrong-secret-key')).rejects.toThrow();

      // Flip a bit in the ciphertext body
      const tampered = new Uint8Array(encrypted);
      tampered[tampered.byteLength - 1] ^= 0x01;
      await expect(decryptBytes(tampered, 'correct-secret-key')).rejects.toThrow();

      // Truncated / bad magic header
      await expect(decryptBytes(new Uint8Array([1, 2, 3, 4]), 'correct-secret-key')).rejects.toThrow();
    });
  });

  describe('MIME & 10 MiB Size Validation', () => {
    it('accepts PDF, JPEG, PNG, and WebP up to exactly 10 MiB', () => {
      for (const mime of ALLOWED_MIME_TYPES) {
        const ok = validateDocumentFile({ mimeType: mime, sizeBytes: 1024 });
        expect(ok).toEqual({ ok: true, mimeType: mime });
      }

      const maxOk = validateDocumentFile({
        mimeType: 'application/pdf; charset=binary',
        sizeBytes: MAX_DOCUMENT_BYTES,
      });
      expect(maxOk).toEqual({ ok: true, mimeType: 'application/pdf' });
    });

    it('rejects disallowed MIME types (HTML, SVG, JS, ZIP) and invalid sizes', () => {
      for (const badMime of ['text/html', 'image/svg+xml', 'application/javascript', 'application/zip', '']) {
        const res = validateDocumentFile({ mimeType: badMime, sizeBytes: 512 });
        expect(res.ok).toBe(false);
      }

      expect(validateDocumentFile({ mimeType: 'application/pdf', sizeBytes: 0 }).ok).toBe(false);
      expect(validateDocumentFile({ mimeType: 'application/pdf', sizeBytes: -5 }).ok).toBe(false);
      expect(
        validateDocumentFile({ mimeType: 'image/png', sizeBytes: MAX_DOCUMENT_BYTES + 1 }).ok
      ).toBe(false);
    });
  });

  describe('Tenant-Prefixed R2 Key Builder', () => {
    it('builds strictly tenant-prefixed keys', () => {
      const key = buildDocumentR2Key('org_abc123', 'child', 'child_42', 'doc_999');
      expect(key).toBe('org_abc123/child/child_42/doc_999');
    });

    it('rejects path traversal, slashes, or empty segments', () => {
      expect(() => buildDocumentR2Key('../other-org', 'child', 'c1', 'd1')).toThrow();
      expect(() => buildDocumentR2Key('org_1', 'child', 'c1/../../secret', 'd1')).toThrow();
      expect(() => buildDocumentR2Key('', 'employee', 'e1', 'd1')).toThrow();
      expect(() => buildDocumentR2Key('org_1', 'family', 'f1', 'bad key')).toThrow();
    });
  });

  describe('Filename Sanitization & Safe Env Accessors', () => {
    it('strips directory paths, traversal sequences, control characters, and unsafe symbols', () => {
      expect(sanitizeFileName('../../etc/passwd')).toBe('passwd');
      expect(sanitizeFileName('C:\\Users\\Parent\\My Shot Record (2026)!.PDF')).toBe(
        'My_Shot_Record_2026.pdf'
      );
      expect(sanitizeFileName('bad\r\nheader"file.png')).toBe('badheader_file.png');
      expect(sanitizeFileName('....', 'application/pdf')).toBe('document.pdf');
    });

    it('truncates excessively long filenames while preserving extension', () => {
      const longName = `${'a'.repeat(200)}.webp`;
      const sanitized = sanitizeFileName(longName);
      expect(sanitized.length).toBeLessThanOrEqual(120);
      expect(sanitized.endsWith('.webp')).toBe(true);
    });

    it('formats safe Content-Disposition headers', () => {
      const header = formatContentDisposition('attachment', '../CPR Card 2026.pdf');
      expect(header).toBe('attachment; filename="CPR_Card_2026.pdf"; filename*=UTF-8\'\'CPR_Card_2026.pdf');
    });

    it('handles missing R2 bucket and encryption key gracefully', () => {
      expect(getDocsBucket(undefined)).toBeNull();
      expect(getDocsBucket({})).toBeNull();
      expect(getEncryptionKey({})).toBeNull();
      expect(getEncryptionKey({ DOCUMENT_ENCRYPTION_KEY: '   ' })).toBeNull();
      expect(getEncryptionKey({ DOCUMENT_ENCRYPTION_KEY: '  secret-key  ' })).toBe('secret-key');
    });
  });
});
