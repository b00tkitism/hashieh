BEGIN;
CREATE TABLE extension_record_references (
  workspace_id VARCHAR NOT NULL,
  extension_id VARCHAR(160) NOT NULL,
  type_id VARCHAR(48) NOT NULL,
  record_id UUID NOT NULL,
  field_id VARCHAR(48) NOT NULL,
  target_type VARCHAR(48) NOT NULL,
  target_id UUID NOT NULL,
  PRIMARY KEY(workspace_id,extension_id,type_id,record_id,field_id),
  FOREIGN KEY(workspace_id,extension_id,type_id,record_id)
    REFERENCES extension_records ON DELETE CASCADE,
  FOREIGN KEY(workspace_id,extension_id,target_type,target_id)
    REFERENCES extension_records DEFERRABLE INITIALLY DEFERRED
);
CREATE INDEX extension_record_references_inverse
  ON extension_record_references(workspace_id,extension_id,target_type,target_id,type_id,field_id,record_id);
COMMIT;
