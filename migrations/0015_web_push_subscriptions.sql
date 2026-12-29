-- Cross-platform W3C Web Push (RFC 8030 / RFC 8291 aes128gcm / RFC 8292 VAPID)
-- + Safari 18.4+ Declarative Web Push subscriptions (per-user, org-scoped)

CREATE TABLE IF NOT EXISTS push_subscriptions (
  id TEXT PRIMARY KEY NOT NULL,
  organization_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  endpoint TEXT NOT NULL,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  user_agent TEXT,
  platform TEXT NOT NULL DEFAULT 'unknown',
  declarative_supported INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  last_used_at TEXT,
  UNIQUE (user_id, endpoint),
  FOREIGN KEY (organization_id) REFERENCES organization(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_push_subscriptions_org_user
  ON push_subscriptions (organization_id, user_id);

CREATE INDEX IF NOT EXISTS idx_push_subscriptions_org
  ON push_subscriptions (organization_id);
