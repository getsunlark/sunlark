-- 0014: Center default weekly included hours (45h) + per-child rate and included hours overrides
ALTER TABLE tenant_settings ADD COLUMN weekly_included_hours INTEGER NOT NULL DEFAULT 45;
ALTER TABLE children ADD COLUMN custom_weekly_cents INTEGER;
ALTER TABLE children ADD COLUMN custom_hourly_cents INTEGER;
ALTER TABLE children ADD COLUMN weekly_included_hours INTEGER;
