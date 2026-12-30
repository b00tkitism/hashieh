BEGIN;

-- No endpoint exists until the responsible administrator completes review.
-- The public UUID is a routing key only. Every write also checks the endpoint's
-- audience, expiry and current administrator authority.
CREATE TABLE extension_submission_endpoints (
  endpoint_id UUID PRIMARY KEY,
  revision UUID NOT NULL,
  workspace_id VARCHAR NOT NULL,
  extension_id VARCHAR(160) NOT NULL,
  type_id VARCHAR(48) NOT NULL,
  scope JSONB NOT NULL,
  config JSONB NOT NULL,
  invite_digest CHAR(64),
  accepted INTEGER NOT NULL DEFAULT 0 CHECK (accepted BETWEEN 0 AND 1000),
  window_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  window_count INTEGER NOT NULL DEFAULT 0 CHECK (window_count BETWEEN 0 AND 60),
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  expires_at TIMESTAMPTZ NOT NULL,
  FOREIGN KEY (workspace_id, extension_id, type_id)
    REFERENCES extension_record_types ON DELETE CASCADE,
  CHECK (expires_at > created_at),
  CHECK (expires_at <= created_at + INTERVAL '31 days'),
  CHECK ((config->>'audience' = 'invited') = (invite_digest IS NOT NULL)),
  CHECK (jsonb_typeof(scope) = 'object' AND jsonb_typeof(config) = 'object')
);

CREATE INDEX extension_submission_scope_idx
  ON extension_submission_endpoints(workspace_id, extension_id, type_id, endpoint_id);
CREATE INDEX extension_submission_expiry_idx
  ON extension_submission_endpoints(expires_at, endpoint_id);

-- No record fields, email addresses, submitted bodies or access tokens.
CREATE TABLE extension_submission_receipts (
  endpoint_id UUID NOT NULL REFERENCES extension_submission_endpoints ON DELETE CASCADE,
  delivery_id UUID NOT NULL,
  payload_digest CHAR(64) NOT NULL,
  accepted_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (endpoint_id, delivery_id)
);

COMMIT;
