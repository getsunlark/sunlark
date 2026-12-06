import { eq, sql } from 'drizzle-orm';
import type { AppDb } from '@/db';
import {
  addonEntitlements,
  dailyCareLogs,
  documents,
  organization,
  subscriptions,
} from '@/db/schema';
import {
  SAAS_ADDONS,
  SAAS_PLANS,
  type AddonKey,
  type PlanKey,
  type StripePlanKey,
  type SubscriptionStatus,
} from './stripe';

export {
  SAAS_PLANS,
  SAAS_ADDONS,
  type StripePlanKey,
  type PlanKey,
  type AddonKey,
  type SubscriptionStatus,
};

export type SunlarkEdition = 'self_hosted' | 'cloud';
export type SunlarkEditionEnv = Env | { SUNLARK_EDITION?: string };

const SELF_HOSTED_STORAGE_QUOTA_BYTES = 100 * 1024 * 1024 * 1024; // 100 GiB

/**
 * Resolves the active Sunlark runtime edition.
 * Defaults strictly to 'self_hosted' unless SUNLARK_EDITION === 'cloud'.
 */
export function getSunlarkEdition(env?: SunlarkEditionEnv | null): SunlarkEdition {
  const raw = (env as { SUNLARK_EDITION?: string } | null | undefined)?.SUNLARK_EDITION;
  return raw === 'cloud' ? 'cloud' : 'self_hosted';
}

export const TRIAL_DAYS = 14;
export const GRACE_PERIOD_DAYS = 7;

/**
 * Routes that are PERMANENTLY exempt from billing read-only locks.
 * Child safety, state evacuation rosters, Kiosk check-in/out, and 12-month
 * compliance archive exports must NEVER be blocked by a lapsed credit card.
 */
export const SAFETY_EXEMPT_PREFIXES = [
  '/kiosk',
  '/api/kiosk/',
  '/emergency-binder',
  '/api/tenant/export-archive',
  '/attendance',
  '/api/attendance/',
] as const;

export function isSafetyExemptPath(pathname: string): boolean {
  return SAFETY_EXEMPT_PREFIXES.some((prefix) => {
    if (prefix.endsWith('/')) {
      return pathname.startsWith(prefix);
    }
    return pathname === prefix || pathname.startsWith(`${prefix}/`);
  });
}

export type BillingState = 'trialing' | 'active' | 'grace_period' | 'read_only';

export interface AddonEntitlementState {
  enabled: boolean;
  status: 'active' | 'inactive' | 'past_due' | 'canceled';
  creditsRemaining: number;
  creditsMonthlyAllotment: number;
  quotaBytes: number;
}

export interface OrgEntitlements {
  organizationId: string;
  planKey: 'self_hosted' | StripePlanKey;
  planName: string;
  status: SubscriptionStatus;
  billingState: BillingState;
  isTrialing: boolean;
  trialDaysTotal: number;
  trialDayNumber: number;
  trialDaysRemaining: number;
  trialEndsAt: string | null;
  isInGracePeriod: boolean;
  graceDaysRemaining: number;
  gracePeriodEndsAt: string | null;
  currentPeriodEnd: string | null;
  cancelAtPeriodEnd: boolean;
  hasStripeCustomer: boolean;
  hasStripeSubscription: boolean;
  maxActiveChildren: number | null;
  writeAllowed: boolean;
  isReadOnly: boolean;
  safetyAlwaysUnlocked: true;
  addons: Record<AddonKey, AddonEntitlementState>;
  storageUsedBytes: number;
  storageQuotaBytes: number;
  smsCreditsRemaining: number;
  smsCreditsMonthlyAllotment: number;
  smsLowCreditWarning: boolean;
}

export type SubscriptionRow = typeof subscriptions.$inferSelect;
export type AddonEntitlementRow = typeof addonEntitlements.$inferSelect;

const MS_PER_DAY = 24 * 60 * 60 * 1000;

function normalizePlanKey(raw: string | null | undefined): StripePlanKey {
  if (raw === 'starter_monthly' || raw === 'core_monthly' || raw === 'core_annual') {
    return raw;
  }
  return 'core_monthly';
}

function buildSelfHostedEntitlements(
  organizationId: string,
  storageUsedBytes = 0
): OrgEntitlements {
  return {
    organizationId,
    planKey: 'self_hosted',
    planName: 'Self-Hosted Open Source (AGPL-3.0)',
    status: 'active',
    billingState: 'active',
    isTrialing: false,
    trialDaysTotal: TRIAL_DAYS,
    trialDayNumber: 0,
    trialDaysRemaining: 0,
    trialEndsAt: null,
    isInGracePeriod: false,
    graceDaysRemaining: 0,
    gracePeriodEndsAt: null,
    currentPeriodEnd: null,
    cancelAtPeriodEnd: false,
    hasStripeCustomer: false,
    hasStripeSubscription: false,
    maxActiveChildren: null,
    writeAllowed: true,
    isReadOnly: false,
    safetyAlwaysUnlocked: true,
    addons: {
      sms: {
        enabled: true,
        status: 'active',
        creditsRemaining: 0,
        creditsMonthlyAllotment: 0,
        quotaBytes: 0,
      },
      vault: {
        enabled: true,
        status: 'active',
        creditsRemaining: 0,
        creditsMonthlyAllotment: 0,
        quotaBytes: SELF_HOSTED_STORAGE_QUOTA_BYTES,
      },
      autopay: {
        enabled: true,
        status: 'active',
        creditsRemaining: 0,
        creditsMonthlyAllotment: 0,
        quotaBytes: 0,
      },
    },
    storageUsedBytes: Math.max(0, storageUsedBytes),
    storageQuotaBytes: SELF_HOSTED_STORAGE_QUOTA_BYTES,
    smsCreditsRemaining: 0,
    smsCreditsMonthlyAllotment: 0,
    smsLowCreditWarning: false,
  };
}

function normalizeStatus(raw: string | null | undefined): SubscriptionStatus {
  if (
    raw === 'trialing' ||
    raw === 'active' ||
    raw === 'past_due' ||
    raw === 'canceled' ||
    raw === 'unpaid' ||
    raw === 'incomplete'
  ) {
    return raw;
  }
  return 'trialing';
}

/**
 * Pure, deterministic entitlement evaluator (zero DB side effects — unit-testable).
 */
export function evaluateEntitlements(params: {
  organizationId: string;
  subscription: Partial<SubscriptionRow> | null | undefined;
  addons?: Array<Partial<AddonEntitlementRow>>;
  storageUsedBytes?: number;
  orgCreatedAt?: Date | string | null;
  env?: SunlarkEditionEnv | null;
  now?: Date;
}): OrgEntitlements {
  if (getSunlarkEdition(params.env) !== 'cloud') {
    return buildSelfHostedEntitlements(params.organizationId, params.storageUsedBytes ?? 0);
  }

  const now = params.now ?? new Date();
  const nowMs = now.getTime();
  const sub = params.subscription ?? null;

  const planKey = normalizePlanKey(sub?.planKey);
  const planDef = SAAS_PLANS[planKey];
  const status = normalizeStatus(sub?.status);

  // Default 14-day trial window when no subscription row exists yet
  const fallbackStart = params.orgCreatedAt
    ? new Date(params.orgCreatedAt)
    : now;
  const trialStartMs = sub?.trialStartedAt
    ? Date.parse(sub.trialStartedAt)
    : fallbackStart.getTime();
  const trialEndMs = sub?.trialEndsAt
    ? Date.parse(sub.trialEndsAt)
    : trialStartMs + TRIAL_DAYS * MS_PER_DAY;

  const validTrialStartMs = Number.isFinite(trialStartMs) ? trialStartMs : nowMs;
  const validTrialEndMs = Number.isFinite(trialEndMs) ? trialEndMs : nowMs + TRIAL_DAYS * MS_PER_DAY;

  const trialDaysRemaining = Math.max(0, Math.ceil((validTrialEndMs - nowMs) / MS_PER_DAY));
  const elapsedTrialDays = Math.floor((nowMs - validTrialStartMs) / MS_PER_DAY) + 1;
  const trialDayNumber = Math.min(TRIAL_DAYS, Math.max(1, elapsedTrialDays));

  const graceEndMs = sub?.gracePeriodEndsAt ? Date.parse(sub.gracePeriodEndsAt) : NaN;
  const hasActiveGrace = Number.isFinite(graceEndMs) && graceEndMs > nowMs;
  const graceDaysRemaining = hasActiveGrace
    ? Math.max(0, Math.ceil((graceEndMs - nowMs) / MS_PER_DAY))
    : 0;

  let billingState: BillingState;
  let writeAllowed: boolean;

  if (status === 'active') {
    billingState = 'active';
    writeAllowed = true;
  } else if (status === 'trialing') {
    if (nowMs <= validTrialEndMs) {
      billingState = 'trialing';
      writeAllowed = true;
    } else if (hasActiveGrace) {
      billingState = 'grace_period';
      writeAllowed = true;
    } else {
      billingState = 'read_only';
      writeAllowed = false;
    }
  } else if (status === 'past_due') {
    if (hasActiveGrace) {
      billingState = 'grace_period';
      writeAllowed = true;
    } else {
      billingState = 'read_only';
      writeAllowed = false;
    }
  } else {
    // canceled, unpaid, incomplete -> read-only (safety routes remain permanently unlocked!)
    billingState = 'read_only';
    writeAllowed = false;
  }

  const addonMap: Record<AddonKey, AddonEntitlementState> = {
    sms: {
      enabled: false,
      status: 'inactive',
      creditsRemaining: 0,
      creditsMonthlyAllotment: 0,
      quotaBytes: 0,
    },
    vault: {
      enabled: false,
      status: 'inactive',
      creditsRemaining: 0,
      creditsMonthlyAllotment: 0,
      quotaBytes: 0,
    },
    autopay: {
      enabled: false,
      status: 'inactive',
      creditsRemaining: 0,
      creditsMonthlyAllotment: 0,
      quotaBytes: 0,
    },
  };

  for (const row of params.addons ?? []) {
    const key = row.addonKey;
    if (key !== 'sms' && key !== 'vault' && key !== 'autopay') continue;
    const addonStatus =
      row.status === 'active' ||
      row.status === 'past_due' ||
      row.status === 'canceled' ||
      row.status === 'inactive'
        ? row.status
        : 'inactive';
    const isEnabled =
      (addonStatus === 'active' || (addonStatus === 'past_due' && billingState === 'grace_period')) &&
      billingState !== 'read_only';
    addonMap[key] = {
      enabled: isEnabled,
      status: addonStatus,
      creditsRemaining: row.creditsRemaining ?? 0,
      creditsMonthlyAllotment: row.creditsMonthlyAllotment ?? SAAS_ADDONS[key].monthlySmsCredits,
      quotaBytes: row.quotaBytes ?? SAAS_ADDONS[key].extraStorageQuotaBytes,
    };
  }

  const storageQuotaBytes =
    planDef.baseStorageQuotaBytes +
    (addonMap.vault.enabled
      ? addonMap.vault.quotaBytes || SAAS_ADDONS.vault.extraStorageQuotaBytes
      : 0);

  const smsCreditsRemaining = addonMap.sms.enabled ? addonMap.sms.creditsRemaining : 0;
  const smsCreditsMonthlyAllotment = addonMap.sms.enabled
    ? addonMap.sms.creditsMonthlyAllotment || SAAS_ADDONS.sms.monthlySmsCredits
    : 0;
  const smsLowCreditWarning =
    addonMap.sms.enabled &&
    smsCreditsMonthlyAllotment > 0 &&
    smsCreditsRemaining <= Math.ceil(smsCreditsMonthlyAllotment * 0.15);

  return {
    organizationId: params.organizationId,
    planKey,
    planName: planDef.name,
    status,
    billingState,
    isTrialing: billingState === 'trialing',
    trialDaysTotal: TRIAL_DAYS,
    trialDayNumber,
    trialDaysRemaining: status === 'trialing' ? trialDaysRemaining : 0,
    trialEndsAt: new Date(validTrialEndMs).toISOString(),
    isInGracePeriod: billingState === 'grace_period',
    graceDaysRemaining,
    gracePeriodEndsAt: sub?.gracePeriodEndsAt ?? null,
    currentPeriodEnd: sub?.currentPeriodEnd ?? null,
    cancelAtPeriodEnd: Boolean(sub?.cancelAtPeriodEnd),
    hasStripeCustomer: Boolean(sub?.stripeCustomerId),
    hasStripeSubscription: Boolean(sub?.stripeSubscriptionId),
    maxActiveChildren: planDef.maxActiveChildren,
    writeAllowed,
    isReadOnly: !writeAllowed,
    safetyAlwaysUnlocked: true,
    addons: addonMap,
    storageUsedBytes: Math.max(0, params.storageUsedBytes ?? 0),
    storageQuotaBytes,
    smsCreditsRemaining,
    smsCreditsMonthlyAllotment,
    smsLowCreditWarning,
  };
}

/**
 * Loads subscription, add-ons, and storage usage from D1 and evaluates live org entitlements.
 * Self-hosted instances (SUNLARK_EDITION !== 'cloud') always return unlocked entitlements.
 */
export async function getOrgEntitlements(
  db: AppDb,
  organizationId: string,
  env: SunlarkEditionEnv,
  now: Date = new Date()
): Promise<OrgEntitlements> {
  if (getSunlarkEdition(env) !== 'cloud') {
    let storageUsedBytes = 0;
    try {
      const [[docBytesRow], [photoBytesRow]] = await Promise.all([
        db
          .select({ total: sql<number>`coalesce(sum(${documents.sizeBytes}), 0)` })
          .from(documents)
          .where(eq(documents.organizationId, organizationId)),
        db
          .select({ total: sql<number>`coalesce(sum(${dailyCareLogs.photoSizeBytes}), 0)` })
          .from(dailyCareLogs)
          .where(eq(dailyCareLogs.organizationId, organizationId)),
      ]);
      storageUsedBytes = Number(docBytesRow?.total ?? 0) + Number(photoBytesRow?.total ?? 0);
    } catch {
      storageUsedBytes = 0;
    }
    return buildSelfHostedEntitlements(organizationId, storageUsedBytes);
  }

  const [[sub], addonRows, [docBytesRow], [photoBytesRow]] = await Promise.all([
    db.select().from(subscriptions).where(eq(subscriptions.organizationId, organizationId)).limit(1),
    db.select().from(addonEntitlements).where(eq(addonEntitlements.organizationId, organizationId)),
    db
      .select({ total: sql<number>`coalesce(sum(${documents.sizeBytes}), 0)` })
      .from(documents)
      .where(eq(documents.organizationId, organizationId)),
    db
      .select({ total: sql<number>`coalesce(sum(${dailyCareLogs.photoSizeBytes}), 0)` })
      .from(dailyCareLogs)
      .where(eq(dailyCareLogs.organizationId, organizationId)),
  ]);

  let orgCreatedAt: Date | null = null;
  if (!sub) {
    const [orgRow] = await db
      .select({ createdAt: organization.createdAt })
      .from(organization)
      .where(eq(organization.id, organizationId))
      .limit(1);
    orgCreatedAt = orgRow?.createdAt ?? null;
  }

  const storageUsedBytes = Number(docBytesRow?.total ?? 0) + Number(photoBytesRow?.total ?? 0);

  return evaluateEntitlements({
    organizationId,
    subscription: sub ?? null,
    addons: addonRows,
    storageUsedBytes,
    orgCreatedAt,
    env,
    now,
  });
}

export function hasAddon(entitlements: OrgEntitlements, addonKey: AddonKey): boolean {
  return Boolean(entitlements.addons[addonKey]?.enabled);
}

/**
 * Evaluates whether a mutating operation is allowed for the org.
 * Safety-exempt routes (Kiosk, Attendance, Emergency Binder, 12-Month Archive Export)
 * ALWAYS return true regardless of subscription or payment status.
 */
export function isWriteAllowed(entitlements: OrgEntitlements, pathname?: string): boolean {
  if (pathname && isSafetyExemptPath(pathname)) {
    return true;
  }
  return entitlements.writeAllowed;
}

// ============================================================================
// Atomic Two-Phase SMS Credit Reservation & Refund (D1 SQL)
// ============================================================================

export interface SmsReserveResult {
  reserved: boolean;
  creditsRemaining: number;
  fallbackToEmail: boolean;
}

export interface SmsRefundResult {
  refunded: boolean;
  creditsRemaining: number;
}

/**
 * Atomically reserves 1 SMS credit using SQLite `UPDATE ... WHERE credits_remaining > 0 RETURNING`.
 * Prevents concurrent overdrafts under parallel requests; when 0 credits remain or SMS add-on
 * is inactive, returns `fallbackToEmail: true` so callers cleanly route to Email Magic Link.
 */
export async function reserveSmsCredit(
  d1: D1Database,
  organizationId: string,
  ref?: { referenceType?: string; referenceId?: string; metadata?: Record<string, unknown> }
): Promise<SmsReserveResult> {
  const nowIso = new Date().toISOString();

  const updated = await d1
    .prepare(
      `UPDATE addon_entitlements
       SET credits_remaining = credits_remaining - 1, updated_at = ?
       WHERE organization_id = ?
         AND addon_key = 'sms'
         AND status IN ('active', 'past_due')
         AND credits_remaining > 0
       RETURNING credits_remaining`
    )
    .bind(nowIso, organizationId)
    .first<{ credits_remaining: number }>();

  if (!updated) {
    return { reserved: false, creditsRemaining: 0, fallbackToEmail: true };
  }

  const remaining = Number(updated.credits_remaining ?? 0);

  await d1
    .prepare(
      `INSERT INTO usage_ledger (id, organization_id, metric_key, delta, balance_after, reference_type, reference_id, metadata_json, created_at)
       VALUES (?, ?, 'sms_credit', -1, ?, ?, ?, ?, ?)`
    )
    .bind(
      crypto.randomUUID(),
      organizationId,
      remaining,
      ref?.referenceType ?? 'sms_send',
      ref?.referenceId ?? null,
      ref?.metadata ? JSON.stringify(ref.metadata) : null,
      nowIso
    )
    .run();

  return { reserved: true, creditsRemaining: remaining, fallbackToEmail: false };
}

/**
 * Refunds 1 SMS credit atomically when an upstream SMS provider (e.g., Twilio 500) fails
 * after reservation, and records a +1 audit entry in `usage_ledger`.
 */
export async function refundSmsCredit(
  d1: D1Database,
  organizationId: string,
  ref?: { referenceType?: string; referenceId?: string; reason?: string }
): Promise<SmsRefundResult> {
  const nowIso = new Date().toISOString();

  const updated = await d1
    .prepare(
      `UPDATE addon_entitlements
       SET credits_remaining = credits_remaining + 1, updated_at = ?
       WHERE organization_id = ?
         AND addon_key = 'sms'
       RETURNING credits_remaining`
    )
    .bind(nowIso, organizationId)
    .first<{ credits_remaining: number }>();

  if (!updated) {
    return { refunded: false, creditsRemaining: 0 };
  }

  const remaining = Number(updated.credits_remaining ?? 0);

  await d1
    .prepare(
      `INSERT INTO usage_ledger (id, organization_id, metric_key, delta, balance_after, reference_type, reference_id, metadata_json, created_at)
       VALUES (?, ?, 'sms_credit', 1, ?, ?, ?, ?, ?)`
    )
    .bind(
      crypto.randomUUID(),
      organizationId,
      remaining,
      ref?.referenceType ?? 'twilio_refund',
      ref?.referenceId ?? null,
      ref?.reason ? JSON.stringify({ reason: ref.reason }) : null,
      nowIso
    )
    .run();

  return { refunded: true, creditsRemaining: remaining };
}
