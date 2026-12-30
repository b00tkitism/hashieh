-- Device-only wake credentials cannot authenticate a user or access records.
-- Existing Web Push registrations keep their original, cookie-bound contract.
BEGIN;
ALTER TABLE extension_push_devices
  ADD COLUMN native_platform VARCHAR(8),
  ADD COLUMN native_session VARCHAR REFERENCES auth_sessions(id) ON DELETE CASCADE,
  ADD COLUMN native_distributor VARCHAR(255),
  ADD COLUMN native_verifier VARCHAR(64) UNIQUE,
  ADD CONSTRAINT extension_push_native_registration CHECK (
    (native_platform IS NULL AND native_session IS NULL AND
     native_distributor IS NULL AND native_verifier IS NULL) OR
    (native_platform IS NOT NULL AND native_platform IN ('linux', 'android') AND
     native_session IS NOT NULL AND native_distributor IS NOT NULL AND
     native_verifier IS NOT NULL)
  );
CREATE INDEX extension_native_push_session ON extension_push_devices(native_session)
  WHERE native_session IS NOT NULL;
COMMIT;
