-- Offline only. On releases before #41 there is no intake_uploads table.
DO $check$
BEGIN
  LOCK TABLE intake_outbox, intake_photos IN SHARE MODE NOWAIT;
  IF to_regclass('intake_uploads') IS NOT NULL THEN
    LOCK TABLE intake_uploads IN SHARE MODE NOWAIT;
    IF EXISTS (SELECT FROM intake_uploads) THEN
      RAISE EXCEPTION 'Unfinished uploads';
    END IF;
  END IF;
  IF EXISTS (SELECT FROM intake_outbox) OR EXISTS (SELECT FROM intake_photos WHERE state = 'pending') THEN
    RAISE EXCEPTION 'Unsettled photo deliveries';
  END IF;
END $check$;
