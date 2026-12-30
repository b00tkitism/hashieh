-- This store belongs to the workspace. Disabling an extension does not
-- remove its data. A type row serializes all writers, including migrations.
BEGIN;

CREATE TABLE extension_record_types (
  workspace_id VARCHAR NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  extension_id VARCHAR(160) NOT NULL,
  type_id VARCHAR(48) NOT NULL,
  definition JSONB NOT NULL,
  issued BIGINT NOT NULL DEFAULT 0 CHECK (issued >= 0),
  PRIMARY KEY (workspace_id, extension_id, type_id)
);

CREATE TABLE extension_records (
  workspace_id VARCHAR NOT NULL,
  extension_id VARCHAR(160) NOT NULL,
  type_id VARCHAR(48) NOT NULL,
  record_id UUID NOT NULL,
  revision UUID NOT NULL,
  sequence BIGINT,
  fields JSONB NOT NULL,
  created_by VARCHAR NOT NULL,
  updated_by VARCHAR NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, extension_id, type_id, record_id),
  UNIQUE (workspace_id, extension_id, type_id, sequence),
  FOREIGN KEY (workspace_id, extension_id, type_id)
    REFERENCES extension_record_types ON DELETE CASCADE
);

CREATE TABLE extension_record_unique (
  workspace_id VARCHAR NOT NULL,
  extension_id VARCHAR(160) NOT NULL,
  type_id VARCHAR(48) NOT NULL,
  record_id UUID NOT NULL,
  field_id VARCHAR(48) NOT NULL,
  value TEXT COLLATE "C" NOT NULL,
  PRIMARY KEY (workspace_id, extension_id, type_id, field_id, value),
  FOREIGN KEY (workspace_id, extension_id, type_id, record_id)
    REFERENCES extension_records ON DELETE CASCADE
);

CREATE INDEX extension_record_unique_source
  ON extension_record_unique(workspace_id, extension_id, type_id, record_id);
COMMIT;
