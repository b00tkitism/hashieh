-- JSON containment lookups combine this index with the workspace/type key.
-- Adding this to an existing installation preserves all rows.
CREATE INDEX extension_records_values ON extension_records
USING GIN (fields jsonb_path_ops);
