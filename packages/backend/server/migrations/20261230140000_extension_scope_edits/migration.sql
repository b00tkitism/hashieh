BEGIN;
-- The existing audit row holds the account, release and previous/new
-- revisions. Scope grant IDs are meaningful within that previous revision.
ALTER TABLE extension_access_audit
  ADD COLUMN scope_key VARCHAR(48),
  ADD COLUMN scope_grant VARCHAR(48),
  ADD COLUMN scope_operation VARCHAR(20);

-- Preserve stable IDs across policy rollback, scope removal and release
-- changes. The options array includes permanent tombstones for retired IDs.
CREATE TABLE extension_record_choice_sets (
  workspace_id VARCHAR NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  extension_id VARCHAR(160) NOT NULL,
  scope_key VARCHAR(48) NOT NULL,
  type_id VARCHAR(48) NOT NULL,
  field_id VARCHAR(48) NOT NULL,
  revision UUID NOT NULL REFERENCES extension_access_audit(revision),
  options JSONB NOT NULL CHECK (jsonb_typeof(options) = 'array'),
  PRIMARY KEY (workspace_id, extension_id, scope_key, type_id, field_id)
);
COMMIT;
