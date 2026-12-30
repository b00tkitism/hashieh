-- Selectors narrow a person's active follow. Existing subscriptions retain
-- their current meaning. The caller cannot nominate other recipients.
ALTER TABLE extension_record_routes
ADD COLUMN selectors JSONB,
ADD CONSTRAINT extension_record_routes_selectors CHECK (
  selectors IS NULL OR (kind='follow' AND jsonb_typeof(selectors)='array'
    AND jsonb_array_length(selectors) BETWEEN 1 AND 8)
);
