-- Keep small existing files in place. Reserve the entire logical size
-- before writing any private parts. File IDs never change hands.
BEGIN;
ALTER TABLE extension_record_files
  ALTER COLUMN content DROP NOT NULL,
  ADD COLUMN object_size INTEGER,
  ADD COLUMN part_hashes TEXT[],
  ADD COLUMN uploaded_parts SMALLINT NOT NULL DEFAULT 0,
  ADD COLUMN object_sha256 VARCHAR(64),
  ADD CONSTRAINT extension_record_file_body CHECK (
    (content IS NOT NULL AND object_size IS NULL AND part_hashes IS NULL
      AND uploaded_parts = 0 AND object_sha256 IS NULL)
    OR
    (content IS NULL AND object_size IS NOT NULL AND object_size BETWEEN 1 AND 262144000
      AND part_hashes IS NOT NULL AND array_ndims(part_hashes) = 1
      AND array_lower(part_hashes, 1) = 1
      AND cardinality(part_hashes) = (object_size + 8388607) / 8388608
      AND array_position(part_hashes, NULL) IS NULL
      AND array_to_string(part_hashes, ',') ~ '^[0-9a-f]{64}(,[0-9a-f]{64})*$'
      AND uploaded_parts BETWEEN 0 AND cardinality(part_hashes)
      AND ((object_sha256 IS NULL AND expires_at IS NOT NULL)
        OR (object_sha256 IS NOT NULL AND object_sha256 ~ '^[0-9a-f]{64}$'
          AND uploaded_parts = cardinality(part_hashes))))
  );
CREATE UNIQUE INDEX extension_record_object_id ON extension_record_files(workspace_id, file_id)
  WHERE object_size IS NOT NULL;
CREATE INDEX extension_record_object_owner ON extension_record_files
  (workspace_id, extension_id, type_id, record_id, field_id, actor_id)
  WHERE object_size IS NOT NULL AND expires_at IS NOT NULL;

-- This queue must survive a workspace cascade. Delete all possible keys,
-- including the last part if a provider succeeded just before a rollback.
CREATE TABLE extension_record_file_gc (
  workspace_id VARCHAR NOT NULL,
  file_id UUID NOT NULL,
  bytes INTEGER NOT NULL CHECK (bytes BETWEEN 1 AND 262144000),
  available_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, file_id)
);
CREATE INDEX extension_record_file_gc_ready ON extension_record_file_gc(available_at);
CREATE FUNCTION extension_queue_record_file() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO extension_record_file_gc (workspace_id, file_id, bytes, available_at)
    VALUES (OLD.workspace_id, OLD.file_id, OLD.object_size,
      clock_timestamp() + CASE WHEN OLD.object_sha256 IS NULL
        THEN interval '1 minute' ELSE interval '0 minutes' END);
  RETURN OLD;
END;
$$;
CREATE TRIGGER extension_record_file_deleted
  AFTER DELETE ON extension_record_files FOR EACH ROW
  WHEN (OLD.object_size IS NOT NULL)
  EXECUTE FUNCTION extension_queue_record_file();
COMMIT;
