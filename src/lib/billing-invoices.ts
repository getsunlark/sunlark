import { and, eq, inArray } from 'drizzle-orm';
import type { AppDb } from '@/db';
import { invoices, journalEntries, journalLines, payments } from '@/db/schema';
import { postJournalEntry } from '@/lib/accounting';
import { todayIsoDate } from '@/lib/rules';

export type CancelUnpaidInvoiceResult =
  | {
      ok: true;
      canceledId: string;
      invoiceNumber: string;
      reversedCents: number;
      reversingJournalEntryId: string | null;
    }
  | {
      ok: false;
      status: 400 | 404;
      error: string;
    };

/**
 * Cancels (voids) an unpaid released invoice for an organization.
 * Sets status to 'void' (preserving the audit trail, hiding it from the Parent Portal,
 * and disabling its pay link) and posts a balanced reversing 'adjustment' journal entry
 * in Books for any previously posted 'invoice' journal entries.
 */
export async function cancelUnpaidInvoice(
  db: AppDb,
  orgId: string,
  invoiceId: string
): Promise<CancelUnpaidInvoiceResult> {
  const [inv] = await db
    .select({
      id: invoices.id,
      invoiceNumber: invoices.invoiceNumber,
      status: invoices.status,
      paidCents: invoices.paidCents,
    })
    .from(invoices)
    .where(and(eq(invoices.id, invoiceId), eq(invoices.organizationId, orgId)))
    .limit(1);

  if (!inv) {
    return { ok: false, status: 404, error: 'Invoice not found.' };
  }

  if (inv.status === 'void') {
    return { ok: false, status: 400, error: 'Invoice is already canceled.' };
  }

  if (inv.status === 'draft') {
    return {
      ok: false,
      status: 400,
      error: 'Draft invoices have not been posted — delete the draft instead.',
    };
  }

  const [existingPayment] = await db
    .select({ id: payments.id })
    .from(payments)
    .where(and(eq(payments.invoiceId, inv.id), eq(payments.organizationId, orgId)))
    .limit(1);

  if (inv.paidCents > 0 || inv.status === 'paid' || inv.status === 'partial' || existingPayment) {
    return {
      ok: false,
      status: 400,
      error: 'Cannot cancel an invoice that already has recorded payments. Issue a refund or credit instead.',
    };
  }

  const relatedEntries = await db
    .select({ id: journalEntries.id })
    .from(journalEntries)
    .where(
      and(
        eq(journalEntries.organizationId, orgId),
        eq(journalEntries.sourceType, 'invoice'),
        eq(journalEntries.sourceId, inv.id)
      )
    );

  let reversedCents = 0;
  let reversingJournalEntryId: string | null = null;

  const entryIds = relatedEntries.map((e) => e.id);
  if (entryIds.length > 0) {
    const existingLines = await db
      .select({
        accountCode: journalLines.accountCode,
        debitCents: journalLines.debitCents,
        creditCents: journalLines.creditCents,
        description: journalLines.description,
      })
      .from(journalLines)
      .where(and(eq(journalLines.organizationId, orgId), inArray(journalLines.entryId, entryIds)));

    const reversedLines = existingLines.map((line) => ({
      accountCode: line.accountCode,
      debitCents: line.creditCents,
      creditCents: line.debitCents,
      description: `Void ${inv.invoiceNumber}: ${line.description || line.accountCode}`,
    }));

    reversedCents = reversedLines.reduce((sum, l) => sum + l.debitCents, 0);

    if (reversedCents > 0) {
      reversingJournalEntryId = await postJournalEntry(db, {
        organizationId: orgId,
        entryDate: todayIsoDate(),
        memo: `Canceled (Void) Invoice ${inv.invoiceNumber}`,
        sourceType: 'adjustment',
        sourceId: inv.id,
        lines: reversedLines,
      });
    }
  }

  await db
    .update(invoices)
    .set({ status: 'void' })
    .where(and(eq(invoices.id, inv.id), eq(invoices.organizationId, orgId)));

  return {
    ok: true,
    canceledId: inv.id,
    invoiceNumber: inv.invoiceNumber,
    reversedCents,
    reversingJournalEntryId,
  };
}
