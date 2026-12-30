-- Keep a bounded set of full snapshots. The parent audit remains append-only.
BEGIN;
CREATE TABLE extension_policy_snapshots (
  revision UUID PRIMARY KEY REFERENCES extension_access_audit(revision) ON DELETE CASCADE,
  snapshot JSONB NOT NULL
);
-- Bind review to the original containment path, even if a move left a
-- descendant's own data revision untouched.
ALTER TABLE extension_record_proposals ADD COLUMN placement JSONB;
COMMIT;
