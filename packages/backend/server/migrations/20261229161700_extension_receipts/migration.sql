BEGIN;
CREATE INDEX extension_delivery_email_receipts ON extension_record_deliveries(created_at,id)
 WHERE channel='email' AND state='queued';
CREATE INDEX extension_job_delivery_operation ON extension_jobs(operation_id) WHERE operation_id IS NOT NULL;
CREATE INDEX extension_deliveries_history ON extension_record_deliveries(workspace_id,extension_id,type_id,owner_id,created_at DESC,id DESC);
CREATE INDEX extension_expired_deliveries ON extension_record_deliveries(created_at,id) WHERE state IN ('pending','running','queued');
CREATE INDEX extension_route_follow_owner ON extension_record_routes(owner_id,workspace_id) WHERE kind='follow';
ALTER TABLE extension_record_routes ADD COLUMN grant_until TIMESTAMPTZ;
CREATE INDEX extension_route_grant_expiry ON extension_record_routes(grant_until) WHERE grant_until IS NOT NULL;
COMMIT;
