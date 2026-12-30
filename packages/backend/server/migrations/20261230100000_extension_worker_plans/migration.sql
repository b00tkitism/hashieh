-- Extend the enrolled schedule and job rows. Event cursors stay private.
-- The structured-record transaction writes both the event and its position.
BEGIN;

ALTER TABLE extension_schedules
  ADD COLUMN plan_kind VARCHAR(8) CHECK (plan_kind IN ('event','batch')),
  ADD COLUMN event_cursor BIGINT,
  ADD COLUMN replay_to BIGINT,
  ADD COLUMN scanned_at TIMESTAMPTZ,
  ADD CONSTRAINT extension_schedule_cursor CHECK (
    (event_cursor IS NOT NULL) = (plan_kind IS NOT DISTINCT FROM 'event')
  );
CREATE INDEX extension_schedules_scan ON extension_schedules(scanned_at NULLS FIRST, id)
  WHERE state='active' AND plan_kind='event';

-- Only server-triggered mutations carry this stamp. Public origin markers
-- are supplied by clients and cannot safely enforce the recursion bound.
ALTER TABLE extension_record_events ADD COLUMN triggered BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE extension_jobs
  ADD COLUMN source_event UUID,
  ADD COLUMN total INTEGER NOT NULL DEFAULT 0 CHECK(total BETWEEN 0 AND 128),
  ADD COLUMN completed INTEGER NOT NULL DEFAULT 0 CHECK(completed BETWEEN 0 AND total),
  ADD COLUMN chunk_index INTEGER NOT NULL DEFAULT 0 CHECK(chunk_index BETWEEN 0 AND 16),
  ADD COLUMN chunk_key UUID,
  DROP CONSTRAINT extension_jobs_schedule_id_due_at_key;
-- Multiple changes in one transaction can have the same timestamp.
CREATE UNIQUE INDEX extension_jobs_time_slot ON extension_jobs(schedule_id,due_at)
  WHERE source_event IS NULL;
CREATE UNIQUE INDEX extension_jobs_event ON extension_jobs(schedule_id,source_event)
  WHERE source_event IS NOT NULL;

CREATE TABLE extension_job_chunks (
  job_id UUID NOT NULL REFERENCES extension_jobs(id) ON DELETE CASCADE,
  ordinal INTEGER NOT NULL CHECK(ordinal BETWEEN 1 AND 16),
  operation_id UUID NOT NULL UNIQUE,
  retry_key UUID NOT NULL UNIQUE,
  completed INTEGER NOT NULL CHECK(completed BETWEEN 1 AND 128),
  committed_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (job_id,ordinal)
);
COMMIT;
