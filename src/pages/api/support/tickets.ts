import { getWorkerEnv } from '@/lib/cf-env';
import type { APIRoute } from 'astro';
import { sendTransactionalEmail } from '@/lib/email';
import { getPostHogServer } from '@/lib/posthog-server';
import {
  SupportTicketSchema,
  escapeHtml,
  formatSupportMessage,
  isValidSessionReplayUrl,
  sanitizeSupportContext,
} from '@/lib/support-tickets';

export const POST: APIRoute = async ({ request, locals }) => {
  if (!locals.user) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const body = await request.json().catch(() => null);
    const parsed = SupportTicketSchema.safeParse(body);
    if (!parsed.success) {
      const firstIssue = parsed.error.issues[0];
      return Response.json({ error: firstIssue?.message || 'Invalid support request.' }, { status: 400 });
    }

    const d = parsed.data;
    const env = getWorkerEnv(locals);
    const envMap = env as unknown as Record<string, string | undefined>;
    const validReplayUrl = isValidSessionReplayUrl(d.sessionReplayUrl, envMap.POSTHOG_PROJECT_ID)
      ? d.sessionReplayUrl
      : undefined;

    const sanitizedMeta = sanitizeSupportContext({
      userId: locals.user.id,
      userName: locals.user.name,
      userEmail: locals.user.email,
      organizationId: locals.organization?.id ?? null,
      organizationName: locals.organization?.name ?? null,
      memberRole: locals.memberRole ?? null,
      currentPage: d.currentPage ?? null,
      pageUrl: d.pageUrl ?? null,
      recentErrors: d.recentErrors ?? [],
    });

    const ticketId = `ticket_${crypto.randomUUID().slice(0, 8)}`;
    const to = envMap.SUPPORT_EMAIL || envMap.EMAIL_FROM || 'notices@getsunlark.com';

    const text = formatSupportMessage({
      title: `[${ticketId}] ${d.title}`,
      severity: d.severity,
      description: d.description,
      currentPage: d.currentPage,
      pageUrl: d.pageUrl,
      orgName: locals.organization?.name,
      memberRole: locals.memberRole ?? undefined,
      sessionReplayUrl: validReplayUrl,
      recentErrors: Array.isArray(sanitizedMeta.recentErrors) ? (sanitizedMeta.recentErrors as string[]) : undefined,
    });

    const safeDescHtml = escapeHtml(d.description).replaceAll('\n', '<br />');
    const html = `
      <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; color: #1F2421; line-height: 1.5;">
        <p style="font-size: 12px; color: #52616B; text-transform: uppercase; font-weight: 700; margin: 0 0 6px;">
          Sunlark Support Ticket · ${escapeHtml(ticketId)} · ${escapeHtml(d.severity.toUpperCase())}
        </p>
        <h2 style="margin: 0 0 12px; color: #0F4C5C;">${escapeHtml(d.title)}</h2>
        <p style="margin: 0 0 12px; font-size: 13px;">
          <strong>From:</strong> ${escapeHtml(locals.user.name)} (${escapeHtml(locals.user.email)})<br />
          ${locals.organization ? `<strong>Center:</strong> ${escapeHtml(locals.organization.name)}<br />` : ''}
          ${locals.memberRole ? `<strong>Role:</strong> ${escapeHtml(locals.memberRole)}<br />` : ''}
          ${d.currentPage ? `<strong>Page:</strong> ${escapeHtml(d.currentPage)}<br />` : ''}
          ${validReplayUrl ? `<strong>Session Replay:</strong> <a href="${escapeHtml(validReplayUrl)}">View Replay</a>` : ''}
        </p>
        <div style="padding: 12px 14px; background: #FAF7F2; border: 1px solid #E2DDD5; border-radius: 10px; font-size: 14px;">
          ${safeDescHtml}
        </div>
      </div>
    `;

    const emailResult = await sendTransactionalEmail(env, {
      to,
      replyTo: locals.user.email,
      subject: `[Sunlark Support · ${d.severity.toUpperCase()}] ${d.title}`,
      html,
      text,
      fromName: 'Sunlark Support',
    });

    if (!emailResult.sent) {
      console.info('[Support Ticket Logged]', {
        ticketId,
        severity: d.severity,
        orgId: locals.organization?.id ?? null,
        skippedReason: emailResult.skippedReason,
      });
    }

    const posthog = getPostHogServer(locals);
    if (posthog) {
      posthog.capture({
        event: 'support_ticket_submitted',
        properties: {
          ticket_id: ticketId,
          severity: d.severity,
          delivery: emailResult.sent ? 'email' : 'logged',
          has_session_replay: Boolean(validReplayUrl),
        },
        ...(locals.organization ? { groups: { organization: locals.organization.id } } : {}),
      });
      await posthog.flush().catch(() => {});
    }

    return Response.json({
      ok: true,
      ticketId,
      delivery: emailResult.sent ? 'email' : 'logged',
      provider: emailResult.provider ?? null,
    });
  } catch (err) {
    console.error('Support ticket error:', err);
    return Response.json({ error: 'Unable to submit support request.' }, { status: 500 });
  }
};
