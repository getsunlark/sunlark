-- Mobile Camera Compliance Evidence for Safety Drills (OAC 5180:2-12-16)
-- & Confidential DCY 01299 Incident Reports (Encrypted in R2, Director-only viewing)
-- Applied to local D1; coordinator applies to remote D1.

ALTER TABLE safety_drills ADD COLUMN evidence_r2_key TEXT;
ALTER TABLE safety_drills ADD COLUMN evidence_mime TEXT;
ALTER TABLE safety_drills ADD COLUMN evidence_size_bytes INTEGER NOT NULL DEFAULT 0;

ALTER TABLE child_incident_logs ADD COLUMN evidence_r2_key TEXT;
ALTER TABLE child_incident_logs ADD COLUMN evidence_mime TEXT;
ALTER TABLE child_incident_logs ADD COLUMN evidence_size_bytes INTEGER NOT NULL DEFAULT 0;
ALTER TABLE child_incident_logs ADD COLUMN evidence_policy_acknowledged INTEGER NOT NULL DEFAULT 0;
