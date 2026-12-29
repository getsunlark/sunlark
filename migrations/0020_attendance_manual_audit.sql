-- Manager Scholar Attendance Logging & Audit Trail
-- Applied to local D1; apply to remote D1 before/with deployment.

ALTER TABLE attendance_logs ADD COLUMN logged_by TEXT;
ALTER TABLE attendance_logs ADD COLUMN updated_by TEXT;
ALTER TABLE attendance_logs ADD COLUMN updated_at TEXT;
