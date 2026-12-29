-- School-Age Break / Summer Tuition Rates & Center Break Calendar
-- Applied to local D1; run db:migrate:remote when deploying to production.

ALTER TABLE tenant_settings ADD COLUMN school_age_break_weekly_cents INTEGER NOT NULL DEFAULT 30000;

CREATE TABLE IF NOT EXISTS school_break_periods (
  id TEXT PRIMARY KEY NOT NULL,
  organization_id TEXT NOT NULL REFERENCES organization(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  start_date TEXT NOT NULL,
  end_date TEXT NOT NULL,
  weekly_rate_cents INTEGER,
  notes TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_school_breaks_org_dates ON school_break_periods(organization_id, start_date, end_date);
