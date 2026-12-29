import type { APIRoute } from 'astro';
import { getDb } from '@/db';
import { getWorkerEnv } from '@/lib/cf-env';
import { MAX_EXTRACTION_BYTES } from '@/lib/document-parser';
import { getOrgEntitlements } from '@/lib/entitlements';
import { extractEnrollmentDocument } from '@/lib/enrollment-extraction';

export const POST: APIRoute = async ({ request, locals }) => {
  if (!locals.organization || !locals.user) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  let formData: FormData;
  try {
    formData = await request.formData();
  } catch {
    return Response.json({ error: 'Expected multipart/form-data upload.' }, { status: 400 });
  }

  const fileField = formData.get('file');
  if (!fileField || typeof fileField === 'string') {
    return Response.json({ error: 'Please attach an enrollment document file.' }, { status: 400 });
  }

  if (fileField.size <= 0 || fileField.size > MAX_EXTRACTION_BYTES) {
    return Response.json(
      { error: 'File is empty or exceeds the 10 MiB size limit.' },
      { status: 400 }
    );
  }

  const env = getWorkerEnv(locals);
  const entitlements = await getOrgEntitlements(getDb(env.DB), locals.organization.id, env);
  const bytes = new Uint8Array(await fileField.arrayBuffer());
  const result = await extractEnrollmentDocument({
    bytes,
    mimeType: fileField.type || '',
    fileName: fileField.name || 'enrollment-document',
    env,
    allowVisionAi: entitlements.planKey !== 'starter_monthly',
  });

  if (!result.ok) {
    return Response.json({ error: result.error }, { status: result.statusCode });
  }

  return Response.json(result, {
    status: 200,
    headers: { 'Cache-Control': 'private, no-store' },
  });
};
