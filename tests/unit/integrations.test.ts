import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { resolve } from 'node:path';
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'bun:test';
import { getDb } from '@/db';
import { tenantIntegrations } from '@/db/pay-links-schema';
import {
  decryptSecretValue,
  encryptSecretValue,
  getTenantIntegrationStatus,
  IntegrationDecryptError,
  isCommsFallbacksEnabled,
  maskLast4,
  MissingEncryptionKeyError,
  resolveTenantEmailFallback,
  resolveTenantStripeCredentials,
  saveTenantIntegrations,
} from '@/lib/integrations';

const MIGRATION_0017 = readFileSync(
  resolve(process.cwd(), 'migrations/0017_tuition_pay_links_and_integrations.sql'),
  'utf8'
);
const MIGRATION_0021 = readFileSync(
  resolve(process.cwd(), 'migrations/0021_stripe_connect.sql'),
  'utf8'
);

function createTestD1(): { d1: D1Database; sqlite: DatabaseSync } {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(`
    PRAGMA foreign_keys = OFF;
    CREATE TABLE organization (id TEXT PRIMARY KEY, name TEXT NOT NULL, slug TEXT NOT NULL UNIQUE, logo TEXT, created_at INTEGER NOT NULL, metadata TEXT);
    INSERT INTO organization (id, name, slug, created_at) VALUES ('org_1', 'Center One', 'center-one', 1700000000000);
    INSERT INTO organization (id, name, slug, created_at) VALUES ('org_2', 'Center Two', 'center-two', 1700000000000);
  `);
  sqlite.exec(MIGRATION_0017);
  sqlite.exec(MIGRATION_0021);

  function makePrepared(sql: string, bound: unknown[] = []) {
    return {
      bind(...args: unknown[]) {
        return makePrepared(sql, args);
      },
      async all() {
        const stmt = sqlite.prepare(sql);
        const results = stmt.all(...(bound as never[]));
        return { results, success: true, meta: {} };
      },
      async raw() {
        const stmt = sqlite.prepare(sql);
        stmt.setReturnArrays(true);
        return stmt.all(...(bound as never[]));
      },
      async first(colName?: string) {
        const stmt = sqlite.prepare(sql);
        const row = stmt.get(...(bound as never[])) as Record<string, unknown> | undefined;
        if (!row) return null;
        return colName ? row[colName] : row;
      },
      async run() {
        const stmt = sqlite.prepare(sql);
        const info = stmt.run(...(bound as never[]));
        return { results: [], success: true, meta: { changes: info.changes } };
      },
    };
  }

  const d1 = {
    prepare(sql: string) {
      return makePrepared(sql);
    },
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

  return { d1, sqlite };
}

describe('Encrypted Per-Tenant Integration Settings', () => {
  it('round-trips AES-256-GCM encryption as base64 with random IVs and rejects wrong keys', async () => {
    const key = 'test-vault-encryption-key-2026';
    const secret = 'sk_test_51SuperSecretKeyValueABCD';

    const enc1 = await encryptSecretValue(secret, key);
    const enc2 = await encryptSecretValue(secret, key);

    expect(enc1).not.toBe(secret);
    expect(enc1).not.toBe(enc2);
    expect(await decryptSecretValue(enc1, key)).toBe(secret);
    expect(await decryptSecretValue(enc2, key)).toBe(secret);
    await expect(decryptSecretValue(enc1, 'wrong-key')).rejects.toThrow();
  });

  it('masks secrets to last4 only and returns null for short values', () => {
    expect(maskLast4('sk_live_12345678wxyz')).toBe('wxyz');
    expect(maskLast4('abc')).toBeNull();
    expect(maskLast4('')).toBeNull();
    expect(maskLast4(null)).toBeNull();
  });

  it('fails cleanly with MissingEncryptionKeyError when no encryption key is configured', async () => {
    const { d1 } = createTestD1();
    const db = getDb(d1);

    await expect(
      saveTenantIntegrations({}, db, 'org_1', {
        stripeSecretKey: 'sk_test_secret1234',
      })
    ).rejects.toThrow(MissingEncryptionKeyError);

    const status = await getTenantIntegrationStatus({}, db, 'org_1');
    expect(status.encryptionConfigured).toBe(false);
    expect(status.stripeSecretKey).toEqual({ configured: false, last4: null, source: 'none' });
  });

  it('encrypts at rest, never leaks plaintext in status, keeps omitted fields, and clears explicit null', async () => {
    const { d1 } = createTestD1();
    const db = getDb(d1);
    const env = {
      DOCUMENT_ENCRYPTION_KEY: 'vault-key-primary-xyz',
      STRIPE_SECRET_KEY: 'sk_env_platform_9999',
      STRIPE_WEBHOOK_SECRET: 'whsec_env_platform_8888',
      RESEND_API_KEY: 're_env_fallback_7777',
    };

    const tenantStripeKey = 'sk_live_tenant_secret_4321';
    const tenantWebhookSecret = 'whsec_tenant_secret_6543';
    const tenantResendKey = 're_tenant_secret_1111';

    const saved = await saveTenantIntegrations(env, db, 'org_1', {
      stripeSecretKey: tenantStripeKey,
      stripeWebhookSecret: tenantWebhookSecret,
      resendApiKey: tenantResendKey,
      twilioAccountSid: 'ACtenant1234567890',
      twilioAuthToken: 'twtokentenant5555',
      twilioFromNumber: '+16145550100',
    });

    const serialized = JSON.stringify(saved);
    expect(serialized).not.toContain(tenantStripeKey);
    expect(serialized).not.toContain(tenantWebhookSecret);
    expect(serialized).not.toContain(tenantResendKey);
    expect(serialized).not.toContain('ACtenant1234567890');
    expect(serialized).not.toContain('twtokentenant5555');

    expect(saved.stripeSecretKey).toEqual({ configured: true, last4: '4321', source: 'tenant' });
    expect(saved.stripeWebhookSecret).toEqual({ configured: true, last4: '6543', source: 'tenant' });
    expect(saved.resendApiKey).toEqual({ configured: true, last4: '1111', source: 'tenant' });
    expect(saved.twilioAccountSid).toEqual({ configured: true, last4: '7890', source: 'tenant' });
    expect(saved.twilioAuthToken).toEqual({ configured: true, last4: '5555', source: 'tenant' });
    expect(saved.twilioFromNumber).toBe('+16145550100');
    expect(saved.stripeReady).toBe(true);

    // Confirm raw D1 row does not contain plaintext
    const [rawRow] = await db
      .select()
      .from(tenantIntegrations)
      .where(eq(tenantIntegrations.organizationId, 'org_1'));
    expect(rawRow.stripeSecretKeyEnc).toBeTruthy();
    expect(rawRow.stripeSecretKeyEnc).not.toContain(tenantStripeKey);

    // Tenant keys win over env
    const creds = await resolveTenantStripeCredentials(env, db, 'org_1');
    expect(creds).toEqual({
      secretKey: tenantStripeKey,
      webhookSecret: tenantWebhookSecret,
      secretKeySource: 'tenant',
      webhookSecretSource: 'tenant',
    });
    const emailFallback = await resolveTenantEmailFallback(env, db, 'org_1');
    expect(emailFallback).toEqual({ resendApiKey: tenantResendKey, source: 'tenant' });

    // Other org does NOT see org_1 secrets and falls back to env
    const org2Creds = await resolveTenantStripeCredentials(env, db, 'org_2');
    expect(org2Creds).toEqual({
      secretKey: 'sk_env_platform_9999',
      webhookSecret: 'whsec_env_platform_8888',
      secretKeySource: 'env',
      webhookSecretSource: 'env',
    });

    // Omitting / sending blank keeps existing values; explicit null clears to NULL and falls back to env
    const afterUpdate = await saveTenantIntegrations(env, db, 'org_1', {
      stripeSecretKey: null,
      stripeWebhookSecret: '',
      resendApiKey: undefined,
      twilioFromNumber: null,
    });
    expect(afterUpdate.stripeSecretKey).toEqual({ configured: true, last4: '9999', source: 'env' });
    expect(afterUpdate.stripeWebhookSecret).toEqual({ configured: true, last4: '6543', source: 'tenant' });
    expect(afterUpdate.resendApiKey).toEqual({ configured: true, last4: '1111', source: 'tenant' });
    expect(afterUpdate.twilioFromNumber).toBeNull();
  });

  it('supports BETTER_AUTH_SECRET fallback and refuses silent fallback on decrypt failure', async () => {
    const { d1 } = createTestD1();
    const db = getDb(d1);

    await saveTenantIntegrations({ BETTER_AUTH_SECRET: 'auth-secret-fallback-1' }, db, 'org_1', {
      stripeSecretKey: 'sk_live_bound_to_org1_2222',
    });

    const resolved = await resolveTenantStripeCredentials(
      { BETTER_AUTH_SECRET: 'auth-secret-fallback-1', STRIPE_SECRET_KEY: 'sk_env_other_0000' },
      db,
      'org_1'
    );
    expect(resolved.secretKey).toBe('sk_live_bound_to_org1_2222');
    expect(resolved.secretKeySource).toBe('tenant');

    // Wrong key must throw IntegrationDecryptError rather than silently falling back to STRIPE_SECRET_KEY
    await expect(
      resolveTenantStripeCredentials(
        { DOCUMENT_ENCRYPTION_KEY: 'different-rotated-key', STRIPE_SECRET_KEY: 'sk_env_other_0000' },
        db,
        'org_1'
      )
    ).rejects.toThrow(IntegrationDecryptError);

    // Status endpoint still degrades safely without throwing or leaking secrets
    const status = await getTenantIntegrationStatus(
      { DOCUMENT_ENCRYPTION_KEY: 'different-rotated-key' },
      db,
      'org_1'
    );
    expect(status.stripeSecretKey).toEqual({ configured: true, last4: null, source: 'tenant' });
  });

  it('hides Email and Twilio fallback UI behind FEATURE_COMMS_FALLBACKS (default false)', async () => {
    const { d1 } = createTestD1();
    const db = getDb(d1);

    expect(isCommsFallbacksEnabled({})).toBe(false);
    expect(isCommsFallbacksEnabled({ FEATURE_COMMS_FALLBACKS: 'false' })).toBe(false);
    expect(isCommsFallbacksEnabled({ FEATURE_COMMS_FALLBACKS: 'true' })).toBe(true);
    expect(isCommsFallbacksEnabled({ FEATURE_COMMS_FALLBACKS: 'TRUE' })).toBe(true);

    const defaultStatus = await getTenantIntegrationStatus({}, db, 'org_1');
    expect(defaultStatus.commsFallbacksEnabled).toBe(false);

    const enabledStatus = await getTenantIntegrationStatus(
      { FEATURE_COMMS_FALLBACKS: 'true' },
      db,
      'org_1'
    );
    expect(enabledStatus.commsFallbacksEnabled).toBe(true);
  });
});
