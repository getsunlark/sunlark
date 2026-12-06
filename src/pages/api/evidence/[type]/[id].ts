import { getWorkerEnv } from '@/lib/cf-env';
import type { APIRoute } from 'astro';
import { and, eq } from 'drizzle-orm';
import { getDb } from '@/db';
import { childIncidentLogs, safetyDrills } from '@/db/schema';
import { documentAuditLogs } from '@/db/vault-schema';
import { decryptBytes, getDocsBucket, getEncryptionKey } from '@/lib/vault';

const DIRECTOR_ONLY_ROLES = new Set(['owner', 'admin']);

export const GET: APIRoute = async ({ params, locals }) => {
  // Kiosk tablets or unauthenticated callers have no Better Auth user session -> 401
  if (!locals.user || !locals.organization || !locals.memberRole) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  // Strictly Director-ONLY (owner / admin) -> 403 for staff, parent, kiosk, etc.
  if (!DIRECTOR_ONLY_ROLES.has(locals.memberRole)) {
    return Response.json(
      { error: 'Forbidden: Only center owners and administrators can view encrypted compliance evidence.' },
      { status: 403 }
    );
  }

  const evidenceType = params.type?.trim().toLowerCase();
  const recordId = params.id?.trim();

  if (evidenceType !== 'drill' && evidenceType !== 'incident') {
    return Response.json({ error: 'Invalid evidence type. Expected "drill" or "incident".' }, { status: 400 });
  }

  if (!recordId) {
    return Response.json({ error: 'Evidence record ID is required.' }, { status: 400 });
  }

  const db = getDb(getWorkerEnv(locals).DB);
  const orgId = locals.organization.id;

  let evidenceR2Key: string | null = null;
  let evidenceMime: string | null = null;

  if (evidenceType === 'drill') {
    const [drill] = await db
      .select({
        id: safetyDrills.id,
        evidenceR2Key: safetyDrills.evidenceR2Key,
        evidenceMime: safetyDrills.evidenceMime,
      })
      .from(safetyDrills)
      .where(and(eq(safetyDrills.id, recordId), eq(safetyDrills.organizationId, orgId)))
      .limit(1);

    if (!drill || !drill.evidenceR2Key) {
      return Response.json({ error: 'Drill evidence photo not found.' }, { status: 404 });
    }
    evidenceR2Key = drill.evidenceR2Key;
    evidenceMime = drill.evidenceMime;
  } else {
    const [incident] = await db
      .select({
        id: childIncidentLogs.id,
        evidenceR2Key: childIncidentLogs.evidenceR2Key,
        evidenceMime: childIncidentLogs.evidenceMime,
      })
      .from(childIncidentLogs)
      .where(and(eq(childIncidentLogs.id, recordId), eq(childIncidentLogs.organizationId, orgId)))
      .limit(1);

    if (!incident || !incident.evidenceR2Key) {
      return Response.json({ error: 'Incident evidence photo not found.' }, { status: 404 });
    }
    evidenceR2Key = incident.evidenceR2Key;
    evidenceMime = incident.evidenceMime;
  }

  // Defense-in-depth tenant prefix verification
  if (!evidenceR2Key.startsWith(`${orgId}/`)) {
    return Response.json({ error: 'Forbidden.' }, { status: 403 });
  }

  const bucket = getDocsBucket(getWorkerEnv(locals));
  if (!bucket) {
    return Response.json(
      { error: 'Private evidence storage (DOCS_BUCKET) is not configured yet.' },
      { status: 503 }
    );
  }

  const encKey = getEncryptionKey(getWorkerEnv(locals));
  if (!encKey) {
    return Response.json(
      { error: 'Evidence is encrypted, but DOCUMENT_ENCRYPTION_KEY is not configured.' },
      { status: 500 }
    );
  }

  const obj = await bucket.get(evidenceR2Key);
  if (!obj) {
    return Response.json({ error: 'Encrypted evidence file is missing from storage.' }, { status: 404 });
  }

  let outputBytes: Uint8Array<ArrayBuffer>;
  try {
    const storedBuf = await obj.arrayBuffer();
    outputBytes = await decryptBytes(storedBuf, encKey);
  } catch {
    return Response.json({ error: 'Unable to decrypt evidence photo.' }, { status: 500 });
  }

  await db.insert(documentAuditLogs).values({
    id: crypto.randomUUID(),
    organizationId: orgId,
    documentId: `evidence:${evidenceType}:${recordId}`,
    action: 'view',
    actorUserId: locals.user.id,
    actorName: locals.user.name,
    actorRole: locals.memberRole,
    createdAt: new Date().toISOString(),
  });

  return new Response(outputBytes, {
    status: 200,
    headers: {
      'Content-Type': evidenceMime || 'image/jpeg',
      'Content-Length': String(outputBytes.byteLength),
      'Content-Disposition': 'inline',
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  });
};
