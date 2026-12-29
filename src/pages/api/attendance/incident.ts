import { getWorkerEnv } from '@/lib/cf-env';
import type { APIRoute } from 'astro';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { childIncidentLogs, children, documentAuditLogs } from '@/db/schema';
import {
  createScopedDb,
  normalizeScopedRole,
  ScopedDbForbiddenError,
  type ScopedRole,
} from '@/db/scoped';
import { parseAndValidateEvidenceImage } from '@/lib/camera-compress';
import { todayIsoDate } from '@/lib/rules';
import { encryptBytes, getDocsBucket, getEncryptionKey } from '@/lib/vault';

const IncidentSchema = z.object({
  childId: z.string().min(1),
  incidentDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  incidentType: z.enum(['injury', 'illness', 'late_pickup_warning', 'disenrollment_notice', 'behavioral']),
  description: z.string().min(5),
  actionTaken: z.string().min(3),
  parentNotified: z.boolean().default(true),
  dcyReportRequired: z.boolean().default(false),
  evidenceDataUrl: z.string().optional(),
  evidencePolicyAcknowledged: z.boolean().optional().default(false),
});

export type IncidentEvidenceGuardrailResult =
  | { ok: true }
  | { ok: false; status: 400 | 403; error: string };

/**
 * Pure policy & RBAC guardrail for attaching confidential DCY 01299 incident photo evidence.
 * - Text-only incident reports are allowed for Staff & Directors.
 * - Photo evidence is strictly Director-only (`owner` | `admin`) and requires explicit
 *   acknowledgement of the Ohio Child-Protection Policy guardrail.
 */
export function validateIncidentEvidenceGuardrail(input: {
  role: ScopedRole;
  hasEvidence: boolean;
  policyAcknowledged: boolean;
}): IncidentEvidenceGuardrailResult {
  if (!input.hasEvidence) {
    return { ok: true };
  }

  if (input.role !== 'owner' && input.role !== 'admin') {
    return {
      ok: false,
      status: 403,
      error: 'Forbidden: Confidential incident photo evidence is restricted to Directors only.',
    };
  }

  if (input.policyAcknowledged !== true) {
    return {
      ok: false,
      status: 400,
      error:
        'You must confirm the Ohio Child-Protection Policy guardrail (no sensitive/private body areas) before attaching an incident photo.',
    };
  }

  return { ok: true };
}

export const POST: APIRoute = async ({ request, locals }) => {
  if (!locals.organization || !locals.user) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: 'Invalid JSON body.' }, { status: 400 });
  }

  const parsed = IncidentSchema.safeParse(body);
  if (!parsed.success) {
    return Response.json({ error: 'Please complete all incident report fields.' }, { status: 400 });
  }

  const role = normalizeScopedRole(locals.memberRole);
  const d = parsed.data;
  const rawEvidence = typeof d.evidenceDataUrl === 'string' ? d.evidenceDataUrl.trim() : '';
  const hasEvidence = rawEvidence.length > 0;

  // Enforce Director-only & Ohio Child-Protection Policy guardrail before any DB/R2 work
  const guardrail = validateIncidentEvidenceGuardrail({
    role,
    hasEvidence,
    policyAcknowledged: d.evidencePolicyAcknowledged === true,
  });
  if (!guardrail.ok) {
    return Response.json({ error: guardrail.error }, { status: guardrail.status });
  }

  let validatedImage: Extract<ReturnType<typeof parseAndValidateEvidenceImage>, { ok: true }> | null = null;
  let bucket: R2Bucket | null = null;
  let encryptionKey: string | null = null;

  if (hasEvidence) {
    const imgResult = parseAndValidateEvidenceImage(rawEvidence);
    if (!imgResult.ok) {
      return Response.json({ error: imgResult.error }, { status: 400 });
    }
    validatedImage = imgResult;

    bucket = getDocsBucket(getWorkerEnv(locals));
    encryptionKey = getEncryptionKey(getWorkerEnv(locals));
    if (!bucket || !encryptionKey) {
      return Response.json(
        {
          error:
            'Encrypted evidence storage (DOCS_BUCKET / DOCUMENT_ENCRYPTION_KEY) is not configured yet. Please submit the report without a photo or ask your administrator to enable R2.',
          storageConfigured: Boolean(bucket),
          encryptionEnabled: Boolean(encryptionKey),
        },
        { status: 503 }
      );
    }
  }

  try {
    const scoped = createScopedDb(getWorkerEnv(locals).DB, {
      organizationId: locals.organization.id,
      role,
      userId: locals.user.id,
    });

    // Assert write access upfront before reading/writing R2
    scoped.assertAccess('child_incident_logs', 'write');

    const [child] = await scoped
      .read('children')
      .select({ id: children.id })
      .from(children)
      .where(scoped.orgScope(children, eq(children.id, d.childId)))
      .limit(1);

    if (!child) {
      return Response.json({ error: 'Scholar not found.' }, { status: 404 });
    }

    const now = new Date().toISOString();
    const id = crypto.randomUUID();
    const tz = locals.tenantSettings?.timezone || 'America/New_York';

    let evidenceR2Key: string | null = null;
    let evidenceMime: string | null = null;
    let evidenceSizeBytes = 0;

    if (hasEvidence && validatedImage && bucket && encryptionKey) {
      evidenceR2Key = `${locals.organization.id}/evidence/incident/${id}.enc`;
      const encrypted = await encryptBytes(validatedImage.bytes, encryptionKey);
      await bucket.put(evidenceR2Key, encrypted, {
        httpMetadata: {
          contentType: 'application/octet-stream',
        },
        customMetadata: {
          organizationId: locals.organization.id,
          entityType: 'incident',
          entityId: id,
          originalMime: validatedImage.mime,
          isEncrypted: 'true',
        },
      });
      evidenceMime = validatedImage.mime;
      evidenceSizeBytes = validatedImage.sizeBytes;
    }

    try {
      await scoped
        .write('child_incident_logs')
        .insert(childIncidentLogs)
        .values({
          id,
          organizationId: locals.organization.id,
          childId: child.id,
          incidentDate: d.incidentDate ?? todayIsoDate(tz),
          incidentType: d.incidentType,
          description: d.description.trim(),
          actionTaken: d.actionTaken.trim(),
          parentNotifiedAt: d.parentNotified ? now : null,
          reportedBy: locals.user.name,
          dcyReportRequired: d.dcyReportRequired,
          evidenceR2Key,
          evidenceMime,
          evidenceSizeBytes,
          evidencePolicyAcknowledged: hasEvidence ? true : false,
          createdAt: now,
        });

      if (hasEvidence && evidenceR2Key) {
        await scoped
          .write('document_audit_logs')
          .insert(documentAuditLogs)
          .values({
            id: crypto.randomUUID(),
            organizationId: locals.organization.id,
            documentId: `incident:${id}`,
            action: 'upload',
            actorUserId: locals.user.id,
            actorName: locals.user.name,
            actorRole: role,
            createdAt: now,
          });
      }
    } catch (dbErr) {
      if (bucket && evidenceR2Key) {
        await bucket.delete(evidenceR2Key).catch(() => {});
      }
      throw dbErr;
    }

    return Response.json({
      ok: true,
      id,
      hasEvidence: Boolean(evidenceR2Key),
    });
  } catch (err) {
    if (err instanceof ScopedDbForbiddenError) {
      return Response.json({ error: err.message }, { status: 403 });
    }
    throw err;
  }
};
