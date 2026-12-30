import type { PrismaClient } from '@prisma/client';

/** Expiry is enforced synchronously on reads and decisions. This bounded
 * catch-up pass records the transition and creates content-free notices even
 * with no connected clients. The decision log cascades on final retirement. */
export async function purgeRecordApprovals(db: PrismaClient) {
  await db.$executeRaw`
    WITH due AS (
      SELECT workspace_id,extension_id,type_id,request_id FROM extension_record_approvals
      WHERE status='pending' AND expires_at<=clock_timestamp()
      ORDER BY expires_at LIMIT 128 FOR UPDATE SKIP LOCKED
    ), retired AS (
      UPDATE extension_record_approvals a SET status='expired',updated_at=clock_timestamp()
      FROM due
      WHERE (a.workspace_id,a.extension_id,a.type_id,a.request_id)=
          (due.workspace_id,due.extension_id,due.type_id,due.request_id)
      RETURNING a.workspace_id,a.extension_id,a.type_id,a.request_id,a.revision,a.requester_id
    ), alerts AS (
      INSERT INTO extension_record_decisions(workspace_id,extension_id,type_id,request_id,revision,kind)
      SELECT workspace_id,extension_id,type_id,request_id,revision,'expired' FROM retired
      RETURNING workspace_id,extension_id,type_id,request_id,revision,position
    )
    INSERT INTO extension_approval_inbox(workspace_id,extension_id,type_id,recipient_id,position)
    SELECT workspace_id,extension_id,type_id,recipient,position FROM alerts
      JOIN retired USING(workspace_id,extension_id,type_id,request_id,revision)
      JOIN extension_record_proposals USING(workspace_id,extension_id,type_id,request_id,revision)
      CROSS JOIN LATERAL jsonb_array_elements_text((draft->'reviewers')||jsonb_build_array(requester_id)) AS recipient_rows(recipient)`;
  await db.$executeRaw`DELETE FROM extension_record_approvals
    WHERE (workspace_id,extension_id,type_id,request_id) IN (
      SELECT workspace_id,extension_id,type_id,request_id FROM extension_record_approvals
      WHERE status<>'pending' AND updated_at<now() - 90 * interval '24 hours'
      ORDER BY updated_at LIMIT 128 FOR UPDATE SKIP LOCKED
    )`;
}
