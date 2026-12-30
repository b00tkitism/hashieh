BEGIN;
CREATE TABLE extension_job_days (
  workspace_id VARCHAR NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  day DATE NOT NULL,
  scheduled INT NOT NULL,
  PRIMARY KEY(workspace_id,day)
);
CREATE INDEX extension_job_days_age ON extension_job_days(day);
ALTER TABLE extension_job_effects ADD COLUMN connection_revision UUID;
ALTER TABLE extension_job_effects ADD CONSTRAINT extension_job_destination CHECK(
 (kind='request' AND connection_revision IS NOT NULL AND connection_id IS NOT NULL AND fields IS NOT NULL) OR
 (kind='notify' AND connection_revision IS NULL AND connection_id IS NULL AND fields IS NULL));
CREATE INDEX extension_job_audit_retire ON extension_job_audit(occurred_at);
COMMIT;
