-- A removed UUID must never designate a different record after a delayed
-- import or update. Keep identity only, with no field contents.
BEGIN;
CREATE TABLE extension_record_removed (
 workspace_id VARCHAR NOT NULL,
 extension_id VARCHAR(160) NOT NULL,
 type_id VARCHAR(48) NOT NULL,
 record_id UUID NOT NULL,
 removed_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(workspace_id,extension_id,type_id,record_id),
 FOREIGN KEY(workspace_id,extension_id,type_id)
   REFERENCES extension_record_types ON DELETE CASCADE
);
CREATE INDEX extension_staged_expiry ON extension_record_files(expires_at)
  WHERE expires_at IS NOT NULL;
COMMIT;
