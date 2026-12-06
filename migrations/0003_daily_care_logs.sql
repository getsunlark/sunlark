-- Daily Classroom Care Logs (Meals/Bottles, Diapers/Potty, Naps, Medication, Classroom Notes)
-- Supports Ohio OAC 5180:2-12-23 daily parent communication for infants, toddlers, and scholars.
CREATE TABLE IF NOT EXISTS daily_care_logs (
  id TEXT PRIMARY KEY NOT NULL,
  organization_id TEXT NOT NULL REFERENCES organization(id) ON DELETE CASCADE,
  child_id TEXT NOT NULL REFERENCES children(id) ON DELETE CASCADE,
  service_date TEXT NOT NULL,
  logged_at TEXT NOT NULL,
  category TEXT NOT NULL,
  summary TEXT NOT NULL,
  logged_by TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_care_org_date ON daily_care_logs(organization_id, service_date);
