import { getWorkerEnv } from '@/lib/cf-env';
import type { APIRoute } from 'astro';
import { z } from 'zod';
import { getDb } from '@/db';
import { postJournalEntry } from '@/lib/accounting';
import { todayIsoDate } from '@/lib/rules';

const ExpenseSchema = z.object({
  entryDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).default(todayIsoDate()),
  accountCode: z.enum(['5000', '5100', '5200', '5300', '5400']),
  amountDollars: z.coerce.number().positive(),
  memo: z.string().min(3),
});

export const POST: APIRoute = async ({ request, locals }) => {
  if (!locals.organization) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const parsed = ExpenseSchema.safeParse(await request.json());
    if (!parsed.success) {
      return Response.json({ error: 'Invalid expense fields.' }, { status: 400 });
    }

    const d = parsed.data;
    const db = getDb(getWorkerEnv(locals).DB);
    const amountCents = Math.round(d.amountDollars * 100);

    const entryId = await postJournalEntry(db, {
      organizationId: locals.organization.id,
      entryDate: d.entryDate,
      memo: d.memo,
      sourceType: 'expense',
      lines: [
        { accountCode: d.accountCode, debitCents: amountCents, description: d.memo },
        { accountCode: '1000', creditCents: amountCents, description: `Paid from Cash/Checking — ${d.memo}` },
      ],
    });

    return Response.json({ ok: true, entryId });
  } catch (err) {
    console.error('Expense API error:', err);
    return Response.json({ error: 'Failed to log expense.' }, { status: 500 });
  }
};
