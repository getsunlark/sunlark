import { getWorkerEnv } from '@/lib/cf-env';
import type { APIRoute } from 'astro';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { getDb } from '@/db';
import { attendanceAgreements, attendanceLogs, children } from '@/db/schema';
import { parseKinderConnectCsv } from '@/lib/kinderbridge';
import { calculateLatePickup, getDayKey, type WeeklyScheduleMap } from '@/lib/rules';

const ImportSchema = z.object({
  csvText: z.string().min(10),
});

export const POST: APIRoute = async ({ request, locals }) => {
  if (!locals.organization) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }
  if (!['owner', 'admin'].includes(locals.memberRole ?? '')) {
    return Response.json({ error: 'Forbidden: Only Center Directors can import KinderConnect attendance.' }, { status: 403 });
  }
  const orgId = locals.organization.id;
  const strikeMinutes = locals.tenantSettings?.lateStrikeMinutes ?? 60;

  try {
    const body = await request.json();
    const parsed = ImportSchema.safeParse(body);
    if (!parsed.success) {
      return Response.json({ error: 'Please paste or upload a valid KinderConnect CSV.' }, { status: 400 });
    }

    const { rows, errors } = parseKinderConnectCsv(parsed.data.csvText);
    const db = getDb(getWorkerEnv(locals).DB);
    const orgChildren = await db.select().from(children).where(eq(children.organizationId, orgId));

    let imported = 0;
    let skipped = 0;
    let unmatched = 0;
    let lateFlags = 0;
    const unmatchedNames: string[] = [];

    for (const row of rows) {
      const child = orgChildren.find(
        (c) =>
          (row.kinderConnectId && c.kinderConnectId?.toLowerCase() === row.kinderConnectId.toLowerCase()) ||
          c.fullLegalName.toLowerCase() === row.childName.toLowerCase()
      );

      if (!child) {
        unmatched++;
        if (row.childName) unmatchedNames.push(row.childName);
        continue;
      }

      const existing = await db
        .select()
        .from(attendanceLogs)
        .where(
          and(
            eq(attendanceLogs.organizationId, orgId),
            eq(attendanceLogs.childId, child.id),
            eq(attendanceLogs.serviceDate, row.serviceDate),
            eq(attendanceLogs.source, 'kinderconnect_csv')
          )
        )
        .limit(1);

      if (existing.length > 0) {
        skipped++;
        continue;
      }

      const [agreement] = await db
        .select()
        .from(attendanceAgreements)
        .where(
          and(
            eq(attendanceAgreements.organizationId, orgId),
            eq(attendanceAgreements.childId, child.id),
            eq(attendanceAgreements.isActive, true)
          )
        )
        .limit(1);

      let scheduledLatestPickup: string | null = null;
      const dayKey = getDayKey(row.serviceDate);
      if (agreement && dayKey !== 'sun') {
        const sched = JSON.parse(agreement.scheduleJson) as WeeklyScheduleMap;
        if (sched[dayKey]?.attending) {
          scheduledLatestPickup = sched[dayKey].latest || null;
        }
      }

      const checkInAt = row.checkInTime ? `${row.serviceDate}T${row.checkInTime}:00` : null;
      const checkOutAt = row.checkOutTime ? `${row.serviceDate}T${row.checkOutTime}:00` : null;

      let lateMinutes = 0;
      let feeApplies = false;
      let is60MinStrike = false;

      if (checkOutAt && scheduledLatestPickup) {
        const late = calculateLatePickup(checkOutAt, scheduledLatestPickup);
        lateMinutes = late.lateMinutes;
        feeApplies = late.feeApplies;
        is60MinStrike = late.lateMinutes >= strikeMinutes;
        if (feeApplies) lateFlags++;
      }

      await db.insert(attendanceLogs).values({
        id: crypto.randomUUID(),
        organizationId: orgId,
        childId: child.id,
        serviceDate: row.serviceDate,
        checkInAt,
        checkOutAt,
        dropOffBy: row.sponsorName ?? 'KinderSign Sponsor',
        pickUpBy: row.checkOutTime ? (row.sponsorName ?? 'KinderSign Sponsor') : null,
        source: 'kinderconnect_csv',
        scheduledLatestPickup,
        lateMinutes,
        lateFeeApplied: feeApplies,
        late60MinStrike: is60MinStrike,
        absentType: row.absentType,
        notes: row.absentType
          ? `Imported from KinderConnect (${row.absentType})`
          : feeApplies
            ? `KinderConnect import — Late pickup (${lateMinutes}m)`
            : 'Imported from Ohio KinderConnect CSV',
      });

      if (is60MinStrike) {
        await db
          .update(children)
          .set({ late60MinStrikes: child.late60MinStrikes + 1 })
          .where(and(eq(children.id, child.id), eq(children.organizationId, orgId)));
      }

      imported++;
    }

    return Response.json({
      ok: true,
      parsedCount: rows.length,
      imported,
      skipped,
      unmatched,
      unmatchedNames: [...new Set(unmatchedNames)],
      lateFlags,
      errors,
    });
  } catch (err) {
    console.error('KinderConnect import error:', err);
    return Response.json({ error: 'Failed to import KinderConnect CSV.' }, { status: 500 });
  }
};
