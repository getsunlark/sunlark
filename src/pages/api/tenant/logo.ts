import { getWorkerEnv } from '@/lib/cf-env';
import type { APIRoute } from 'astro';
import { eq } from 'drizzle-orm';
import { getDb } from '@/db';
import { organization, tenantSettings } from '@/db/schema';
import {
  MAX_LOGO_BYTES,
  buildLogoR2Key,
  buildLogoUrl,
  isValidLogoOrgId,
  validateLogoBytes,
} from '@/lib/logo';
import { getDocsBucket } from '@/lib/vault';

function requireDirectorAccess(locals: App.Locals): Response | null {
  if (!locals.organization || !['owner', 'admin'].includes(locals.memberRole ?? '')) {
    return Response.json({ error: 'Administrator access required.' }, { status: 403 });
  }
  return null;
}

export const POST: APIRoute = async ({ request, locals }) => {
  const denied = requireDirectorAccess(locals);
  if (denied) return denied;

  const org = locals.organization!;
  if (!isValidLogoOrgId(org.id)) {
    return Response.json({ error: 'Invalid organization identifier.' }, { status: 400 });
  }

  const bucket = getDocsBucket(getWorkerEnv(locals));
  if (!bucket) {
    return Response.json(
      { error: 'Object storage (DOCS_BUCKET) is not configured.' },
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
    return Response.json({ error: 'A logo image file is required in the "file" field.' }, { status: 400 });
  }

  if (fileField.size === 0) {
    return Response.json({ error: 'Uploaded logo file is empty.' }, { status: 400 });
  }

  if (fileField.size > MAX_LOGO_BYTES) {
    return Response.json(
      { error: 'Logo exceeds the 512 KB maximum size limit.' },
      { status: 413 }
    );
  }

  const bytes = new Uint8Array(await fileField.arrayBuffer());
  const validation = validateLogoBytes(bytes);
  if (!validation.ok) {
    return Response.json({ error: validation.error }, { status: validation.status });
  }

  const key = buildLogoR2Key(org.id);
  await bucket.put(key, bytes, {
    httpMetadata: {
      contentType: validation.mimeType,
    },
  });

  const logoUrl = buildLogoUrl(org.id);
  const db = getDb(getWorkerEnv(locals).DB);
  const now = new Date().toISOString();

  await Promise.all([
    db
      .update(tenantSettings)
      .set({ logoUrl, updatedAt: now })
      .where(eq(tenantSettings.organizationId, org.id)),
    db
      .update(organization)
      .set({ logo: logoUrl })
      .where(eq(organization.id, org.id)),
  ]);

  return Response.json({ ok: true, logoUrl }, { status: 200 });
};

export const DELETE: APIRoute = async ({ locals }) => {
  const denied = requireDirectorAccess(locals);
  if (denied) return denied;

  const org = locals.organization!;
  const bucket = getDocsBucket(getWorkerEnv(locals));
  if (bucket && isValidLogoOrgId(org.id)) {
    await bucket.delete(buildLogoR2Key(org.id)).catch(() => {});
  }

  const db = getDb(getWorkerEnv(locals).DB);
  const now = new Date().toISOString();

  await Promise.all([
    db
      .update(tenantSettings)
      .set({ logoUrl: '', updatedAt: now })
      .where(eq(tenantSettings.organizationId, org.id)),
    db
      .update(organization)
      .set({ logo: '' })
      .where(eq(organization.id, org.id)),
  ]);

  return Response.json({ ok: true }, { status: 200 });
};
