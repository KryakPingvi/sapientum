ALTER TABLE activities
  DROP CONSTRAINT IF EXISTS activities_status,
  ADD CONSTRAINT activities_status CHECK (status IN ('draft', 'planned', 'running', 'finished'));

ALTER TABLE activities ADD COLUMN IF NOT EXISTS bonuses JSONB;

ALTER TABLE activities
  DROP CONSTRAINT IF EXISTS activities_bonuses,
  ADD CONSTRAINT activities_bonuses CHECK (
    (type = 'bonuses' OR bonuses IS NULL) AND (bonuses IS NULL OR jsonb_typeof(bonuses) = 'array')
  );
