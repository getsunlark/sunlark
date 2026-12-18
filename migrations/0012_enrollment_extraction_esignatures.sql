-- Enrollment Document Extraction + Legally Compliant E-Signatures (ESIGN / UETA / ORC 1306)

ALTER TABLE children ADD COLUMN school_name TEXT;
ALTER TABLE children ADD COLUMN school_grade TEXT;
ALTER TABLE children ADD COLUMN emergency_transport_declined_action TEXT;
ALTER TABLE children ADD COLUMN enrollment_details_json TEXT;

CREATE TABLE IF NOT EXISTS enrollment_envelopes (
  id TEXT PRIMARY KEY NOT NULL,
  organization_id TEXT NOT NULL REFERENCES organization(id) ON DELETE CASCADE,
  child_id TEXT NOT NULL REFERENCES children(id) ON DELETE CASCADE,
  family_id TEXT NOT NULL REFERENCES families(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'awaiting_parent',
  document_version TEXT NOT NULL,
  disclosure_version TEXT NOT NULL,
  document_snapshot_json TEXT NOT NULL,
  document_hash_sha256 TEXT NOT NULL,
  parent_sign_token_hash TEXT,
  parent_sign_token_expires_at TEXT,
  source_document_id TEXT,
  extraction_method TEXT,
  file_checklist_json TEXT,
  parent_signed_at TEXT,
  admin_signed_at TEXT,
  completed_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_enroll_env_org_child ON enrollment_envelopes(organization_id, child_id);
CREATE INDEX IF NOT EXISTS idx_enroll_env_org_status ON enrollment_envelopes(organization_id, status);
CREATE INDEX IF NOT EXISTS idx_enroll_env_token ON enrollment_envelopes(parent_sign_token_hash);

CREATE TABLE IF NOT EXISTS enrollment_signatures (
  id TEXT PRIMARY KEY NOT NULL,
  organization_id TEXT NOT NULL REFERENCES organization(id) ON DELETE CASCADE,
  envelope_id TEXT NOT NULL REFERENCES enrollment_envelopes(id) ON DELETE CASCADE,
  child_id TEXT NOT NULL REFERENCES children(id) ON DELETE CASCADE,
  signer_role TEXT NOT NULL,
  signer_user_id TEXT,
  signed_name TEXT NOT NULL,
  signer_relationship_or_title TEXT NOT NULL,
  signer_email TEXT,
  signer_phone TEXT,
  signature_method TEXT NOT NULL,
  signature_data TEXT NOT NULL,
  esign_consent_accepted INTEGER NOT NULL DEFAULT 1,
  esign_consent_version TEXT NOT NULL,
  esign_consent_accepted_at TEXT NOT NULL,
  attestation_text TEXT NOT NULL,
  emergency_transport_choice TEXT,
  document_hash_sha256 TEXT NOT NULL,
  signature_seal_sha256 TEXT NOT NULL,
  ip_address TEXT NOT NULL,
  user_agent TEXT NOT NULL,
  signed_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_enroll_sig_org_env ON enrollment_signatures(organization_id, envelope_id);
CREATE INDEX IF NOT EXISTS idx_enroll_sig_org_child ON enrollment_signatures(organization_id, child_id);

CREATE TABLE IF NOT EXISTS enrollment_signature_events (
  id TEXT PRIMARY KEY NOT NULL,
  organization_id TEXT NOT NULL REFERENCES organization(id) ON DELETE CASCADE,
  envelope_id TEXT NOT NULL REFERENCES enrollment_envelopes(id) ON DELETE CASCADE,
  child_id TEXT NOT NULL REFERENCES children(id) ON DELETE CASCADE,
  event_type TEXT NOT NULL,
  actor_role TEXT NOT NULL,
  actor_name TEXT NOT NULL,
  actor_user_id TEXT,
  ip_address TEXT NOT NULL,
  user_agent TEXT NOT NULL,
  document_hash_sha256 TEXT NOT NULL,
  metadata_json TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_enroll_ev_org_env ON enrollment_signature_events(organization_id, envelope_id, created_at);
CREATE INDEX IF NOT EXISTS idx_enroll_ev_org_child ON enrollment_signature_events(organization_id, child_id);
