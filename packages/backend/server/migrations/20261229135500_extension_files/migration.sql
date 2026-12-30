-- Record files do not enter document or workspace blob storage. The owning
-- field and current record are checked under the same lock as record writes.
BEGIN;
CREATE TABLE extension_record_files (
  workspace_id VARCHAR NOT NULL,
  extension_id VARCHAR(160) NOT NULL,
  type_id VARCHAR(48) NOT NULL,
  file_id UUID NOT NULL,
  record_id UUID NOT NULL,
  field_id VARCHAR(48) NOT NULL,
  actor_id VARCHAR NOT NULL,
  enrollment_id UUID NOT NULL,
  policy_revision UUID NOT NULL,
  permission_generation BIGINT NOT NULL,
  expires_at TIMESTAMPTZ,
  mime VARCHAR(128) NOT NULL,
  content BYTEA NOT NULL CHECK (octet_length(content) BETWEEN 1 AND 2097152),
  PRIMARY KEY (workspace_id, extension_id, type_id, file_id),
  FOREIGN KEY (workspace_id, extension_id, type_id)
    REFERENCES extension_record_types ON DELETE CASCADE
);

-- A staged file expires unless a record change links it. A replaced file
-- briefly re-enters staging to allow a reviewed undo by that same actor.
CREATE UNIQUE INDEX extension_record_files_live
  ON extension_record_files(workspace_id, extension_id, type_id, record_id, field_id)
  WHERE expires_at IS NULL;
CREATE INDEX extension_record_files_expiry
  ON extension_record_files(workspace_id, extension_id, type_id, expires_at)
  WHERE expires_at IS NOT NULL;
COMMIT;
