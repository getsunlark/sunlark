/**
 * Workers-native Stripe REST client & Web Crypto HMAC-SHA256 webhook verifier.
 * Zero Node `stripe` SDK dependency — uses native `fetch` + `crypto.subtle`.
 */
import { fetchWithTimeout } from '@/lib/http';

export type StripePlanKey = 'starter_monthly' | 'core_monthly' | 'core_annual';
export type PlanKey = StripePlanKey;
export type AddonKey = 'sms' | 'vault' | 'autopay';
export type SubscriptionStatus =
  | 'trialing'
  | 'active'
  | 'past_due'
  | 'canceled'
  | 'unpaid'
  | 'incomplete';

export interface PlanDefinition {
  key: StripePlanKey;
  name: string;
  tagline: string;
  priceCents: number;
  interval: 'month' | 'year';
  maxActiveChildren: number | null; // null = unlimited
  trialDays: number;
  baseStorageQuotaBytes: number;
  envVar: string;
  fallbackPriceId: string;
}

export interface AddonDefinition {
  key: AddonKey;
  name: string;
  tagline: string;
  priceCents: number;
  interval: 'month';
  monthlySmsCredits: number;
  extraStorageQuotaBytes: number;
  envVar: string;
  fallbackPriceId: string;
}

const ONE_GIB = 1024 * 1024 * 1024;
const TEN_GIB = 10 * ONE_GIB;

export const SAAS_PLANS: Record<StripePlanKey, PlanDefinition> = {
  starter_monthly: {
    key: 'starter_monthly',
    name: 'Home Daycare Starter',
    tagline: 'For licensed home daycares up to 12 children',
    priceCents: 2900,
    interval: 'month',
    maxActiveChildren: 12,
    trialDays: 14,
    baseStorageQuotaBytes: ONE_GIB,
    envVar: 'STRIPE_PRICE_STARTER_MONTHLY',
    fallbackPriceId: 'price_dev_starter_monthly',
  },
  core_monthly: {
    key: 'core_monthly',
    name: 'Licensed Center Core',
    tagline: 'Full Ohio DCY & PFCC operations for licensed centers',
    priceCents: 7900,
    interval: 'month',
    maxActiveChildren: null,
    trialDays: 14,
    baseStorageQuotaBytes: ONE_GIB,
    envVar: 'STRIPE_PRICE_CORE_MONTHLY',
    fallbackPriceId: 'price_dev_core_monthly',
  },
  core_annual: {
    key: 'core_annual',
    name: 'Licensed Center Core (Annual)',
    tagline: '2 months free — full Ohio DCY & PFCC operations',
    priceCents: 79000,
    interval: 'year',
    maxActiveChildren: null,
    trialDays: 14,
    baseStorageQuotaBytes: ONE_GIB,
    envVar: 'STRIPE_PRICE_CORE_ANNUAL',
    fallbackPriceId: 'price_dev_core_annual',
  },
};

export const SAAS_ADDONS: Record<AddonKey, AddonDefinition> = {
  sms: {
    key: 'sms',
    name: 'Dedicated Center SMS',
    tagline: 'Dedicated number + 500 monthly SMS credits for parent alerts & OTP',
    priceCents: 2900,
    interval: 'month',
    monthlySmsCredits: 500,
    extraStorageQuotaBytes: 0,
    envVar: 'STRIPE_PRICE_ADDON_SMS',
    fallbackPriceId: 'price_dev_addon_sms',
  },
  vault: {
    key: 'vault',
    name: 'Encrypted Document Vault (10 GB)',
    tagline: 'AES-256-GCM encrypted R2 storage for immunization, custody & staff scans',
    priceCents: 900,
    interval: 'month',
    monthlySmsCredits: 0,
    extraStorageQuotaBytes: TEN_GIB,
    envVar: 'STRIPE_PRICE_ADDON_VAULT',
    fallbackPriceId: 'price_dev_addon_vault',
  },
  autopay: {
    key: 'autopay',
    name: 'Online Tuition Autopay',
    tagline: 'Stripe Connect Standard — parent-paid card/ACH fees, direct center payouts',
    priceCents: 0,
    interval: 'month',
    monthlySmsCredits: 0,
    extraStorageQuotaBytes: 0,
    envVar: 'STRIPE_PRICE_ADDON_AUTOPAY',
    fallbackPriceId: 'price_dev_addon_autopay',
  },
};

export type EnvRecord = Record<string, string | undefined>;

export function getStripePriceIds(env: EnvRecord = {}): {
  plans: Record<StripePlanKey, string>;
  addons: Record<AddonKey, string>;
} {
  return {
    plans: {
      starter_monthly: env.STRIPE_PRICE_STARTER_MONTHLY || SAAS_PLANS.starter_monthly.fallbackPriceId,
      core_monthly: env.STRIPE_PRICE_CORE_MONTHLY || SAAS_PLANS.core_monthly.fallbackPriceId,
      core_annual: env.STRIPE_PRICE_CORE_ANNUAL || SAAS_PLANS.core_annual.fallbackPriceId,
    },
    addons: {
      sms: env.STRIPE_PRICE_ADDON_SMS || SAAS_ADDONS.sms.fallbackPriceId,
      vault: env.STRIPE_PRICE_ADDON_VAULT || SAAS_ADDONS.vault.fallbackPriceId,
      autopay: env.STRIPE_PRICE_ADDON_AUTOPAY || SAAS_ADDONS.autopay.fallbackPriceId,
    },
  };
}

export function resolvePriceId(
  priceId: string | null | undefined,
  env: EnvRecord = {}
): { kind: 'plan'; key: StripePlanKey } | { kind: 'addon'; key: AddonKey } | null {
  if (!priceId) return null;
  const ids = getStripePriceIds(env);
  for (const key of Object.keys(ids.plans) as StripePlanKey[]) {
    if (ids.plans[key] === priceId) return { kind: 'plan', key };
  }
  for (const key of Object.keys(ids.addons) as AddonKey[]) {
    if (ids.addons[key] === priceId) return { kind: 'addon', key };
  }
  return null;
}

export function isStripeConfigured(env: EnvRecord = {}): boolean {
  return Boolean(env.STRIPE_SECRET_KEY && env.STRIPE_SECRET_KEY.trim().length > 0);
}

export function isStripeAutomaticTaxEnabled(env: EnvRecord = {}): boolean {
  return env.STRIPE_AUTOMATIC_TAX?.trim().toLowerCase() === 'true';
}

// ============================================================================
// Web Crypto HMAC-SHA256 Webhook Verification (Multi-v1 + 300s Replay Window)
// ============================================================================

const DEFAULT_WEBHOOK_TOLERANCE_SECONDS = 300;
const encoder = new TextEncoder();

function hexToBytes(hex: string): Uint8Array<ArrayBuffer> | null {
  if (hex.length === 0 || hex.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(hex)) {
    return null;
  }
  const bytes = new Uint8Array(new ArrayBuffer(hex.length / 2));
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

function bytesToHex(bytes: ArrayBuffer | Uint8Array): string {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  return Array.from(arr, (b) => b.toString(16).padStart(2, '0')).join('');
}

export interface ParsedStripeSignature {
  timestamp: number;
  v1Signatures: string[];
}

export function parseStripeSignatureHeader(header: string | null | undefined): ParsedStripeSignature | null {
  if (!header) return null;
  let timestamp: number | null = null;
  const v1Signatures: string[] = [];

  for (const rawPart of header.split(',')) {
    const part = rawPart.trim();
    if (!part) continue;
    const eqIdx = part.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = part.slice(0, eqIdx).trim();
    const val = part.slice(eqIdx + 1).trim();
    if (!val) continue;

    if (key === 't') {
      const parsed = Number(val);
      if (Number.isInteger(parsed) && parsed > 0) {
        timestamp = parsed;
      }
    } else if (key === 'v1') {
      v1Signatures.push(val);
    }
  }

  if (timestamp === null || v1Signatures.length === 0) {
    return null;
  }

  return { timestamp, v1Signatures };
}

/**
 * Computes a Stripe `v1` HMAC-SHA256 hex digest using Web Crypto.
 * Useful for tests and local webhook simulation.
 */
export async function computeStripeSignature(
  rawBody: string,
  webhookSecret: string,
  timestamp: number
): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(webhookSecret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const signedPayload = `${timestamp}.${rawBody}`;
  const sig = await crypto.subtle.sign('HMAC', key, encoder.encode(signedPayload));
  return bytesToHex(sig);
}

export interface VerifyStripeSignatureResult {
  valid: boolean;
  reason?:
    | 'missing_secret'
    | 'missing_header'
    | 'malformed_header'
    | 'timestamp_out_of_tolerance'
    | 'signature_mismatch';
  timestamp?: number;
}

/**
 * Verifies a Stripe `Stripe-Signature` header against the exact raw request body
 * using Web Crypto `crypto.subtle.verify` (constant-time), supporting multiple `v1`
 * signatures (secret rotation) and a 300-second replay window.
 */
export async function verifyStripeWebhookSignature(params: {
  rawBody: string;
  signatureHeader: string | null | undefined;
  webhookSecret: string | null | undefined;
  toleranceSeconds?: number;
  nowSeconds?: number;
}): Promise<VerifyStripeSignatureResult> {
  const {
    rawBody,
    signatureHeader,
    webhookSecret,
    toleranceSeconds = DEFAULT_WEBHOOK_TOLERANCE_SECONDS,
    nowSeconds = Math.floor(Date.now() / 1000),
  } = params;

  if (!webhookSecret) {
    return { valid: false, reason: 'missing_secret' };
  }
  if (!signatureHeader) {
    return { valid: false, reason: 'missing_header' };
  }

  const parsed = parseStripeSignatureHeader(signatureHeader);
  if (!parsed) {
    return { valid: false, reason: 'malformed_header' };
  }

  if (Math.abs(nowSeconds - parsed.timestamp) > toleranceSeconds) {
    return { valid: false, reason: 'timestamp_out_of_tolerance', timestamp: parsed.timestamp };
  }

  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(webhookSecret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['verify']
  );

  const signedPayloadBytes = encoder.encode(`${parsed.timestamp}.${rawBody}`);

  for (const hexSig of parsed.v1Signatures) {
    const sigBytes = hexToBytes(hexSig);
    if (!sigBytes) continue;
    const ok = await crypto.subtle.verify('HMAC', key, sigBytes, signedPayloadBytes);
    if (ok) {
      return { valid: true, timestamp: parsed.timestamp };
    }
  }

  return { valid: false, reason: 'signature_mismatch', timestamp: parsed.timestamp };
}

// ============================================================================
// Stripe REST API Client (Native fetch + form encoding, zero Node SDK)
// ============================================================================

const STRIPE_API_BASE = 'https://api.stripe.com/v1';

export class StripeApiError extends Error {
  readonly status: number;
  readonly code?: string;

  constructor(message: string, status: number, code?: string) {
    super(message);
    this.name = 'StripeApiError';
    this.status = status;
    this.code = code;
  }
}

export function formEncode(
  input: Record<string, unknown>,
  prefix = ''
): URLSearchParams {
  const out = new URLSearchParams();

  const append = (key: string, value: unknown) => {
    if (value === undefined || value === null) return;
    if (Array.isArray(value)) {
      value.forEach((item, idx) => {
        append(`${key}[${idx}]`, item);
      });
    } else if (typeof value === 'object') {
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        append(`${key}[${k}]`, v);
      }
    } else if (typeof value === 'boolean') {
      out.append(key, value ? 'true' : 'false');
    } else {
      out.append(key, String(value));
    }
  };

  for (const [k, v] of Object.entries(input)) {
    append(prefix ? `${prefix}[${k}]` : k, v);
  }

  return out;
}

async function stripeRequest<T>(
  env: EnvRecord,
  method: 'GET' | 'POST',
  path: string,
  body?: Record<string, unknown>,
  fetchImpl: typeof fetch = fetch,
  idempotencyKey?: string
): Promise<T> {
  const secretKey = env.STRIPE_SECRET_KEY;
  if (!secretKey) {
    throw new StripeApiError('STRIPE_SECRET_KEY is not configured.', 503, 'STRIPE_NOT_CONFIGURED');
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
      data.error?.message || `Stripe API error (${res.status})`,
      res.status,
      data.error?.code
    );
  }

  return data as T;
}

export interface StripeCheckoutSession {
  id: string;
  url: string | null;
  customer?: string | null;
  subscription?: string | null;
  mode?: string;
  client_reference_id?: string | null;
  metadata?: Record<string, string>;
}

export interface StripeBillingPortalSession {
  id: string;
  url: string;
}

export interface StripeSubscriptionItem {
  id: string;
  quantity?: number;
  current_period_start?: number;
  current_period_end?: number;
  price?: {
    id: string;
    product?: string;
  };
}

export interface StripeSubscriptionObject {
  id: string;
  customer: string | { id: string };
  status: string;
  trial_start?: number | null;
  trial_end?: number | null;
  current_period_start?: number | null;
  current_period_end?: number | null;
  cancel_at_period_end?: boolean;
  metadata?: Record<string, string>;
  items?: {
    data: StripeSubscriptionItem[];
  };
}

/**
 * Stripe API 2025-03-31+ moved current_period_start/end onto subscription items.
 * Safely reads both top-level and first item fields.
 */
export function extractSubscriptionPeriod(sub: StripeSubscriptionObject): {
  currentPeriodStart: string | null;
  currentPeriodEnd: string | null;
  trialStart: string | null;
  trialEnd: string | null;
} {
  const startUnix = sub.current_period_start ?? sub.items?.data?.[0]?.current_period_start ?? null;
  const endUnix = sub.current_period_end ?? sub.items?.data?.[0]?.current_period_end ?? null;
  return {
    currentPeriodStart: startUnix ? new Date(startUnix * 1000).toISOString() : null,
    currentPeriodEnd: endUnix ? new Date(endUnix * 1000).toISOString() : null,
    trialStart: sub.trial_start ? new Date(sub.trial_start * 1000).toISOString() : null,
    trialEnd: sub.trial_end ? new Date(sub.trial_end * 1000).toISOString() : null,
  };
}

export function extractCustomerId(customer: string | { id: string } | null | undefined): string | null {
  if (!customer) return null;
  return typeof customer === 'string' ? customer : customer.id ?? null;
}

export async function createCheckoutSession(
  env: EnvRecord,
  params: {
    organizationId: string;
    priceIds: string[];
    successUrl: string;
    cancelUrl: string;
    stripeCustomerId?: string | null;
    customerEmail?: string | null;
    trialDays?: number;
    planKey?: StripePlanKey;
    addonKey?: AddonKey;
    idempotencyKey?: string;
  },
  fetchImpl?: typeof fetch
): Promise<StripeCheckoutSession> {
  const metadata: Record<string, string> = {
    organization_id: params.organizationId,
  };
  if (params.planKey) metadata.plan_key = params.planKey;
  if (params.addonKey) metadata.addon_key = params.addonKey;

  const subscriptionData: Record<string, unknown> = {
    metadata,
  };
  if (params.trialDays && params.trialDays > 0) {
    subscriptionData.trial_period_days = params.trialDays;
  }

  const payload: Record<string, unknown> = {
    mode: 'subscription',
    client_reference_id: params.organizationId,
    success_url: params.successUrl,
    cancel_url: params.cancelUrl,
    allow_promotion_codes: true,
    line_items: params.priceIds.map((price) => ({ price, quantity: 1 })),
    metadata,
    subscription_data: subscriptionData,
  };

  if (isStripeAutomaticTaxEnabled(env)) {
    payload.automatic_tax = { enabled: true };
    if (params.stripeCustomerId) {
      payload.customer_update = { address: 'auto' };
    }
  }

  if (params.stripeCustomerId) {
    payload.customer = params.stripeCustomerId;
  } else if (params.customerEmail) {
    payload.customer_email = params.customerEmail;
  }

  return stripeRequest<StripeCheckoutSession>(
    env,
    'POST',
    '/checkout/sessions',
    payload,
    fetchImpl,
    params.idempotencyKey
  );
}

export async function createBillingPortalSession(
  env: EnvRecord,
  params: {
    stripeCustomerId: string;
    returnUrl: string;
  },
  fetchImpl?: typeof fetch
): Promise<StripeBillingPortalSession> {
  return stripeRequest<StripeBillingPortalSession>(
    env,
    'POST',
    '/billing_portal/sessions',
    {
      customer: params.stripeCustomerId,
      return_url: params.returnUrl,
    },
    fetchImpl
  );
}

export async function fetchStripeSubscription(
  env: EnvRecord,
  subscriptionId: string,
  fetchImpl?: typeof fetch
): Promise<StripeSubscriptionObject> {
  return stripeRequest<StripeSubscriptionObject>(
    env,
    'GET',
    `/subscriptions/${encodeURIComponent(subscriptionId)}`,
    undefined,
    fetchImpl
  );
}

export async function listStripeCustomerSubscriptions(
  env: EnvRecord,
  customerId: string,
  fetchImpl?: typeof fetch
): Promise<{ data: StripeSubscriptionObject[] }> {
  return stripeRequest<{ data: StripeSubscriptionObject[] }>(
    env,
    'GET',
    '/subscriptions',
    { customer: customerId, status: 'all', limit: 10 },
    fetchImpl
  );
}
