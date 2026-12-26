-- Passwordless WebAuthn Passkeys (zero-dependency, Workers-native)
-- Idempotent migration for local & remote D1.

CREATE TABLE IF NOT EXISTS passkey_credentials (
  id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL,
  credential_id TEXT NOT NULL UNIQUE,
  public_key_spki_b64 TEXT NOT NULL,
  algorithm INTEGER NOT NULL,
  counter INTEGER NOT NULL DEFAULT 0,
  transports_json TEXT,
  device_name TEXT NOT NULL DEFAULT 'Passkey',
  created_at TEXT NOT NULL,
  last_used_at TEXT,
  FOREIGN KEY (user_id) REFERENCES user(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_passkey_credentials_user
  ON passkey_credentials (user_id);

CREATE TABLE IF NOT EXISTS passkey_challenges (
  id TEXT PRIMARY KEY NOT NULL,
  challenge TEXT NOT NULL UNIQUE,
  user_id TEXT,
  purpose TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_passkey_challenges_expires
  ON passkey_challenges (expires_at);

CREATE INDEX IF NOT EXISTS idx_passkey_challenges_purpose_user
  ON passkey_challenges (purpose, user_id);
