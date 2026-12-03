CREATE TABLE IF NOT EXISTS intake_photos (
  id TEXT PRIMARY KEY,
  sheet_id TEXT NOT NULL UNIQUE,
  bytes BYTEA NOT NULL CHECK (octet_length(bytes) BETWEEN 3 AND 3145728),
  state TEXT NOT NULL CHECK (state IN ('pending', 'accepted', 'rejected')),
  uploaded_at TIMESTAMPTZ NOT NULL,
  settled_at TIMESTAMPTZ,
  CHECK ((state = 'pending') = (settled_at IS NULL))
);

CREATE TABLE IF NOT EXISTS intake_outbox (
  photo_id TEXT PRIMARY KEY REFERENCES intake_photos (id),
  sheet_id TEXT NOT NULL,
  uploaded_at TIMESTAMPTZ NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at TIMESTAMPTZ NOT NULL,
  last_error TEXT
);

CREATE INDEX IF NOT EXISTS intake_outbox_due ON intake_outbox (next_attempt_at, photo_id);
