import { getWorkerEnv } from '@/lib/cf-env';
import type { APIRoute } from 'astro';
import { desc, eq } from 'drizzle-orm';
import { getDb } from '@/db';
import { journalEntries, journalLines, ledgerAccounts } from '@/db/schema';
import { todayIsoDate } from '@/lib/rules';

function csvEscape(val: string | number | null | undefined): string {
  const s = String(val ?? '');
  if (s.includes(',') || s.includes('"') || s.includes('\n')) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

export const GET: APIRoute = async ({ locals }) => {
  if (!locals.organization) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const orgId = locals.organization.id;
  const db = getDb(getWorkerEnv(locals).DB);

  const [entries, lines, accounts] = await Promise.all([
    db
      .select()
      .from(journalEntries)
      .where(eq(journalEntries.organizationId, orgId))
      .orderBy(desc(journalEntries.entryDate)),
    db.select().from(journalLines).where(eq(journalLines.organizationId, orgId)),
    db.select().from(ledgerAccounts).where(eq(ledgerAccounts.organizationId, orgId)),
  ]);

  const entryMap = new Map(entries.map((e) => [e.id, e]));
  const accMap = new Map(accounts.map((a) => [a.code, a]));

  const header = [
    'Date',
    'Source',
    'Account Code',
    'Account Name',
    'Account Type',
    'Debit ($)',
    'Credit ($)',
    'Memo',
    'Line Description',
  ].join(',');

  const csvRows = lines.map((l) => {
    const entry = entryMap.get(l.entryId);
    const acc = accMap.get(l.accountCode);
    return [
      entry?.entryDate ?? '',
      entry?.sourceType ?? '',
      l.accountCode,
      acc?.name ?? '',
      acc?.type ?? '',
      (l.debitCents / 100).toFixed(2),
      (l.creditCents / 100).toFixed(2),
      entry?.memo ?? '',
      l.description ?? '',
    ]
      .map(csvEscape)
      .join(',');
  });

  return new Response([header, ...csvRows].join('\n'), {
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="${locals.organization.slug}-general-ledger-${todayIsoDate()}.csv"`,
    },
  });
};
