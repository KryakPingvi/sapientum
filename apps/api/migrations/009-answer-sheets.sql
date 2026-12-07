CREATE TABLE IF NOT EXISTS answer_sheets (
  id TEXT PRIMARY KEY,
  tournament_id TEXT NOT NULL,
  activity_id TEXT NOT NULL,
  team_id TEXT NOT NULL,
  blank_code TEXT NOT NULL CHECK (length(blank_code) BETWEEN 1 AND 40 AND blank_code = btrim(blank_code)),
  task_code TEXT NOT NULL CHECK (length(task_code) BETWEEN 1 AND 40 AND task_code = btrim(task_code)),
  requested_by TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('awaiting-photo', 'submitted', 'rejected')),
  reserved_at TIMESTAMPTZ NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL CHECK (expires_at > reserved_at),
  photo_id TEXT,
  submitted_at TIMESTAMPTZ,
  rejected_at TIMESTAMPTZ,
  reject_reason TEXT CHECK (reject_reason IN ('reservation-expired', 'team-not-eligible', 'upload-outside-reservation')),
  CHECK (
    (state = 'awaiting-photo' AND photo_id IS NULL AND submitted_at IS NULL AND rejected_at IS NULL AND reject_reason IS NULL)
    OR (state = 'submitted' AND photo_id IS NOT NULL AND submitted_at IS NOT NULL AND rejected_at IS NULL AND reject_reason IS NULL)
    OR (state = 'rejected' AND submitted_at IS NULL AND rejected_at IS NOT NULL AND reject_reason IS NOT NULL)
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS answer_sheets_live_blank
  ON answer_sheets (tournament_id, activity_id, team_id, task_code, blank_code) WHERE state <> 'rejected';
CREATE INDEX IF NOT EXISTS answer_sheets_team_history
  ON answer_sheets (tournament_id, activity_id, team_id, reserved_at, id) WHERE state <> 'rejected';
CREATE INDEX IF NOT EXISTS answer_sheets_requester
  ON answer_sheets (tournament_id, requested_by, reserved_at DESC, id DESC);
