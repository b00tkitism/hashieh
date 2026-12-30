BEGIN;

-- Day counters are shared by all accounts using an extension in one
-- workspace. Reapproving a release cannot reset its consumption.
CREATE TABLE extension_quota_days (
  workspace_id VARCHAR NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  extension_id VARCHAR(160) NOT NULL,
  day DATE NOT NULL,
  queries INTEGER NOT NULL DEFAULT 0 CHECK (queries >= 0),
  scheduled INTEGER NOT NULL DEFAULT 0 CHECK (scheduled >= 0),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  PRIMARY KEY (workspace_id, extension_id, day)
);
CREATE INDEX extension_quota_days_age ON extension_quota_days(day);

-- Preserve today's known activity when adding the limits to an existing
-- workspace. There was no page counter before this migration.
INSERT INTO extension_quota_days(workspace_id,extension_id,day,scheduled)
SELECT s.workspace_id,s.extension_id,(now() AT TIME ZONE 'UTC')::date,count(*)::int
FROM extension_jobs j JOIN extension_schedules s ON s.id=j.schedule_id
WHERE j.created_at>=date_trunc('day',now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'
GROUP BY s.workspace_id,s.extension_id;

INSERT INTO extension_quota_days(workspace_id,extension_id,day,attempts)
SELECT s.workspace_id,s.extension_id,(now() AT TIME ZONE 'UTC')::date,count(*)::int
FROM extension_job_audit a JOIN extension_schedules s ON s.id=a.schedule_id
WHERE a.action='claim' AND a.occurred_at>=date_trunc('day',now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'
GROUP BY s.workspace_id,s.extension_id
ON CONFLICT (workspace_id,extension_id,day) DO UPDATE SET attempts=EXCLUDED.attempts;

COMMIT;
