import { describe, expect, it, mock } from 'bun:test';
import {
  postJournalEntry,
  receivableAccountForBillingType,
  revenueAccountForBillingType,
} from '@/lib/accounting';
import { normalizeUsPhone } from '@/lib/auth';

describe('Double-Entry Accounting & Phone Normalization', () => {
  it('rejects unbalanced or zero-value journal entries before touching DB', async () => {
    const fakeDb = { insert: mock() } as unknown as Parameters<typeof postJournalEntry>[0];

    await expect(
      postJournalEntry(fakeDb, {
        organizationId: 'org-1',
        entryDate: '2026-11-21',
        memo: 'Unbalanced entry',
        sourceType: 'adjustment',
        lines: [
          { accountCode: '1000', debitCents: 10000 },
          { accountCode: '4000', creditCents: 9900 },
        ],
      })
    ).rejects.toThrow(/Unbalanced journal entry/);

    await expect(
      postJournalEntry(fakeDb, {
        organizationId: 'org-1',
        entryDate: '2026-11-21',
        memo: 'Zero entry',
        sourceType: 'adjustment',
        lines: [{ accountCode: '1000', debitCents: 0, creditCents: 0 }],
      })
    ).rejects.toThrow(/Unbalanced journal entry/);

    expect(fakeDb.insert).not.toHaveBeenCalled();
  });

  it('maps billing types to exact Chart of Accounts AR & Revenue codes', () => {
    expect(receivableAccountForBillingType('private_weekly')).toBe('1100');
    expect(receivableAccountForBillingType('pfcc_state')).toBe('1110');
    expect(receivableAccountForBillingType('pfcc_copay')).toBe('1120');

    expect(revenueAccountForBillingType('private_weekly')).toBe('4000');
    expect(revenueAccountForBillingType('pfcc_state')).toBe('4010');
    expect(revenueAccountForBillingType('pfcc_copay')).toBe('4020');
    expect(revenueAccountForBillingType('fee')).toBe('4030');
  });

  it('normalizes US phone numbers to E.164 format (+1XXXXXXXXXX)', () => {
    expect(normalizeUsPhone('(216) 555-0211')).toBe('+12165550211');
    expect(normalizeUsPhone('216.555.0211')).toBe('+12165550211');
    expect(normalizeUsPhone('1-216-555-0211')).toBe('+12165550211');
    expect(normalizeUsPhone('+12165550211')).toBe('+12165550211');
  });
});
