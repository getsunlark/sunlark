import type { AppDb } from '@/db';
import { journalEntries, journalLines } from '@/db/schema';

export interface JournalLineInput {
  accountCode: string;
  debitCents?: number;
  creditCents?: number;
  description?: string;
}

/**
 * Multi-Tenant ERPNext-inspired Double-Entry Posting Engine.
 * Enforces strict accounting invariant: SUM(debits) === SUM(credits) > 0,
 * strictly isolated by organizationId.
 */
export async function postJournalEntry(
  db: AppDb,
  input: {
    organizationId: string;
    entryDate: string;
    memo: string;
    sourceType: 'invoice' | 'payment' | 'expense' | 'adjustment';
    sourceId?: string;
    lines: JournalLineInput[];
  }
): Promise<string> {
  const totalDebits = input.lines.reduce((sum, l) => sum + (l.debitCents ?? 0), 0);
  const totalCredits = input.lines.reduce((sum, l) => sum + (l.creditCents ?? 0), 0);

  if (totalDebits <= 0 || totalDebits !== totalCredits) {
    throw new Error(
      `Unbalanced journal entry: debits (${totalDebits}) must equal credits (${totalCredits}) and be > 0.`
    );
  }

  const entryId = crypto.randomUUID();
  const now = new Date().toISOString();

  await db.insert(journalEntries).values({
    id: entryId,
    organizationId: input.organizationId,
    entryDate: input.entryDate,
    memo: input.memo,
    sourceType: input.sourceType,
    sourceId: input.sourceId ?? null,
    createdAt: now,
  });

  await db.insert(journalLines).values(
    input.lines.map((line) => ({
      id: crypto.randomUUID(),
      organizationId: input.organizationId,
      entryId,
      accountCode: line.accountCode,
      debitCents: line.debitCents ?? 0,
      creditCents: line.creditCents ?? 0,
      description: line.description ?? input.memo,
    }))
  );

  return entryId;
}

export function receivableAccountForBillingType(
  billingType: 'private_weekly' | 'private_hourly' | 'pfcc_copay' | 'pfcc_state' | 'fee'
): string {
  switch (billingType) {
    case 'pfcc_state':
      return '1110';
    case 'pfcc_copay':
      return '1120';
    default:
      return '1100';
  }
}

export function revenueAccountForBillingType(
  billingType: 'private_weekly' | 'private_hourly' | 'pfcc_copay' | 'pfcc_state' | 'fee'
): string {
  switch (billingType) {
    case 'pfcc_state':
      return '4010';
    case 'pfcc_copay':
      return '4020';
    case 'fee':
      return '4030';
    default:
      return '4000';
  }
}
