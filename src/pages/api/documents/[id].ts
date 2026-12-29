import { getWorkerEnv } from '@/lib/cf-env';
import type { APIRoute } from 'astro';
import { and, eq } from 'drizzle-orm';
import { getDb, type AppDb } from '@/db';
import { children } from '@/db/schema';
import { documentAuditLogs, documents, type DocumentRow } from '@/db/vault-schema';
import { resolveParentFamilyAccess } from '@/lib/family-access';
import {
  decryptBytes,
  formatContentDisposition,
  getDocsBucket,
  getEncryptionKey,
} from '@/lib/vault';

const ALLOWED_VIEW_ROLES = new Set(['owner', 'admin', 'parent']);
const ADMIN_DELETE_ROLES = new Set(['owner', 'admin']);

async function canReadDocument(
  db: AppDb,
  doc: DocumentRow,
  userId: string,
  memberRole: string
): Promise<boolean> {
  if (!ALLOWED_VIEW_ROLES.has(memberRole)) return false;

  if (memberRole !== 'parent') {
    // Owner, admin, or staff within the same organization
    return true;
  }

  // Parents & Co-Parents can NEVER view employee documents (Family Viewers cannot view vault docs)
  if (doc.entityType === 'employee') return false;

  const access = await resolveParentFamilyAccess(db, doc.organizationId, userId);
  if (!access || !access.canManageFamily) return false;

  if (doc.entityType === 'family') {
    return doc.entityId === access.family.id;
  }

  // doc.entityType === 'child': verify child belongs to parent's/co-parent's family
  const [child] = await db
    .select({ id: children.id, familyId: children.familyId })
    .from(children)
    .where(and(eq(children.id, doc.entityId), eq(children.organizationId, doc.organizationId)))
    .limit(1);
  return Boolean(child && child.familyId === access.family.id);
}

export const GET: APIRoute = async ({ params, url, locals }) => {
  // Kiosk tablets have no Better Auth user session -> strictly 401
  if (!locals.user || !locals.organization || !locals.memberRole) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const docId = params.id?.trim();
  if (!docId) {
    return Response.json({ error: 'Document ID is required.' }, { status: 400 });
  }

  const db = getDb(getWorkerEnv(locals).DB);
  const orgId = locals.organization.id;

  const [doc] = await db
    .select()
    .from(documents)
    .where(and(eq(documents.id, docId), eq(documents.organizationId, orgId)))
    .limit(1);

  if (!doc) {
    return Response.json({ error: 'Document not found.' }, { status: 404 });
  }

  const allowed = await canReadDocument(db, doc, locals.user.id, locals.memberRole);
  if (!allowed) {
    return Response.json({ error: 'Forbidden.' }, { status: 403 });
  }

  const bucket = getDocsBucket(getWorkerEnv(locals));
  if (!bucket) {
    return Response.json(
      { error: 'Private document storage (DOCS_BUCKET) is not configured yet.' },
      { status: 503 }
    );
  }

  if (!doc.r2Key.startsWith(`${orgId}/`)) {
    return Response.json({ error: 'Forbidden.' }, { status: 403 });
  }

  const obj = await bucket.get(doc.r2Key);
  if (!obj) {
    return Response.json({ error: 'Document file is missing from storage.' }, { status: 404 });
  }

  let outputBytes: Uint8Array<ArrayBuffer>;
  const storedBuf = await obj.arrayBuffer();

  if (doc.isEncrypted) {
    const encKey = getEncryptionKey(getWorkerEnv(locals));
    if (!encKey) {
      return Response.json(
        { error: 'Document is encrypted, but DOCUMENT_ENCRYPTION_KEY is not configured.' },
        { status: 500 }
      );
    }
    try {
      outputBytes = await decryptBytes(storedBuf, encKey);
    } catch {
      return Response.json({ error: 'Unable to decrypt document.' }, { status: 500 });
    }
  } else {
    outputBytes = new Uint8Array(storedBuf);
  }

  const downloadParam = url.searchParams.get('download');
  const isDownload = downloadParam === '1' || downloadParam === 'true';

  await db.insert(documentAuditLogs).values({
    id: crypto.randomUUID(),
    organizationId: orgId,
    documentId: doc.id,
    action: isDownload ? 'download' : 'view',
    actorUserId: locals.user.id,
    actorName: locals.user.name,
    actorRole: locals.memberRole,
    createdAt: new Date().toISOString(),
  });

  return new Response(outputBytes, {
    status: 200,
    headers: {
      'Content-Type': doc.mimeType,
      'Content-Length': String(outputBytes.byteLength),
      'Content-Disposition': formatContentDisposition(isDownload ? 'attachment' : 'inline', doc.fileName),
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  });
};

export const DELETE: APIRoute = async ({ params, locals }) => {
  if (!locals.user || !locals.organization || !locals.memberRole) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  // Strictly owners/admins only — parents can NEVER delete custody orders or admin records
  if (!ADMIN_DELETE_ROLES.has(locals.memberRole)) {
    return Response.json(
      { error: 'Forbidden: Only center owners and administrators can delete vault documents.' },
      { status: 403 }
    );
  }

  const docId = params.id?.trim();
  if (!docId) {
    return Response.json({ error: 'Document ID is required.' }, { status: 400 });
  }

  const db = getDb(getWorkerEnv(locals).DB);
  const orgId = locals.organization.id;

  const [doc] = await db
    .select()
    .from(documents)
    .where(and(eq(documents.id, docId), eq(documents.organizationId, orgId)))
    .limit(1);

  if (!doc) {
    return Response.json({ error: 'Document not found.' }, { status: 404 });
  }

  if (!doc.r2Key.startsWith(`${orgId}/`)) {
    return Response.json({ error: 'Forbidden.' }, { status: 403 });
  }

  // Delete DB metadata first so a failed DB write never leaves a broken R2 pointer
  await db
    .delete(documents)
    .where(and(eq(documents.id, doc.id), eq(documents.organizationId, orgId)));

  const bucket = getDocsBucket(getWorkerEnv(locals));
  if (bucket) {
    await bucket.delete(doc.r2Key).catch(() => {});
  }

  await db.insert(documentAuditLogs).values({
    id: crypto.randomUUID(),
    organizationId: orgId,
    documentId: doc.id,
    action: 'delete',
    actorUserId: locals.user.id,
    actorName: locals.user.name,
    actorRole: locals.memberRole,
    createdAt: new Date().toISOString(),
  });

  return Response.json({ ok: true, id: doc.id });
};
