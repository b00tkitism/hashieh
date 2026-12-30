-- Reserve the opaque first event before contacting a service. A retried
-- conditional write gets a new identity only after an explicit decision.
BEGIN;
ALTER TABLE extension_connection_bindings
 ADD COLUMN pending_create UUID,
 ADD CONSTRAINT extension_pending_create_check
 CHECK (pending_create IS NULL OR
   (remote_revision=0 AND position=0 AND NOT awaiting AND NOT removed AND pending IS NULL));
ALTER TABLE extension_record_deliveries
 ADD COLUMN reconciled_request UUID,
 ADD CONSTRAINT extension_reconciled_request_check
 CHECK (reconciled_request IS NULL OR (channel='request' AND route_id IS NOT NULL));
COMMIT;
