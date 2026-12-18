import { describe, expect, it } from 'bun:test';
import {
  DEFAULT_EVIDENCE_MAX_BYTES,
  detectImageMimeFromMagicBytes,
  parseAndValidateEvidenceImage,
} from '@/lib/camera-compress';
import { decryptBytes, encryptBytes } from '@/lib/vault';
import { validateIncidentEvidenceGuardrail } from '@/pages/api/attendance/incident';

function toDataUrl(mime: string, bytes: Uint8Array): string {
  const b64 = Buffer.from(bytes).toString('base64');
  return `data:${mime};base64,${b64}`;
}

// Minimal valid magic-byte payloads for JPEG, PNG, and WebP
const SAMPLE_JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]);
const SAMPLE_PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);
const SAMPLE_WEBP = new Uint8Array([
  0x52, 0x49, 0x46, 0x46, // RIFF
  0x1a, 0x00, 0x00, 0x00, // size
  0x57, 0x45, 0x42, 0x50, // WEBP
  0x56, 0x50, 0x38, 0x20, // VP8
]);

describe('Mobile Camera Compliance Evidence', () => {
  describe('parseAndValidateEvidenceImage & magic-byte verification', () => {
    it('accepts genuine JPEG, PNG, and WebP base64 data URLs', () => {
      const jpg = parseAndValidateEvidenceImage(toDataUrl('image/jpeg', SAMPLE_JPEG));
      expect(jpg.ok).toBe(true);
      if (jpg.ok) {
        expect(jpg.mime).toBe('image/jpeg');
        expect(jpg.sizeBytes).toBe(SAMPLE_JPEG.byteLength);
        expect(Array.from(jpg.bytes)).toEqual(Array.from(SAMPLE_JPEG));
      }

      // image/jpg alias normalizes to image/jpeg
      const jpgAlias = parseAndValidateEvidenceImage(toDataUrl('image/jpg', SAMPLE_JPEG));
      expect(jpgAlias.ok).toBe(true);
      if (jpgAlias.ok) {
        expect(jpgAlias.mime).toBe('image/jpeg');
      }

      const png = parseAndValidateEvidenceImage(toDataUrl('image/png', SAMPLE_PNG));
      expect(png.ok).toBe(true);
      if (png.ok) {
        expect(png.mime).toBe('image/png');
        expect(png.sizeBytes).toBe(SAMPLE_PNG.byteLength);
      }

      const webp = parseAndValidateEvidenceImage(toDataUrl('image/webp', SAMPLE_WEBP));
      expect(webp.ok).toBe(true);
      if (webp.ok) {
        expect(webp.mime).toBe('image/webp');
        expect(webp.sizeBytes).toBe(SAMPLE_WEBP.byteLength);
      }
    });

    it('rejects spoofed payloads masquerading as JPEG/PNG/WebP', () => {
      const htmlBytes = new TextEncoder().encode('<script>alert(1)</script>');
      const svgBytes = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"></svg>');
      const pdfBytes = new TextEncoder().encode('%PDF-1.7\n...');

      expect(parseAndValidateEvidenceImage(toDataUrl('image/jpeg', htmlBytes)).ok).toBe(false);
      expect(parseAndValidateEvidenceImage(toDataUrl('image/png', svgBytes)).ok).toBe(false);
      expect(parseAndValidateEvidenceImage(toDataUrl('image/webp', pdfBytes)).ok).toBe(false);
      expect(detectImageMimeFromMagicBytes(htmlBytes)).toBeNull();
    });

    it('rejects declared MIME vs actual magic-byte mismatches', () => {
      const pngDeclaredAsJpeg = parseAndValidateEvidenceImage(toDataUrl('image/jpeg', SAMPLE_PNG));
      expect(pngDeclaredAsJpeg.ok).toBe(false);
      if (!pngDeclaredAsJpeg.ok) {
        expect(pngDeclaredAsJpeg.error).toContain('does not match declared type');
      }

      const jpegDeclaredAsWebp = parseAndValidateEvidenceImage(toDataUrl('image/webp', SAMPLE_JPEG));
      expect(jpegDeclaredAsWebp.ok).toBe(false);
    });

    it('rejects unsupported MIME types, empty strings, and oversized payloads', () => {
      expect(parseAndValidateEvidenceImage('').ok).toBe(false);
      expect(parseAndValidateEvidenceImage('not-a-data-url').ok).toBe(false);
      expect(
        parseAndValidateEvidenceImage(
          toDataUrl('image/svg+xml', new TextEncoder().encode('<svg/>'))
        ).ok
      ).toBe(false);

      // Oversized JPEG (exceeds custom 64-byte limit)
      const bigJpeg = new Uint8Array(128);
      bigJpeg.set(SAMPLE_JPEG, 0);
      const tooBig = parseAndValidateEvidenceImage(toDataUrl('image/jpeg', bigJpeg), 64);
      expect(tooBig.ok).toBe(false);
      if (!tooBig.ok) {
        expect(tooBig.error).toContain('size limit');
      }

      expect(DEFAULT_EVIDENCE_MAX_BYTES).toBe(2 * 1024 * 1024);
    });
  });

  describe('AES-256-GCM encryption round-trip for evidence photos', () => {
    it('encrypts validated camera evidence bytes and decrypts back to exact magic bytes', async () => {
      const secret = 'sunlark-evidence-key-2026-ohio-dcy!';
      const validated = parseAndValidateEvidenceImage(toDataUrl('image/jpeg', SAMPLE_JPEG));
      expect(validated.ok).toBe(true);
      if (!validated.ok) return;

      const encrypted1 = await encryptBytes(validated.bytes, secret);
      const encrypted2 = await encryptBytes(validated.bytes, secret);

      // Random 12-byte IV guarantees unique ciphertext per upload
      expect(Buffer.from(encrypted1).equals(Buffer.from(encrypted2))).toBe(false);
      // Plaintext JPEG header must not appear at offset 0 of encrypted blob (envelope starts with "KKV1")
      expect(detectImageMimeFromMagicBytes(encrypted1)).toBeNull();

      const decrypted = await decryptBytes(encrypted1, secret);
      expect(Array.from(decrypted)).toEqual(Array.from(SAMPLE_JPEG));
      expect(detectImageMimeFromMagicBytes(decrypted)).toBe('image/jpeg');
    });

    it('rejects decryption with wrong key or tampered ciphertext', async () => {
      const secret = 'correct-evidence-secret-key';
      const encrypted = await encryptBytes(SAMPLE_PNG, secret);

      await expect(decryptBytes(encrypted, 'wrong-evidence-secret-key')).rejects.toThrow();

      const tampered = new Uint8Array(encrypted);
      tampered[tampered.byteLength - 1] ^= 0xff;
      await expect(decryptBytes(tampered, secret)).rejects.toThrow();
    });
  });

  describe('DCY 01299 Incident Evidence Ohio Child-Protection Policy Guardrail', () => {
    it('allows text-only DCY 01299 incident reports for Staff and Directors without policy acknowledgement', () => {
      expect(
        validateIncidentEvidenceGuardrail({
          role: 'staff',
          hasEvidence: false,
          policyAcknowledged: false,
        })
      ).toEqual({ ok: true });

      expect(
        validateIncidentEvidenceGuardrail({
          role: 'admin',
          hasEvidence: false,
          policyAcknowledged: false,
        })
      ).toEqual({ ok: true });

      expect(
        validateIncidentEvidenceGuardrail({
          role: 'owner',
          hasEvidence: false,
          policyAcknowledged: false,
        })
      ).toEqual({ ok: true });
    });

    it('strictly blocks Staff, Parents, and Kiosk from attaching incident photo evidence (403)', () => {
      for (const role of ['staff', 'parent', 'kiosk'] as const) {
        const res = validateIncidentEvidenceGuardrail({
          role,
          hasEvidence: true,
          policyAcknowledged: true,
        });
        expect(res.ok).toBe(false);
        if (!res.ok) {
          expect(res.status).toBe(403);
        }
      }
    });

    it('blocks Directors from attaching incident photo evidence unless policy guardrail is acknowledged (400)', () => {
      for (const role of ['owner', 'admin'] as const) {
        const res = validateIncidentEvidenceGuardrail({
          role,
          hasEvidence: true,
          policyAcknowledged: false,
        });
        expect(res.ok).toBe(false);
        if (!res.ok) {
          expect(res.status).toBe(400);
          expect(res.error).toContain('Ohio Child-Protection Policy');
        }
      }
    });

    it('allows Directors to attach incident photo evidence when policy guardrail is acknowledged', () => {
      for (const role of ['owner', 'admin'] as const) {
        expect(
          validateIncidentEvidenceGuardrail({
            role,
            hasEvidence: true,
            policyAcknowledged: true,
          })
        ).toEqual({ ok: true });
      }
    });
  });
});
