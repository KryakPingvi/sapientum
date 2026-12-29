-- Existing reservations retain their historical (reserved_at, id) order.
-- Only new inserts, including those by older replicas, allocate a sequence number.
ALTER TABLE answer_sheets ADD COLUMN IF NOT EXISTS reservation_seq BIGINT;
CREATE SEQUENCE IF NOT EXISTS answer_sheets_reservation_seq OWNED BY answer_sheets.reservation_seq;
ALTER TABLE answer_sheets ALTER COLUMN reservation_seq SET DEFAULT nextval('answer_sheets_reservation_seq');

DROP INDEX IF EXISTS answer_sheets_team_history;
CREATE INDEX answer_sheets_team_history
  ON answer_sheets (tournament_id, activity_id, team_id, reservation_seq NULLS FIRST, reserved_at, id)
  WHERE state <> 'rejected';
