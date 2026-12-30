BEGIN;

-- Relationships are immutable. Replacing a link creates a fresh ID so a
-- review of the retired association cannot be applied to its replacement.
CREATE TABLE extension_record_edges (
  workspace_id VARCHAR NOT NULL,
  extension_id VARCHAR(160) NOT NULL,
  type_id VARCHAR(48) NOT NULL,
  relation_id VARCHAR(48) NOT NULL,
  edge_id UUID NOT NULL,
  source JSONB NOT NULL,
  target JSONB NOT NULL,
  source_key CHAR(64) NOT NULL,
  target_key CHAR(64) NOT NULL,
  source_type VARCHAR(48),
  source_id UUID,
  target_type VARCHAR(48),
  target_id UUID,
  exclusive_target BOOLEAN NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, extension_id, type_id, edge_id),
  FOREIGN KEY (workspace_id, extension_id, type_id)
    REFERENCES extension_record_types ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, extension_id, source_type, source_id)
    REFERENCES extension_records DEFERRABLE INITIALLY DEFERRED,
  FOREIGN KEY (workspace_id, extension_id, target_type, target_id)
    REFERENCES extension_records DEFERRABLE INITIALLY DEFERRED,
  CHECK ((source_id IS NULL) = (source_type IS NULL)),
  CHECK ((target_id IS NULL) = (target_type IS NULL))
);

CREATE UNIQUE INDEX extension_edges_pair ON extension_record_edges
  (workspace_id, extension_id, type_id, relation_id, source_key, target_key);
CREATE INDEX extension_edges_inverse ON extension_record_edges
  (workspace_id, extension_id, type_id, relation_id, target_key, source_key);
CREATE UNIQUE INDEX extension_edges_exclusive ON extension_record_edges
  (workspace_id, extension_id, type_id, relation_id, target_key)
  WHERE exclusive_target;
CREATE INDEX extension_edges_source_record ON extension_record_edges
  (workspace_id, extension_id, source_type, source_id)
  WHERE source_id IS NOT NULL;
CREATE INDEX extension_edges_target_record ON extension_record_edges
  (workspace_id, extension_id, target_type, target_id)
  WHERE target_id IS NOT NULL;

COMMIT;
