import { eq } from 'drizzle-orm';
import type { AppDb } from '@/db';
import { tenantIntegrations, type TenantIntegrationsRow } from '@/db/pay-links-schema';
import { sendTransactionalEmail, type TransactionalEmailInput } from '@/lib/email';
import { decryptBytes, encryptBytes } from '@/lib/vault';

export type IntegrationSource = 'tenant' | 'env' | 'none';

export interface IntegrationFieldStatus {
  configured: boolean;
  last4: string | null;
  source: IntegrationSource;
}

export interface TenantIntegrationStatus {
  stripeSecretKey: IntegrationFieldStatus;
  stripeWebhookSecret: IntegrationFieldStatus;
  resendApiKey: IntegrationFieldStatus;
  twilioAccountSid: IntegrationFieldStatus;
  twilioAuthToken: IntegrationFieldStatus;
  twilioFromNumber: string | null;
  twilioFromNumberSource: IntegrationSource;
  stripeReady: boolean;
  encryptionConfigured: boolean;
}

export interface TenantIntegrationsPatch {
  /** Non-empty string sets encrypted value; null clears to NULL; undefined/blank keeps existing. */
  stripeSecretKey?: string | null;
  stripeWebhookSecret?: string | null;
  resendApiKey?: string | null;
  twilioAccountSid?: string | null;
  twilioAuthToken?: string | null;
  /** Non-secret sender phone number. null or blank clears to NULL; undefined keeps existing. */
  twilioFromNumber?: string | null;
}

export interface ResolvedStripeCredentials {
  secretKey: string | null;
  webhookSecret: string | null;
  secretKeySource: IntegrationSource;
  webhookSecretSource: IntegrationSource;
}

export interface ResolvedEmailFallback {
  resendApiKey: string | null;
  source: IntegrationSource;
}

export class MissingEncryptionKeyError extends Error {
  constructor() {
    super(
      'Cannot encrypt integration credentials: configure DOCUMENT_ENCRYPTION_KEY or BETTER_AUTH_SECRET in the environment first.'
    );
    this.name = 'MissingEncryptionKeyError';
  }
}

export class IntegrationDecryptError extends Error {
  readonly field: string;

  constructor(field: string, cause?: unknown) {
    super(
      `Failed to decrypt saved tenant integration credential "${field}". Re-enter the credential in Settings or verify DOCUMENT_ENCRYPTION_KEY / BETTER_AUTH_SECRET.`
    );
    this.name = 'IntegrationDecryptError';
    this.field = field;
    if (cause !== undefined) {
      this.cause = cause;
    }
  }
}

type EnvMap = Record<string, string | undefined>;

function toEnvMap(env: unknown): EnvMap {
  if (!env || typeof env !== 'object') return {};
  return env as unknown as EnvMap;
}

function readEnvTrimmed(env: unknown, key: string): string | null {
  const val = toEnvMap(env)[key];
  if (typeof val !== 'string') return null;
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function resolveIntegrationEncryptionKey(env: unknown): string | null {
  return readEnvTrimmed(env, 'DOCUMENT_ENCRYPTION_KEY') ?? readEnvTrimmed(env, 'BETTER_AUTH_SECRET');
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function base64ToBytes(encoded: string): Uint8Array<ArrayBuffer> {
  const binary = atob(encoded);
  const buf = new ArrayBuffer(binary.length);
  const out = new Uint8Array(buf);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export async function encryptSecretValue(plaintext: string, keySecret: string): Promise<string> {
  const encrypted = await encryptBytes(textEncoder.encode(plaintext), keySecret);
  return bytesToBase64(encrypted);
}

export async function decryptSecretValue(encodedCiphertext: string, keySecret: string): Promise<string> {
  const decrypted = await decryptBytes(base64ToBytes(encodedCiphertext), keySecret);
  return textDecoder.decode(decrypted);
}

export function maskLast4(secret: string | null | undefined): string | null {
  if (!secret) return null;
  const trimmed = secret.trim();
  if (trimmed.length < 4) return null;
  return trimmed.slice(-4);
}

async function readIntegrationsRow(db: AppDb, orgId: string): Promise<TenantIntegrationsRow | null> {
  const [row] = await db
    .select()
    .from(tenantIntegrations)
    .where(eq(tenantIntegrations.organizationId, orgId))
    .limit(1);
  return row ?? null;
}

async function computeFieldStatus(
  encryptedTenantValue: string | null | undefined,
  envValue: string | null,
  encryptionKey: string | null
): Promise<IntegrationFieldStatus> {
  if (encryptedTenantValue) {
    let last4: string | null = null;
    if (encryptionKey) {
      try {
        const plain = await decryptSecretValue(encryptedTenantValue, encryptionKey);
        last4 = maskLast4(plain);
      } catch {
        // Never expose ciphertext or crash the status screen on rotated keys.
        last4 = null;
      }
    }
    return { configured: true, last4, source: 'tenant' };
  }

  if (envValue) {
    return { configured: true, last4: maskLast4(envValue), source: 'env' };
  }

  return { configured: false, last4: null, source: 'none' };
}

function resolveSecretPatch(
  incoming: string | null | undefined
): { action: 'keep' } | { action: 'clear' } | { action: 'set'; value: string } {
  if (incoming === undefined) return { action: 'keep' };
  if (incoming === null) return { action: 'clear' };
  const trimmed = incoming.trim();
  if (trimmed.length === 0) return { action: 'keep' };
  return { action: 'set', value: trimmed };
}

/**
 * Encrypts and persists per-tenant integration credentials.
 * - `undefined` or blank string preserves the existing value.
 * - `null` explicitly clears the field to NULL in D1.
 * - Non-empty string encrypts with AES-256-GCM (base64 envelope).
 * Throws `MissingEncryptionKeyError` if setting any secret when neither
 * DOCUMENT_ENCRYPTION_KEY nor BETTER_AUTH_SECRET is configured.
 */
export async function saveTenantIntegrations(
  env: unknown,
  db: AppDb,
  orgId: string,
  patch: TenantIntegrationsPatch
): Promise<TenantIntegrationStatus> {
  const existing = await readIntegrationsRow(db, orgId);

  const stripeKeyOp = resolveSecretPatch(patch.stripeSecretKey);
  const stripeWebhookOp = resolveSecretPatch(patch.stripeWebhookSecret);
  const resendOp = resolveSecretPatch(patch.resendApiKey);
  const twilioSidOp = resolveSecretPatch(patch.twilioAccountSid);
  const twilioTokenOp = resolveSecretPatch(patch.twilioAuthToken);

  const needsEncryption =
    stripeKeyOp.action === 'set' ||
    stripeWebhookOp.action === 'set' ||
    resendOp.action === 'set' ||
    twilioSidOp.action === 'set' ||
    twilioTokenOp.action === 'set';

  const encryptionKey = resolveIntegrationEncryptionKey(env);
  if (needsEncryption && !encryptionKey) {
    throw new MissingEncryptionKeyError();
  }

  const applyOp = async (
    op: { action: 'keep' } | { action: 'clear' } | { action: 'set'; value: string },
    currentVal: string | null | undefined
  ): Promise<string | null> => {
    if (op.action === 'keep') return currentVal ?? null;
    if (op.action === 'clear') return null;
    return encryptSecretValue(op.value, encryptionKey!);
  };

  const nextFromNumber =
    patch.twilioFromNumber === undefined
      ? (existing?.twilioFromNumber ?? null)
      : patch.twilioFromNumber === null
        ? null
        : patch.twilioFromNumber.trim() || null;

  const now = new Date().toISOString();
  const nextRow = {
    stripeSecretKeyEnc: await applyOp(stripeKeyOp, existing?.stripeSecretKeyEnc),
    stripeWebhookSecretEnc: await applyOp(stripeWebhookOp, existing?.stripeWebhookSecretEnc),
    resendApiKeyEnc: await applyOp(resendOp, existing?.resendApiKeyEnc),
    twilioAccountSidEnc: await applyOp(twilioSidOp, existing?.twilioAccountSidEnc),
    twilioAuthTokenEnc: await applyOp(twilioTokenOp, existing?.twilioAuthTokenEnc),
    twilioFromNumber: nextFromNumber,
    updatedAt: now,
  };

  if (existing) {
    await db
      .update(tenantIntegrations)
      .set(nextRow)
      .where(eq(tenantIntegrations.organizationId, orgId));
  } else {
    await db.insert(tenantIntegrations).values({
      organizationId: orgId,
      ...nextRow,
    });
  }

  return getTenantIntegrationStatus(env, db, orgId);
}

/**
 * Returns masked integration status ONLY. Plaintext secrets are never returned.
 */
export async function getTenantIntegrationStatus(
  env: unknown,
  db: AppDb,
  orgId: string
): Promise<TenantIntegrationStatus> {
  const row = await readIntegrationsRow(db, orgId);
  const encryptionKey = resolveIntegrationEncryptionKey(env);

  const [
    stripeSecretKey,
    stripeWebhookSecret,
    resendApiKey,
    twilioAccountSid,
    twilioAuthToken,
  ] = await Promise.all([
    computeFieldStatus(row?.stripeSecretKeyEnc, readEnvTrimmed(env, 'STRIPE_SECRET_KEY'), encryptionKey),
    computeFieldStatus(
      row?.stripeWebhookSecretEnc,
      readEnvTrimmed(env, 'STRIPE_WEBHOOK_SECRET'),
      encryptionKey
    ),
    computeFieldStatus(row?.resendApiKeyEnc, readEnvTrimmed(env, 'RESEND_API_KEY'), encryptionKey),
    computeFieldStatus(
      row?.twilioAccountSidEnc,
      readEnvTrimmed(env, 'TWILIO_ACCOUNT_SID'),
      encryptionKey
    ),
    computeFieldStatus(
      row?.twilioAuthTokenEnc,
      readEnvTrimmed(env, 'TWILIO_AUTH_TOKEN'),
      encryptionKey
    ),
  ]);

  const envFromNumber = readEnvTrimmed(env, 'TWILIO_FROM_NUMBER');
  const twilioFromNumber = row?.twilioFromNumber ?? envFromNumber;
  const twilioFromNumberSource: IntegrationSource = row?.twilioFromNumber
    ? 'tenant'
    : envFromNumber
      ? 'env'
      : 'none';

  return {
    stripeSecretKey,
    stripeWebhookSecret,
    resendApiKey,
    twilioAccountSid,
    twilioAuthToken,
    twilioFromNumber,
    twilioFromNumberSource,
    stripeReady: stripeSecretKey.configured,
    encryptionConfigured: Boolean(encryptionKey),
  };
}

/**
 * Resolves Stripe credentials for a tenant (tenant encrypted keys win over env).
 * If a tenant has saved encrypted credentials that cannot be decrypted, throws
 * `IntegrationDecryptError` rather than silently charging or verifying against
 * the platform env account.
 */
export async function resolveTenantStripeCredentials(
  env: unknown,
  db: AppDb,
  orgId: string
): Promise<ResolvedStripeCredentials> {
  const row = await readIntegrationsRow(db, orgId);
  const encryptionKey = resolveIntegrationEncryptionKey(env);

  let secretKey: string | null = null;
  let secretKeySource: IntegrationSource = 'none';

  if (row?.stripeSecretKeyEnc) {
    if (!encryptionKey) throw new MissingEncryptionKeyError();
    try {
      secretKey = await decryptSecretValue(row.stripeSecretKeyEnc, encryptionKey);
      secretKeySource = 'tenant';
    } catch (err) {
      throw new IntegrationDecryptError('stripeSecretKey', err);
    }
  } else {
    const envSecret = readEnvTrimmed(env, 'STRIPE_SECRET_KEY');
    if (envSecret) {
      secretKey = envSecret;
      secretKeySource = 'env';
    }
  }

  let webhookSecret: string | null = null;
  let webhookSecretSource: IntegrationSource = 'none';

  if (row?.stripeWebhookSecretEnc) {
    if (!encryptionKey) throw new MissingEncryptionKeyError();
    try {
      webhookSecret = await decryptSecretValue(row.stripeWebhookSecretEnc, encryptionKey);
      webhookSecretSource = 'tenant';
    } catch (err) {
      throw new IntegrationDecryptError('stripeWebhookSecret', err);
    }
  } else {
    const envWh = readEnvTrimmed(env, 'STRIPE_WEBHOOK_SECRET');
    if (envWh) {
      webhookSecret = envWh;
      webhookSecretSource = 'env';
    }
  }

  return {
    secretKey,
    webhookSecret,
    secretKeySource,
    webhookSecretSource,
  };
}

/**
 * Resolves optional Resend API key fallback (tenant encrypted key wins over env).
 */
export async function resolveTenantEmailFallback(
  env: unknown,
  db: AppDb,
  orgId: string
): Promise<ResolvedEmailFallback> {
  const row = await readIntegrationsRow(db, orgId);
  const encryptionKey = resolveIntegrationEncryptionKey(env);

  if (row?.resendApiKeyEnc) {
    if (encryptionKey) {
      try {
        const plain = await decryptSecretValue(row.resendApiKeyEnc, encryptionKey);
        if (plain.trim()) {
          return { resendApiKey: plain.trim(), source: 'tenant' };
        }
      } catch (err) {
        console.warn('[Integrations] Failed to decrypt tenant Resend API key:', err);
      }
    } else {
      console.warn('[Integrations] Cannot decrypt tenant Resend API key: no encryption key configured.');
    }
  }

  const envResend = readEnvTrimmed(env, 'RESEND_API_KEY');
  if (envResend) {
    return { resendApiKey: envResend, source: 'env' };
  }

  return { resendApiKey: null, source: 'none' };
}

/**
 * Sends a transactional email using Cloudflare Email Service primary binding,
 * falling back to the tenant's decrypted Resend API key (or env RESEND_API_KEY).
 */
export async function sendEmailWithTenantFallback(
  env: Env,
  db: AppDb,
  orgId: string,
  input: TransactionalEmailInput
) {
  const hasCfBinding = Boolean(env.EMAIL && typeof env.EMAIL.send === 'function');
  if (hasCfBinding) {
    return sendTransactionalEmail(env, input);
  }

  const fallback = await resolveTenantEmailFallback(env, db, orgId);
  const emailEnv =
    fallback.source === 'tenant' && fallback.resendApiKey
      ? (Object.assign(Object.create(env), { RESEND_API_KEY: fallback.resendApiKey }) as Env)
      : env;

  return sendTransactionalEmail(emailEnv, input);
}
