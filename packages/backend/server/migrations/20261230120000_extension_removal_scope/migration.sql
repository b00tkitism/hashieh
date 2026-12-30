-- Authorize a deletion acknowledgement against current roles without retaining
-- record contents. Existing tombstones have no reconstructible scoped access.
ALTER TABLE extension_record_removed
  ADD COLUMN former_scope VARCHAR(48),
  ADD COLUMN former_parent UUID,
  ADD COLUMN former_path CHAR(64);
