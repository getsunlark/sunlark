import { getWorkerEnv } from '@/lib/cf-env';
import type { APIRoute } from 'astro';
import { and, desc, eq } from 'drizzle-orm';
import { z } from 'zod';
import { getDb, type AppDb } from '@/db';
import { children, employees, families } from '@/db/schema';
import {
  DOCUMENT_CATEGORIES,
  DOCUMENT_ENTITY_TYPES,
  documentAuditLogs,
  documents,
  type DocumentCategory,
  type DocumentEntityType,
} from '@/db/vault-schema';
import {
  buildDocumentR2Key,
  encryptBytes,
  getDocsBucket,
  getEncryptionKey,
  MAX_DOCUMENT_BYTES,
  sanitizeFileName,
  validateDocumentFile,
} from '@/lib/vault';

const QuerySchema = z.object({
  entityType: z.enum(DOCUMENT_ENTITY_TYPES),
  entityId: z.string().min(1).max(128),
});

const UploadFieldsSchema = z.object({
  entityType: z.enum(DOCUMENT_ENTITY_TYPES),
  entityId: z.string().min(1).max(128),
  category: z.enum(DOCUMENT_CATEGORIES),
  notes: z.string().max(500).optional(),
});

const STAFF_ONLY_CATEGORIES = new Set<DocumentCategory>([
  'cpr_card',
  'bci_fbi',
  'tb_immunization',
]);

const ALLOWED_ROLES = new Set(['owner', 'admin', 'parent']);

async function authorizeEntityAccess(
  db: AppDb,
  params: {
    organizationId: string;
    userId: string;
    memberRole: string;
    entityType: DocumentEntityType;
    entityId: string;
  }
): Promise<{ ok: true } | { ok: false; status: 403 | 404; error: string }> {
  const { organizationId, userId, memberRole, entityType, entityId } = params;

  if (!ALLOWED_ROLES.has(memberRole)) {
    return { ok: false, status: 403, error: 'Forbidden.' };
  }

  if (entityType === 'employee') {
    if (memberRole === 'parent') {
      return { ok: false, status: 403, error: 'Forbidden: Staff documents are restricted to administrators.' };
    }
    const [emp] = await db
      .select({ id: employees.id })
      .from(employees)
      .where(and(eq(employees.id, entityId), eq(employees.organizationId, organizationId)))
      .limit(1);
    if (!emp) {
      return { ok: false, status: 404, error: 'Employee not found.' };
    }
    return { ok: true };
  }

  if (entityType === 'family') {
    const [fam] = await db
      .select({ id: families.id, linkedUserId: families.linkedUserId })
      .from(families)
      .where(and(eq(families.id, entityId), eq(families.organizationId, organizationId)))
      .limit(1);
    if (!fam) {
      return { ok: false, status: 404, error: 'Family not found.' };
    }
    if (memberRole === 'parent' && fam.linkedUserId !== userId) {
      return { ok: false, status: 403, error: 'Forbidden.' };
    }
    return { ok: true };
  }

  // entityType === 'child'
  const [child] = await db
    .select({ id: children.id, familyId: children.familyId })
    .from(children)
    .where(and(eq(children.id, entityId), eq(children.organizationId, organizationId)))
    .limit(1);
  if (!child) {
    return { ok: false, status: 404, error: 'Scholar not found.' };
  }

  if (memberRole === 'parent') {
    const [fam] = await db
      .select({ id: families.id })
      .from(families)
      .where(
        and(
          eq(families.id, child.familyId),
          eq(families.organizationId, organizationId),
          eq(families.linkedUserId, userId)
        )
      )
      .limit(1);
    if (!fam) {
      return { ok: false, status: 403, error: 'Forbidden.' };
    }
  }

  return { ok: true };
}

export const GET: APIRoute = async ({ url, locals }) => {
  if (!locals.user || !locals.organization || !locals.memberRole) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const parsed = QuerySchema.safeParse({
    entityType: url.searchParams.get('entityType') ?? '',
    entityId: url.searchParams.get('entityId') ?? '',
  });
  if (!parsed.success) {
    return Response.json({ error: 'Valid entityType and entityId query parameters are required.' }, { status: 400 });
  }

  const db = getDb(getWorkerEnv(locals).DB);
  const orgId = locals.organization.id;

  const authz = await authorizeEntityAccess(db, {
    organizationId: orgId,
    userId: locals.user.id,
    memberRole: locals.memberRole,
    entityType: parsed.data.entityType,
    entityId: parsed.data.entityId,
  });
  if (!authz.ok) {
    return Response.json({ error: authz.error }, { status: authz.status });
  }

  const rows = await db
    .select({
      id: documents.id,
      entityType: documents.entityType,
      entityId: documents.entityId,
      category: documents.category,
      fileName: documents.fileName,
      mimeType: documents.mimeType,
      sizeBytes: documents.sizeBytes,
      isEncrypted: documents.isEncrypted,
      uploadedByUserId: documents.uploadedByUserId,
      uploadedByName: documents.uploadedByName,
      notes: documents.notes,
      createdAt: documents.createdAt,
    })
    .from(documents)
    .where(
      and(
        eq(documents.organizationId, orgId),
        eq(documents.entityType, parsed.data.entityType),
        eq(documents.entityId, parsed.data.entityId)
      )
    )
    .orderBy(desc(documents.createdAt));

  return Response.json(
    {
      ok: true,
      storageConfigured: Boolean(getDocsBucket(getWorkerEnv(locals))),
      encryptionEnabled: Boolean(getEncryptionKey(getWorkerEnv(locals))),
      documents: rows,
    },
    {
      headers: {
        'Cache-Control': 'private, no-store',
      },
    }
  );
};

export const POST: APIRoute = async ({ request, locals }) => {
  if (!locals.user || !locals.organization || !locals.memberRole) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const bucket = getDocsBucket(getWorkerEnv(locals));
  if (!bucket) {
    return Response.json(
      {
        error: 'Private document storage (DOCS_BUCKET) is not configured yet. Please ask an administrator to bind R2.',
        storageConfigured: false,
      },
      { status: 503 }
    );
  }

  let formData: FormData;
  try {
    formData = await request.formData();
  } catch {
    return Response.json({ error: 'Expected multipart/form-data upload.' }, { status: 400 });
  }

  const fileField = formData.get('file');
  if (!fileField || typeof fileField === 'string') {
    return Response.json({ error: 'A document file is required.' }, { status: 400 });
  }

  const notesRaw = formData.get('notes');
  const parsed = UploadFieldsSchema.safeParse({
    entityType: String(formData.get('entityType') ?? ''),
    entityId: String(formData.get('entityId') ?? ''),
    category: String(formData.get('category') ?? ''),
    notes: typeof notesRaw === 'string' && notesRaw.trim().length > 0 ? notesRaw.trim() : undefined,
  });

  if (!parsed.success) {
    return Response.json({ error: 'Invalid document metadata (entityType, entityId, or category).' }, { status: 400 });
  }

  const d = parsed.data;
  if (locals.memberRole === 'parent' && STAFF_ONLY_CATEGORIES.has(d.category)) {
    return Response.json({ error: 'Forbidden: Staff compliance categories cannot be uploaded by parents.' }, { status: 403 });
  }

  const db = getDb(getWorkerEnv(locals).DB);
  const orgId = locals.organization.id;

  const authz = await authorizeEntityAccess(db, {
    organizationId: orgId,
    userId: locals.user.id,
    memberRole: locals.memberRole,
    entityType: d.entityType,
    entityId: d.entityId,
  });
  if (!authz.ok) {
    return Response.json({ error: authz.error }, { status: authz.status });
  }

  const validation = validateDocumentFile({
    mimeType: fileField.type || '',
    sizeBytes: fileField.size,
  });
  if (!validation.ok) {
    return Response.json({ error: validation.error }, { status: 400 });
  }

  const rawBytes = new Uint8Array(await fileField.arrayBuffer());
  if (rawBytes.byteLength === 0 || rawBytes.byteLength > MAX_DOCUMENT_BYTES) {
    return Response.json({ error: 'Uploaded file size is invalid or exceeds 10 MiB.' }, { status: 400 });
  }

  const docId = crypto.randomUUID();
  const safeName = sanitizeFileName(fileField.name || 'document', validation.mimeType);
  let r2Key: string;
  try {
    r2Key = buildDocumentR2Key(orgId, d.entityType, d.entityId, docId);
  } catch {
    return Response.json({ error: 'Invalid entity identifier.' }, { status: 400 });
  }

  const encryptionKey = getEncryptionKey(getWorkerEnv(locals));
  let payloadBytes: Uint8Array = rawBytes;
  let isEncrypted = false;
  if (encryptionKey) {
    payloadBytes = await encryptBytes(rawBytes, encryptionKey);
    isEncrypted = true;
  }

  await bucket.put(r2Key, payloadBytes, {
    httpMetadata: {
      contentType: isEncrypted ? 'application/octet-stream' : validation.mimeType,
    },
    customMetadata: {
      organizationId: orgId,
      entityType: d.entityType,
      entityId: d.entityId,
      documentId: docId,
      isEncrypted: String(isEncrypted),
    },
  });

  const now = new Date().toISOString();
  try {
    await db.insert(documents).values({
      id: docId,
      organizationId: orgId,
      entityType: d.entityType,
      entityId: d.entityId,
      category: d.category,
      fileName: safeName,
      mimeType: validation.mimeType,
      sizeBytes: rawBytes.byteLength,
      r2Key,
      isEncrypted,
      uploadedByUserId: locals.user.id,
      uploadedByName: locals.user.name,
      notes: d.notes ?? null,
      createdAt: now,
    });

    await db.insert(documentAuditLogs).values({
      id: crypto.randomUUID(),
      organizationId: orgId,
      documentId: docId,
      action: 'upload',
      actorUserId: locals.user.id,
      actorName: locals.user.name,
      actorRole: locals.memberRole,
      createdAt: now,
    });
  } catch (err) {
    await bucket.delete(r2Key).catch(() => {});
    throw err;
  }

  return Response.json(
    {
      ok: true,
      document: {
        id: docId,
        entityType: d.entityType,
        entityId: d.entityId,
        category: d.category,
        fileName: safeName,
        mimeType: validation.mimeType,
        sizeBytes: rawBytes.byteLength,
        isEncrypted,
        uploadedByUserId: locals.user.id,
        uploadedByName: locals.user.name,
        notes: d.notes ?? null,
        createdAt: now,
      },
    },
    { status: 201 }
  );
};
