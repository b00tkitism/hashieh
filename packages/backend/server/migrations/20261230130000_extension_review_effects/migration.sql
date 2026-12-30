-- Server-captured record revisions, scope moves and immutable file metadata.
-- Existing scalar proposals retain the original placement-only check.
ALTER TABLE extension_record_proposals
  ADD COLUMN effects JSONB,
  ADD CONSTRAINT extension_review_effects_bound CHECK
    (effects IS NULL OR (jsonb_typeof(effects) = 'object'
      AND octet_length(effects::text) <= 131072));
