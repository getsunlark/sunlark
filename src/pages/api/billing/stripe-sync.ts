import type { APIRoute } from 'astro';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { getDb } from '@/db';
import { invoices } from '@/db/schema';
import { getWorkerEnv } from '@/lib/cf-env';
import { syncAndSendTuitionInvoiceViaStripe } from '@/lib/stripe-connect-invoicing';

const ALLOWED_ROLES = new Set(['owner', 'admin', 'director']);

const StripeSyncBodySchema = z.object({
  invoiceId: z.string().min(1),
  action: z.enum(['send', 'resend']).optional().default('send'),
});

export const POST: APIRoute = async ({ request, locals }) => {
  if (!locals.user || !locals.organization) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }
  if (!ALLOWED_ROLES.has(locals.memberRole ?? '')) {
    return Response.json(
      { error: 'Forbidden: Director / Administrator access required.' },
      { status: 403 }
    );
  }

  const orgId = locals.organization.id;

  try {
    const body = await request.json().catch(() => null);
    const parsed = StripeSyncBodySchema.safeParse(body);
    if (!parsed.success) {
      return Response.json(
        { error: parsed.error.issues[0]?.message || 'Invalid Stripe sync request.' },
        { status: 400 }
      );
    }

    const env = getWorkerEnv(locals);
    const db = getDb(env.DB);
    const [inv] = await db
      .select({
        id: invoices.id,
        status: invoices.status,
        totalCents: invoices.totalCents,
        paidCents: invoices.paidCents,
        stripeInvoiceId: invoices.stripeInvoiceId,
        stripeInvoiceNumber: invoices.stripeInvoiceNumber,
        stripeInvoiceStatus: invoices.stripeInvoiceStatus,
        stripeHostedInvoiceUrl: invoices.stripeHostedInvoiceUrl,
        stripeInvoicePdf: invoices.stripeInvoicePdf,
      })
      .from(invoices)
      .where(and(eq(invoices.id, parsed.data.invoiceId), eq(invoices.organizationId, orgId)))
      .limit(1);

    if (!inv) {
      return Response.json({ error: 'Invoice not found.' }, { status: 404 });
    }
    if (inv.status !== 'open' && inv.status !== 'partial') {
      return Response.json(
        { error: `Invoice is ${inv.status} and cannot be sent via Stripe.` },
        { status: 400 }
      );
    }
    if (inv.totalCents - inv.paidCents <= 0) {
      return Response.json({ error: 'Invoice has no remaining balance.' }, { status: 400 });
    }

    const result = await syncAndSendTuitionInvoiceViaStripe(env, db, orgId, inv.id, {
      resend: parsed.data.action === 'resend' || Boolean(inv.stripeInvoiceId),
    });

    if (result.status === 'not_connect') {
      return Response.json(
        {
          ok: false,
          sent: false,
          error: result.error || 'Stripe Connect is not ready for this center yet. Finish onboarding in Settings.',
        },
        { status: 400 }
      );
    }

    return Response.json({
      ok: Boolean(result.sent || result.status === 'already_synced'),
      stripeInvoiceId: result.stripeInvoiceId ?? inv.stripeInvoiceId ?? null,
      stripeInvoiceNumber: result.stripeInvoiceNumber ?? inv.stripeInvoiceNumber ?? null,
      stripeInvoiceStatus: result.stripeInvoiceStatus ?? inv.stripeInvoiceStatus ?? null,
      hostedInvoiceUrl: result.hostedInvoiceUrl ?? inv.stripeHostedInvoiceUrl ?? null,
      invoicePdf: result.invoicePdf ?? inv.stripeInvoicePdf ?? null,
      sent: Boolean(result.sent),
      resent: Boolean(result.resent),
      skipped: Boolean(result.skipped),
      ...(result.error ? { error: result.error } : {}),
    });
  } catch (err) {
    console.error('[Billing Stripe Sync API] Error:', err);
    return Response.json({ error: 'Failed to sync invoice with Stripe Connect.' }, { status: 500 });
  }
};
