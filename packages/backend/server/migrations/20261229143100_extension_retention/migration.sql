-- Indexed expiry in worker-sized chunks. The history API checks the same
-- deadlines even when the worker is stopped.
BEGIN;
CREATE INDEX extension_history_expiry ON extension_record_events(occurred_at);
CREATE INDEX extension_audit_expiry ON extension_record_audit(occurred_at);
CREATE INDEX extension_receipt_expiry ON extension_record_receipts(recorded_at);
CREATE TABLE extension_record_event_days (
  workspace_id VARCHAR NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  extension_id VARCHAR(160) NOT NULL,
  day DATE NOT NULL,
  writes INTEGER NOT NULL,
  PRIMARY KEY(workspace_id,extension_id,day)
);
CREATE INDEX extension_days_expiry ON extension_record_event_days(day);
INSERT INTO extension_record_event_days(workspace_id, extension_id, day, writes)
  SELECT workspace_id,extension_id,(occurred_at AT TIME ZONE 'UTC')::date,count(*)::integer
  FROM extension_record_events WHERE occurred_at >= now() - INTERVAL '31 days'
  GROUP BY 1,2,3;
COMMIT;
