-- Relax physical bounds only. Admission still uses the installation and
-- workspace allocations under the same type lock as the write.
BEGIN;
ALTER TABLE extension_record_files
  DROP CONSTRAINT extension_record_files_content_check,
  ADD CONSTRAINT extension_record_files_content_check
    CHECK (octet_length(content) BETWEEN 1 AND 8388608);
ALTER TABLE extension_record_migrations
  DROP CONSTRAINT extension_record_migrations_total_check,
  ADD CONSTRAINT extension_record_migrations_total_check
    CHECK (total BETWEEN 0 AND 50000);
COMMIT;
