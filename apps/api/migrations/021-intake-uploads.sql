CREATE TABLE IF NOT EXISTS intake_uploads (
  id TEXT PRIMARY KEY,
  sheet_id TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS intake_uploads_sheet ON intake_uploads (sheet_id);
CREATE INDEX IF NOT EXISTS intake_uploads_expiry ON intake_uploads (expires_at);
