ALTER TABLE intake_outbox ADD COLUMN IF NOT EXISTS claim_id UUID;
ALTER TABLE intake_outbox ADD COLUMN IF NOT EXISTS earliest_uploaded_at TIMESTAMPTZ;
