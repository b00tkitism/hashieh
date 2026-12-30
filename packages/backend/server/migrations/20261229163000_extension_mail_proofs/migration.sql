-- A native send may finish before the extension worker records enqueue.
-- Reconcile both sides of that acknowledgment boundary.
BEGIN;
CREATE INDEX extension_delivery_email_proofs ON extension_record_deliveries(created_at,id)
 WHERE channel='email' AND state IN ('queued','running');
DROP INDEX extension_delivery_email_receipts;
COMMIT;
