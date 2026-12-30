-- One resumable validation cursor per type. Live rows and the transition
-- ledger publish in one transaction. Historical events retain their schema.
BEGIN;
CREATE TABLE extension_record_migrations (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  workspace_id VARCHAR NOT NULL,
  extension_id VARCHAR(160) NOT NULL,
  type_id VARCHAR(48) NOT NULL,
  actor_id VARCHAR NOT NULL,
  enrollment_id UUID NOT NULL,
  policy_version UUID NOT NULL,
  permission_generation BIGINT NOT NULL,
  package_digest VARCHAR(71) NOT NULL,
  package_version VARCHAR(128) NOT NULL,
  direction VARCHAR(8) NOT NULL CHECK (direction IN ('upgrade', 'rollback')),
  from_version INTEGER NOT NULL CHECK (from_version > 0),
  to_version INTEGER NOT NULL CHECK (to_version > 0),
  from_schema VARCHAR(64) NOT NULL,
  to_schema VARCHAR(64) NOT NULL,
  renames JSONB NOT NULL,
  source_stamp VARCHAR(64) NOT NULL,
  target_stamp VARCHAR(64),
  plan_hash VARCHAR(64) NOT NULL,
  cursor_id UUID,
  validated INTEGER NOT NULL CHECK (validated >= 0),
  total INTEGER NOT NULL CHECK (total BETWEEN 0 AND 10000),
  started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at TIMESTAMPTZ,
  CHECK (validated <= total),
  CHECK ((finished_at IS NULL) = (target_stamp IS NULL)),
  CHECK (finished_at IS NULL OR validated = total),
  FOREIGN KEY (workspace_id, extension_id, type_id)
    REFERENCES extension_record_types ON DELETE CASCADE
);

CREATE UNIQUE INDEX extension_record_migrations_pending
  ON extension_record_migrations (workspace_id, extension_id, type_id)
  WHERE finished_at IS NULL;

CREATE INDEX extension_record_migrations_ledger
  ON extension_record_migrations (workspace_id, extension_id, type_id, id DESC)
  WHERE finished_at IS NOT NULL;
COMMIT;
