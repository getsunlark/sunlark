import { describe, expect, it } from 'bun:test';
import {
  evaluateEntitlements,
  getOrgEntitlements,
  getSunlarkEdition,
  hasAddon,
  isSafetyExemptPath,
  isWriteAllowed,
  SAFETY_EXEMPT_PREFIXES,
} from '@/lib/entitlements';
import {
  canRoleAccessTable,
  ScopedDb,
  ScopedDbForbiddenError,
  type ManagedTableName,
} from '@/db/scoped';
import type { AppDb } from '@/db';

const FAKE_DB = {} as unknown as AppDb;

const CLOUD_ENV = { SUNLARK_EDITION: 'cloud' } as const;

describe('SaaS Entitlements & Compliance-Safe Grace Period', () => {
  const now = new Date('2026-12-10T12:00:00.000Z');

  it('grants full write access during 14-day free trial and computes remaining days accurately', () => {
    const ent = evaluateEntitlements({
      organizationId: 'org-trial',
      subscription: {
        planKey: 'core_monthly',
        status: 'trialing',
        trialStartedAt: '2026-12-05T12:00:00.000Z',
        trialEndsAt: '2026-12-19T12:00:00.000Z',
      },
      env: CLOUD_ENV,
      now,
    });

    expect(ent.billingState).toBe('trialing');
    expect(ent.isTrialing).toBe(true);
    expect(ent.trialDayNumber).toBe(6);
    expect(ent.trialDaysRemaining).toBe(9);
    expect(ent.writeAllowed).toBe(true);
    expect(ent.isReadOnly).toBe(false);
    expect(ent.maxActiveChildren).toBeNull();
    expect(ent.safetyAlwaysUnlocked).toBe(true);
  });

  it('enforces Home Daycare Starter 12-child cap while keeping Licensed Center Core unlimited', () => {
    const starter = evaluateEntitlements({
      organizationId: 'org-home',
      subscription: { planKey: 'starter_monthly', status: 'active' },
      env: CLOUD_ENV,
      now,
    });
    const core = evaluateEntitlements({
      organizationId: 'org-center',
      subscription: { planKey: 'core_annual', status: 'active' },
      env: CLOUD_ENV,
      now,
    });

    expect(starter.maxActiveChildren).toBe(12);
    expect(starter.billingState).toBe('active');
    expect(core.maxActiveChildren).toBeNull();
    expect(core.billingState).toBe('active');
  });

  it('keeps full write access during active 7-day past_due grace period, then transitions to read_only', () => {
    const inGrace = evaluateEntitlements({
      organizationId: 'org-grace',
      subscription: {
        planKey: 'core_monthly',
        status: 'past_due',
        gracePeriodEndsAt: '2026-12-14T12:00:00.000Z',
      },
      env: CLOUD_ENV,
      now,
    });

    expect(inGrace.billingState).toBe('grace_period');
    expect(inGrace.isInGracePeriod).toBe(true);
    expect(inGrace.graceDaysRemaining).toBe(4);
    expect(inGrace.writeAllowed).toBe(true);

    const expiredGrace = evaluateEntitlements({
      organizationId: 'org-grace',
      subscription: {
        planKey: 'core_monthly',
        status: 'past_due',
        gracePeriodEndsAt: '2026-12-09T12:00:00.000Z',
      },
      env: CLOUD_ENV,
      now,
    });

    expect(expiredGrace.billingState).toBe('read_only');
    expect(expiredGrace.isReadOnly).toBe(true);
    expect(expiredGrace.writeAllowed).toBe(false);
  });

  it('NEVER locks safety-exempt routes even when subscription is canceled (read_only)', () => {
    const canceled = evaluateEntitlements({
      organizationId: 'org-canceled',
      subscription: {
        planKey: 'core_monthly',
        status: 'canceled',
      },
      env: CLOUD_ENV,
      now,
    });

    expect(canceled.billingState).toBe('read_only');
    expect(canceled.writeAllowed).toBe(false);
    expect(isWriteAllowed(canceled, '/api/billing/invoices')).toBe(false);
    expect(isWriteAllowed(canceled, '/api/enrollment/children')).toBe(false);

    // Every SAFETY_EXEMPT_PREFIX must remain 100% unlocked!
    expect(SAFETY_EXEMPT_PREFIXES).toContain('/kiosk');
    expect(SAFETY_EXEMPT_PREFIXES).toContain('/api/kiosk/');
    expect(SAFETY_EXEMPT_PREFIXES).toContain('/emergency-binder');
    expect(SAFETY_EXEMPT_PREFIXES).toContain('/api/tenant/export-archive');
    expect(SAFETY_EXEMPT_PREFIXES).toContain('/attendance');
    expect(SAFETY_EXEMPT_PREFIXES).toContain('/api/attendance/');

    const safetyPaths = [
      '/kiosk',
      '/kiosk/pin',
      '/api/kiosk/checkin',
      '/emergency-binder',
      '/api/tenant/export-archive',
      '/attendance',
      '/api/attendance/care-log',
    ];
    for (const path of safetyPaths) {
      expect(isSafetyExemptPath(path)).toBe(true);
      expect(isWriteAllowed(canceled, path)).toBe(true);
    }
  });

  it('evaluates add-ons, storage quota expansion (10GB Vault), and <=15% SMS low-credit warning', () => {
    const ent = evaluateEntitlements({
      organizationId: 'org-addons',
      subscription: { planKey: 'core_monthly', status: 'active' },
      addons: [
        {
          addonKey: 'sms',
          status: 'active',
          creditsRemaining: 60,
          creditsMonthlyAllotment: 500,
        },
        {
          addonKey: 'vault',
          status: 'active',
          quotaBytes: 10 * 1024 * 1024 * 1024,
        },
        {
          addonKey: 'autopay',
          status: 'inactive',
        },
      ],
      storageUsedBytes: 250_000_000,
      env: CLOUD_ENV,
      now,
    });

    expect(hasAddon(ent, 'sms')).toBe(true);
    expect(hasAddon(ent, 'vault')).toBe(true);
    expect(hasAddon(ent, 'autopay')).toBe(false);
    expect(ent.smsCreditsRemaining).toBe(60);
    expect(ent.smsLowCreditWarning).toBe(true); // 60 <= 75 (15% of 500)
    expect(ent.storageQuotaBytes).toBe(11 * 1024 * 1024 * 1024); // 1 GiB base + 10 GiB vault
    expect(ent.storageUsedBytes).toBe(250_000_000);
  });
});

describe('Self-Hosted Edition Gating (AGPL-3.0)', () => {
  const now = new Date('2026-12-10T12:00:00.000Z');
  const expectedQuota = 100 * 1024 * 1024 * 1024;

  it('defaults strictly to self_hosted unless SUNLARK_EDITION === "cloud"', () => {
    expect(getSunlarkEdition()).toBe('self_hosted');
    expect(getSunlarkEdition(null)).toBe('self_hosted');
    expect(getSunlarkEdition({})).toBe('self_hosted');
    expect(getSunlarkEdition({ SUNLARK_EDITION: 'self_hosted' })).toBe('self_hosted');
    expect(getSunlarkEdition({ SUNLARK_EDITION: 'other' })).toBe('self_hosted');
    expect(getSunlarkEdition({ SUNLARK_EDITION: 'cloud' })).toBe('cloud');
  });

  it('unlocks writes, child capacity, and all add-ons when SUNLARK_EDITION is self_hosted or omitted', () => {
    for (const env of [undefined, {}, { SUNLARK_EDITION: 'self_hosted' }] as const) {
      const ent = evaluateEntitlements({
        organizationId: 'org-self-hosted',
        subscription: { planKey: 'starter_monthly', status: 'canceled' },
        addons: [
          { addonKey: 'sms', status: 'inactive' },
          { addonKey: 'vault', status: 'canceled' },
          { addonKey: 'autopay', status: 'inactive' },
        ],
        storageUsedBytes: 12_345,
        env,
        now,
      });

      expect(ent.planKey).toBe('self_hosted');
      expect(ent.planName).toBe('Self-Hosted Open Source (AGPL-3.0)');
      expect(ent.billingState).toBe('active');
      expect(ent.status).toBe('active');
      expect(ent.writeAllowed).toBe(true);
      expect(ent.isReadOnly).toBe(false);
      expect(ent.isTrialing).toBe(false);
      expect(ent.isInGracePeriod).toBe(false);
      expect(ent.safetyAlwaysUnlocked).toBe(true);
      expect(ent.maxActiveChildren).toBeNull();
      expect(ent.hasStripeCustomer).toBe(false);
      expect(ent.hasStripeSubscription).toBe(false);
      expect(ent.storageUsedBytes).toBe(12_345);
      expect(ent.storageQuotaBytes).toBe(expectedQuota);
      expect(hasAddon(ent, 'sms')).toBe(true);
      expect(hasAddon(ent, 'vault')).toBe(true);
      expect(hasAddon(ent, 'autopay')).toBe(true);
      expect(ent.addons.vault.quotaBytes).toBe(expectedQuota);
      expect(isWriteAllowed(ent, '/api/billing/invoices')).toBe(true);
    }
  });

  it('returns unlocked self-hosted entitlements from getOrgEntitlements without requiring subscription rows', async () => {
    const ent = await getOrgEntitlements(FAKE_DB, 'org-self-hosted-db', { SUNLARK_EDITION: 'self_hosted' }, now);
    expect(ent.planKey).toBe('self_hosted');
    expect(ent.writeAllowed).toBe(true);
    expect(ent.addons.sms.enabled).toBe(true);
    expect(ent.addons.vault.enabled).toBe(true);
    expect(ent.addons.autopay.enabled).toBe(true);
    expect(ent.storageQuotaBytes).toBe(expectedQuota);
  });
});

describe('ScopedDb — SaaS Billing Tables RBAC Matrix', () => {
  const saasTables: ManagedTableName[] = [
    'subscriptions',
    'addon_entitlements',
    'usage_ledger',
    'stripe_events',
  ];

  it('allows owner and admin to READ SaaS tables but blocks ALL user-role WRITES', () => {
    for (const role of ['owner', 'admin'] as const) {
      const scoped = new ScopedDb(FAKE_DB, { organizationId: 'org-1', role, userId: 'u-1' });
      for (const table of saasTables) {
        expect(canRoleAccessTable(role, table, 'read')).toBe(true);
        expect(canRoleAccessTable(role, table, 'write')).toBe(false);
        expect(() => scoped.read(table)).not.toThrow();
        expect(() => scoped.write(table)).toThrow(ScopedDbForbiddenError);
      }
    }
  });

  it('blocks staff, parent, and kiosk from both reading and writing all 4 SaaS tables', () => {
    for (const role of ['staff', 'parent', 'kiosk'] as const) {
      const scoped = new ScopedDb(FAKE_DB, {
        organizationId: 'org-1',
        role,
        userId: 'u-2',
        familyId: role === 'parent' ? 'fam-1' : null,
      });
      for (const table of saasTables) {
        expect(canRoleAccessTable(role, table, 'read')).toBe(false);
        expect(canRoleAccessTable(role, table, 'write')).toBe(false);
        expect(() => scoped.read(table)).toThrow(ScopedDbForbiddenError);
        expect(() => scoped.write(table)).toThrow(ScopedDbForbiddenError);
      }
    }
  });
});
