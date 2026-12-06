-- Media & Classroom Photo Consent Waiver (Opt-In Required) + Private Classroom Photos
ALTER TABLE children ADD COLUMN photo_consent_status TEXT NOT NULL DEFAULT 'pending';
ALTER TABLE children ADD COLUMN photo_consent_signed_at TEXT;
ALTER TABLE children ADD COLUMN photo_consent_signed_by TEXT;

ALTER TABLE daily_care_logs ADD COLUMN photo_mime TEXT;
ALTER TABLE daily_care_logs ADD COLUMN photo_base64 TEXT;
