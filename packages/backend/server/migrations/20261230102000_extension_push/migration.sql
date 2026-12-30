-- A native browser subscription is tied to one authenticated login. Removing
-- the session, device, notice or follow also invalidates its outstanding wakes.
BEGIN;
ALTER TABLE extension_record_deliveries DROP CONSTRAINT extension_record_deliveries_channel_check;
ALTER TABLE extension_record_deliveries ADD CONSTRAINT extension_record_deliveries_channel_check
 CHECK (channel IN ('inbox','request','email','desktop','mobile','push'));
CREATE INDEX extension_delivery_push_ready ON extension_record_deliveries(available_at,id)
 WHERE state IN ('pending','running') AND channel='push';

CREATE TABLE extension_push_devices (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id VARCHAR NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  user_session_id VARCHAR NOT NULL UNIQUE REFERENCES user_sessions(id) ON DELETE CASCADE,
  endpoint_key VARCHAR(64) NOT NULL UNIQUE,
  encrypted_endpoint TEXT NOT NULL,
  application_key VARCHAR(87) NOT NULL,
  registered_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX extension_push_owner ON extension_push_devices(account_id,id);

CREATE TABLE extension_push_targets (
  notice_id UUID NOT NULL REFERENCES extension_record_notices(id) ON DELETE CASCADE,
  device_id UUID NOT NULL REFERENCES extension_push_devices(id) ON DELETE CASCADE,
  accepted_at TIMESTAMPTZ,
  claimed_at TIMESTAMPTZ,
  PRIMARY KEY (notice_id,device_id)
);
CREATE INDEX extension_push_device_targets ON extension_push_targets(device_id,notice_id);
COMMIT;
