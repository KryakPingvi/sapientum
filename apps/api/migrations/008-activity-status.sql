ALTER TABLE activities
  DROP CONSTRAINT IF EXISTS activities_status,
  ADD CONSTRAINT activities_status CHECK (status IN ('draft', 'planned', 'running'));

CREATE TABLE IF NOT EXISTS activity_journal (
  seq BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  activity_id TEXT NOT NULL REFERENCES activities (id),
  actor_id TEXT NOT NULL,
  at TIMESTAMPTZ NOT NULL,
  from_status TEXT NOT NULL,
  to_status TEXT NOT NULL,
  CHECK (from_status <> to_status)
);

CREATE INDEX IF NOT EXISTS activity_journal_activity ON activity_journal (activity_id, seq);
