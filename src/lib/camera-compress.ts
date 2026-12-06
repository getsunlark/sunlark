export const DEFAULT_EVIDENCE_MAX_BYTES = 2 * 1024 * 1024; // 2 MiB
export const ALLOWED_EVIDENCE_MIMES = ['image/jpeg', 'image/png', 'image/webp'] as const;
export type EvidenceImageMime = (typeof ALLOWED_EVIDENCE_MIMES)[number];

export interface CompressCameraOptions {
  /** Maximum width or height in pixels (default: 1600). */
  maxDim?: number;
  /** Output encoding quality between 0.1 and 1.0 (default: 0.82). */
  quality?: number;
  /** Output MIME type (default: 'image/jpeg'). */
  outputMime?: 'image/jpeg' | 'image/webp';
}

export interface CompressedCameraImage {
  dataUrl: string;
  blob: Blob;
  mime: 'image/jpeg' | 'image/webp';
  sizeBytes: number;
  width: number;
  height: number;
}

export type EvidenceImageValidationResult =
  | {
      ok: true;
      bytes: Uint8Array<ArrayBuffer>;
      mime: EvidenceImageMime;
      sizeBytes: number;
    }
  | {
      ok: false;
      error: string;
    };

/**
 * Inspects real file header magic bytes to determine if the payload is a genuine
 * JPEG, PNG, or WebP image. Returns null for any other format or spoofed header.
 */
export function detectImageMimeFromMagicBytes(bytes: Uint8Array): EvidenceImageMime | null {
  if (bytes.byteLength >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }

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

const DATA_URL_RE = /^data:(image\/(?:jpeg|jpg|png|webp));base64,([A-Za-z0-9+/=\s]+)$/i;

/**
 * Server-safe parser & validator for base64 image data URLs.
 * Enforces declared MIME allowlist, max byte size, valid base64 decoding,
 * and real JPEG/PNG/WebP magic-byte verification.
 */
export function parseAndValidateEvidenceImage(
  dataUrl: string,
  maxBytes: number = DEFAULT_EVIDENCE_MAX_BYTES
): EvidenceImageValidationResult {
  if (typeof dataUrl !== 'string' || dataUrl.trim().length === 0) {
    return { ok: false, error: 'Evidence image data is empty.' };
  }

  if (!Number.isFinite(maxBytes) || maxBytes <= 0) {
    return { ok: false, error: 'Invalid maximum image size limit.' };
  }

  const match = DATA_URL_RE.exec(dataUrl.trim());
  if (!match) {
    return {
      ok: false,
      error: 'Unsupported image format. Only JPEG, PNG, and WebP base64 images are allowed.',
    };
  }

  const rawDeclared = match[1].toLowerCase();
  const declaredMime: EvidenceImageMime =
    rawDeclared === 'image/jpg' ? 'image/jpeg' : (rawDeclared as EvidenceImageMime);

  const b64 = match[2].replace(/\s+/g, '');
  if (b64.length === 0) {
    return { ok: false, error: 'Evidence image payload is empty.' };
  }

  // Quick upper-bound check before allocating decoded buffer
  const padding = b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0;
  const estimatedBytes = Math.floor((b64.length * 3) / 4) - padding;
  if (estimatedBytes <= 0) {
    return { ok: false, error: 'Evidence image payload is empty.' };
  }
  if (estimatedBytes > maxBytes) {
    const limitMb = (maxBytes / (1024 * 1024)).toFixed(1);
    return {
      ok: false,
      error: `Evidence image exceeds the ${limitMb} MiB size limit.`,
    };
  }

  let binary: string;
  try {
    binary = atob(b64);
  } catch {
    return { ok: false, error: 'Invalid base64 encoding in evidence image.' };
  }

  if (binary.length === 0) {
    return { ok: false, error: 'Evidence image payload is empty.' };
  }
  if (binary.length > maxBytes) {
    const limitMb = (maxBytes / (1024 * 1024)).toFixed(1);
    return {
      ok: false,
      error: `Evidence image exceeds the ${limitMb} MiB size limit.`,
    };
  }

  const buf = new ArrayBuffer(binary.length);
  const bytes = new Uint8Array(buf);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }

  const detectedMime = detectImageMimeFromMagicBytes(bytes);
  if (!detectedMime) {
    return {
      ok: false,
      error: 'Invalid image file signature. Only genuine JPEG, PNG, or WebP images are accepted.',
    };
  }

  if (detectedMime !== declaredMime) {
    return {
      ok: false,
      error: `Image content (${detectedMime}) does not match declared type (${declaredMime}).`,
    };
  }

  return {
    ok: true,
    bytes,
    mime: detectedMime,
    sizeBytes: bytes.byteLength,
  };
}

function loadImageElement(file: Blob): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('Could not decode image file.'));
    };
    img.src = url;
  });
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        resolve(reader.result);
      } else {
        reject(new Error('Failed to read compressed image data URL.'));
      }
    };
    reader.onerror = () => reject(new Error('Failed to read compressed image.'));
    reader.readAsDataURL(blob);
  });
}

/**
 * Browser helper that redraws a camera/gallery image onto an offscreen <canvas>.
 * Re-encoding via <canvas> automatically strips EXIF GPS coordinates, device
 * serials, and camera metadata while resizing large phone photos for fast upload.
 */
export async function compressCameraImage(
  file: File | Blob,
  options: CompressCameraOptions = {}
): Promise<CompressedCameraImage> {
  if (typeof document === 'undefined' || typeof URL === 'undefined') {
    throw new Error('compressCameraImage can only be called in a browser environment.');
  }

  const maxDim = Math.max(128, Math.round(options.maxDim ?? 1600));
  const quality = Math.min(1, Math.max(0.1, options.quality ?? 0.82));
  const requestedMime: 'image/jpeg' | 'image/webp' = options.outputMime ?? 'image/jpeg';

  const img = await loadImageElement(file);
  const srcWidth = img.naturalWidth || img.width;
  const srcHeight = img.naturalHeight || img.height;

  if (!srcWidth || !srcHeight) {
    throw new Error('Image has invalid dimensions.');
  }

  const scale = Math.min(1, maxDim / Math.max(srcWidth, srcHeight));
  const targetWidth = Math.max(1, Math.round(srcWidth * scale));
  const targetHeight = Math.max(1, Math.round(srcHeight * scale));

  const canvas = document.createElement('canvas');
  canvas.width = targetWidth;
  canvas.height = targetHeight;

  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('Canvas 2D context is unavailable.');
  }

  if (requestedMime === 'image/jpeg') {
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, targetWidth, targetHeight);
  }
  ctx.drawImage(img, 0, 0, targetWidth, targetHeight);

  const blob = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(
      (result) => {
        if (result) resolve(result);
        else reject(new Error('Failed to compress camera image.'));
      },
      requestedMime,
      quality
    );
  });

  const finalMime: 'image/jpeg' | 'image/webp' =
    blob.type === 'image/webp' ? 'image/webp' : 'image/jpeg';
  const dataUrl = await blobToDataUrl(blob);

  return {
    dataUrl,
    blob,
    mime: finalMime,
    sizeBytes: blob.size,
    width: targetWidth,
    height: targetHeight,
  };
}
