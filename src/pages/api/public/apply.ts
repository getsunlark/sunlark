import { getWorkerEnv } from '@/lib/cf-env';
import type { APIRoute } from 'astro';
import { eq } from 'drizzle-orm';
import { getDb } from '@/db';
import {
  jobApplications,
  parseAvailability,
  PublicApplicationSchema,
  serializeAvailability,
  serializeWorkExperience,
} from '@/db/hiring-schema';
import { organization, tenantSettings } from '@/db/schema';
import { sendTransactionalEmail } from '@/lib/email';
import { getPostHogServer } from '@/lib/posthog-server';

export { PublicApplicationSchema, serializeAvailability, parseAvailability };

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export const POST: APIRoute = async ({ request, locals }) => {
  try {
    let rawBody: unknown;
    try {
      rawBody = await request.json();
    } catch {
      return Response.json({ error: 'Invalid JSON request body.' }, { status: 400 });
    }

    const parsed = PublicApplicationSchema.safeParse(rawBody);
    if (!parsed.success) {
      const firstIssue = parsed.error.issues[0];
      return Response.json(
        {
          error: firstIssue?.message || 'Please complete all required employment application fields.',
          fieldErrors: parsed.error.flatten().fieldErrors,
        },
        { status: 400 }
      );
    }

    const d = parsed.data;
    const db = getDb(getWorkerEnv(locals).DB);
    const [org] = await db
      .select()
      .from(organization)
      .where(eq(organization.slug, d.orgSlug))
      .limit(1);

    if (!org) {
      return Response.json({ error: 'Childcare center not found.' }, { status: 404 });
    }

    const now = new Date().toISOString();
    const applicationId = crypto.randomUUID();

    await db.insert(jobApplications).values({
      id: applicationId,
      organizationId: org.id,
      fullLegalName: d.fullLegalName,
      preferredName: d.preferredName || null,
      phone: d.phone,
      email: d.email,
      address: d.address,
      positionsJson: JSON.stringify(d.positions),
      employmentType: d.employmentType,
      earliestStartDate: d.earliestStartDate,
      preferredWeeklyHours: d.preferredWeeklyHours ?? null,
      availabilityJson: serializeAvailability(d.availability),
      preferredShiftsJson: JSON.stringify(d.preferredShifts),
      authorizedToWorkUs: d.authorizedToWorkUs,
      highestEducation: d.highestEducation,
      schoolOrProgram: d.schoolOrProgram || null,
      credentialsJson: JSON.stringify(d.credentials),
      hasOprProfile: d.hasOprProfile,
      cprExpiresAt: d.cprExpiresAt || null,
      workExperienceJson: serializeWorkExperience(d.workExperience),
      skillsStrengths: d.skillsStrengths || null,
      referencesJson: JSON.stringify(d.references),
      certifiedAt: now,
      status: 'new',
      interviewDate: null,
      adminNotes: null,
      hiredEmployeeId: null,
      createdAt: now,
    });

    const [settings] = await db
      .select()
      .from(tenantSettings)
      .where(eq(tenantSettings.organizationId, org.id))
      .limit(1);

    const centerName = settings?.legalName || org.name;
    const positionsLabel = d.positions.join(', ');
    const employmentTypeLabel =
      d.employmentType === 'full_time'
        ? 'Full-Time'
        : d.employmentType === 'part_time'
          ? 'Part-Time'
          : 'Substitute';

    // Notify center administrator
    if (settings?.email) {
      await sendTransactionalEmail(getWorkerEnv(locals), {
        to: settings.email,
        replyTo: d.email,
        fromName: centerName,
        subject: `New Employment Application: ${d.fullLegalName} (${positionsLabel})`,
        text: [
          `A new online employment application was submitted for ${centerName}.`,
          `Applicant: ${d.fullLegalName}${d.preferredName ? ` (${d.preferredName})` : ''}`,
          `Phone: ${d.phone} | Email: ${d.email}`,
          `Position(s): ${positionsLabel} (${employmentTypeLabel})`,
          `Earliest Start: ${d.earliestStartDate}`,
          `Education: ${d.highestEducation}`,
          `OPR Profile: ${d.hasOprProfile ? 'Yes' : 'No'}`,
          '',
          'Review, schedule an interview, or start onboarding in your Staff Hiring Pipeline.',
        ].join('\n'),
        html: `<div style="font-family:system-ui,sans-serif;max-width:560px;margin:auto;color:#292238">
          <h2 style="color:#34104f">New Employment Application</h2>
          <p><strong>${escapeHtml(d.fullLegalName)}</strong>${d.preferredName ? ` (${escapeHtml(d.preferredName)})` : ''} applied to <strong>${escapeHtml(centerName)}</strong>.</p>
          <ul style="line-height:1.6">
            <li><strong>Position(s):</strong> ${escapeHtml(positionsLabel)} (${escapeHtml(employmentTypeLabel)})</li>
            <li><strong>Phone:</strong> ${escapeHtml(d.phone)} · <strong>Email:</strong> ${escapeHtml(d.email)}</li>
            <li><strong>Earliest Start:</strong> ${escapeHtml(d.earliestStartDate)}</li>
            <li><strong>Education:</strong> ${escapeHtml(d.highestEducation)}</li>
            <li><strong>Ohio Professional Registry (OPR):</strong> ${d.hasOprProfile ? 'Yes' : 'Not yet'}</li>
          </ul>
          <p>Log in to your Staff &amp; Compliance dashboard to review their availability, schedule an interview, or start onboarding in 1 click.</p>
        </div>`,
      });
    }

    // Confirmation email to applicant
    await sendTransactionalEmail(getWorkerEnv(locals), {
      to: d.email,
      replyTo: settings?.email || undefined,
      fromName: centerName,
      subject: `Employment Application Received — ${centerName}`,
      text: `Hi ${d.preferredName || d.fullLegalName}, thank you for applying for ${positionsLabel} at ${centerName}. Our director will review your application and contact you if your qualifications match our current openings.`,
      html: `<div style="font-family:system-ui,sans-serif;max-width:560px;margin:auto;color:#292238">
        <h2 style="color:#34104f">Application Received</h2>
        <p>Hi <strong>${escapeHtml(d.preferredName || d.fullLegalName)}</strong>,</p>
        <p>Thank you for applying for <strong>${escapeHtml(positionsLabel)}</strong> at <strong>${escapeHtml(centerName)}</strong>.</p>
        <p>Our administrator will review your application and reach out if we would like to schedule an interview. Please note that all offers of employment are contingent upon Ohio DCY licensing verification (OPR, BCI/FBI background check, and required clearances).</p>
      </div>`,
    });

    // Public, unauthenticated submission: personless event (no person profile is created).
    const posthog = getPostHogServer(locals);
    if (posthog) {
      posthog.capture({
        distinctId: applicationId,
        event: 'job_application_submitted',
        properties: {
          $process_person_profile: false,
          employment_type: d.employmentType,
          positions_count: d.positions.length,
          has_opr_profile: d.hasOprProfile,
          authorized_to_work_us: d.authorizedToWorkUs,
        },
        groups: { organization: org.id },
      });
      await posthog.flush().catch(() => {});
    }

    return Response.json({ ok: true, applicationId });
  } catch (err) {
    console.error('Public employment application error:', err);
    return Response.json({ error: 'Unable to submit employment application.' }, { status: 500 });
  }
};
