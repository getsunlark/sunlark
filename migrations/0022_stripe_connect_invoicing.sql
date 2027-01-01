-- Tight Stripe Connect Direct Invoicing & Invoice Delivery Tracking
ALTER TABLE `families` ADD COLUMN `stripe_connect_customer_id` text;

ALTER TABLE `invoices` ADD COLUMN `stripe_invoice_id` text;
ALTER TABLE `invoices` ADD COLUMN `stripe_invoice_number` text;
ALTER TABLE `invoices` ADD COLUMN `stripe_invoice_status` text;
ALTER TABLE `invoices` ADD COLUMN `stripe_hosted_invoice_url` text;
ALTER TABLE `invoices` ADD COLUMN `stripe_invoice_pdf` text;
ALTER TABLE `invoices` ADD COLUMN `stripe_sent_at` text;
ALTER TABLE `invoices` ADD COLUMN `stripe_sync_error` text;
ALTER TABLE `invoices` ADD COLUMN `delivery_channel` text;
ALTER TABLE `invoices` ADD COLUMN `last_delivered_at` text;
ALTER TABLE `invoices` ADD COLUMN `last_email_message_id` text;

CREATE UNIQUE INDEX IF NOT EXISTS `idx_invoices_stripe_invoice_id`
  ON `invoices` (`stripe_invoice_id`)
  WHERE `stripe_invoice_id` IS NOT NULL;
