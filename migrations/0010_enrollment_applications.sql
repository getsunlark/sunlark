-- Full Child Enrollment Application Packet (Ohio DCY 01234 Rev. 12/2025 & multistate equivalent)
-- Stores all 11 parent sections, Section 12 Director File Check, and Section 13 Annual Review Log.

CREATE TABLE IF NOT EXISTS enrollment_applications (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL REFERENCES organization(id) ON DELETE CASCADE,
  child_id TEXT NOT NULL REFERENCES children(id) ON DELETE CASCADE,
  family_id TEXT NOT NULL REFERENCES families(id) ON DELETE CASCADE,
  packet_json TEXT NOT NULL,
  file_check_json TEXT,
  admin_reviewer_name TEXT,
  admin_reviewed_at TEXT,
  annual_review_log_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_enroll_apps_org_child ON enrollment_applications(organization_id, child_id);
CREATE INDEX IF NOT EXISTS idx_enroll_apps_org_created ON enrollment_applications(organization_id, created_at);
