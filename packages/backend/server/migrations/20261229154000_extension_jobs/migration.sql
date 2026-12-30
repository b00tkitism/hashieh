-- Durable, reviewed workspace operations. No code, credentials or session
-- leases belong in a schedule. Delete dependencies with the record store.
BEGIN;
CREATE TABLE extension_schedules (
  id UUID PRIMARY KEY,
  workspace_id VARCHAR NOT NULL,
  extension_id VARCHAR(160) NOT NULL,
  type_id VARCHAR(48) NOT NULL,
  owner_id VARCHAR NOT NULL,
  scope JSONB NOT NULL,
  definition JSONB NOT NULL,
  revision UUID NOT NULL,
  state VARCHAR(16) NOT NULL CHECK(state IN ('active','paused','cancelled','finished','revoked','expired')),
  next_at TIMESTAMPTZ,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  changed_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY(workspace_id,extension_id,type_id)
    REFERENCES extension_record_types(workspace_id,extension_id,type_id) ON DELETE CASCADE
);
CREATE INDEX extension_schedules_due ON extension_schedules(next_at,id) WHERE state='active';
CREATE INDEX extension_schedules_until ON extension_schedules(expires_at) WHERE state IN ('active','paused');
CREATE INDEX extension_schedules_owner ON extension_schedules(workspace_id,extension_id,type_id,owner_id,id);
CREATE INDEX extension_schedules_retire ON extension_schedules(changed_at)
 WHERE state IN ('cancelled','finished','expired','revoked');

CREATE TABLE extension_jobs (
  id UUID PRIMARY KEY,
  schedule_id UUID NOT NULL REFERENCES extension_schedules(id) ON DELETE CASCADE,
  due_at TIMESTAMPTZ NOT NULL,
  available_at TIMESTAMPTZ NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  state VARCHAR(16) NOT NULL CHECK(state IN ('waiting','running','completed','skipped','failed','cancelled','revoked','expired')),
  attempt_limit INTEGER NOT NULL CHECK(attempt_limit BETWEEN 1 AND 12),
  attempts INTEGER NOT NULL DEFAULT 0,
  replays INTEGER NOT NULL DEFAULT 0,
  lease_id UUID,
  operation_id UUID,
  reason VARCHAR(32),
  ended_at TIMESTAMPTZ,
  UNIQUE(schedule_id,due_at)
);
-- While running, available_at is the claim expiry. Advancing it atomically
-- moves a claimed row off the ready index until a worker finishes or dies.
CREATE INDEX extension_jobs_ready ON extension_jobs(available_at,id) WHERE state IN ('waiting','running');
CREATE INDEX extension_jobs_history ON extension_jobs(schedule_id,id);
CREATE INDEX extension_jobs_retire ON extension_jobs(ended_at) WHERE ended_at IS NOT NULL;

CREATE TABLE extension_job_audit (
  seq BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  schedule_id UUID NOT NULL REFERENCES extension_schedules(id) ON DELETE CASCADE,
  job_id UUID REFERENCES extension_jobs(id) ON DELETE CASCADE,
  account_id VARCHAR NOT NULL,
  action VARCHAR(24) NOT NULL,
  attempt INTEGER,
  reason VARCHAR(32),
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX extension_job_audit_schedule ON extension_job_audit(schedule_id,seq);
CREATE INDEX extension_job_audit_attempt ON extension_job_audit(job_id,seq);

CREATE TABLE extension_job_effects (
  id UUID PRIMARY KEY,
  job_id UUID NOT NULL REFERENCES extension_jobs(id) ON DELETE CASCADE,
  step INTEGER NOT NULL,
  kind VARCHAR(16) NOT NULL CHECK(kind IN ('notify','request')),
  record_id UUID NOT NULL,
  revision UUID NOT NULL,
  connection_id UUID,
  fields JSONB,
  available_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  state VARCHAR(16) NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  claim UUID,
  UNIQUE(job_id,step)
);
CREATE INDEX extension_job_effects_ready ON extension_job_effects(available_at,id) WHERE state IN ('pending','running');
COMMIT;
