-- Requests point at immutable proposal revisions. Votes are append-only for
-- the retention window. Notifications contain no before or after values.
BEGIN;
CREATE TABLE extension_record_approvals (
  workspace_id VARCHAR NOT NULL,
  extension_id VARCHAR(160) NOT NULL,
  type_id VARCHAR(48) NOT NULL,
  request_id UUID NOT NULL,
  requester_id VARCHAR NOT NULL,
  enrollment_id UUID NOT NULL,
  policy_version UUID NOT NULL,
  permission_generation BIGINT NOT NULL,
  schema_version INTEGER NOT NULL,
  revision UUID NOT NULL,
  revision_number INTEGER NOT NULL CHECK (revision_number BETWEEN 1 AND 8),
  status VARCHAR(16) NOT NULL CHECK (status IN
    ('pending','cancelled','applied','failed','rejected','expired')),
  operation_id UUID,
  expires_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id,extension_id,type_id,request_id),
  FOREIGN KEY (workspace_id,extension_id,type_id)
    REFERENCES extension_record_types ON DELETE CASCADE
);
CREATE INDEX extension_record_approvals_expiring ON extension_record_approvals (expires_at)
  WHERE status='pending';
CREATE INDEX extension_record_approvals_retention ON extension_record_approvals (updated_at);

CREATE TABLE extension_record_proposals (
  workspace_id VARCHAR NOT NULL,
  extension_id VARCHAR(160) NOT NULL,
  type_id VARCHAR(48) NOT NULL,
  request_id UUID NOT NULL,
  revision UUID NOT NULL,
  proposed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  draft JSONB NOT NULL,
  PRIMARY KEY (workspace_id,extension_id,type_id,request_id,revision),
  FOREIGN KEY (workspace_id,extension_id,type_id,request_id)
    REFERENCES extension_record_approvals ON DELETE CASCADE
);

CREATE TABLE extension_record_decisions (
  position BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  workspace_id VARCHAR NOT NULL,
  extension_id VARCHAR(160) NOT NULL,
  type_id VARCHAR(48) NOT NULL,
  request_id UUID NOT NULL,
  revision UUID NOT NULL,
  event_id UUID UNIQUE NOT NULL DEFAULT gen_random_uuid(),
  actor_id VARCHAR,
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  kind VARCHAR(16) NOT NULL CHECK(kind IN
    ('submit','revise','approve','reject','withdraw','cancel','applied','failed','expired')),
  reason VARCHAR(512),
  FOREIGN KEY (workspace_id,extension_id,type_id,request_id,revision)
    REFERENCES extension_record_proposals ON DELETE CASCADE
);
CREATE INDEX extension_record_decisions_request ON extension_record_decisions
  (workspace_id,extension_id,type_id,request_id,revision,position);

CREATE TABLE extension_approval_inbox (
  workspace_id VARCHAR NOT NULL,
  extension_id VARCHAR(160) NOT NULL,
  type_id VARCHAR(48) NOT NULL,
  recipient_id VARCHAR NOT NULL,
  position BIGINT NOT NULL REFERENCES extension_record_decisions ON DELETE CASCADE,
  PRIMARY KEY(workspace_id,extension_id,type_id,recipient_id,position)
);
CREATE INDEX extension_approval_inbox_event ON extension_approval_inbox(position);
COMMIT;
