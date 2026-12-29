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
  enrollmentEnvelopes,
  enrollmentSignatureEvents,
  families,
} from '@/db/schema';
import {
  DrawnSignatureDataSchema,
  extractRequestAuditContext,
  ParentSignatureInputSchema,
  sha256Hex,
} from '@/lib/enrollment-esign';
import { parseScheduleJson, summarizeSchedule } from '@/lib/enrollment-review';
import { completeParentEnrollmentSignature } from '@/lib/enrollment-workflow';
import { normalizeKioskSigningCode, verifyKioskRequest } from '@/lib/kiosk-auth';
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
    signatureData: DrawnSignatureDataSchema.optional(),
  }),
  z.object({
    action: z.literal('child_checkout'),
    logId: z.string().min(1),
    childId: z.string().min(1),
    pickUpBy: z.string().min(1),
    signatureData: DrawnSignatureDataSchema.optional(),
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
  z.object({
    action: z.literal('kiosk_lookup_enrollment'),
    code: z.string().min(4).max(16),
  }),
  z
    .object({
      action: z.literal('kiosk_sign_enrollment'),
      code: z.string().min(4).max(16),
      emergencyTransportAuthorized: z.boolean(),
      emergencyTransportDeclinedAction: z.string().max(1000).optional(),
      parentSignature: ParentSignatureInputSchema,
    })
    .superRefine((val, ctx) => {
      if (
        val.emergencyTransportAuthorized === false &&
        (!val.emergencyTransportDeclinedAction || val.emergencyTransportDeclinedAction.trim().length < 3)
      ) {
        ctx.addIssue({
          code: 'custom',
          path: ['emergencyTransportDeclinedAction'],
          message: 'Please provide alternative emergency action instructions when declining emergency transportation.',
        });
      }
    }),
]);

export const POST: APIRoute = async ({ request, locals }) => {
  try {
    const env = getWorkerEnv(locals);
    const db = getDb(env.DB);
    // Strict Zero-Trust Kiosk Device Verification — scoped ONLY to paired organizationId
    const kiosk = await verifyKioskRequest(db, request);
    if (!kiosk) {
      return Response.json({ error: 'This kiosk tablet is not paired or has been revoked.' }, { status: 401 });
    }

    const body = await request.json();
    const parsed = KioskSchema.safeParse(body);
    if (!parsed.success) {
      return Response.json(
        { error: parsed.error.issues[0]?.message || 'Invalid request' },
        { status: 400 }
      );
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
      if (kiosk.kioskRequireSignature && !data.signatureData) {
        return Response.json(
          { error: 'Please sign with your finger on the kiosk pad before checking in.', code: 'SIGNATURE_REQUIRED' },
          { status: 400 }
        );
      }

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
        checkInSignatureJson: data.signatureData ? JSON.stringify(data.signatureData) : null,
        checkInDeviceId: kiosk.deviceId,
        checkOutSignatureJson: null,
        checkOutDeviceId: null,
        source: 'kiosk',
        scheduledLatestPickup,
        lateMinutes: 0,
        lateFeeApplied: false,
        late60MinStrike: false,
        absentType: null,
        notes: `Kiosk (${kiosk.deviceName}) check-in`,
      });

      return Response.json({
        ok: true,
        id,
        checkInAt: now,
        scheduledLatestPickup,
        hasSignature: Boolean(data.signatureData),
      });
    }

    if (data.action === 'child_checkout') {
      if (kiosk.kioskRequireSignature && !data.signatureData) {
        return Response.json(
          { error: 'Please sign with your finger on the kiosk pad before checking out.', code: 'SIGNATURE_REQUIRED' },
          { status: 400 }
        );
      }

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
          checkOutSignatureJson: data.signatureData ? JSON.stringify(data.signatureData) : null,
          checkOutDeviceId: kiosk.deviceId,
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
        hasSignature: Boolean(data.signatureData),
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
        source: 'kiosk',
        loggedBy: null,
        updatedBy: null,
        updatedAt: null,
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

    if (data.action === 'kiosk_lookup_enrollment') {
      const normalized = normalizeKioskSigningCode(data.code);
      if (normalized.length < 4) {
        return Response.json({ error: 'Please enter the 6-character kiosk signing code.' }, { status: 400 });
      }
      const codeHash = await sha256Hex(normalized);
      const now = new Date().toISOString();

      const [envelope] = await db
        .select()
        .from(enrollmentEnvelopes)
        .where(
          and(
            eq(enrollmentEnvelopes.organizationId, orgId),
            eq(enrollmentEnvelopes.kioskSignCodeHash, codeHash),
            eq(enrollmentEnvelopes.status, 'awaiting_parent')
          )
        )
        .limit(1);

      if (!envelope) {
        return Response.json(
          { error: 'Signing code not found or already completed. Ask the front desk for a fresh code.' },
          { status: 404 }
        );
      }

      if (envelope.kioskSignCodeExpiresAt && envelope.kioskSignCodeExpiresAt < now) {
        return Response.json(
          { error: 'This kiosk signing code has expired. Please ask the front desk for a new code.' },
          { status: 400 }
        );
      }

      const [[child], [family], pickups, [agreement]] = await Promise.all([
        db
          .select()
          .from(children)
          .where(and(eq(children.id, envelope.childId), eq(children.organizationId, orgId)))
          .limit(1),
        db
          .select()
          .from(families)
          .where(and(eq(families.id, envelope.familyId), eq(families.organizationId, orgId)))
          .limit(1),
        db
          .select({
            fullName: authorizedPickups.fullName,
            relationship: authorizedPickups.relationship,
            isEmergencyContact: authorizedPickups.isEmergencyContact,
            isRestricted: authorizedPickups.isRestricted,
          })
          .from(authorizedPickups)
          .where(and(eq(authorizedPickups.childId, envelope.childId), eq(authorizedPickups.organizationId, orgId))),
        db
          .select()
          .from(attendanceAgreements)
          .where(
            and(
              eq(attendanceAgreements.childId, envelope.childId),
              eq(attendanceAgreements.organizationId, orgId),
              eq(attendanceAgreements.isActive, true)
            )
          )
          .limit(1),
      ]);

      if (!child || !family) {
        return Response.json({ error: 'Enrollment record not found.' }, { status: 404 });
      }

      const { ipAddress, userAgent } = extractRequestAuditContext(request);
      await db.insert(enrollmentSignatureEvents).values({
        id: crypto.randomUUID(),
        organizationId: orgId,
        envelopeId: envelope.id,
        childId: child.id,
        eventType: 'signing_page_viewed',
        actorRole: 'parent',
        actorName: family.primaryGuardianName,
        actorUserId: null,
        ipAddress,
        userAgent,
        documentHashSha256: envelope.documentHashSha256,
        metadataJson: JSON.stringify({
          channel: 'kiosk',
          kioskDeviceId: kiosk.deviceId,
          kioskDeviceName: kiosk.deviceName,
        }),
        createdAt: now,
      });

      const sched = parseScheduleJson(agreement?.scheduleJson);
      const scheduleSummary = summarizeSchedule(sched);

      // Strict minimum kiosk-safe review payload (no billing balances or other families)
      return Response.json({
        ok: true,
        child: {
          fullLegalName: child.fullLegalName,
          dob: child.dob,
          classroom: child.classroom,
          startDate: child.startDate,
          allergies: child.allergies || 'None known',
          chronicConditions: child.chronicConditions || null,
          emergencyTransportAuthorized: child.emergencyTransportAuthorized,
          emergencyTransportDeclinedAction: child.emergencyTransportDeclinedAction || null,
        },
        family: {
          primaryGuardianName: family.primaryGuardianName,
          primaryRelationship: family.primaryRelationship,
        },
        pickups,
        scheduleSummary,
        documentVersion: envelope.documentVersion,
        disclosureVersion: envelope.disclosureVersion,
        documentHashSha256: envelope.documentHashSha256,
      });
    }

    if (data.action === 'kiosk_sign_enrollment') {
      const normalized = normalizeKioskSigningCode(data.code);
      if (normalized.length < 4) {
        return Response.json({ error: 'Invalid kiosk signing code.' }, { status: 400 });
      }
      const codeHash = await sha256Hex(normalized);
      const now = new Date().toISOString();

      const [envelope] = await db
        .select()
        .from(enrollmentEnvelopes)
        .where(
          and(
            eq(enrollmentEnvelopes.organizationId, orgId),
            eq(enrollmentEnvelopes.kioskSignCodeHash, codeHash),
            eq(enrollmentEnvelopes.status, 'awaiting_parent')
          )
        )
        .limit(1);

      if (!envelope) {
        return Response.json(
          { error: 'This kiosk signing code is invalid or has already been signed.' },
          { status: 400 }
        );
      }

      if (envelope.kioskSignCodeExpiresAt && envelope.kioskSignCodeExpiresAt < now) {
        return Response.json(
          { error: 'This kiosk signing code has expired. Please ask the front desk for a new code.' },
          { status: 400 }
        );
      }

      const result = await completeParentEnrollmentSignature({
        db,
        env,
        request,
        envelope,
        emergencyTransportAuthorized: data.emergencyTransportAuthorized,
        emergencyTransportDeclinedAction: data.emergencyTransportDeclinedAction,
        parentSignature: data.parentSignature,
        kioskContext: { deviceId: kiosk.deviceId, deviceName: kiosk.deviceName },
      });

      if (!result.ok) {
        return Response.json({ error: result.error }, { status: result.status });
      }

      return Response.json({
        ok: true,
        childId: result.childId,
        envelopeId: result.envelopeId,
        documentHashSha256: result.documentHashSha256,
        childName: result.childName,
      });
    }

    return Response.json({ error: 'Unhandled action' }, { status: 400 });
  } catch (err) {
    console.error('Kiosk API error:', err);
    return Response.json({ error: 'Server error processing kiosk action' }, { status: 500 });
  }
};
