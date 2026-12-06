-- P0 Hardening Migration:
-- 1. Per-tenant timezone, compliance_preset, and custom classroom ratios on tenant_settings
-- 2. R2 dual-read columns (photo_r2_key, photo_size_bytes) on daily_care_logs
-- 3. Indexed normalized_phone & normalized_email on families and family_members (eliminates cross-tenant full table scans)
-- 4. 2-step Passwordless Email Magic Link tokens (SHA-256 hash only, single-use, 15-min TTL)

ALTER TABLE tenant_settings ADD COLUMN timezone TEXT NOT NULL DEFAULT 'America/New_York';
ALTER TABLE tenant_settings ADD COLUMN compliance_preset TEXT NOT NULL DEFAULT 'ohio_dcy';
ALTER TABLE tenant_settings ADD COLUMN classroom_ratios_json TEXT;

ALTER TABLE daily_care_logs ADD COLUMN photo_r2_key TEXT;
ALTER TABLE daily_care_logs ADD COLUMN photo_size_bytes INTEGER NOT NULL DEFAULT 0;

ALTER TABLE families ADD COLUMN normalized_phone TEXT;
ALTER TABLE families ADD COLUMN normalized_email TEXT;
CREATE INDEX IF NOT EXISTS idx_families_norm_phone ON families(normalized_phone);
CREATE INDEX IF NOT EXISTS idx_families_norm_email ON families(normalized_email);

ALTER TABLE family_members ADD COLUMN normalized_phone TEXT;
ALTER TABLE family_members ADD COLUMN normalized_email TEXT;
CREATE INDEX IF NOT EXISTS idx_fm_norm_phone ON family_members(normalized_phone);
CREATE INDEX IF NOT EXISTS idx_fm_norm_email ON family_members(normalized_email);

-- Backfill normalized_email for existing rows cleanly
UPDATE families SET normalized_email = lower(trim(primary_email)) WHERE primary_email IS NOT NULL AND normalized_email IS NULL;
UPDATE family_members SET normalized_email = lower(trim(email)) WHERE email IS NOT NULL AND normalized_email IS NULL;

CREATE TABLE IF NOT EXISTS magic_link_tokens (
  token_hash TEXT PRIMARY KEY NOT NULL,
  email TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  consumed_at TEXT,
  ip_hash TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_magic_email_created ON magic_link_tokens(email, created_at);
