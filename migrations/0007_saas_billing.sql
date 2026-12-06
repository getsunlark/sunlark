-- SaaS Billing, Entitlements, Usage Ledger & Stripe Webhook Idempotency
-- Applied to local D1; coordinator applies to remote D1.

CREATE TABLE IF NOT EXISTS subscriptions (
  organization_id TEXT PRIMARY KEY NOT NULL REFERENCES organization(id) ON DELETE CASCADE,
  plan_key TEXT NOT NULL DEFAULT 'core_monthly',
  status TEXT NOT NULL DEFAULT 'trialing',
  stripe_customer_id TEXT,
  stripe_subscription_id TEXT,
  stripe_price_id TEXT,
  trial_started_at TEXT NOT NULL,
  trial_ends_at TEXT NOT NULL,
  current_period_start TEXT,
  current_period_end TEXT,
  grace_period_ends_at TEXT,
  cancel_at_period_end INTEGER NOT NULL DEFAULT 0,
  last_stripe_event_created INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_subscriptions_stripe_customer ON subscriptions(stripe_customer_id);
CREATE INDEX IF NOT EXISTS idx_subscriptions_stripe_sub ON subscriptions(stripe_subscription_id);

CREATE TABLE IF NOT EXISTS addon_entitlements (
  id TEXT PRIMARY KEY NOT NULL,
  organization_id TEXT NOT NULL REFERENCES organization(id) ON DELETE CASCADE,
  addon_key TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'inactive',
  stripe_subscription_item_id TEXT,
  stripe_price_id TEXT,
  quantity INTEGER NOT NULL DEFAULT 1,
  credits_remaining INTEGER NOT NULL DEFAULT 0,
  credits_monthly_allotment INTEGER NOT NULL DEFAULT 0,
  quota_bytes INTEGER NOT NULL DEFAULT 0,
  activated_at TEXT,
  updated_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_addon_org_key ON addon_entitlements(organization_id, addon_key);

CREATE TABLE IF NOT EXISTS usage_ledger (
  id TEXT PRIMARY KEY NOT NULL,
  organization_id TEXT NOT NULL REFERENCES organization(id) ON DELETE CASCADE,
  metric_key TEXT NOT NULL,
  delta INTEGER NOT NULL,
  balance_after INTEGER NOT NULL DEFAULT 0,
  reference_type TEXT,
  reference_id TEXT,
  metadata_json TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_usage_org_metric_created ON usage_ledger(organization_id, metric_key, created_at);

CREATE TABLE IF NOT EXISTS stripe_events (
  event_id TEXT PRIMARY KEY NOT NULL,
  event_type TEXT NOT NULL,
  event_created INTEGER NOT NULL,
  organization_id TEXT,
  status TEXT NOT NULL DEFAULT 'processed',
  processed_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_stripe_events_org ON stripe_events(organization_id, event_created);

-- Backfill existing organizations with a clean 14-day Core trial if they do not have a subscription row yet
INSERT OR IGNORE INTO subscriptions (
  organization_id,
  plan_key,
  status,
  trial_started_at,
  trial_ends_at,
  cancel_at_period_end,
  last_stripe_event_created,
  created_at,
  updated_at
)
SELECT
  id,
  'core_monthly',
  'trialing',
  strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
  strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+14 days'),
  0,
  0,
  strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
  strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
FROM organization;
