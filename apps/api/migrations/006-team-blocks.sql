CREATE TABLE IF NOT EXISTS team_blocks (
  id TEXT PRIMARY KEY,
  team_id TEXT NOT NULL REFERENCES teams (id),
  reason TEXT NOT NULL CHECK (reason IN ('violation', 'gadget')),
  blocked_at TIMESTAMPTZ NOT NULL,
  blocked_by TEXT NOT NULL,
  unblocked_at TIMESTAMPTZ,
  unblocked_by TEXT,
  CHECK ((unblocked_at IS NULL AND unblocked_by IS NULL)
    OR (unblocked_at IS NOT NULL AND unblocked_by IS NOT NULL AND unblocked_at >= blocked_at))
);

CREATE UNIQUE INDEX IF NOT EXISTS team_blocks_active ON team_blocks (team_id) WHERE unblocked_at IS NULL;
CREATE INDEX IF NOT EXISTS team_blocks_history ON team_blocks (team_id, blocked_at);
