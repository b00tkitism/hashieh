-- Invitation changes must invalidate an old decision even if a pending
-- invitation was subsequently cancelled. Keep this independent of document
-- sync permissions. No recipient addresses or tokens are retained.
BEGIN;

ALTER TABLE workspace_sync_permission_generations
  ADD COLUMN invitation_generation BIGINT NOT NULL DEFAULT 0;

CREATE FUNCTION bump_workspace_invitation_generation() RETURNS trigger AS $$
BEGIN
  INSERT INTO workspace_sync_permission_generations (workspace_id, invitation_generation)
  SELECT id, 1 FROM workspaces
  WHERE id IN (OLD.workspace_id, NEW.workspace_id)
  ORDER BY id
  ON CONFLICT (workspace_id) DO UPDATE SET
    invitation_generation = workspace_sync_permission_generations.invitation_generation + 1;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER workspace_invitations_generation
AFTER INSERT OR UPDATE OR DELETE ON workspace_invitations
FOR EACH ROW EXECUTE FUNCTION bump_workspace_invitation_generation();

COMMIT;
