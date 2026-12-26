-- Tuition Stripe Pay Links, Overdue Reminders & Encrypted Per-Tenant Integrations
-- Idempotent migration (safe to run multiple times)

CREATE TABLE IF NOT EXISTS tenant_integrations (
  organization_id TEXT PRIMARY KEY REFERENCES organization(id) ON DELETE CASCADE,
  stripe_secret_key_enc TEXT,
  stripe_webhook_secret_enc TEXT,
  resend_api_key_enc TEXT,
  twilio_account_sid_enc TEXT,
  twilio_auth_token_enc TEXT,
  twilio_from_number TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS tuition_pay_links (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL REFERENCES organization(id) ON DELETE CASCADE,
  invoice_id TEXT NOT NULL UNIQUE REFERENCES invoices(id) ON DELETE CASCADE,
  family_id TEXT NOT NULL REFERENCES families(id) ON DELETE CASCADE,
  token TEXT NOT NULL UNIQUE,
  stripe_checkout_session_id TEXT,
  stripe_checkout_url TEXT,
  last_reminder_sent_at TEXT,
  reminder_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_tuition_pay_links_org
  ON tuition_pay_links (organization_id);

CREATE INDEX IF NOT EXISTS idx_tuition_pay_links_token
  ON tuition_pay_links (token);

CREATE INDEX IF NOT EXISTS idx_tuition_pay_links_org_family
  ON tuition_pay_links (organization_id, family_id);
