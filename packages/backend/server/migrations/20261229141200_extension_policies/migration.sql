-- Client policy belongs to the workspace. It never grants record access,
-- updates a user's install, or removes data when a version becomes restricted.
BEGIN;
CREATE TABLE workspace_extension_policies (
  workspace_id VARCHAR PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
  revision UUID NOT NULL,
  policy JSONB NOT NULL,
  updated_by VARCHAR NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Invalidate leases and outstanding reviews, including a deny -> allow cycle
-- ending with the same package and settings.
CREATE TRIGGER workspace_extensions_sync_permission_generation
AFTER INSERT OR UPDATE OR DELETE ON workspace_extension_policies
FOR EACH ROW EXECUTE FUNCTION bump_workspace_sync_permission_generation();

COMMIT;
