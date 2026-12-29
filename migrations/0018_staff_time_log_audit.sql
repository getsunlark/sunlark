-- Manager Staff Hours Logging & Timeclock Audit Trail
-- Applied to local D1; apply to remote D1 before/with deployment.

ALTER TABLE employee_time_logs ADD COLUMN source TEXT NOT NULL DEFAULT 'kiosk';
ALTER TABLE employee_time_logs ADD COLUMN logged_by TEXT;
ALTER TABLE employee_time_logs ADD COLUMN updated_by TEXT;
ALTER TABLE employee_time_logs ADD COLUMN updated_at TEXT;
