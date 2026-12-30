BEGIN;

-- Stable routing is independent from the current, finite grant. The
-- configuration marker makes clients using the old strict schema reject it.
-- created_at dates the current reviewed lease, including its 31-day check.
ALTER TABLE extension_submission_endpoints
  ADD COLUMN credential_digest CHAR(64),
  ADD COLUMN schema_digest CHAR(64),
  ADD COLUMN suspended BOOLEAN NOT NULL DEFAULT false,
  ADD CONSTRAINT extension_submission_credential CHECK (
    CASE WHEN config->'persistent' = 'true'::jsonb
      THEN credential_digest IS NOT NULL AND schema_digest IS NOT NULL
        AND credential_digest ~ '^[0-9a-f]{64}$' AND schema_digest ~ '^[0-9a-f]{64}$'
      ELSE credential_digest IS NULL AND schema_digest IS NULL AND NOT suspended
    END
  );

-- Retain only the management trail and counts after an endpoint is removed.
-- Never store submitted fields, invitation addresses or raw caller tokens.
CREATE TABLE extension_submission_audit (
  seq BIGSERIAL PRIMARY KEY,
  workspace_id VARCHAR NOT NULL,
  extension_id VARCHAR(160) NOT NULL,
  type_id VARCHAR(48) NOT NULL,
  endpoint_id UUID NOT NULL,
  actor_id VARCHAR NOT NULL,
  action VARCHAR(16) NOT NULL CHECK(action IN ('enable','renew','rotate','suspend','revoke')),
  accepted INTEGER NOT NULL CHECK(accepted BETWEEN 0 AND 1000),
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (workspace_id,extension_id,type_id)
    REFERENCES extension_record_types ON DELETE CASCADE
);

CREATE INDEX extension_submission_audit_scope
  ON extension_submission_audit(workspace_id,extension_id,type_id,seq DESC);
CREATE INDEX extension_submission_audit_age ON extension_submission_audit(occurred_at);
CREATE INDEX extension_submission_receipt_window
  ON extension_submission_receipts(endpoint_id,accepted_at);
CREATE INDEX extension_submission_receipt_age ON extension_submission_receipts(accepted_at);

COMMIT;
