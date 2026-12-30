-- Provider credentials and private destination paths stay in operator
-- storage. Rows carry only reviewed public metadata and durable authorization.
BEGIN;
CREATE TABLE extension_record_connections (
  connection_id UUID PRIMARY KEY,
  workspace_id VARCHAR NOT NULL,
  extension_id VARCHAR(160) NOT NULL,
  type_id VARCHAR(48) NOT NULL,
  owner_id VARCHAR NOT NULL,
  revision UUID NOT NULL,
  state VARCHAR(16) NOT NULL CHECK(state IN ('active','revoked','suspended')),
  scope_info JSONB NOT NULL,
  profile_hash VARCHAR(64) NOT NULL,
  consent JSONB NOT NULL,
  incoming_sequence BIGINT NOT NULL DEFAULT 0 CHECK(incoming_sequence >= 0),
  last_received_at TIMESTAMPTZ,
  last_sent_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  FOREIGN KEY (workspace_id,extension_id,type_id)
    REFERENCES extension_record_types ON DELETE CASCADE
);
CREATE INDEX extension_record_connections_owner ON extension_record_connections
  (workspace_id,extension_id,type_id,owner_id);
CREATE TABLE extension_connection_audit (
  connection_id UUID NOT NULL REFERENCES extension_record_connections ON DELETE CASCADE,
  revision UUID NOT NULL,
  actor_id VARCHAR NOT NULL,
  action VARCHAR(16) NOT NULL CHECK (action IN ('link','renew','revoke','suspend')),
  consent JSONB NOT NULL,
  policy_version UUID NOT NULL,
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(connection_id,revision)
);
CREATE INDEX extension_connection_audit_expiry ON extension_connection_audit (occurred_at);
CREATE TABLE extension_incoming_events (
  connection_id UUID NOT NULL REFERENCES extension_record_connections ON DELETE CASCADE,
  sequence BIGINT NOT NULL CHECK(sequence>0),
  event_id UUID NOT NULL,
  operation_id UUID NOT NULL,
  payload_hash VARCHAR(64) NOT NULL,
  received_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(connection_id,sequence),
  UNIQUE(connection_id,event_id)
);
CREATE INDEX extension_incoming_events_expiry ON extension_incoming_events(received_at);
COMMIT;
