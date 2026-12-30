-- Deployments before configurable retention had a fixed 30-day horizon.
-- The single row serializes bounds changes during concurrent server starts.
BEGIN;
CREATE TABLE extension_record_retention_bounds (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  min_days integer NOT NULL CHECK (min_days BETWEEN 1 AND 30),
  max_days integer NOT NULL CHECK (max_days BETWEEN min_days AND 90)
);
INSERT INTO extension_record_retention_bounds(min_days,max_days) VALUES(1,30);
COMMIT;
