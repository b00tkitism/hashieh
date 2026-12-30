-- Each service connection is already pinned to one tenant, release owner,
-- extension and type. Deletion retains the pair as a tombstone until retirement.
BEGIN;
CREATE TABLE extension_connection_bindings (
  connection_id uuid NOT NULL REFERENCES extension_record_connections ON DELETE CASCADE,
  enrollment_id uuid NOT NULL,
  schema_version integer NOT NULL CHECK (schema_version>0),
  record_id uuid NOT NULL,
  external_id varchar(192) NOT NULL,
  remote_revision bigint NOT NULL CHECK (remote_revision>=0),
  local_revision uuid NOT NULL,
  position bigint NOT NULL CHECK (position>=0),
  token uuid NOT NULL,
  removed boolean NOT NULL DEFAULT false,
  awaiting boolean NOT NULL DEFAULT false,
  pending jsonb,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(connection_id, record_id),
  UNIQUE(connection_id, external_id),
  CHECK (NOT (removed AND (awaiting OR pending IS NOT NULL)))
);
CREATE INDEX extension_connection_conflicts ON extension_connection_bindings(connection_id)
 WHERE pending IS NOT NULL;
ALTER TABLE extension_incoming_events ADD COLUMN conflicted boolean NOT NULL DEFAULT false;
CREATE INDEX extension_incoming_origin ON extension_incoming_events (connection_id,operation_id);
COMMIT;
