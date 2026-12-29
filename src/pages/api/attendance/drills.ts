import { getWorkerEnv } from '@/lib/cf-env';
import type { APIRoute } from 'astro';
import { desc, isNull } from 'drizzle-orm';
import { z } from 'zod';
import { getDb } from '@/db';
import { attendanceLogs, employeeTimeLogs, safetyDrills } from '@/db/schema';
import { createScopedDb, normalizeScopedRole, ScopedDbForbiddenError } from '@/db/scoped';
import { documentAuditLogs } from '@/db/vault-schema';
import { parseAndValidateEvidenceImage } from '@/lib/camera-compress';
import { todayIsoDate } from '@/lib/rules';
import { encryptBytes, getDocsBucket, getEncryptionKey } from '@/lib/vault';

const CreateDrillSchema = z.object({
  drillType: z.enum(['fire', 'tornado', 'lockdown']),
  drillDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  drillTime: z.string().regex(/^\d{2}:\d{2}$/).optional(),
  childrenCount: z.coerce.number().int().min(0).max(500).optional(),
  staffCount: z.coerce.number().int().min(0).max(500).optional(),
  durationSeconds: z.coerce.number().int().min(0).max(7200).nullable().optional(),
  conductedBy: z.string().trim().min(1).max(120).optional(),
  notes: z.string().trim().max(1000).nullable().optional(),
  evidenceDataUrl: z.string().max(4_000_000).nullable().optional(),
});

function currentLocalHHMM(timeZone: string, now = new Date()): string {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(now);
  const h = parts.find((p) => p.type === 'hour')?.value ?? '09';
  const m = parts.find((p) => p.type === 'minute')?.value ?? '00';
  return `${h === '24' ? '00' : h}:${m}`;
}

export const GET: APIRoute = async ({ locals }) => {
  if (!locals.organization || !locals.user) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const scoped = createScopedDb(getWorkerEnv(locals).DB, {
      organizationId: locals.organization.id,
      role: normalizeScopedRole(locals.memberRole),
      userId: locals.user.id,
    });

    const drills = await scoped
      .read('safety_drills')
      .select()
      .from(safetyDrills)
      .where(scoped.orgScope(safetyDrills))
      .orderBy(desc(safetyDrills.drillDate), desc(safetyDrills.createdAt))
      .limit(50);

    return Response.json({ ok: true, drills });
  } catch (err) {
    if (err instanceof ScopedDbForbiddenError) {
      return Response.json({ error: err.message }, { status: 403 });
    }
    throw err;
  }
};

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

  const parsed = CreateDrillSchema.safeParse(body);
  if (!parsed.success) {
    return Response.json(
      { error: 'Please select a valid drill type (fire, tornado, or lockdown) and valid fields.' },
      { status: 400 }
    );
  }

  try {
    const scoped = createScopedDb(getWorkerEnv(locals).DB, {
      organizationId: locals.organization.id,
      role: normalizeScopedRole(locals.memberRole),
      userId: locals.user.id,
    });

    // Enforce write access upfront before auto-counting
    scoped.assertAccess('safety_drills', 'write');

    const d = parsed.data;
    const orgId = locals.organization.id;
    const tz = locals.tenantSettings?.timezone || 'America/New_York';
    const now = new Date();
    const nowIso = now.toISOString();
    const drillId = crypto.randomUUID();

    // Optional encrypted evidence photo upload
    let evidenceR2Key: string | null = null;
    let evidenceMime: string | null = null;
    let evidenceSizeBytes = 0;
    let uploadedBucket: R2Bucket | null = null;

    const rawEvidence = typeof d.evidenceDataUrl === 'string' ? d.evidenceDataUrl.trim() : '';
    if (rawEvidence.length > 0) {
      const validatedImg = parseAndValidateEvidenceImage(rawEvidence);
      if (!validatedImg.ok) {
        return Response.json({ error: validatedImg.error }, { status: 400 });
      }

      const bucket = getDocsBucket(getWorkerEnv(locals));
      const encKey = getEncryptionKey(getWorkerEnv(locals));
      if (!bucket) {
        return Response.json(
          {
            error:
              'Private evidence storage (DOCS_BUCKET) is not configured yet. Log the drill without a photo or ask an administrator to enable R2 storage.',
            storageConfigured: false,
          },
          { status: 503 }
        );
      }
      if (!encKey) {
        return Response.json(
          {
            error:
              'Document encryption key (DOCUMENT_ENCRYPTION_KEY) is not configured yet. Evidence photos require AES-256-GCM encryption.',
            storageConfigured: false,
          },
          { status: 503 }
        );
      }

      const r2Key = `${orgId}/evidence/drill/${drillId}.enc`;
      const encryptedBytes = await encryptBytes(validatedImg.bytes, encKey);

      await bucket.put(r2Key, encryptedBytes, {
        httpMetadata: { contentType: 'application/octet-stream' },
        customMetadata: {
          organizationId: orgId,
          evidenceType: 'drill',
          evidenceId: drillId,
          mimeType: validatedImg.mime,
          isEncrypted: 'true',
        },
      });

      uploadedBucket = bucket;
      evidenceR2Key = r2Key;
      evidenceMime = validatedImg.mime;
      evidenceSizeBytes = validatedImg.sizeBytes;
    }

    let childrenCount = d.childrenCount;
    if (childrenCount === undefined) {
      const activeKids = await scoped
        .read('attendance_logs')
        .select({ id: attendanceLogs.id })
        .from(attendanceLogs)
        .where(scoped.orgScope(attendanceLogs, isNull(attendanceLogs.checkOutAt), isNull(attendanceLogs.absentType)));
      childrenCount = activeKids.length;
    }

    let staffCount = d.staffCount;
    if (staffCount === undefined) {
      const activeStaff = await scoped
        .read('employee_time_logs')
        .select({ id: employeeTimeLogs.id })
        .from(employeeTimeLogs)
        .where(scoped.orgScope(employeeTimeLogs, isNull(employeeTimeLogs.clockOutAt)));
      staffCount = activeStaff.length;
    }

    const drill = {
      id: drillId,
      organizationId: orgId,
      drillType: d.drillType,
      drillDate: d.drillDate ?? todayIsoDate(tz, now),
      drillTime: d.drillTime ?? currentLocalHHMM(tz, now),
      childrenCount,
      staffCount,
      durationSeconds: d.durationSeconds ?? null,
      conductedBy: d.conductedBy || locals.user.name,
      notes: d.notes ? d.notes.trim() : null,
      evidenceR2Key,
      evidenceMime,
      evidenceSizeBytes,
      createdAt: nowIso,
    };

    try {
      await scoped.write('safety_drills').insert(safetyDrills).values(drill);

      if (evidenceR2Key) {
        const db = getDb(getWorkerEnv(locals).DB);
        await db.insert(documentAuditLogs).values({
          id: crypto.randomUUID(),
          organizationId: orgId,
          documentId: `evidence:drill:${drillId}`,
          action: 'upload',
          actorUserId: locals.user.id,
          actorName: locals.user.name,
          actorRole: locals.memberRole || 'staff',
          createdAt: nowIso,
        });
      }
    } catch (insertErr) {
      if (uploadedBucket && evidenceR2Key) {
        await uploadedBucket.delete(evidenceR2Key).catch(() => {});
      }
      throw insertErr;
    }

    return Response.json({ ok: true, drill });
  } catch (err) {
    if (err instanceof ScopedDbForbiddenError) {
      return Response.json({ error: err.message }, { status: 403 });
    }
    throw err;
  }
};
