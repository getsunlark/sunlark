-- Ohio DCY Compliance (Safety Drills, DCY 01305 Medical Statements, DCY 01236 Health Care Plans, SUTQ Screenings)
-- & 2-Way Family Messaging + Care Log Reactions
-- Applied to local D1; coordinator applies to remote D1.

CREATE TABLE IF NOT EXISTS safety_drills (
  id TEXT PRIMARY KEY NOT NULL,
  organization_id TEXT NOT NULL REFERENCES organization(id) ON DELETE CASCADE,
  drill_type TEXT NOT NULL,
  drill_date TEXT NOT NULL,
  drill_time TEXT NOT NULL,
  children_count INTEGER NOT NULL DEFAULT 0,
  staff_count INTEGER NOT NULL DEFAULT 0,
  duration_seconds INTEGER,
  conducted_by TEXT NOT NULL,
  notes TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_safety_drills_org_date ON safety_drills(organization_id, drill_date);

CREATE TABLE IF NOT EXISTS family_messages (
  id TEXT PRIMARY KEY NOT NULL,
  organization_id TEXT NOT NULL REFERENCES organization(id) ON DELETE CASCADE,
  family_id TEXT NOT NULL REFERENCES families(id) ON DELETE CASCADE,
  child_id TEXT REFERENCES children(id) ON DELETE SET NULL,
  sender_role TEXT NOT NULL,
  sender_name TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_family_messages_org_fam ON family_messages(organization_id, family_id, created_at);

CREATE TABLE IF NOT EXISTS care_log_reactions (
  id TEXT PRIMARY KEY NOT NULL,
  organization_id TEXT NOT NULL REFERENCES organization(id) ON DELETE CASCADE,
  care_log_id TEXT NOT NULL REFERENCES daily_care_logs(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
  user_name TEXT NOT NULL,
  reaction TEXT NOT NULL DEFAULT 'heart',
  created_at TEXT NOT NULL,
  UNIQUE(care_log_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_care_reactions_org_log ON care_log_reactions(organization_id, care_log_id);

ALTER TABLE children ADD COLUMN medical_statement_expires_at TEXT;
ALTER TABLE children ADD COLUMN has_health_care_plan_01236 INTEGER NOT NULL DEFAULT 0;
ALTER TABLE children ADD COLUMN sutq_screening_due_at TEXT;
