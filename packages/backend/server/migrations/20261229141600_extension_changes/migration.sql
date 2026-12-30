-- Keep commit receipts, history, and delivery work in the record transaction.
-- Sequence values stay internal. A reader resumes using the public event ID.
BEGIN;
CREATE TABLE extension_record_receipts (
  workspace_id VARCHAR NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  extension_id VARCHAR(160) NOT NULL,
  account_id VARCHAR NOT NULL,
  retry_key UUID NOT NULL,
  request_hash VARCHAR(64) NOT NULL,
  policy_version UUID NOT NULL,
  generation BIGINT NOT NULL,
  operation_id UUID NOT NULL UNIQUE,
  affected JSONB NOT NULL,
  outcome JSONB NOT NULL,
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(workspace_id,extension_id,account_id,retry_key)
);
CREATE INDEX extension_receipts_age ON extension_record_receipts(workspace_id,extension_id,recorded_at);

CREATE TABLE extension_record_events (
  position BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  event_id UUID NOT NULL UNIQUE,
  workspace_id VARCHAR NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  extension_id VARCHAR(160) NOT NULL,
  type_id VARCHAR(48) NOT NULL,
  record_id UUID NOT NULL,
  schema_version INTEGER NOT NULL,
  operation_id UUID NOT NULL,
  account_id VARCHAR NOT NULL,
  origin_id UUID,
  action VARCHAR(16) NOT NULL,
  occurred_at TIMESTAMPTZ NOT NULL,
  prior JSONB,
  current_value JSONB,
  CHECK(prior IS NOT NULL OR current_value IS NOT NULL)
);
CREATE INDEX extension_events_type ON extension_record_events(workspace_id,extension_id,type_id,position);
CREATE INDEX extension_events_row ON extension_record_events(workspace_id,extension_id,type_id,record_id,position);
CREATE INDEX extension_events_age ON extension_record_events(workspace_id,extension_id,occurred_at);

CREATE TABLE extension_change_outbox (
  event_id UUID PRIMARY KEY REFERENCES extension_record_events(event_id) ON DELETE CASCADE,
  available_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  attempts INTEGER NOT NULL DEFAULT 0,
  lease_id UUID,
  claimed_until TIMESTAMPTZ
);
CREATE INDEX extension_change_outbox_available ON extension_change_outbox(available_at);

CREATE TABLE extension_record_audit (
  workspace_id VARCHAR NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  extension_id VARCHAR(160) NOT NULL,
  account_id VARCHAR NOT NULL,
  type_id VARCHAR(48) NOT NULL,
  record_id UUID NOT NULL,
  operation_id UUID NOT NULL,
  event_id UUID NOT NULL PRIMARY KEY,
  action VARCHAR(16) NOT NULL,
  policy_version UUID NOT NULL,
  revision UUID NOT NULL,
  occurred_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX extension_audit_target ON extension_record_audit(workspace_id,extension_id,operation_id);
COMMIT;
