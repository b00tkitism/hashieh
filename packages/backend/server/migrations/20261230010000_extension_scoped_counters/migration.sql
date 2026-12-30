-- The sequence heads outlive individual records. A backup must include both
-- these heads and the immutable original assignments on the records.
BEGIN;
CREATE TABLE extension_scope_counters (
  workspace_id VARCHAR NOT NULL,
  extension_id VARCHAR(160) NOT NULL,
  type_id VARCHAR(48) NOT NULL,
  scope_key VARCHAR(48) NOT NULL,
  counter_key VARCHAR(48) NOT NULL,
  issued BIGINT NOT NULL CHECK (issued BETWEEN 1 AND 1000000),
  PRIMARY KEY (workspace_id, extension_id, type_id, scope_key, counter_key),
  FOREIGN KEY (workspace_id, extension_id, type_id)
    REFERENCES extension_record_types ON DELETE CASCADE
);
ALTER TABLE extension_records ADD COLUMN counter_assignment JSONB;
COMMIT;
