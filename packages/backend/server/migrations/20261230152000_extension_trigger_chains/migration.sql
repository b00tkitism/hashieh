-- Admission, changes, notification/request intents, and the next generation
-- of work share one transaction. Historical trigger runs remain unlinked.
BEGIN;
ALTER TABLE extension_jobs ADD COLUMN chain JSONB
  CHECK (chain IS NULL OR (source_event IS NOT NULL AND jsonb_typeof(chain)='object'));
CREATE INDEX extension_job_chain ON extension_jobs((chain->>'execution'))
  WHERE chain IS NOT NULL;
COMMIT;
