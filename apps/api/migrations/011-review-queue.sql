CREATE TABLE IF NOT EXISTS review_items (
  sheet_id TEXT PRIMARY KEY,
  tournament_id TEXT NOT NULL,
  activity_id TEXT NOT NULL,
  team_id TEXT NOT NULL,
  blank_code TEXT NOT NULL,
  task_code TEXT NOT NULL,
  photo_id TEXT NOT NULL,
  submitted_at TIMESTAMPTZ NOT NULL,
  reviewer_id TEXT,
  leased_at TIMESTAMPTZ,
  lease_expires_at TIMESTAMPTZ,
  verdict TEXT CHECK (verdict IN ('correct', 'wrong')),
  checked_at TIMESTAMPTZ,
  CHECK ((leased_at IS NULL) = (lease_expires_at IS NULL)),
  CHECK (lease_expires_at IS NULL OR (reviewer_id IS NOT NULL AND verdict IS NULL)),
  CHECK ((verdict IS NULL AND checked_at IS NULL) OR (verdict IS NOT NULL AND checked_at IS NOT NULL AND reviewer_id IS NOT NULL))
);

CREATE INDEX IF NOT EXISTS review_items_queue ON review_items (tournament_id, submitted_at, sheet_id) WHERE verdict IS NULL;
CREATE INDEX IF NOT EXISTS review_items_held ON review_items (tournament_id, sheet_id)
  WHERE verdict IS NULL AND reviewer_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS review_items_checked ON review_items (tournament_id, checked_at, sheet_id) WHERE verdict IS NOT NULL;
CREATE INDEX IF NOT EXISTS review_items_team ON review_items (tournament_id, activity_id, team_id, submitted_at, sheet_id);

CREATE TABLE IF NOT EXISTS review_revocations (
  sheet_id TEXT NOT NULL REFERENCES review_items (sheet_id),
  reviewer_id TEXT NOT NULL,
  revoked_by TEXT NOT NULL,
  revoked_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (sheet_id, reviewer_id)
);
