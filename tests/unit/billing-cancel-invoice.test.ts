import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'bun:test';
import { getDb } from '@/db';
import { invoices, journalEntries, journalLines, payments } from '@/db/schema';
import { cancelUnpaidInvoice } from '@/lib/billing-invoices';

const MIGRATION_0022 = readFileSync(
  resolve(process.cwd(), 'migrations/0022_stripe_connect_invoicing.sql'),
  'utf8'
);

function createTestD1() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(`
    PRAGMA foreign_keys = OFF;
    CREATE TABLE invoices (
      id TEXT PRIMARY KEY,
      organization_id TEXT NOT NULL,
      invoice_number TEXT NOT NULL,
      family_id TEXT NOT NULL,
      period_start TEXT NOT NULL,
      period_end TEXT NOT NULL,
      due_date TEXT NOT NULL,
      billing_type TEXT NOT NULL,
      subtotal_cents INTEGER NOT NULL DEFAULT 0,
      fees_cents INTEGER NOT NULL DEFAULT 0,
      credits_cents INTEGER NOT NULL DEFAULT 0,
      total_cents INTEGER NOT NULL DEFAULT 0,
      paid_cents INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'open',
      notes TEXT,
      created_at TEXT NOT NULL
    );
    CREATE TABLE payments (
      id TEXT PRIMARY KEY,
      organization_id TEXT NOT NULL,
      receipt_number TEXT NOT NULL,
      invoice_id TEXT NOT NULL,
      family_id TEXT NOT NULL,
      amount_cents INTEGER NOT NULL,
      payment_method TEXT NOT NULL,
      reference_number TEXT,
      received_by TEXT NOT NULL,
      paid_at TEXT NOT NULL,
      notes TEXT
    );
    CREATE TABLE journal_entries (
      id TEXT PRIMARY KEY,
      organization_id TEXT NOT NULL,
      entry_date TEXT NOT NULL,
      memo TEXT NOT NULL,
      source_type TEXT NOT NULL,
      source_id TEXT,
      created_at TEXT NOT NULL
    );
    CREATE TABLE journal_lines (
      id TEXT PRIMARY KEY,
      organization_id TEXT NOT NULL,
      entry_id TEXT NOT NULL,
      account_code TEXT NOT NULL,
      debit_cents INTEGER NOT NULL DEFAULT 0,
      credit_cents INTEGER NOT NULL DEFAULT 0,
      description TEXT
    );

    -- Draft invoice (must reject — delete draft instead)
    INSERT INTO invoices VALUES ('inv_draft', 'org_1', 'INV-2026-0001', 'fam_1', '2026-12-21', '2026-12-26', '2026-12-21', 'private_weekly', 20000, 0, 0, 20000, 0, 'draft', NULL, '2026-12-21T00:00:00Z');

    -- Open unpaid invoice with journal entry
    INSERT INTO invoices VALUES ('inv_open', 'org_1', 'INV-2026-0002', 'fam_1', '2026-12-21', '2026-12-26', '2026-12-21', 'private_weekly', 30000, 0, 0, 30000, 0, 'open', NULL, '2026-12-21T00:00:00Z');
    INSERT INTO journal_entries VALUES ('je_open', 'org_1', '2026-12-21', 'Invoice INV-2026-0002', 'invoice', 'inv_open', '2026-12-21T00:00:00Z');
    INSERT INTO journal_lines VALUES ('jl_open_dr', 'org_1', 'je_open', '1100', 30000, 0, 'AR');
    INSERT INTO journal_lines VALUES ('jl_open_cr', 'org_1', 'je_open', '4000', 0, 30000, 'Tuition');

    -- Separate open invoice that MUST remain untouched
    INSERT INTO invoices VALUES ('inv_keep', 'org_1', 'INV-2026-0003', 'fam_2', '2026-12-21', '2026-12-26', '2026-12-21', 'private_weekly', 25000, 0, 0, 25000, 0, 'open', NULL, '2026-12-21T00:00:00Z');
    INSERT INTO journal_entries VALUES ('je_keep', 'org_1', '2026-12-21', 'Invoice INV-2026-0003', 'invoice', 'inv_keep', '2026-12-21T00:00:00Z');
    INSERT INTO journal_lines VALUES ('jl_keep_dr', 'org_1', 'je_keep', '1100', 25000, 0, 'AR');
    INSERT INTO journal_lines VALUES ('jl_keep_cr', 'org_1', 'je_keep', '4000', 0, 25000, 'Tuition');

    -- Partially paid invoice (must reject)
    INSERT INTO invoices VALUES ('inv_partial', 'org_1', 'INV-2026-0004', 'fam_1', '2026-12-21', '2026-12-26', '2026-12-21', 'private_weekly', 15000, 0, 0, 15000, 5000, 'partial', NULL, '2026-12-21T00:00:00Z');
    INSERT INTO payments VALUES ('pay_partial', 'org_1', 'RCP-2026-0001', 'inv_partial', 'fam_1', 5000, 'cash', NULL, 'Director', '2026-12-22T00:00:00Z', NULL);

    -- Invoice with payment row even if paid_cents is 0 (must reject)
    INSERT INTO invoices VALUES ('inv_has_pay_row', 'org_1', 'INV-2026-0005', 'fam_1', '2026-12-21', '2026-12-26', '2026-12-21', 'private_weekly', 12000, 0, 0, 12000, 0, 'open', NULL, '2026-12-21T00:00:00Z');
    INSERT INTO payments VALUES ('pay_stray', 'org_1', 'RCP-2026-0002', 'inv_has_pay_row', 'fam_1', 12000, 'zelle', NULL, 'Director', '2026-12-22T00:00:00Z', NULL);

    -- Other org invoice (must return 404)
    INSERT INTO invoices VALUES ('inv_other_org', 'org_2', 'INV-2026-0001', 'fam_9', '2026-12-21', '2026-12-26', '2026-12-21', 'private_weekly', 10000, 0, 0, 10000, 0, 'open', NULL, '2026-12-21T00:00:00Z');
  `);
  sqlite.exec('CREATE TABLE IF NOT EXISTS families (id TEXT PRIMARY KEY);');
  sqlite.exec(MIGRATION_0022);

  function makePrepared(sql: string, bound: unknown[] = []) {
    return {
      bind(...args: unknown[]) {
        return makePrepared(sql, args);
      },
      async all() {
        return { results: sqlite.prepare(sql).all(...(bound as never[])), success: true, meta: {} };
      },
      async raw() {
        const stmt = sqlite.prepare(sql);
        stmt.setReturnArrays(true);
        return stmt.all(...(bound as never[]));
      },
      async first(colName?: string) {
        const row = sqlite.prepare(sql).get(...(bound as never[])) as Record<string, unknown> | undefined;
        if (!row) return null;
        return colName ? row[colName] : row;
      },
      async run() {
        const info = sqlite.prepare(sql).run(...(bound as never[]));
        return { results: [], success: true, meta: { changes: info.changes } };
      },
    };
  }

  return {
    prepare: (sql: string) => makePrepared(sql),
    async batch(stmts: Array<{ run: () => Promise<unknown> }>) {
      const out = [];
      for (const s of stmts) out.push(await s.run());
      return out;
    },
    async exec(sql: string) {
      sqlite.exec(sql);
      return { count: 1, duration: 0 };
    },
  } as unknown as D1Database;
}

describe('cancelUnpaidInvoice', () => {
  it('voids an unpaid open invoice, posts a balanced reversing adjustment, and preserves other books', async () => {
    const db = getDb(createTestD1());
    const res = await cancelUnpaidInvoice(db, 'org_1', 'inv_open');
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    expect(res.canceledId).toBe('inv_open');
    expect(res.invoiceNumber).toBe('INV-2026-0002');
    expect(res.reversedCents).toBe(30000);
    expect(typeof res.reversingJournalEntryId).toBe('string');

    const [updated] = await db.select().from(invoices).where(eq(invoices.id, 'inv_open'));
    expect(updated?.status).toBe('void');

    const [revEntry] = await db
      .select()
      .from(journalEntries)
      .where(eq(journalEntries.id, res.reversingJournalEntryId!));
    expect(revEntry?.sourceType).toBe('adjustment');
    expect(revEntry?.sourceId).toBe('inv_open');

    const allLines = await db.select().from(journalLines).where(eq(journalLines.organizationId, 'org_1'));
    const arNet = allLines
      .filter((l) => l.accountCode === '1100')
      .reduce((s, l) => s + l.debitCents - l.creditCents, 0);
    const revNet = allLines
      .filter((l) => l.accountCode === '4000')
      .reduce((s, l) => s + l.creditCents - l.debitCents, 0);

    // inv_open nets to 0; inv_keep ($250) remains intact
    expect(arNet).toBe(25000);
    expect(revNet).toBe(25000);

    // Original invoice entry preserved for audit trail
    expect(await db.select().from(journalEntries).where(eq(journalEntries.id, 'je_open'))).toHaveLength(1);
    expect(await db.select().from(invoices).where(eq(invoices.id, 'inv_keep'))).toHaveLength(1);
  });

  it('rejects canceling an already-void invoice (400) with no double reversal', async () => {
    const db = getDb(createTestD1());
    const first = await cancelUnpaidInvoice(db, 'org_1', 'inv_open');
    expect(first.ok).toBe(true);

    const beforeCount = (await db.select().from(journalEntries).where(eq(journalEntries.organizationId, 'org_1'))).length;
    const second = await cancelUnpaidInvoice(db, 'org_1', 'inv_open');
    expect(second).toEqual({
      ok: false,
      status: 400,
      error: 'Invoice is already canceled.',
    });
    const afterCount = (await db.select().from(journalEntries).where(eq(journalEntries.organizationId, 'org_1'))).length;
    expect(afterCount).toBe(beforeCount);
  });

  it('rejects canceling a draft invoice (400) and leaves it untouched', async () => {
    const db = getDb(createTestD1());
    const res = await cancelUnpaidInvoice(db, 'org_1', 'inv_draft');
    expect(res).toEqual({
      ok: false,
      status: 400,
      error: 'Draft invoices have not been posted — delete the draft instead.',
    });
    const [inv] = await db.select().from(invoices).where(eq(invoices.id, 'inv_draft'));
    expect(inv?.status).toBe('draft');
  });

  it('rejects canceling an invoice with paidCents > 0 or a payments row (400) with zero mutations', async () => {
    const db = getDb(createTestD1());

    const partialRes = await cancelUnpaidInvoice(db, 'org_1', 'inv_partial');
    expect(partialRes.ok).toBe(false);
    if (!partialRes.ok) expect(partialRes.status).toBe(400);
    const [partialInv] = await db.select().from(invoices).where(eq(invoices.id, 'inv_partial'));
    expect(partialInv?.status).toBe('partial');

    const strayRes = await cancelUnpaidInvoice(db, 'org_1', 'inv_has_pay_row');
    expect(strayRes.ok).toBe(false);
    if (!strayRes.ok) expect(strayRes.status).toBe(400);
    const [strayInv] = await db.select().from(invoices).where(eq(invoices.id, 'inv_has_pay_row'));
    expect(strayInv?.status).toBe('open');
    expect(await db.select().from(payments).where(eq(payments.invoiceId, 'inv_has_pay_row'))).toHaveLength(1);
  });

  it('rejects cross-org cancellation with 404 and leaves other org invoice untouched', async () => {
    const db = getDb(createTestD1());
    const res = await cancelUnpaidInvoice(db, 'org_1', 'inv_other_org');
    expect(res).toEqual({ ok: false, status: 404, error: 'Invoice not found.' });
    const [inv] = await db.select().from(invoices).where(eq(invoices.id, 'inv_other_org'));
    expect(inv?.status).toBe('open');
  });
});
