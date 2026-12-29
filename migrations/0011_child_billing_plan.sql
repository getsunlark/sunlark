-- 0011: Per-child billing plan ('weekly' = weekly flat rate + hourly for extra hours over signed schedule; 'hourly' = drop-in hourly only)
ALTER TABLE children ADD COLUMN billing_plan TEXT;
