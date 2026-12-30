BEGIN;

-- Existing workspaces and newly prepared types both get an explicit lower
-- coverage bound. Records that predate it form the initial state. Never
-- infer that an empty journal proves an empty collection before this time.
ALTER TABLE extension_record_types
  ADD COLUMN history_since TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp();

CREATE INDEX extension_record_audit_interval
  ON extension_record_audit (workspace_id, extension_id, type_id, occurred_at, operation_id);
CREATE INDEX extension_record_events_operation
  ON extension_record_events (workspace_id, extension_id, operation_id, type_id, record_id);
CREATE INDEX extension_record_paths
  ON extension_record_references (workspace_id, extension_id, type_id, field_id, target_type, record_id, target_id);
CREATE INDEX extension_record_edge_paths
  ON extension_record_edges (workspace_id, extension_id, type_id, relation_id, source_id, target_id)
  WHERE source_id IS NOT NULL AND target_id IS NOT NULL;

COMMIT;
