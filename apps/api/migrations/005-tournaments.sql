CREATE TABLE IF NOT EXISTS tournaments (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 200 AND name = btrim(name)),
  status TEXT NOT NULL
    CHECK (status IN ('draft', 'registration-opened', 'registration-closed', 'started', 'finished')),
  version INTEGER NOT NULL CHECK (version >= 1),
  created_at TIMESTAMPTZ NOT NULL,
  status_changed_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS tournament_transitions (
  tournament_id TEXT NOT NULL REFERENCES tournaments (id),
  version INTEGER NOT NULL CHECK (version >= 2),
  from_status TEXT NOT NULL,
  to_status TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (tournament_id, version),
  CHECK ((from_status, to_status) IN (
    ('draft', 'registration-opened'),
    ('registration-opened', 'registration-closed'),
    ('registration-closed', 'registration-opened'),
    ('registration-closed', 'started'),
    ('started', 'finished')
  ))
);
