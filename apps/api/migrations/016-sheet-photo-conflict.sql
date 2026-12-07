ALTER TABLE answer_sheets
  DROP CONSTRAINT IF EXISTS answer_sheets_reject_reason_check,
  ADD CONSTRAINT answer_sheets_reject_reason_check CHECK (
    reject_reason IN (
      'reservation-expired',
      'team-not-eligible',
      'upload-outside-reservation',
      'activity-finished',
      'photo-conflict'
    )
  );
