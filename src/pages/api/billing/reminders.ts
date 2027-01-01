import type { APIRoute } from 'astro';
import { and, eq, inArray } from 'drizzle-orm';
import { z } from 'zod';
import { getDb } from '@/db';
import { tuitionPayLinks } from '@/db/pay-links-schema';
import { families, invoices } from '@/db/schema';
import { getWorkerEnv } from '@/lib/cf-env';
import { sendEmailWithTenantFallback } from '@/lib/integrations';
import { syncAndSendTuitionInvoiceViaStripe } from '@/lib/stripe-connect-invoicing';
import { formatMoney, todayIsoDate } from '@/lib/rules';
import {
  ensureTuitionPayLink,
  filterOverdueInvoicesForReminder,
  resolveCanonicalOrigin,
} from '@/lib/tuition-pay';

const ALLOWED_ROLES = new Set(['owner', 'admin', 'director']);

const RemindersBodySchema = z.object({
  force: z.boolean().optional().default(false),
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
    const rawText = await request.text();
    const body = rawText.trim() ? JSON.parse(rawText) : {};
    const parsed = RemindersBodySchema.safeParse(body);
    if (!parsed.success) {
      return Response.json({ error: 'Invalid reminder options.' }, { status: 400 });
    }

    const env = getWorkerEnv(locals);
    const db = getDb(env.DB);
    const nowIso = new Date().toISOString();
    const tz = locals.tenantSettings?.timezone || 'America/New_York';
    const today = todayIsoDate(tz, new Date(nowIso));
    const origin = resolveCanonicalOrigin(env, url.origin);
    const centerName = locals.tenantSettings?.legalName || locals.organization.name;
    const replyTo = locals.tenantSettings?.email || undefined;

    const [openInvoices, existingLinks, orgFamilies] = await Promise.all([
      db
        .select()
        .from(invoices)
        .where(and(eq(invoices.organizationId, orgId), inArray(invoices.status, ['open', 'partial']))),
      db.select().from(tuitionPayLinks).where(eq(tuitionPayLinks.organizationId, orgId)),
      db.select().from(families).where(eq(families.organizationId, orgId)),
    ]);

    const linkByInvoice = new Map(existingLinks.map((l) => [l.invoiceId, l]));
    const familyById = new Map(orgFamilies.map((f) => [f.id, f]));

    const candidates = openInvoices.map((inv) => {
      const link = linkByInvoice.get(inv.id);
      return {
        ...inv,
        lastReminderSentAt: link?.lastReminderSentAt ?? null,
      };
    });

    const overdueAll = candidates.filter((c) => c.dueDate < today && c.totalCents - c.paidCents > 0);
    const eligible = filterOverdueInvoicesForReminder(overdueAll, nowIso, {
      force: parsed.data.force,
      today,
    });
    const skipped = overdueAll.length - eligible.length;

    let sent = 0;
    const errors: Array<{ invoiceId: string; invoiceNumber: string; error: string }> = [];

    for (const inv of eligible) {
      try {
        const fam = familyById.get(inv.familyId);
        if (!fam?.primaryEmail) {
          errors.push({
            invoiceId: inv.id,
            invoiceNumber: inv.invoiceNumber,
            error: 'Missing family email address',
          });
          continue;
        }

        const link = await ensureTuitionPayLink(db, orgId, inv.id, inv.familyId);

        // Prefer Stripe Connect official resend when this invoice is already synced in Stripe
        if (inv.stripeInvoiceId) {
          const stripeRes = await syncAndSendTuitionInvoiceViaStripe(env, db, orgId, inv.id, {
            resend: true,
            nowIso,
          });
          if (stripeRes.attempted) {
            if (!stripeRes.sent) {
              errors.push({
                invoiceId: inv.id,
                invoiceNumber: inv.invoiceNumber,
                error: stripeRes.error || stripeRes.reason || 'Stripe invoice resend failed',
              });
              continue;
            }
            await db
              .update(tuitionPayLinks)
              .set({
                lastReminderSentAt: nowIso,
                reminderCount: (link.reminderCount ?? 0) + 1,
                updatedAt: nowIso,
              })
              .where(and(eq(tuitionPayLinks.id, link.id), eq(tuitionPayLinks.organizationId, orgId)));
            sent += 1;
            continue;
          }
        }

        const payUrl = inv.stripeHostedInvoiceUrl || `${origin}/pay/${link.token}`;
        const remainingCents = inv.totalCents - inv.paidCents;
        const amountStr = formatMoney(remainingCents);

        const safeCenter = escapeHtml(centerName);
        const safeGuardian = escapeHtml(fam.primaryGuardianName);
        const safeInvoice = escapeHtml(inv.invoiceNumber);
        const safeDue = escapeHtml(inv.dueDate);
        const safePayUrl = escapeHtml(payUrl);

        const emailRes = await sendEmailWithTenantFallback(env, db, orgId, {
          to: fam.primaryEmail,
          replyTo,
          fromName: centerName,
          subject: `Friendly Reminder: Past-Due Invoice ${inv.invoiceNumber} (${amountStr}) — ${centerName}`,
          text: `Hello ${fam.primaryGuardianName},\n\nThis is a friendly reminder that tuition invoice ${inv.invoiceNumber} for ${centerName} was due on ${inv.dueDate} and has a remaining balance of ${amountStr}.\n\nView your invoice and pay securely online:\n${payUrl}\n\nIf you have already sent payment, please disregard this notice.\n\nThank you,\n${centerName}`,
          html: `<div style="font-family:system-ui,sans-serif;max-width:560px;margin:auto;color:#14262b"><h2 style="color:#b84118;margin-bottom:8px">Past-Due Tuition Reminder</h2><p>Hello <strong>${safeGuardian}</strong>,</p><p>This is a friendly reminder that invoice <strong>${safeInvoice}</strong> for <strong>${safeCenter}</strong> was due on <strong>${safeDue}</strong> and has a remaining balance of <strong>${escapeHtml(amountStr)}</strong>.</p><p style="margin:24px 0"><a href="${safePayUrl}" style="display:inline-block;background:#0f4c5c;color:#fff;padding:12px 22px;border-radius:10px;text-decoration:none;font-weight:700">Pay Balance Online</a></p><p style="font-size:12px;color:#5a6b70">If you have already submitted payment, please disregard this notice.</p><p style="font-size:12px;color:#5a6b70;margin-top:20px">${safeCenter}</p></div>`,
        });

        if (!emailRes.sent) {
          errors.push({
            invoiceId: inv.id,
            invoiceNumber: inv.invoiceNumber,
            error: emailRes.skippedReason || 'Email send failed',
          });
          continue;
        }

        await Promise.all([
          db
            .update(tuitionPayLinks)
            .set({
              lastReminderSentAt: nowIso,
              reminderCount: (link.reminderCount ?? 0) + 1,
              updatedAt: nowIso,
            })
            .where(and(eq(tuitionPayLinks.id, link.id), eq(tuitionPayLinks.organizationId, orgId))),
          db
            .update(invoices)
            .set({
              deliveryChannel: inv.deliveryChannel || 'sunlark_email',
              lastDeliveredAt: nowIso,
              lastEmailMessageId: emailRes.messageId ?? null,
            })
            .where(and(eq(invoices.id, inv.id), eq(invoices.organizationId, orgId))),
        ]);

        sent += 1;
      } catch (err) {
        errors.push({
          invoiceId: inv.id,
          invoiceNumber: inv.invoiceNumber,
          error: err instanceof Error ? err.message : 'Unexpected reminder error',
        });
      }
    }

    return Response.json({ sent, skipped, errors });
  } catch (err) {
    console.error('[Reminders API] Error:', err);
    return Response.json({ error: 'Failed to send overdue reminders.' }, { status: 500 });
  }
};
