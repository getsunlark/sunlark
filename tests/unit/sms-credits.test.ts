import { describe, expect, it } from 'bun:test';
import { refundSmsCredit, reserveSmsCredit } from '@/lib/entitlements';

/**
 * In-memory atomic D1 mock simulating SQLite's serialized single-writer
 * `UPDATE ... WHERE credits_remaining > 0 RETURNING credits_remaining`.
 */
function createSmsMockD1(initialCredits: number, status: 'active' | 'inactive' | 'past_due' = 'active') {
  const state = {
    organization_id: 'org-sms-1',
    addon_key: 'sms',
    status,
    credits_remaining: initialCredits,
  };
  const ledger: Array<{
    organizationId: string;
    delta: number;
    balanceAfter: number;
    referenceType: string | null;
    referenceId: string | null;
  }> = [];

  const d1 = {
    prepare(sql: string) {
      let args: unknown[] = [];
      const stmt = {
        bind(...b: unknown[]) {
          args = b;
          return stmt;
        },
        async first() {
          const normalized = sql.replace(/\s+/g, ' ').trim();
          if (normalized.includes('credits_remaining = credits_remaining - 1')) {
            const orgId = String(args[1]);
            // Atomic check-and-decrement (mirrors SQLite row lock)
            if (
              orgId === state.organization_id &&
              (state.status === 'active' || state.status === 'past_due') &&
              state.credits_remaining > 0
            ) {
              state.credits_remaining -= 1;
              return { credits_remaining: state.credits_remaining };
            }
            return null;
          }
          if (normalized.includes('credits_remaining = credits_remaining + 1')) {
            const orgId = String(args[1]);
            if (orgId === state.organization_id) {
              state.credits_remaining += 1;
              return { credits_remaining: state.credits_remaining };
            }
            return null;
          }
          return null;
        },
        async run() {
          const normalized = sql.replace(/\s+/g, ' ').trim();
          if (normalized.startsWith('INSERT INTO usage_ledger')) {
            const isRefund = normalized.includes(', 1,');
            ledger.push({
              organizationId: String(args[1]),
              delta: isRefund ? 1 : -1,
              balanceAfter: Number(args[2]),
              referenceType: (args[3] as string | null) ?? null,
              referenceId: (args[4] as string | null) ?? null,
            });
          }
          return { success: true };
        },
      };
      return stmt;
    },
  } as unknown as D1Database;

  return { d1, state, ledger };
}

describe('Atomic Two-Phase SMS Credit Reservation & Twilio Refund', () => {
  it('handles a concurrent 1-credit race so exactly 1 succeeds and 1 falls back to Email Magic Link', async () => {
    const mock = createSmsMockD1(1, 'active');

    const [r1, r2] = await Promise.all([
      reserveSmsCredit(mock.d1, 'org-sms-1', { referenceType: 'parent_otp', referenceId: 'req-1' }),
      reserveSmsCredit(mock.d1, 'org-sms-1', { referenceType: 'parent_otp', referenceId: 'req-2' }),
    ]);

    const succeeded = [r1, r2].filter((r) => r.reserved);
    const fellBack = [r1, r2].filter((r) => !r.reserved);

    expect(succeeded).toHaveLength(1);
    expect(fellBack).toHaveLength(1);
    expect(succeeded[0].creditsRemaining).toBe(0);
    expect(succeeded[0].fallbackToEmail).toBe(false);
    expect(fellBack[0].fallbackToEmail).toBe(true);
    expect(mock.state.credits_remaining).toBe(0);
    expect(mock.ledger).toHaveLength(1);
    expect(mock.ledger[0].delta).toBe(-1);
  });

  it('refunds 1 credit cleanly when Twilio returns 500 after reservation', async () => {
    const mock = createSmsMockD1(1, 'active');

    const reserved = await reserveSmsCredit(mock.d1, 'org-sms-1', {
      referenceType: 'parent_otp',
      referenceId: 'otp-500',
    });
    expect(reserved.reserved).toBe(true);
    expect(mock.state.credits_remaining).toBe(0);

    const refunded = await refundSmsCredit(mock.d1, 'org-sms-1', {
      referenceType: 'twilio_refund',
      referenceId: 'otp-500',
      reason: 'Twilio HTTP 500',
    });
    expect(refunded.refunded).toBe(true);
    expect(refunded.creditsRemaining).toBe(1);
    expect(mock.state.credits_remaining).toBe(1);
    expect(mock.ledger).toHaveLength(2);
    expect(mock.ledger[1]).toMatchObject({
      delta: 1,
      balanceAfter: 1,
      referenceType: 'twilio_refund',
      referenceId: 'otp-500',
    });
  });

  it('falls back to Email Magic Link immediately when credits are 0 or SMS add-on is inactive', async () => {
    const zeroMock = createSmsMockD1(0, 'active');
    const resZero = await reserveSmsCredit(zeroMock.d1, 'org-sms-1');
    expect(resZero).toEqual({ reserved: false, creditsRemaining: 0, fallbackToEmail: true });
    expect(zeroMock.ledger).toHaveLength(0);

    const inactiveMock = createSmsMockD1(500, 'inactive');
    const resInactive = await reserveSmsCredit(inactiveMock.d1, 'org-sms-1');
    expect(resInactive).toEqual({ reserved: false, creditsRemaining: 0, fallbackToEmail: true });
    expect(inactiveMock.state.credits_remaining).toBe(500);
    expect(inactiveMock.ledger).toHaveLength(0);
  });
});
