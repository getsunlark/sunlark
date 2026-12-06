-- Brightwheel / ParentSquare-style Family Circle & Invites (Co-Parents + Family Viewers)
CREATE TABLE IF NOT EXISTS family_members (
  id TEXT PRIMARY KEY NOT NULL,
  organization_id TEXT NOT NULL REFERENCES organization(id) ON DELETE CASCADE,
  family_id TEXT NOT NULL REFERENCES families(id) ON DELETE CASCADE,
  user_id TEXT REFERENCES user(id) ON DELETE SET NULL,
  full_name TEXT NOT NULL,
  relationship TEXT NOT NULL,
  email TEXT,
  phone TEXT,
  access_level TEXT NOT NULL DEFAULT 'family_viewer',
  invite_token TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'pending',
  invited_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  accepted_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_fm_org_family ON family_members(organization_id, family_id);
CREATE INDEX IF NOT EXISTS idx_fm_org_user ON family_members(organization_id, user_id);
