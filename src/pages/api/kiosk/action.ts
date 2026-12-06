import { getWorkerEnv } from '@/lib/cf-env';
import type { APIRoute } from 'astro';
import { and, desc, eq, isNull } from 'drizzle-orm';
import { z } from 'zod';
import { getDb } from '@/db';
import {
  attendanceAgreements,
  attendanceLogs,
  authorizedPickups,
  children,
  employees,
  employeeTimeLogs,
  families,
} from '@/db/schema';
import { verifyKioskRequest } from '@/lib/kiosk-auth';
import { calculateLatePickup, getDayKey, todayIsoDate, type WeeklyScheduleMap } from '@/lib/rules';

const KioskSchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('lookup_pin'),
    pin: z.string().min(4).max(8),
  }),
  z.object({
    action: z.literal('child_checkin'),
    childId: z.string().min(1),
    dropOffBy: z.string().min(1),
  }),
  z.object({
    action: z.literal('child_checkout'),
    logId: z.string().min(1),
    childId: z.string().min(1),
    pickUpBy: z.string().min(1),
  }),
  z.object({
    action: z.literal('staff_clockin'),
    employeeId: z.string().min(1),
    classroom: z.string().min(1),
  }),
  z.object({
    action: z.literal('staff_clockout'),
    timeLogId: z.string().min(1),
    handoffNotes: z.string().optional(),
  }),
]);

export const POST: APIRoute = async ({ request, locals }) => {
  try {
    const db = getDb(getWorkerEnv(locals).DB);
    // Strict Zero-Trust Kiosk Device Verification — scoped ONLY to paired organizationId
    const kiosk = await verifyKioskRequest(db, request);
    if (!kiosk) {
      return Response.json({ error: 'This kiosk tablet is not paired or has been revoked.' }, { status: 401 });
    }

    const body = await request.json();
    const parsed = KioskSchema.safeParse(body);
    if (!parsed.success) {
      return Response.json({ error: 'Invalid request' }, { status: 400 });
    }

    const orgId = kiosk.organizationId;
    const data = parsed.data;
    const today = todayIsoDate();

    if (data.action === 'lookup_pin') {
      // 1. Check Employee PIN within this organization ONLY
      const [emp] = await db
        .select()
        .from(employees)
        .where(and(eq(employees.organizationId, orgId), eq(employees.kioskPin, data.pin)))
        .limit(1);

      if (emp) {
        const [activeShift] = await db
          .select()
          .from(employeeTimeLogs)
          .where(
            and(
              eq(employeeTimeLogs.organizationId, orgId),
              eq(employeeTimeLogs.employeeId, emp.id),
              isNull(employeeTimeLogs.clockOutAt)
            )
          )
          .orderBy(desc(employeeTimeLogs.clockInAt))
          .limit(1);

        // Return ONLY minimum kiosk-safe fields (never hourlyRate, email, phone, etc.)
        return Response.json({
          type: 'employee',
          employee: {
            id: emp.id,
            fullName: emp.fullName,
            role: emp.role,
            assignedClassroom: emp.assignedClassroom,
            dcyPreliminaryApproved: emp.dcyPreliminaryApproved,
          },
          activeShift: activeShift
            ? { id: activeShift.id, classroom: activeShift.classroom, clockInAt: activeShift.clockInAt }
            : null,
        });
      }

      // 2. Check Family PIN within this organization ONLY
      const [fam] = await db
        .select()
        .from(families)
        .where(and(eq(families.organizationId, orgId), eq(families.kioskPin, data.pin), eq(families.status, 'active')))
        .limit(1);

      if (fam) {
        const famChildren = await db
          .select()
          .from(children)
          .where(
            and(
              eq(children.organizationId, orgId),
              eq(children.familyId, fam.id),
              eq(children.status, 'active')
            )
          );

        const enriched = await Promise.all(
          famChildren.map(async (child) => {
            const [openLog] = await db
              .select()
              .from(attendanceLogs)
              .where(
                and(
                  eq(attendanceLogs.organizationId, orgId),
                  eq(attendanceLogs.childId, child.id),
                  isNull(attendanceLogs.checkOutAt)
                )
              )
              .orderBy(desc(attendanceLogs.checkInAt))
              .limit(1);

            const pickups = await db
              .select({
                fullName: authorizedPickups.fullName,
                relationship: authorizedPickups.relationship,
                isRestricted: authorizedPickups.isRestricted,
              })
              .from(authorizedPickups)
              .where(and(eq(authorizedPickups.organizationId, orgId), eq(authorizedPickups.childId, child.id)));

            // Minimum kiosk-safe child data (never billing, balances, DOB, addresses)
            return {
              child: {
                id: child.id,
                fullLegalName: child.fullLegalName,
                classroom: child.classroom,
                allergies: child.allergies,
              },
              openLog: openLog ? { id: openLog.id, checkInAt: openLog.checkInAt } : null,
              pickups,
            };
          })
        );

        return Response.json({
          type: 'family',
          family: {
            primaryGuardianName: fam.primaryGuardianName,
            paymentSource: fam.paymentSource,
          },
          scholars: enriched,
        });
      }

      return Response.json({ error: 'PIN not recognized. Please see the front desk.' }, { status: 404 });
    }

    if (data.action === 'child_checkin') {
      // Verify child belongs to this organization
      const [child] = await db
        .select()
        .from(children)
        .where(and(eq(children.id, data.childId), eq(children.organizationId, orgId)))
        .limit(1);
      if (!child) return Response.json({ error: 'Scholar not found.' }, { status: 404 });

      const currentlyIn = await db
        .select()
        .from(attendanceLogs)
        .where(
          and(
            eq(attendanceLogs.organizationId, orgId),
            eq(attendanceLogs.serviceDate, today),
            isNull(attendanceLogs.checkOutAt)
          )
        );

      if (currentlyIn.length >= kiosk.licensedCapacity) {
        return Response.json(
          { error: `Licensed capacity (${kiosk.licensedCapacity}) reached. See Administrator.` },
          { status: 409 }
        );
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
      const dayKey = getDayKey(today);
      if (agreement && dayKey !== 'sun') {
        const sched = JSON.parse(agreement.scheduleJson) as WeeklyScheduleMap;
        if (sched[dayKey]?.attending) {
          scheduledLatestPickup = sched[dayKey].latest || null;
        }
      }

      const id = crypto.randomUUID();
      const now = new Date().toISOString();

      await db.insert(attendanceLogs).values({
        id,
        organizationId: orgId,
        childId: child.id,
        serviceDate: today,
        checkInAt: now,
        checkOutAt: null,
        dropOffBy: data.dropOffBy,
        pickUpBy: null,
        source: 'kiosk',
        scheduledLatestPickup,
        lateMinutes: 0,
        lateFeeApplied: false,
        late60MinStrike: false,
        absentType: null,
        notes: `Kiosk (${kiosk.deviceName}) check-in`,
      });

      return Response.json({ ok: true, id, checkInAt: now, scheduledLatestPickup });
    }

    if (data.action === 'child_checkout') {
      const [log] = await db
        .select()
        .from(attendanceLogs)
        .where(
          and(
            eq(attendanceLogs.id, data.logId),
            eq(attendanceLogs.childId, data.childId),
            eq(attendanceLogs.organizationId, orgId),
            isNull(attendanceLogs.checkOutAt)
          )
        )
        .limit(1);

      if (!log) return Response.json({ error: 'Active sign-in record not found for this scholar.' }, { status: 404 });

      const now = new Date().toISOString();
      const late = calculateLatePickup(now, log.scheduledLatestPickup);
      const isStrike = late.lateMinutes >= kiosk.lateStrikeMinutes;

      await db
        .update(attendanceLogs)
        .set({
          checkOutAt: now,
          pickUpBy: data.pickUpBy,
          lateMinutes: late.lateMinutes,
          lateFeeApplied: late.feeApplies,
          late60MinStrike: isStrike,
          notes: isStrike
            ? `60+ min late pickup (${late.lateMinutes}m) — Written warning/review required`
            : late.feeApplies
              ? `Late pickup (${late.lateMinutes}m) — Late fee flagged`
              : log.notes,
        })
        .where(and(eq(attendanceLogs.id, data.logId), eq(attendanceLogs.organizationId, orgId)));

      if (isStrike) {
        const [child] = await db
          .select()
          .from(children)
          .where(and(eq(children.id, data.childId), eq(children.organizationId, orgId)))
          .limit(1);
        if (child) {
          await db
            .update(children)
            .set({ late60MinStrikes: child.late60MinStrikes + 1 })
            .where(and(eq(children.id, child.id), eq(children.organizationId, orgId)));
        }
      }

      return Response.json({
        ok: true,
        checkOutAt: now,
        lateMinutes: late.lateMinutes,
        feeApplies: late.feeApplies,
        is60MinStrike: isStrike,
      });
    }

    if (data.action === 'staff_clockin') {
      const [emp] = await db
        .select()
        .from(employees)
        .where(and(eq(employees.id, data.employeeId), eq(employees.organizationId, orgId)))
        .limit(1);
      if (!emp) return Response.json({ error: 'Employee not found.' }, { status: 404 });

      if (!emp.dcyPreliminaryApproved) {
        return Response.json(
          { error: 'State Preliminary Approval is required before beginning duties near children.' },
          { status: 403 }
        );
      }

      const id = crypto.randomUUID();
      const now = new Date().toISOString();
      await db.insert(employeeTimeLogs).values({
        id,
        organizationId: orgId,
        employeeId: emp.id,
        shiftDate: today,
        clockInAt: now,
        clockOutAt: null,
        classroom: data.classroom,
        handoffNotes: null,
        totalMinutes: 0,
      });

      return Response.json({ ok: true, id, clockInAt: now });
    }

    if (data.action === 'staff_clockout') {
      const [shift] = await db
        .select()
        .from(employeeTimeLogs)
        .where(and(eq(employeeTimeLogs.id, data.timeLogId), eq(employeeTimeLogs.organizationId, orgId)))
        .limit(1);
      if (!shift) return Response.json({ error: 'Active shift not found.' }, { status: 404 });

      const now = new Date().toISOString();
      const totalMinutes = Math.max(
        1,
        Math.round((new Date(now).getTime() - new Date(shift.clockInAt).getTime()) / 60000)
      );

      await db
        .update(employeeTimeLogs)
        .set({
          clockOutAt: now,
          totalMinutes,
          handoffNotes: data.handoffNotes || null,
        })
        .where(and(eq(employeeTimeLogs.id, data.timeLogId), eq(employeeTimeLogs.organizationId, orgId)));

      return Response.json({ ok: true, clockOutAt: now, totalMinutes });
    }

    return Response.json({ error: 'Unhandled action' }, { status: 400 });
  } catch (err) {
    console.error('Kiosk API error:', err);
    return Response.json({ error: 'Server error processing kiosk action' }, { status: 500 });
  }
};
