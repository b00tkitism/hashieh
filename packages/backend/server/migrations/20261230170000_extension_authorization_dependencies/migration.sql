-- Server-owned descriptions of policy inputs, bound at the reviewed revision.
-- NULL on legacy rows intentionally retains exact policy-revision matching.
BEGIN;
ALTER TABLE extension_record_proposals ADD COLUMN dependencies JSONB;
ALTER TABLE extension_schedules ADD COLUMN dependencies JSONB;
ALTER TABLE extension_record_connections ADD COLUMN dependencies JSONB;
ALTER TABLE extension_record_routes ADD COLUMN dependencies JSONB;
COMMIT;
