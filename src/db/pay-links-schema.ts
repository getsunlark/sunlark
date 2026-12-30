import { sqliteTable, text, integer, index } from 'drizzle-orm/sqlite-core';
import { families, invoices, organization } from './schema';

// ============================================================================
// PER-TENANT ENCRYPTED INTEGRATIONS & TUITION STRIPE PAY LINKS
// Matches migrations/0017_tuition_pay_links_and_integrations.sql + 0021_stripe_connect.sql
// ============================================================================

export const tenantIntegrations = sqliteTable('tenant_integrations', {
  organizationId: text('organization_id')
    .primaryKey()
    .references(() => organization.id, { onDelete: 'cascade' }),
  stripeSecretKeyEnc: text('stripe_secret_key_enc'),
  stripeWebhookSecretEnc: text('stripe_webhook_secret_enc'),
  resendApiKeyEnc: text('resend_api_key_enc'),
  twilioAccountSidEnc: text('twilio_account_sid_enc'),
  twilioAuthTokenEnc: text('twilio_auth_token_enc'),
  twilioFromNumber: text('twilio_from_number'),
  stripeConnectAccountId: text('stripe_connect_account_id'),
  stripeConnectChargesEnabled: integer('stripe_connect_charges_enabled').notNull().default(0),
  stripeConnectPayoutsEnabled: integer('stripe_connect_payouts_enabled').notNull().default(0),
  stripeConnectDetailsSubmitted: integer('stripe_connect_details_submitted').notNull().default(0),
  stripeConnectOnboardedAt: text('stripe_connect_onboarded_at'),
  stripeConnectFeeBpsOverride: integer('stripe_connect_fee_bps_override'),
  stripeConnectFeeFixedCentsOverride: integer('stripe_connect_fee_fixed_cents_override'),
  updatedAt: text('updated_at').notNull(),
});

export const tuitionPayLinks = sqliteTable(
  'tuition_pay_links',
  {
    id: text('id').primaryKey(),
    organizationId: text('organization_id')
      .notNull()
      .references(() => organization.id, { onDelete: 'cascade' }),
    invoiceId: text('invoice_id')
      .notNull()
      .unique()
      .references(() => invoices.id, { onDelete: 'cascade' }),
    familyId: text('family_id')
      .notNull()
      .references(() => families.id, { onDelete: 'cascade' }),
    token: text('token').notNull().unique(),
    stripeCheckoutSessionId: text('stripe_checkout_session_id'),
    stripeCheckoutUrl: text('stripe_checkout_url'),
    lastReminderSentAt: text('last_reminder_sent_at'),
    reminderCount: integer('reminder_count').notNull().default(0),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (t) => [
    index('idx_tuition_pay_links_org').on(t.organizationId),
    index('idx_tuition_pay_links_token').on(t.token),
    index('idx_tuition_pay_links_org_family').on(t.organizationId, t.familyId),
  ]
);

export type TenantIntegrationsRow = typeof tenantIntegrations.$inferSelect;
export type NewTenantIntegrationsRow = typeof tenantIntegrations.$inferInsert;
export type TuitionPayLinkRow = typeof tuitionPayLinks.$inferSelect;
export type NewTuitionPayLinkRow = typeof tuitionPayLinks.$inferInsert;
