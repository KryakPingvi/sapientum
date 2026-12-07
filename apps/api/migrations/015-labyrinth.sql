ALTER TABLE activities
  DROP CONSTRAINT IF EXISTS activities_type_check,
  DROP CONSTRAINT IF EXISTS activities_type,
  ADD CONSTRAINT activities_type CHECK (type IN ('bonuses', 'domino', 'crosses', 'labyrinth'));

ALTER TABLE activity_tasks
  DROP CONSTRAINT IF EXISTS activity_tasks_check1,
  DROP CONSTRAINT IF EXISTS activity_tasks_code,
  ADD CONSTRAINT activity_tasks_code CHECK (
    (activity_type = 'bonuses' AND code ~ '^[3-5]-[1-8]$')
    OR (activity_type = 'domino' AND code ~ '^[0-6]-[0-6]$' AND substr(code, 1, 1) >= substr(code, 3, 1))
    OR (activity_type IN ('crosses', 'labyrinth') AND code ~ '^[A-E][1-5]$')
  );
