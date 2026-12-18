import { getWorkerEnv } from '@/lib/cf-env';
import type { APIRoute } from 'astro';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { getDb } from '@/db';
import { attendanceLogs, children, families } from '@/db/schema';
import { sendTransactionalEmail } from '@/lib/email';
import { getPostHogServer } from '@/lib/posthog-server';

const AbsenceSchema = z.object({
  childId: z.string().min(1),
  serviceDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD date format'),
  reason: z.string().min(2).max(200),
});

export const POST: APIRoute = async ({ request, locals }) => {
  if (!locals.user || !locals.organization) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const parsed = AbsenceSchema.safeParse(await request.json());
  if (!parsed.success) {
    return Response.json({ error: 'Please select a scholar, date, and brief reason.' }, { status: 400 });
  }

  const { childId, serviceDate, reason } = parsed.data;
  const db = getDb(getWorkerEnv(locals).DB);
  const orgId = locals.organization.id;

  // Verify the child belongs to this organization (and if parent, strictly to their linked family)
  const [child] = await db
    .select()
    .from(children)
    .where(and(eq(children.id, childId), eq(children.organizationId, orgId)))
    .limit(1);

  if (!child) {
    return Response.json({ error: 'Scholar not found.' }, { status: 404 });
  }

  if (locals.memberRole === 'parent') {
    const [fam] = await db
      .select()
      .from(families)
      .where(and(eq(families.id, child.familyId), eq(families.organizationId, orgId), eq(families.linkedUserId, locals.user.id)))
      .limit(1);
    if (!fam) {
      return Response.json({ error: 'Forbidden: you can only report absences for your own scholar.' }, { status: 403 });
    }
  }

  // Prevent duplicate absence notice for same child + date
  const existing = await db
    .select()
    .from(attendanceLogs)
    .where(
      and(
        eq(attendanceLogs.organizationId, orgId),
        eq(attendanceLogs.childId, child.id),
        eq(attendanceLogs.serviceDate, serviceDate),
        eq(attendanceLogs.absentType, 'absent')
      )
    )
    .limit(1);

  if (existing.length > 0) {
    await db
      .update(attendanceLogs)
      .set({ notes: `Parent-reported absence (${locals.user.name}): ${reason}` })
      .where(eq(attendanceLogs.id, existing[0].id));
    return Response.json({ ok: true, id: existing[0].id, updated: true });
  }

  const id = crypto.randomUUID();
  await db.insert(attendanceLogs).values({
    id,
    organizationId: orgId,
    childId: child.id,
    serviceDate,
    checkInAt: null,
    checkOutAt: null,
    dropOffBy: null,
    pickUpBy: null,
    source: 'manual',
    scheduledLatestPickup: null,
    lateMinutes: 0,
    lateFeeApplied: false,
    late60MinStrike: false,
    absentType: 'absent',
    notes: `Parent-reported absence (${locals.user.name}): ${reason}`,
  });

  if (locals.tenantSettings?.email) {
    const centerName = locals.tenantSettings.legalName || locals.organization.name;
    await sendTransactionalEmail(getWorkerEnv(locals), {
      to: locals.tenantSettings.email,
      fromName: centerName,
      subject: `Absence Reported: ${child.fullLegalName} (${serviceDate})`,
      text: `${locals.user.name} reported ${child.fullLegalName} (${child.classroom}) absent for ${serviceDate}. Reason: ${reason}`,
      html: `<p><strong>${locals.user.name}</strong> reported <strong>${child.fullLegalName}</strong> (${child.classroom}) absent for <strong>${serviceDate}</strong>.</p><p>Reason: ${reason}</p>`,
    });
  }

  const posthog = getPostHogServer(locals);
  if (posthog) {
    posthog.capture({
      event: 'absence_reported',
      properties: {
        reporter_role: locals.memberRole ?? null,
        classroom: child.classroom,
      },
      groups: { organization: orgId },
    });
    await posthog.flush().catch(() => {});
  }

  return Response.json({ ok: true, id });
};
