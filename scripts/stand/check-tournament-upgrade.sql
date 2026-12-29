-- Offline only. A status change does not revoke signed tickets on the intake copies.
DO $check$
DECLARE
  last_expiry timestamptz;
BEGIN
  LOCK TABLE answer_sheets, activities, activity_journal IN SHARE MODE NOWAIT;
  SELECT max(expires_at) INTO last_expiry FROM answer_sheets;
  IF last_expiry >= clock_timestamp() THEN
    RAISE EXCEPTION 'Upload window still open until % (tournament DB clock)', last_expiry;
  END IF;
END $check$;
