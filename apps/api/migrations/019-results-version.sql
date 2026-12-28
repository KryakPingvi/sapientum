CREATE TABLE IF NOT EXISTS results_versions (
  tournament_id TEXT PRIMARY KEY,
  version INTEGER NOT NULL
);

CREATE OR REPLACE FUNCTION raise_results_version() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  changed TEXT;
BEGIN
  IF TG_TABLE_NAME = 'team_blocks' THEN
    SELECT tournament_id INTO changed FROM teams WHERE id = (COALESCE(NEW, OLD)).team_id;
  ELSE
    changed := (COALESCE(NEW, OLD)).tournament_id;
  END IF;
  IF changed IS NOT NULL THEN
    INSERT INTO results_versions AS v (tournament_id, version) VALUES (changed, 1)
    ON CONFLICT (tournament_id) DO UPDATE SET version = v.version + 1;
  END IF;
  RETURN NULL;
END $$;

CREATE CONSTRAINT TRIGGER team_scores_results_version AFTER INSERT OR UPDATE OR DELETE ON team_scores
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION raise_results_version();
CREATE CONSTRAINT TRIGGER teams_results_version
  AFTER INSERT OR UPDATE OF status, name, organization OR DELETE ON teams
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION raise_results_version();
CREATE CONSTRAINT TRIGGER team_blocks_results_version AFTER INSERT OR UPDATE OR DELETE ON team_blocks
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION raise_results_version();
CREATE CONSTRAINT TRIGGER activities_results_version AFTER INSERT OR UPDATE OF status, type OR DELETE ON activities
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION raise_results_version();
