-- Stripe Connect Express (Direct Charges) per-tenant payout account state
ALTER TABLE `tenant_integrations` ADD COLUMN `stripe_connect_account_id` text;
ALTER TABLE `tenant_integrations` ADD COLUMN `stripe_connect_charges_enabled` integer NOT NULL DEFAULT 0;
ALTER TABLE `tenant_integrations` ADD COLUMN `stripe_connect_payouts_enabled` integer NOT NULL DEFAULT 0;
ALTER TABLE `tenant_integrations` ADD COLUMN `stripe_connect_details_submitted` integer NOT NULL DEFAULT 0;
ALTER TABLE `tenant_integrations` ADD COLUMN `stripe_connect_onboarded_at` text;
ALTER TABLE `tenant_integrations` ADD COLUMN `stripe_connect_fee_bps_override` integer;
ALTER TABLE `tenant_integrations` ADD COLUMN `stripe_connect_fee_fixed_cents_override` integer;
CREATE UNIQUE INDEX IF NOT EXISTS `idx_tenant_integrations_connect_account`
  ON `tenant_integrations` (`stripe_connect_account_id`)
  WHERE `stripe_connect_account_id` IS NOT NULL;
