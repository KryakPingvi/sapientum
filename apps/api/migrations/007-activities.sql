CREATE TABLE IF NOT EXISTS activities (
  id TEXT PRIMARY KEY,
  tournament_id TEXT NOT NULL,
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 200 AND name = btrim(name)),
  type TEXT NOT NULL CHECK (type IN ('bonuses', 'domino', 'crosses')),
  status TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL,
  created_by TEXT NOT NULL,
  UNIQUE (id, type),
  CONSTRAINT activities_status CHECK (status IN ('draft'))
);

CREATE INDEX IF NOT EXISTS activities_tournament ON activities (tournament_id, id);

CREATE TABLE IF NOT EXISTS activity_tasks (
  activity_id TEXT NOT NULL,
  activity_type TEXT NOT NULL,
  code TEXT NOT NULL,
  position SMALLINT NOT NULL,
  statement TEXT CHECK (length(statement) BETWEEN 1 AND 4000),
  answer TEXT CHECK (length(answer) BETWEEN 1 AND 1000),
  version INTEGER NOT NULL CHECK (version >= 1),
  PRIMARY KEY (activity_id, code),
  UNIQUE (activity_id, position),
  FOREIGN KEY (activity_id, activity_type) REFERENCES activities (id, type),
  CHECK ((statement IS NULL) = (answer IS NULL)),
  CHECK (
    (activity_type = 'bonuses' AND code ~ '^[3-5]-[1-8]$')
    OR (activity_type = 'domino' AND code ~ '^[0-6]-[0-6]$' AND substr(code, 1, 1) >= substr(code, 3, 1))
    OR (activity_type = 'crosses' AND code ~ '^[A-E][1-5]$')
  )
);
