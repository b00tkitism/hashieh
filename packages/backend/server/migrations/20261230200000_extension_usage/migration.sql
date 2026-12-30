-- Keep capacity decisions proportional to the change, including batched edits
-- and worker expiry. The type and enrollment locks still serialize admission.
BEGIN;
LOCK TABLE extension_records, extension_record_receipts IN SHARE ROW EXCLUSIVE MODE;
ALTER TABLE extension_record_migrations
  DROP CONSTRAINT extension_record_migrations_total_check,
  ADD CONSTRAINT extension_record_migrations_total_check
    CHECK (total BETWEEN 0 AND 500000);

ALTER TABLE extension_record_types
  ADD COLUMN live_rows BIGINT NOT NULL DEFAULT 0 CHECK (live_rows >= 0),
  ADD COLUMN change_stamp VARCHAR(64) NOT NULL DEFAULT gen_random_uuid()::text;
UPDATE extension_record_types t SET live_rows = s.total
FROM (
  SELECT workspace_id,extension_id,type_id,count(*) AS total
  FROM extension_records GROUP BY 1,2,3
) s WHERE (s.workspace_id,s.extension_id,s.type_id)=(t.workspace_id,t.extension_id,t.type_id);

-- Keep a published rollback valid only when its rows still match the old
-- digest. The next edit rotates the stamp, including edits that undo a value.
UPDATE extension_record_types t SET change_stamp = (
  SELECT encode(sha256(convert_to(COALESCE(string_agg(record_id::text || revision::text, '' ORDER BY record_id),''),'UTF8')),'hex')
    FROM extension_records r
   WHERE (r.workspace_id,r.extension_id,r.type_id)=(t.workspace_id,t.extension_id,t.type_id)
) WHERE EXISTS (
  SELECT 1 FROM extension_record_migrations m
  WHERE (m.workspace_id,m.extension_id,m.type_id)=(t.workspace_id,t.extension_id,t.type_id)
);

-- A statement can change many rows during an import or schema publication.
-- Use one update per affected type. Savepoint rollback undoes both counters.
CREATE FUNCTION extension_record_track_rows() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE extension_record_types t SET
    live_rows = live_rows + s.total * CASE TG_OP WHEN 'INSERT' THEN 1 WHEN 'DELETE' THEN -1 ELSE 0 END,
    change_stamp = gen_random_uuid()::text
  FROM (
    SELECT workspace_id,extension_id,type_id,count(*) AS total
    FROM changed_rows GROUP BY 1,2,3
  ) s WHERE (s.workspace_id,s.extension_id,s.type_id)=(t.workspace_id,t.extension_id,t.type_id);
  RETURN NULL;
END $$;
CREATE TRIGGER extension_track_added AFTER INSERT ON extension_records
  REFERENCING NEW TABLE AS changed_rows FOR EACH STATEMENT EXECUTE FUNCTION extension_record_track_rows();
CREATE TRIGGER extension_track_removed AFTER DELETE ON extension_records
  REFERENCING OLD TABLE AS changed_rows FOR EACH STATEMENT EXECUTE FUNCTION extension_record_track_rows();
CREATE TRIGGER extension_track_changed AFTER UPDATE ON extension_records
  REFERENCING NEW TABLE AS changed_rows FOR EACH STATEMENT EXECUTE FUNCTION extension_record_track_rows();

CREATE TABLE extension_record_receipt_usage (
  workspace_id VARCHAR NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  extension_id VARCHAR(160) NOT NULL,
  retained BIGINT NOT NULL CHECK (retained >= 0),
  PRIMARY KEY(workspace_id,extension_id)
);
INSERT INTO extension_record_receipt_usage
  SELECT workspace_id,extension_id,count(*) FROM extension_record_receipts GROUP BY 1,2;
CREATE FUNCTION extension_record_track_receipts() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE change RECORD;
BEGIN
  -- Expiry can touch multiple workspaces. Take locks in the same order.
  FOR change IN
    SELECT workspace_id,extension_id,count(*) AS total
    FROM changed_receipts GROUP BY 1,2 ORDER BY 1,2
  LOOP
    IF TG_OP='INSERT' THEN
      INSERT INTO extension_record_receipt_usage AS u VALUES (change.workspace_id,change.extension_id,change.total)
        ON CONFLICT (workspace_id,extension_id) DO UPDATE SET retained=u.retained+excluded.retained;
    ELSE
      -- A workspace cascade may already have removed the usage row.
      UPDATE extension_record_receipt_usage SET retained=retained-change.total
        WHERE workspace_id=change.workspace_id AND extension_id=change.extension_id;
    END IF;
  END LOOP;
  RETURN NULL;
END $$;
CREATE TRIGGER extension_receipts_added AFTER INSERT ON extension_record_receipts
  REFERENCING NEW TABLE AS changed_receipts FOR EACH STATEMENT EXECUTE FUNCTION extension_record_track_receipts();
CREATE TRIGGER extension_receipts_removed AFTER DELETE ON extension_record_receipts
  REFERENCING OLD TABLE AS changed_receipts FOR EACH STATEMENT EXECUTE FUNCTION extension_record_track_receipts();
COMMIT;
