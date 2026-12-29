import { getWorkerEnv } from '@/lib/cf-env';
import type { APIRoute } from 'astro';
import { eq } from 'drizzle-orm';
import { children, dailyCareLogs } from '@/db/schema';
import { createScopedDb, normalizeScopedRole, ScopedDbForbiddenError } from '@/db/scoped';
import { resolveParentFamilyAccess } from '@/lib/family-access';
import { getDocsBucket } from '@/lib/vault';

function base64ToUint8Array(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export const GET: APIRoute = async ({ params, locals }) => {
  // Strictly authenticated (no public URLs, no kiosk access)
  if (!locals.user || !locals.organization || !locals.memberRole) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const logId = params.id?.trim();
  if (!logId) {
    return Response.json({ error: 'Photo ID required.' }, { status: 400 });
  }

  try {
    const orgId = locals.organization.id;
    const role = normalizeScopedRole(locals.memberRole);
    const scoped = createScopedDb(getWorkerEnv(locals).DB, {
      organizationId: orgId,
      role,
      userId: locals.user.id,
    });

    const [row] = await scoped
      .read('daily_care_logs')
      .select({
        log: dailyCareLogs,
        child: {
          id: children.id,
          familyId: children.familyId,
          photoConsentStatus: children.photoConsentStatus,
        },
      })
      .from(dailyCareLogs)
      .innerJoin(children, eq(dailyCareLogs.childId, children.id))
      .where(scoped.orgScope(dailyCareLogs, eq(dailyCareLogs.id, logId)))
      .limit(1);

    if (!row || !row.log.photoMime || (!row.log.photoR2Key && !row.log.photoBase64)) {
      return Response.json({ error: 'Photo not found.' }, { status: 404 });
    }

    // Parents & invited Family Circle members can ONLY view photos of their linked family's scholars
    if (role === 'parent') {
      const access = await resolveParentFamilyAccess(scoped.db, orgId, locals.user.id);
      if (!access || access.family.id !== row.child.familyId) {
        return Response.json({ error: 'Forbidden.' }, { status: 403 });
      }
    }

    // Instant Revocation: If parent revoked/declined media waiver, immediately stop serving photo
    if (row.child.photoConsentStatus !== 'granted' && role !== 'owner' && role !== 'admin') {
      return Response.json(
        { error: 'Photo access disabled: Media & Photo Consent Waiver is not granted.' },
        { status: 403 }
      );
    }

    const headers = {
      'Content-Type': row.log.photoMime,
      'Cache-Control': 'private, no-store, max-age=0',
      'X-Content-Type-Options': 'nosniff',
    };

    // Dual-Read: prefer R2 object (strictly asserting org prefix to prevent key traversal)
    if (row.log.photoR2Key) {
      if (!row.log.photoR2Key.startsWith(`${orgId}/`)) {
        return Response.json({ error: 'Forbidden.' }, { status: 403 });
      }
      const bucket = getDocsBucket(getWorkerEnv(locals));
      if (!bucket) {
        return Response.json({ error: 'Photo storage bucket unavailable.' }, { status: 503 });
      }
      const obj = await bucket.get(row.log.photoR2Key);
      if (!obj) {
        return Response.json({ error: 'Photo file missing from storage.' }, { status: 404 });
      }
      return new Response(obj.body as unknown as BodyInit, { status: 200, headers });
    }

    // Legacy D1 fallback
    const bytes = base64ToUint8Array(row.log.photoBase64!);
    return new Response(bytes as unknown as BodyInit, { status: 200, headers });
  } catch (err) {
    if (err instanceof ScopedDbForbiddenError) {
      return Response.json({ error: err.message }, { status: 403 });
    }
    throw err;
  }
};
