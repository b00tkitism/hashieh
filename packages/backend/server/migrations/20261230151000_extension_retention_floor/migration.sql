-- Existing types cannot claim evidence from beyond the former 30-day
-- horizon. Newly prepared types have a separate history_since watermark.
BEGIN;
ALTER TABLE extension_record_types
  ADD COLUMN retention_floor TIMESTAMPTZ NOT NULL
    DEFAULT (statement_timestamp() - interval '720 hours');
ALTER TABLE extension_record_types ALTER COLUMN retention_floor SET DEFAULT 'epoch';
CREATE INDEX extension_job_event_recovery ON extension_jobs(source_event)
  WHERE source_event IS NOT NULL AND state IN ('waiting','running');
CREATE INDEX extension_schedule_event_replay
  ON extension_schedules(workspace_id,extension_id,type_id,event_cursor,replay_to)
  WHERE replay_to IS NOT NULL AND state='active';
COMMIT;
