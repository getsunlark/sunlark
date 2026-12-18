import { getWorkerEnv } from '@/lib/cf-env';
import type { APIRoute } from 'astro';
import { desc } from 'drizzle-orm';
import {
  attendanceLogs,
  authorizedPickups,
  childIncidentLogs,
  children,
  dailyCareLogs,
  employees,
  employeeTimeLogs,
  enrollmentEnvelopes,
  enrollmentSignatureEvents,
  enrollmentSignatures,
  staffComplianceLogs,
} from '@/db/schema';
import { createScopedDb, normalizeScopedRole, ScopedDbForbiddenError } from '@/db/scoped';
import { todayIsoDate } from '@/lib/rules';

/**
 * Director-only 1-Click Ohio DCY Compliance Archive Export (12-Month Retention Backup).
 * Produces a portable JSON archive the center can store on a local flash drive or Google Drive.
 */
export const GET: APIRoute = async ({ locals }) => {
  if (!locals.user || !locals.organization) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const role = normalizeScopedRole(locals.memberRole);
  if (role !== 'owner' && role !== 'admin') {
    return Response.json(
      { error: 'Forbidden: Only Center Directors can export the compliance archive.' },
      { status: 403 }
    );
  }

  try {
    const scoped = createScopedDb(getWorkerEnv(locals).DB, {
      organizationId: locals.organization.id,
      role,
      userId: locals.user.id,
    });

    const [
      orgChildren,
      orgPickups,
      orgAttendance,
      orgIncidents,
      orgCareLogs,
      orgEmployees,
      orgStaffCompliance,
      orgStaffShifts,
      orgEnrollmentEnvelopes,
      orgEnrollmentSignatures,
      orgEnrollmentEvents,
    ] = await Promise.all([
      scoped.read('children').select().from(children).where(scoped.orgScope(children)),
      scoped.read('authorized_pickups').select().from(authorizedPickups).where(scoped.orgScope(authorizedPickups)),
      scoped
        .read('attendance_logs')
        .select()
        .from(attendanceLogs)
        .where(scoped.orgScope(attendanceLogs))
        .orderBy(desc(attendanceLogs.serviceDate)),
      scoped
        .read('child_incident_logs')
        .select()
        .from(childIncidentLogs)
        .where(scoped.orgScope(childIncidentLogs))
        .orderBy(desc(childIncidentLogs.incidentDate)),
      scoped
        .read('daily_care_logs')
        .select({
          id: dailyCareLogs.id,
          childId: dailyCareLogs.childId,
          serviceDate: dailyCareLogs.serviceDate,
          loggedAt: dailyCareLogs.loggedAt,
          category: dailyCareLogs.category,
          summary: dailyCareLogs.summary,
          hasPhoto: dailyCareLogs.photoMime,
          loggedBy: dailyCareLogs.loggedBy,
        })
        .from(dailyCareLogs)
        .where(scoped.orgScope(dailyCareLogs))
        .orderBy(desc(dailyCareLogs.loggedAt)),
      scoped.read('employees').select().from(employees).where(scoped.orgScope(employees)),
      scoped
        .read('staff_compliance_logs')
        .select()
        .from(staffComplianceLogs)
        .where(scoped.orgScope(staffComplianceLogs))
        .orderBy(desc(staffComplianceLogs.effectiveDate)),
      scoped
        .read('employee_time_logs')
        .select()
        .from(employeeTimeLogs)
        .where(scoped.orgScope(employeeTimeLogs))
        .orderBy(desc(employeeTimeLogs.shiftDate)),
      scoped
        .read('enrollment_envelopes')
        .select()
        .from(enrollmentEnvelopes)
        .where(scoped.orgScope(enrollmentEnvelopes))
        .orderBy(desc(enrollmentEnvelopes.createdAt)),
      scoped
        .read('enrollment_signatures')
        .select()
        .from(enrollmentSignatures)
        .where(scoped.orgScope(enrollmentSignatures))
        .orderBy(desc(enrollmentSignatures.signedAt)),
      scoped
        .read('enrollment_signature_events')
        .select()
        .from(enrollmentSignatureEvents)
        .where(scoped.orgScope(enrollmentSignatureEvents))
        .orderBy(desc(enrollmentSignatureEvents.createdAt)),
    ]);

    const archive = {
      schemaVersion: '1.0',
      exportedAt: new Date().toISOString(),
      exportedBy: locals.user.name,
      ohioRuleReference: 'OAC 5180:2-12-15, 5180:2-12-16, 5180:2-12-18 (12-Month Retention Backup)',
      organization: {
        id: locals.organization.id,
        name: locals.organization.name,
        slug: locals.organization.slug,
        legalName: locals.tenantSettings?.legalName ?? locals.organization.name,
        licenseNumber: locals.tenantSettings?.licenseNumber ?? null,
        licensedCapacity: locals.tenantSettings?.licensedCapacity ?? null,
      },
      counts: {
        children: orgChildren.length,
        authorizedPickups: orgPickups.length,
        attendanceLogs: orgAttendance.length,
        incidentLogs: orgIncidents.length,
        dailyCareLogs: orgCareLogs.length,
        employees: orgEmployees.length,
        staffComplianceLogs: orgStaffCompliance.length,
        staffShifts: orgStaffShifts.length,
        enrollmentEnvelopes: orgEnrollmentEnvelopes.length,
        enrollmentSignatures: orgEnrollmentSignatures.length,
        enrollmentSignatureEvents: orgEnrollmentEvents.length,
      },
      children: orgChildren,
      authorizedPickups: orgPickups,
      attendanceLogs: orgAttendance,
      incidentLogs: orgIncidents,
      dailyCareLogs: orgCareLogs,
      employees: orgEmployees,
      staffComplianceLogs: orgStaffCompliance,
      staffShifts: orgStaffShifts,
      enrollmentEnvelopes: orgEnrollmentEnvelopes,
      enrollmentSignatures: orgEnrollmentSignatures,
      enrollmentSignatureEvents: orgEnrollmentEvents,
    };

    const today = todayIsoDate();
    const safeSlug = locals.organization.slug.replace(/[^a-z0-9-_]/gi, '-');
    return new Response(JSON.stringify(archive, null, 2), {
      status: 200,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Disposition': `attachment; filename="${safeSlug}-compliance-archive-${today}.json"`,
        'Cache-Control': 'private, no-store',
      },
    });
  } catch (err) {
    if (err instanceof ScopedDbForbiddenError) {
      return Response.json({ error: err.message }, { status: 403 });
    }
    throw err;
  }
};
