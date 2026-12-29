-- 0013_kiosk_signatures.sql
-- Adds POS-style check-in/check-out finger signatures on attendance_logs,
-- per-center kiosk signature policy on tenant_settings, and short-lived
-- one-time kiosk signing codes on enrollment_envelopes.

ALTER TABLE tenant_settings ADD COLUMN kiosk_require_signature INTEGER NOT NULL DEFAULT 0;

ALTER TABLE attendance_logs ADD COLUMN check_in_signature_json TEXT;
ALTER TABLE attendance_logs ADD COLUMN check_in_device_id TEXT;
ALTER TABLE attendance_logs ADD COLUMN check_out_signature_json TEXT;
ALTER TABLE attendance_logs ADD COLUMN check_out_device_id TEXT;

ALTER TABLE enrollment_envelopes ADD COLUMN kiosk_sign_code_hash TEXT;
ALTER TABLE enrollment_envelopes ADD COLUMN kiosk_sign_code_expires_at TEXT;

CREATE INDEX IF NOT EXISTS idx_enroll_env_kiosk_code
  ON enrollment_envelopes(organization_id, kiosk_sign_code_hash);
