-- No connection credentials. Each owner and enrolled type has a separate
-- cursor for every source. A source's stable UUID is also its event origin.
BEGIN;
CREATE TABLE extension_record_checkpoints (
  workspace_id VARCHAR NOT NULL,
  extension_id VARCHAR(160) NOT NULL,
  type_id VARCHAR(48) NOT NULL,
  enrollment_id UUID NOT NULL,
  schema_version INTEGER NOT NULL CHECK (schema_version > 0),
  owner_id VARCHAR NOT NULL,
  source_id VARCHAR(48) COLLATE "C" NOT NULL,
  origin_id UUID NOT NULL,
  revision UUID NOT NULL,
  last_cursor VARCHAR(1024),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, extension_id, type_id, enrollment_id, schema_version, owner_id, source_id),
  UNIQUE (workspace_id, extension_id, type_id, origin_id),
  FOREIGN KEY (workspace_id, extension_id, type_id)
    REFERENCES extension_record_types ON DELETE CASCADE
);

CREATE TABLE extension_record_mappings (
  workspace_id VARCHAR NOT NULL,
  extension_id VARCHAR(160) NOT NULL,
  type_id VARCHAR(48) NOT NULL,
  origin_id UUID NOT NULL,
  external_id VARCHAR(192) COLLATE "C" NOT NULL,
  record_id UUID NOT NULL,
  PRIMARY KEY (workspace_id, extension_id, type_id, origin_id, external_id),
  UNIQUE (workspace_id, extension_id, type_id, origin_id, record_id),
  FOREIGN KEY (workspace_id, extension_id, type_id, origin_id)
    REFERENCES extension_record_checkpoints (workspace_id, extension_id, type_id, origin_id)
      ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, extension_id, type_id, record_id)
    REFERENCES extension_records ON DELETE CASCADE
);
CREATE INDEX extension_record_mappings_target
  ON extension_record_mappings (workspace_id, extension_id, type_id, record_id);
COMMIT;
