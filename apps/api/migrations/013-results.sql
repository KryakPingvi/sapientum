CREATE TABLE IF NOT EXISTS team_scores (
  activity_id TEXT NOT NULL,
  team_id TEXT NOT NULL,
  tournament_id TEXT NOT NULL,
  points INTEGER NOT NULL,
  tasks JSONB NOT NULL CHECK (jsonb_typeof(tasks) = 'array'),
  PRIMARY KEY (activity_id, team_id)
);
