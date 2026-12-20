ALTER TABLE activity_tasks
  ADD COLUMN bank_task_id TEXT,
  ADD CONSTRAINT activity_tasks_bank_task UNIQUE (bank_task_id) DEFERRABLE INITIALLY DEFERRED,
  ADD CONSTRAINT activity_tasks_bank_content CHECK (bank_task_id IS NULL OR statement IS NOT NULL);
