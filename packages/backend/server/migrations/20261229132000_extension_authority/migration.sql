-- Policy is separate from the record data. Revocation or replacement of
-- an approved build must disable access without deleting any records.
BEGIN;
CREATE TABLE extension_authorizations (
  workspace_id VARCHAR NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  extension_id VARCHAR(160) NOT NULL,
  enrollment_id UUID NOT NULL UNIQUE,
  revision UUID NOT NULL,
  package_version VARCHAR(128) NOT NULL,
  package_digest VARCHAR(71) NOT NULL,
  policy JSONB NOT NULL,
  definitions JSONB NOT NULL,
  approved_by VARCHAR NOT NULL,
  approved_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, extension_id)
);
CREATE TABLE extension_access_audit (
  workspace_id VARCHAR NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  extension_id VARCHAR(160) NOT NULL,
  revision UUID NOT NULL PRIMARY KEY,
  account_id VARCHAR NOT NULL,
  previous UUID,
  enabled BOOLEAN NOT NULL,
  package_version VARCHAR(128) NOT NULL,
  package_digest VARCHAR(71) NOT NULL,
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX extension_access_audit_scope ON extension_access_audit (workspace_id, extension_id, recorded_at);
ALTER TABLE extension_records ADD COLUMN created_at TIMESTAMPTZ;
UPDATE extension_records SET created_at=updated_at;
ALTER TABLE extension_records ALTER COLUMN created_at SET DEFAULT now(), ALTER COLUMN created_at SET NOT NULL;
ALTER TABLE extension_record_types ADD COLUMN size_bytes BIGINT NOT NULL DEFAULT 0 CHECK (size_bytes >= 0);
UPDATE extension_record_types t SET size_bytes = COALESCE((
  SELECT SUM(octet_length(r.fields::text)) FROM extension_records r
  WHERE r.workspace_id=t.workspace_id AND r.extension_id=t.extension_id AND r.type_id=t.type_id
),0);
COMMIT;
