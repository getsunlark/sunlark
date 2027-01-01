import type { APIRoute } from 'astro';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { getDb } from '@/db';
import { families, invoices } from '@/db/schema';
import { getWorkerEnv } from '@/lib/cf-env';
import { sendEmailWithTenantFallback } from '@/lib/integrations';
import { formatMoney } from '@/lib/rules';
import { ensureTuitionPayLink, resolveCanonicalOrigin } from '@/lib/tuition-pay';

const ALLOWED_ROLES = new Set(['owner', 'admin', 'director']);

const PayLinkBodySchema = z.object({
  invoiceId: z.string().min(1),
  sendEmail: z.boolean().optional().default(false),
});

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export const POST: APIRoute = async ({ request, locals, url }) => {
  if (!locals.user || !locals.organization) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }
  if (!ALLOWED_ROLES.has(locals.memberRole ?? '')) {
    return Response.json({ error: 'Forbidden: Director / Administrator access required.' }, { status: 403 });
  }

  const orgId = locals.organization.id;

  try {
    const body = await request.json().catch(() => null);
    const parsed = PayLinkBodySchema.safeParse(body);
    if (!parsed.success) {
      return Response.json({ error: 'Invalid request payload.' }, { status: 400 });
    }

    const env = getWorkerEnv(locals);
    const db = getDb(env.DB);
    const [inv] = await db
      .select()
      .from(invoices)
      .where(and(eq(invoices.id, parsed.data.invoiceId), eq(invoices.organizationId, orgId)))
      .limit(1);

    if (!inv) {
      return Response.json({ error: 'Invoice not found.' }, { status: 404 });
    }

    if (inv.status !== 'open' && inv.status !== 'partial') {
      return Response.json(
        { error: `Invoice is ${inv.status} and cannot accept payment.` },
        { status: 400 }
      );
    }

    const remainingCents = inv.totalCents - inv.paidCents;
    if (remainingCents <= 0) {
      return Response.json({ error: 'Invoice has no remaining balance.' }, { status: 400 });
    }

    const link = await ensureTuitionPayLink(db, orgId, inv.id, inv.familyId);
    const origin = resolveCanonicalOrigin(env, url.origin);
    const payUrl = `${origin}/pay/${link.token}`;

    if (!parsed.data.sendEmail) {
      return Response.json({
        token: link.token,
        url: payUrl,
        invoiceId: inv.id,
        ...(inv.stripeHostedInvoiceUrl ? { stripeHostedInvoiceUrl: inv.stripeHostedInvoiceUrl } : {}),
      });
    }

    const [fam] = await db
      .select()
      .from(families)
      .where(and(eq(families.id, inv.familyId), eq(families.organizationId, orgId)))
      .limit(1);

    if (!fam?.primaryEmail) {
      return Response.json({
        token: link.token,
        url: payUrl,
        invoiceId: inv.id,
        emailSent: false,
        emailSkippedReason: 'Family has no email address on file.',
      });
    }

    const centerName = locals.tenantSettings?.legalName || locals.organization.name;
    const replyTo = locals.tenantSettings?.email || undefined;
    const amountStr = formatMoney(remainingCents);
    const safeCenter = escapeHtml(centerName);
    const safeGuardian = escapeHtml(fam.primaryGuardianName);
    const safeInvoice = escapeHtml(inv.invoiceNumber);
    const safeDue = escapeHtml(inv.dueDate);
    const targetPayUrl = inv.stripeHostedInvoiceUrl || payUrl;
    const safePayUrl = escapeHtml(targetPayUrl);

    const emailRes = await sendEmailWithTenantFallback(env, db, orgId, {
      to: fam.primaryEmail,
      replyTo,
      fromName: centerName,
      subject: `Tuition Invoice ${inv.invoiceNumber} (${amountStr} due) — ${centerName}`,
      text: `Hello ${fam.primaryGuardianName},\n\nYour tuition invoice ${inv.invoiceNumber} for ${centerName} has a balance due of ${amountStr} (due ${inv.dueDate}).\n\nView your itemized invoice and pay securely online:\n${targetPayUrl}\n\nThank you,\n${centerName}`,
      html: `<div style="font-family:system-ui,sans-serif;max-width:560px;margin:auto;color:#14262b"><h2 style="color:#0f4c5c;margin-bottom:8px">Tuition Invoice ${safeInvoice}</h2><p>Hello <strong>${safeGuardian}</strong>,</p><p>Your balance due for <strong>${safeCenter}</strong> is <strong>${escapeHtml(amountStr)}</strong>, due <strong>${safeDue}</strong>.</p><p style="margin:24px 0"><a href="${safePayUrl}" style="display:inline-block;background:#0f4c5c;color:#fff;padding:12px 22px;border-radius:10px;text-decoration:none;font-weight:700">View Invoice &amp; Pay Online</a></p><p style="font-size:12px;color:#5a6b70">Or open this link in your browser:<br /><a href="${safePayUrl}" style="color:#0f4c5c">${safePayUrl}</a></p><p style="font-size:12px;color:#5a6b70;margin-top:24px">${safeCenter}</p></div>`,
    });

    if (emailRes.sent) {
      const nowIso = new Date().toISOString();
      await db
        .update(invoices)
        .set({
          deliveryChannel: inv.deliveryChannel || 'sunlark_email',
          lastDeliveredAt: nowIso,
          lastEmailMessageId: emailRes.messageId ?? null,
        })
        .where(and(eq(invoices.id, inv.id), eq(invoices.organizationId, orgId)));
    }

    return Response.json({
      token: link.token,
      url: payUrl,
      invoiceId: inv.id,
      emailSent: emailRes.sent,
      ...(inv.stripeHostedInvoiceUrl ? { stripeHostedInvoiceUrl: inv.stripeHostedInvoiceUrl } : {}),
      ...(emailRes.messageId ? { messageId: emailRes.messageId } : {}),
      ...(emailRes.skippedReason ? { emailSkippedReason: emailRes.skippedReason } : {}),
    });
  } catch (err) {
    console.error('[Pay Link API] Error:', err);
    return Response.json({ error: 'Failed to create pay link.' }, { status: 500 });
  }
};
