import { getWorkerEnv } from '@/lib/cf-env';
import type { APIRoute } from 'astro';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { children, dailyCareLogs } from '@/db/schema';
import { createScopedDb, normalizeScopedRole, ScopedDbForbiddenError } from '@/db/scoped';
import { todayIsoDate } from '@/lib/rules';
import { getDocsBucket } from '@/lib/vault';

const MAX_PHOTO_BASE64_CHARS = 500_000; // ~360 KB binary ceiling (resized client-side to ~60 KB)
const ALLOWED_PHOTO_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp']);

const CareLogSchema = z.object({
  childId: z.string().min(1),
  serviceDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  category: z.enum(['meal_bottle', 'diaper_potty', 'nap', 'safe_sleep', 'medication', 'activity_note']),
  summary: z.string().min(2).max(400),
  photoDataUrl: z.string().max(MAX_PHOTO_BASE64_CHARS + 64).optional().nullable(),
});

function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function hasValidImageMagicBytes(mime: string, bytes: Uint8Array): boolean {
  if (bytes.length < 12) return false;
  if (mime === 'image/jpeg') return bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  if (mime === 'image/png') {
    return bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47;
  }
  if (mime === 'image/webp') {
    return (
      bytes[0] === 0x52 &&
      bytes[1] === 0x49 &&
      bytes[2] === 0x46 &&
      bytes[3] === 0x46 &&
      bytes[8] === 0x57 &&
      bytes[9] === 0x45 &&
      bytes[10] === 0x42 &&
      bytes[11] === 0x50
    );
  }
  return false;
}

function parsePhotoDataUrl(dataUrl: string): { mime: string; base64: string; bytes: Uint8Array } | null {
  const match = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl.trim());
  if (!match) return null;
  const [, mime, base64] = match;
  if (!ALLOWED_PHOTO_MIMES.has(mime)) return null;
  if (base64.length < 16 || base64.length > MAX_PHOTO_BASE64_CHARS) return null;
  try {
    const bytes = base64ToBytes(base64);
    if (!hasValidImageMagicBytes(mime, bytes)) return null;
    return { mime, base64, bytes };
  } catch {
    return null;
  }
}

export const POST: APIRoute = async ({ request, locals }) => {
  if (!locals.organization || !locals.user) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const parsed = CareLogSchema.safeParse(await request.json());
  if (!parsed.success) {
    return Response.json({ error: 'Please select a scholar, care type, and brief note.' }, { status: 400 });
  }

  try {
    const orgId = locals.organization.id;
    const tz = locals.tenantSettings?.timezone || 'America/New_York';
    const scoped = createScopedDb(getWorkerEnv(locals).DB, {
      organizationId: orgId,
      role: normalizeScopedRole(locals.memberRole),
      userId: locals.user.id,
    });

    const d = parsed.data;
    const [child] = await scoped
      .read('children')
      .select({
        id: children.id,
        fullLegalName: children.fullLegalName,
        photoConsentStatus: children.photoConsentStatus,
      })
      .from(children)
      .where(scoped.orgScope(children, eq(children.id, d.childId)))
      .limit(1);

    if (!child) {
      return Response.json({ error: 'Scholar not found.' }, { status: 404 });
    }

    let decodedPhoto: { mime: string; base64: string; bytes: Uint8Array } | null = null;

    if (d.photoDataUrl && d.photoDataUrl.trim().length > 0) {
      // HARD MEDIA WAIVER GATE: Never allow classroom photos without explicit parent opt-in consent!
      if (child.photoConsentStatus !== 'granted') {
        return Response.json(
          {
            error: `Photo upload blocked: Parent has not signed the Media & Classroom Photo Consent Waiver for ${child.fullLegalName} (status: ${child.photoConsentStatus}).`,
          },
          { status: 403 }
        );
      }

      decodedPhoto = parsePhotoDataUrl(d.photoDataUrl);
      if (!decodedPhoto) {
        return Response.json(
          { error: 'Invalid photo format or size. Please upload a valid JPEG, PNG, or WebP photo under 350 KB.' },
          { status: 400 }
        );
      }
    }

    const now = new Date().toISOString();
    const id = crypto.randomUUID();
    const serviceDate = d.serviceDate ?? todayIsoDate(tz);
    const bucket = getDocsBucket(getWorkerEnv(locals));

    let photoR2Key: string | null = null;
    let photoBase64: string | null = null;
    let photoMime: string | null = decodedPhoto?.mime ?? null;
    let photoSizeBytes = decodedPhoto?.bytes.byteLength ?? 0;

    if (decodedPhoto) {
      if (bucket) {
        const ext = decodedPhoto.mime === 'image/png' ? 'png' : decodedPhoto.mime === 'image/webp' ? 'webp' : 'jpg';
        photoR2Key = `${orgId}/care-photos/${child.id}/${id}.${ext}`;
        await bucket.put(photoR2Key, decodedPhoto.bytes, {
          httpMetadata: { contentType: decodedPhoto.mime },
        });
      } else {
        // Fallback when R2 bucket is not yet bound (local dev / free tier pilot)
        photoBase64 = decodedPhoto.base64;
      }
    }

    try {
      await scoped
        .write('daily_care_logs')
        .insert(dailyCareLogs)
        .values({
          id,
          organizationId: orgId,
          childId: child.id,
          serviceDate,
          loggedAt: now,
          category: d.category,
          summary: d.summary.trim(),
          photoMime,
          photoBase64,
          photoR2Key,
          photoSizeBytes,
          loggedBy: locals.user.name,
          createdAt: now,
        });
    } catch (dbErr) {
      // Clean up orphaned R2 object if D1 insert fails
      if (bucket && photoR2Key) {
        await bucket.delete(photoR2Key).catch(() => {});
      }
      throw dbErr;
    }

    return Response.json({
      ok: true,
      id,
      hasPhoto: Boolean(photoR2Key || photoBase64),
      storage: photoR2Key ? 'r2' : photoBase64 ? 'd1_fallback' : 'none',
    });
  } catch (err) {
    if (err instanceof ScopedDbForbiddenError) {
      return Response.json({ error: err.message }, { status: 403 });
    }
    throw err;
  }
};
