/**
 * Workers-native Stripe Connect Express (Direct Charges) client & fee calculator.
 * Zero Node `stripe` SDK dependency — uses fetchWithTimeout + formEncode.
 */
import { fetchWithTimeout } from '@/lib/http';
import { StripeApiError, formEncode, type EnvRecord } from '@/lib/stripe';

const STRIPE_API_BASE = 'https://api.stripe.com/v1';
const STRIPE_API_V2_BASE = 'https://api.stripe.com/v2';
const STRIPE_V2_API_VERSION = '2026-11-18.endive';

export interface ConnectFeeConfig {
  /** Basis points of payment amount (100 = 1.0%). Range 0..5000. */
  bps: number;
  /** Fixed fee in cents added to percentage fee. Range 0..100000. */
  fixedCents: number;
  /** Minimum fee in cents when computed fee > 0. Range 0..100000. */
  minCents: number;
  /** Optional maximum fee cap in cents. Range 0..1000000. */
  maxCents: number | null;
}

export interface StripeConnectAccount {
  id: string;
  charges_enabled: boolean;
  payouts_enabled: boolean;
  details_submitted: boolean;
  email?: string | null;
}

const DEFAULT_FEE_BPS = 0; // 0% default during design-partner launch
const DEFAULT_FEE_FIXED_CENTS = 0;
const DEFAULT_FEE_MIN_CENTS = 0;

function toEnvMap(env: unknown): EnvRecord {
  if (!env || typeof env !== 'object') return {};
  return env as EnvRecord;
}

function parseClampedInt(
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number
): number {
  if (raw === undefined || raw === null) return fallback;
  const trimmed = raw.trim();
  if (!trimmed || !/^-?\d+$/.test(trimmed)) return fallback;
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed)) return fallback;
  if (parsed < min) return min;
  if (parsed > max) return max;
  return parsed;
}

function parseOptionalClampedInt(
  raw: string | undefined,
  min: number,
  max: number
): number | null {
  if (raw === undefined || raw === null) return null;
  const trimmed = raw.trim();
  if (!trimmed || !/^-?\d+$/.test(trimmed)) return null;
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed)) return null;
  if (parsed < min) return min;
  if (parsed > max) return max;
  return parsed;
}

export function resolveConnectFeeConfig(env: unknown): ConnectFeeConfig {
  const envMap = toEnvMap(env);
  return {
    bps: parseClampedInt(envMap.STRIPE_CONNECT_FEE_BPS, DEFAULT_FEE_BPS, 0, 5000),
    fixedCents: parseClampedInt(
      envMap.STRIPE_CONNECT_FEE_FIXED_CENTS,
      DEFAULT_FEE_FIXED_CENTS,
      0,
      100_000
    ),
    minCents: parseClampedInt(
      envMap.STRIPE_CONNECT_FEE_MIN_CENTS,
      DEFAULT_FEE_MIN_CENTS,
      0,
      100_000
    ),
    maxCents: parseOptionalClampedInt(envMap.STRIPE_CONNECT_FEE_MAX_CENTS, 0, 1_000_000),
  };
}

export interface ConnectFeeOverrides {
  bpsOverride?: number | null;
  fixedCentsOverride?: number | null;
}

function clampInt(val: number, min: number, max: number): number {
  const rounded = Math.trunc(val);
  if (rounded < min) return min;
  if (rounded > max) return max;
  return rounded;
}

/**
 * Applies optional per-tenant fee overrides (e.g., 0% for grandfathered design partners).
 * When effective bps === 0 and fixedCents === 0, clears minCents so global minimums
 * never accidentally charge a 0% design partner.
 */
export function applyConnectFeeOverrides(
  base: ConnectFeeConfig,
  overrides?: ConnectFeeOverrides
): ConnectFeeConfig {
  if (!overrides) return base;
  const hasBps = typeof overrides.bpsOverride === 'number' && Number.isFinite(overrides.bpsOverride);
  const hasFixed =
    typeof overrides.fixedCentsOverride === 'number' && Number.isFinite(overrides.fixedCentsOverride);
  if (!hasBps && !hasFixed) return base;

  const bps = hasBps ? clampInt(overrides.bpsOverride!, 0, 5000) : base.bps;
  const fixedCents = hasFixed ? clampInt(overrides.fixedCentsOverride!, 0, 100_000) : base.fixedCents;
  const isExplicitZero = bps === 0 && fixedCents === 0;

  return {
    bps,
    fixedCents,
    minCents: isExplicitZero ? 0 : base.minCents,
    maxCents: isExplicitZero ? null : base.maxCents,
  };
}

/**
 * Computes Stripe Direct Charge `application_fee_amount` in cents.
 * Always enforces Stripe's strict invariant: `0 <= fee < amountCents`.
 */
export function computeApplicationFeeCents(
  amountCents: number,
  config: ConnectFeeConfig
): number {
  if (!Number.isInteger(amountCents) || amountCents <= 0) {
    return 0;
  }

  let fee = Math.round((amountCents * config.bps) / 10_000) + config.fixedCents;
  if (fee <= 0) {
    return 0;
  }

  if (config.minCents > 0) {
    fee = Math.max(fee, config.minCents);
  }
  if (config.maxCents !== null) {
    fee = Math.min(fee, config.maxCents);
  }

  return Math.min(fee, Math.max(0, amountCents - 1));
}

function formatCents(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}

export function formatConnectFeeSummary(config: ConnectFeeConfig): string {
  if (config.bps === 0 && config.fixedCents === 0) {
    return '0% (no platform fee)';
  }

  const parts: string[] = [];
  if (config.bps > 0) {
    const pct = config.bps / 100;
    parts.push(`${Number.isInteger(pct) ? pct.toFixed(1) : String(pct)}%`);
  }
  if (config.fixedCents > 0) {
    parts.push(formatCents(config.fixedCents));
  }

  let summary = parts.join(' + ');
  const constraints: string[] = [];
  if (config.minCents > 0) {
    constraints.push(`min ${formatCents(config.minCents)}`);
  }
  if (config.maxCents !== null) {
    constraints.push(`max ${formatCents(config.maxCents)}`);
  }
  if (constraints.length > 0) {
    summary += ` (${constraints.join(', ')})`;
  }
  return summary;
}

export function isPlatformStripeConfigured(env: unknown): boolean {
  const key = toEnvMap(env).STRIPE_SECRET_KEY;
  return typeof key === 'string' && key.trim().length > 0;
}

async function connectRequest<T>(
  env: unknown,
  method: 'GET' | 'POST',
  path: string,
  body?: Record<string, unknown>,
  fetchImpl: typeof fetch = fetch,
  idempotencyKey?: string
): Promise<T> {
  const secretKey = toEnvMap(env).STRIPE_SECRET_KEY?.trim();
  if (!secretKey) {
    throw new StripeApiError(
      'STRIPE_SECRET_KEY is not configured.',
      503,
      'STRIPE_NOT_CONFIGURED'
    );
  }

  const headers: Record<string, string> = {
    Authorization: `Bearer ${secretKey}`,
  };

  let url = `${STRIPE_API_BASE}${path}`;
  let encodedBody: string | undefined;

  if (method === 'POST') {
    if (idempotencyKey?.trim()) {
      headers['Idempotency-Key'] = idempotencyKey.trim();
    }
    if (body) {
      headers['Content-Type'] = 'application/x-www-form-urlencoded';
      encodedBody = formEncode(body).toString();
    }
  } else if (method === 'GET' && body) {
    const qs = formEncode(body).toString();
    if (qs) url += (url.includes('?') ? '&' : '?') + qs;
  }

  const res = await fetchWithTimeout(
    url,
    {
      method,
      headers,
      body: encodedBody,
    },
    20_000,
    fetchImpl
  );

  const data = (await res.json().catch(() => ({}))) as {
    error?: { message?: string; code?: string };
  };

  if (!res.ok) {
    throw new StripeApiError(
      data.error?.message || `Stripe Connect API error (${res.status})`,
      res.status,
      data.error?.code
    );
  }

  return data as T;
}

async function connectV2Request<T>(
  env: unknown,
  method: 'GET' | 'POST',
  path: string,
  body?: Record<string, unknown>,
  fetchImpl: typeof fetch = fetch,
  idempotencyKey?: string
): Promise<T> {
  const secretKey = toEnvMap(env).STRIPE_SECRET_KEY?.trim();
  if (!secretKey) {
    throw new StripeApiError(
      'STRIPE_SECRET_KEY is not configured.',
      503,
      'STRIPE_NOT_CONFIGURED'
    );
  }

  const headers: Record<string, string> = {
    Authorization: `Bearer ${secretKey}`,
    'Stripe-Version': STRIPE_V2_API_VERSION,
  };

  let encodedBody: string | undefined;
  if (method === 'POST') {
    headers['Content-Type'] = 'application/json';
    if (idempotencyKey?.trim()) {
      headers['Idempotency-Key'] = idempotencyKey.trim();
    }
    encodedBody = JSON.stringify(body ?? {});
  }

  const res = await fetchWithTimeout(
    `${STRIPE_API_V2_BASE}${path}`,
    {
      method,
      headers,
      body: encodedBody,
    },
    20_000,
    fetchImpl
  );

  const data = (await res.json().catch(() => ({}))) as {
    error?: { message?: string; code?: string };
  };

  if (!res.ok) {
    throw new StripeApiError(
      data.error?.message || `Stripe Connect v2 API error (${res.status})`,
      res.status,
      data.error?.code
    );
  }

  return data as T;
}

interface StripeV2AccountResponse {
  id: string;
  contact_email?: string | null;
  configuration?: {
    merchant?: {
      capabilities?: {
        card_payments?: { status?: string | null } | null;
        stripe_balance?: {
          payouts?: { status?: string | null } | null;
        } | null;
      } | null;
    } | null;
  } | null;
}

export async function createConnectExpressAccount(
  env: unknown,
  params: {
    organizationId: string;
    centerName: string;
    email?: string | null;
    country?: string;
    idempotencyKey?: string;
  },
  fetchImpl?: typeof fetch
): Promise<StripeConnectAccount> {
  const payload: Record<string, unknown> = {
    dashboard: 'express',
    defaults: {
      responsibilities: {
        fees_collector: 'stripe',
        losses_collector: 'stripe',
      },
    },
    configuration: {
      merchant: {
        capabilities: {
          card_payments: { requested: true },
        },
      },
    },
    identity: {
      country: params.country || 'US',
    },
    metadata: {
      organization_id: params.organizationId,
      platform: 'sunlark',
    },
    include: ['configuration.merchant', 'identity', 'defaults'],
  };

  const centerName = params.centerName.trim();
  if (centerName) {
    payload.display_name = centerName;
  }
  const email = params.email?.trim();
  if (email) {
    payload.contact_email = email;
  }

  const idempotencyKey = params.idempotencyKey?.trim() || `connect-acct-${params.organizationId}`;
  const created = await connectV2Request<StripeV2AccountResponse>(
    env,
    'POST',
    '/core/accounts',
    payload,
    fetchImpl,
    idempotencyKey
  );

  const cardStatus = created.configuration?.merchant?.capabilities?.card_payments?.status;
  const payoutsStatus =
    created.configuration?.merchant?.capabilities?.stripe_balance?.payouts?.status;

  return {
    id: created.id,
    charges_enabled: cardStatus === 'active',
    payouts_enabled: payoutsStatus === 'active',
    details_submitted: false,
    email: created.contact_email ?? email ?? null,
  };
}

export async function retrieveConnectAccount(
  env: unknown,
  accountId: string,
  fetchImpl?: typeof fetch
): Promise<StripeConnectAccount> {
  return connectRequest<StripeConnectAccount>(
    env,
    'GET',
    `/accounts/${encodeURIComponent(accountId)}`,
    undefined,
    fetchImpl
  );
}

export async function createConnectAccountLink(
  env: unknown,
  params: {
    accountId: string;
    returnUrl: string;
    refreshUrl: string;
  },
  fetchImpl?: typeof fetch
): Promise<{ url: string; expires_at: string | number }> {
  return connectV2Request<{ url: string; expires_at: string | number }>(
    env,
    'POST',
    '/core/account_links',
    {
      account: params.accountId,
      use_case: {
        type: 'account_onboarding',
        account_onboarding: {
          return_url: params.returnUrl,
          refresh_url: params.refreshUrl,
        },
      },
    },
    fetchImpl
  );
}

export async function createConnectLoginLink(
  env: unknown,
  accountId: string,
  fetchImpl?: typeof fetch,
  refreshUrl?: string
): Promise<{ url: string }> {
  const accountDashboard: Record<string, string> = {};
  if (refreshUrl?.trim()) {
    accountDashboard.refresh_url = refreshUrl.trim();
  }
  return connectV2Request<{ url: string }>(
    env,
    'POST',
    '/core/account_links',
    {
      account: accountId,
      use_case: {
        type: 'account_dashboard',
        ...(Object.keys(accountDashboard).length > 0
          ? { account_dashboard: accountDashboard }
          : {}),
      },
    },
    fetchImpl
  );
}
