-- Store private view definitions outside shared notes and record rows.
-- Existing record grants are re-evaluated for each reader.
BEGIN;
CREATE TABLE extension_record_views (
  workspace_id VARCHAR NOT NULL,
  extension_id VARCHAR(160) NOT NULL,
  type_id VARCHAR(48) NOT NULL,
  view_id UUID NOT NULL,
  owner_id VARCHAR NOT NULL,
  revision UUID NOT NULL,
  shared BOOLEAN NOT NULL,
  is_default BOOLEAN NOT NULL DEFAULT false,
  schema_version INTEGER NOT NULL CHECK (schema_version > 0),
  definition JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, extension_id, type_id, view_id),
  FOREIGN KEY (workspace_id, extension_id, type_id)
    REFERENCES extension_record_types ON DELETE CASCADE
);

CREATE INDEX extension_record_views_owner
  ON extension_record_views (workspace_id, extension_id, type_id, shared, owner_id);

-- Clear the current default explicitly before choosing another one.
CREATE UNIQUE INDEX extension_record_views_shared_default
  ON extension_record_views (workspace_id, extension_id, type_id)
  WHERE shared AND is_default;
CREATE UNIQUE INDEX extension_record_views_personal_default
  ON extension_record_views (workspace_id, extension_id, type_id, owner_id)
  WHERE NOT shared AND is_default;
COMMIT;
