import { getWorkerEnv } from '@/lib/cf-env';
import type { APIRoute } from 'astro';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { getDb } from '@/db';
import { families, invoices, payments } from '@/db/schema';
import { postJournalEntry, receivableAccountForBillingType } from '@/lib/accounting';
import { sendTransactionalEmail } from '@/lib/email';
import { markStripeInvoicePaidOutOfBandIfSynced } from '@/lib/stripe-connect-invoicing';
import { formatMoney, todayIsoDate } from '@/lib/rules';

const PaymentSchema = z.object({
  invoiceId: z.string().min(1),
  amountDollars: z.coerce.number().positive(),
  paymentMethod: z.enum(['cash', 'check', 'card', 'ach', 'zelle', 'pfcc_state_eft']),
  referenceNumber: z.string().optional(),
  receivedBy: z.string().optional(),
  notes: z.string().optional(),
});

export const POST: APIRoute = async ({ request, locals, url }) => {
  if (!locals.organization || !locals.user) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const orgId = locals.organization.id;

  try {
    const parsed = PaymentSchema.safeParse(await request.json());
    if (!parsed.success) {
      return Response.json({ error: 'Invalid payment fields.' }, { status: 400 });
    }

    const d = parsed.data;
    const env = getWorkerEnv(locals);
    const db = getDb(env.DB);
    const [inv] = await db
      .select()
      .from(invoices)
      .where(and(eq(invoices.id, d.invoiceId), eq(invoices.organizationId, orgId)))
      .limit(1);
    if (!inv) return Response.json({ error: 'Invoice not found.' }, { status: 404 });
    if (inv.status === 'draft') {
      return Response.json(
        { error: 'Release this draft invoice before recording payment.' },
        { status: 400 }
      );
    }

    const [fam] = await db
      .select()
      .from(families)
      .where(and(eq(families.id, inv.familyId), eq(families.organizationId, orgId)))
      .limit(1);

    const amountCents = Math.round(d.amountDollars * 100);
    const orgPayments = await db.select().from(payments).where(eq(payments.organizationId, orgId));
    const year = new Date().getFullYear();
    const receiptNumber = `RCP-${year}-${String(orgPayments.length + 1).padStart(4, '0')}`;
    const paymentId = crypto.randomUUID();
    const now = new Date().toISOString();

    await db.insert(payments).values({
      id: paymentId,
      organizationId: orgId,
      receiptNumber,
      invoiceId: inv.id,
      familyId: inv.familyId,
      amountCents,
      paymentMethod: d.paymentMethod,
      referenceNumber: d.referenceNumber || null,
      receivedBy: d.receivedBy || locals.user.name,
      paidAt: now,
      notes: d.notes || null,
    });

    const newPaidCents = inv.paidCents + amountCents;
    const newStatus = newPaidCents >= inv.totalCents ? 'paid' : 'partial';

    await db
      .update(invoices)
      .set({ paidCents: newPaidCents, status: newStatus })
      .where(and(eq(invoices.id, inv.id), eq(invoices.organizationId, orgId)));

    const arAccount = receivableAccountForBillingType(inv.billingType);
    await postJournalEntry(db, {
      organizationId: orgId,
      entryDate: todayIsoDate(),
      memo: `Payment ${receiptNumber} — ${fam?.primaryGuardianName ?? 'Family'} (${d.paymentMethod.toUpperCase()})`,
      sourceType: 'payment',
      sourceId: paymentId,
      lines: [
        {
          accountCode: '1000',
          debitCents: amountCents,
          description: `Deposit ${receiptNumber} via ${d.paymentMethod}`,
        },
        {
          accountCode: arAccount,
          creditCents: amountCents,
          description: `Applied to ${inv.invoiceNumber}`,
        },
      ],
    });

    let stripeMarkedPaid = false;
    if (newPaidCents >= inv.totalCents && inv.stripeInvoiceId) {
      const syncRes = await markStripeInvoicePaidOutOfBandIfSynced(env, db, orgId, inv.id);
      stripeMarkedPaid = syncRes.markedPaid;
    }

    // Send official Form 2441 receipt email via Cloudflare Email Service (non-blocking / graceful)
    if (fam?.primaryEmail) {
      const receiptUrl = `${url.origin}/receipts/${paymentId}`;
      const centerName = locals.tenantSettings?.legalName || locals.organization.name;
      const replyTo = locals.tenantSettings?.email || undefined;
      await sendTransactionalEmail(env, {
        to: fam.primaryEmail,
        replyTo,
        fromName: centerName,
        subject: `Payment Receipt ${receiptNumber} — ${centerName}`,
        text: `Thank you, ${fam.primaryGuardianName}! We received your payment of ${formatMoney(amountCents)} (${d.paymentMethod.toUpperCase()}) for invoice ${inv.invoiceNumber}. View or print your official Form 2441 tax receipt here: ${receiptUrl}`,
        html: `<div style="font-family:system-ui,sans-serif;max-width:560px;margin:auto;color:#292238"><h2 style="color:#34104f">Official Payment Receipt (${receiptNumber})</h2><p>Thank you, <strong>${fam.primaryGuardianName}</strong>! We received your payment of <strong>${formatMoney(amountCents)}</strong> via ${d.paymentMethod.toUpperCase()} for invoice <strong>${inv.invoiceNumber}</strong>.</p><p><a href="${receiptUrl}" style="display:inline-block;background:#34104f;color:#fff;padding:10px 18px;border-radius:8px;text-decoration:none;font-weight:700">View / Print IRS Form 2441 Receipt</a></p><p style="font-size:12px;color:#625969">${centerName}</p></div>`,
      });
    }

    return Response.json({
      ok: true,
      paymentId,
      receiptNumber,
      ...(inv.stripeInvoiceId ? { stripeMarkedPaid } : {}),
    });
  } catch (err) {
    console.error('Payment API error:', err);
    return Response.json({ error: 'Failed to record payment.' }, { status: 500 });
  }
};
