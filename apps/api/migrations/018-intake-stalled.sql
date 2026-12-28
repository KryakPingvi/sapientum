ALTER TABLE intake_outbox ADD COLUMN IF NOT EXISTS stalled_at TIMESTAMPTZ;

DROP INDEX IF EXISTS intake_outbox_due;
CREATE INDEX intake_outbox_due ON intake_outbox (next_attempt_at, photo_id) WHERE stalled_at IS NULL;
CREATE INDEX IF NOT EXISTS intake_outbox_stalled ON intake_outbox (stalled_at, photo_id) WHERE stalled_at IS NOT NULL;
