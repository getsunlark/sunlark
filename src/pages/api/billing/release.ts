import { getWorkerEnv } from '@/lib/cf-env';
import type { APIRoute } from 'astro';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { invoiceItems, invoices, families } from '@/db/schema';
import { createScopedDb, normalizeScopedRole, ScopedDbForbiddenError } from '@/db/scoped';
import { postJournalEntry, receivableAccountForBillingType, revenueAccountForBillingType } from '@/lib/accounting';
import { cancelUnpaidInvoice } from '@/lib/billing-invoices';
import {
  createEmptyStripeSyncSummary,
  recordStripeSyncResult,
  syncAndSendTuitionInvoiceViaStripe,
  voidStripeInvoiceIfSynced,
} from '@/lib/stripe-connect-invoicing';
import { todayIsoDate } from '@/lib/rules';

const ReleaseSchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('release'),
    invoiceId: z.string().min(1),
  }),
  z.object({
    action: z.literal('release_all'),
  }),
  z.object({
    action: z.literal('delete_draft'),
    invoiceId: z.string().min(1),
  }),
  z.object({
    action: z.literal('cancel_invoice'),
    invoiceId: z.string().min(1),
  }),
]);

export const POST: APIRoute = async ({ request, locals }) => {
  if (!locals.organization || !locals.user) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const role = normalizeScopedRole(locals.memberRole);
  if (role !== 'owner' && role !== 'admin') {
    return Response.json(
      { error: 'Forbidden: Director / Administrator access required.' },
      { status: 403 }
    );
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: 'Invalid JSON body.' }, { status: 400 });
  }

  const parsed = ReleaseSchema.safeParse(body);
  if (!parsed.success) {
    return Response.json(
      { error: parsed.error.issues[0]?.message || 'Invalid invoice release action.' },
      { status: 400 }
    );
  }

  const orgId = locals.organization.id;
  const env = getWorkerEnv(locals);
  const scoped = createScopedDb(env.DB, {
    organizationId: orgId,
    role,
    userId: locals.user.id,
  });

  try {
    const d = parsed.data;

    if (d.action === 'delete_draft') {
      const [inv] = await scoped
        .read('invoices')
        .select({ id: invoices.id, status: invoices.status })
        .from(invoices)
        .where(scoped.orgScope(invoices, eq(invoices.id, d.invoiceId)))
        .limit(1);

      if (!inv) {
        return Response.json({ error: 'Invoice not found.' }, { status: 404 });
      }
      if (inv.status !== 'draft') {
        return Response.json(
          { error: 'Only draft invoices can be deleted. Void or adjust released invoices instead.' },
          { status: 400 }
        );
      }

      await scoped
        .write('invoices')
        .delete(invoices)
        .where(scoped.orgScope(invoices, eq(invoices.id, inv.id)));

      return Response.json({ ok: true, deletedId: inv.id });
    }

    if (d.action === 'cancel_invoice') {
      // Enforce ScopedDb role checks across all touched accounting & billing tables
      scoped.write('invoices');
      scoped.write('journal_entries');
      scoped.write('journal_lines');

      const result = await cancelUnpaidInvoice(scoped.db, orgId, d.invoiceId);
      if (!result.ok) {
        return Response.json({ error: result.error }, { status: result.status });
      }
      const stripeVoid = await voidStripeInvoiceIfSynced(env, scoped.db, orgId, d.invoiceId);
      return Response.json({
        ...result,
        stripeVoided: stripeVoid.voided,
        ...(stripeVoid.error ? { stripeVoidError: stripeVoid.error } : {}),
      });
    }

    const draftsToRelease =
      d.action === 'release'
        ? await scoped
            .read('invoices')
            .select()
            .from(invoices)
            .where(scoped.orgScope(invoices, eq(invoices.id, d.invoiceId)))
            .limit(1)
        : await scoped
            .read('invoices')
            .select()
            .from(invoices)
            .where(scoped.orgScope(invoices, eq(invoices.status, 'draft')));

    if (d.action === 'release') {
      if (draftsToRelease.length === 0) {
        return Response.json({ error: 'Invoice not found.' }, { status: 404 });
      }
      if (draftsToRelease[0].status !== 'draft') {
        return Response.json({ error: 'Only draft invoices can be released.' }, { status: 400 });
      }
    }

    if (draftsToRelease.length === 0) {
      return Response.json({ ok: true, released: 0, totalCents: 0 });
    }

    const [orgItems, orgFamilies] = await Promise.all([
      scoped.db
        .select()
        .from(invoiceItems)
        .where(eq(invoiceItems.organizationId, orgId)),
      scoped
        .read('families')
        .select({ id: families.id, primaryGuardianName: families.primaryGuardianName })
        .from(families)
        .where(scoped.orgScope(families)),
    ]);

    const famNameById = new Map(orgFamilies.map((f) => [f.id, f.primaryGuardianName]));
    const itemsByInv = new Map<string, typeof orgItems>();
    for (const item of orgItems) {
      const list = itemsByInv.get(item.invoiceId) ?? [];
      list.push(item);
      itemsByInv.set(item.invoiceId, list);
    }

    let released = 0;
    let totalReleasedCents = 0;
    const stripeSync = createEmptyStripeSyncSummary();

    for (const inv of draftsToRelease) {
      if (inv.status !== 'draft') continue;
      const items = itemsByInv.get(inv.id) ?? [];

      await scoped
        .write('invoices')
        .update(invoices)
        .set({ status: 'open' })
        .where(and(eq(invoices.id, inv.id), eq(invoices.organizationId, orgId), eq(invoices.status, 'draft')));

      if (inv.totalCents > 0 && items.length > 0) {
        const arAccount = receivableAccountForBillingType(inv.billingType);
        const famName = famNameById.get(inv.familyId) ?? 'Family';
        await postJournalEntry(scoped.db, {
          organizationId: orgId,
          entryDate: todayIsoDate(),
          memo: `Invoice ${inv.invoiceNumber} — ${famName}`,
          sourceType: 'invoice',
          sourceId: inv.id,
          lines: [
            {
              accountCode: arAccount,
              debitCents: inv.totalCents,
              description: `AR ${inv.invoiceNumber} — ${famName}`,
            },
            ...items.map((item) => ({
              accountCode: item.accountCode || revenueAccountForBillingType(inv.billingType),
              creditCents: item.amountCents,
              description: item.description,
            })),
          ],
        });

        const syncRes = await syncAndSendTuitionInvoiceViaStripe(env, scoped.db, orgId, inv.id);
        recordStripeSyncResult(stripeSync, inv.id, syncRes, inv.invoiceNumber);
      }

      released += 1;
      totalReleasedCents += inv.totalCents;
    }

    return Response.json({
      ok: true,
      released,
      totalCents: totalReleasedCents,
      stripeSync,
      ...(d.action === 'release' ? { invoiceNumber: draftsToRelease[0].invoiceNumber } : {}),
    });
  } catch (err) {
    if (err instanceof ScopedDbForbiddenError) {
      return Response.json({ error: err.message }, { status: 403 });
    }
    console.error('Invoice release error:', err);
    return Response.json({ error: 'Failed to release draft invoice(s).' }, { status: 500 });
  }
};
