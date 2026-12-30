import { createHash, randomUUID } from 'node:crypto';

import { createRetryKey } from '@affine/realtime/record-commit';
import {
  generatedSubmissionFields,
  type SubmissionBody,
  submissionBody,
} from '@affine/realtime/record-submissions';
import {
  type RecordValues,
  validateChanges,
  validateRecord,
} from '@affine/realtime/records';
import { Injectable } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';

import {
  durableScope,
  ExtensionAuthority,
  type Transaction,
} from './authority';
import type { RecordRights } from './permissions';
import { acceptsCredential, schemaBinding } from './record-submission-renewal';
import {
  invitationDigest,
  mayEnableSubmission,
  mayWriteSubmission,
  type StoredSubmission,
  storedSubmission,
  submissionColumns,
} from './record-submission-store';
import { ExtensionRecords } from './records';

async function participant(
  tx: Transaction,
  row: StoredSubmission,
  accountId?: string
) {
  if (row.config.audience === 'anonymous') return 'anonymous';
  if (!accountId) return;
  // Resolve again under the transaction. An old session may predate an email
  // change, deactivation or the revocation of a verified email.
  const [user] = await tx.$queryRaw<{ email: string; verified: boolean }[]>`
   SELECT email,email_verified IS NOT NULL AS verified FROM users
   WHERE id=${accountId} AND registered AND NOT disabled FOR SHARE`;
  if (!user) return;
  if (
    row.config.audience === 'invited' &&
    (!user.verified ||
      row.invite !== invitationDigest(row.endpoint, user.email))
  )
    return;
  return 'user:' + accountId;
}

function payloadDigest(actor: string, body: SubmissionBody) {
  return createHash('sha256')
    .update(
      JSON.stringify([
        actor,
        body.endpoint,
        body.deliveryId,
        Object.keys(body.fields)
          .sort()
          .map(key => [key, body.fields[key]]),
      ])
    )
    .digest('hex');
}

function valuesFor(
  rights: RecordRights,
  row: StoredSubmission,
  body: SubmissionBody
) {
  const { config } = row;
  if (
    !mayEnableSubmission(rights, config) ||
    Object.keys(body.fields).some(key => !config.fields.includes(key))
  )
    return;
  const values: RecordValues = { ...body.fields, ...config.fixed };
  for (const key of generatedSubmissionFields(rights.schema))
    values[key] = randomUUID();
  if (
    validateRecord(rights.schema, values).issues.length ||
    validateChanges(rights.schema, rights.role, values).length
  )
    return;
  return values;
}

/** All mutable state is locked under the durable authorization, including the
 * idempotency check and downstream G14 write. A failure at the final receipt
 * insert rolls back record, event, retry result and counters together. */
@Injectable()
export class SubmissionIntake {
  constructor(
    private readonly db: PrismaClient,
    private readonly authority: ExtensionAuthority,
    private readonly records: ExtensionRecords
  ) {}
  async submit(raw: unknown, accountId?: string): Promise<boolean> {
    const input = submissionBody.safeParse(raw);
    if (!input.success) return false;
    const body = input.data;
    const [hint] = await this.db.$queryRaw<{ scope: unknown }[]>`
     SELECT scope FROM extension_submission_endpoints WHERE endpoint_id=${body.endpoint}::uuid AND NOT suspended AND expires_at>clock_timestamp()
       AND (${!!accountId} OR config->>'audience'='anonymous')`;
    const scope = durableScope.safeParse(hint?.scope);
    if (!scope.success) return false;
    const allowed = await this.authority.background(
      scope.data,
      async (tx, rights) => {
        const [current] = await tx.$queryRaw<
          unknown[]
        >`SELECT ${submissionColumns} FROM extension_submission_endpoints
       WHERE workspace_id=${rights.identity.workspaceId} AND extension_id=${rights.identity.extensionId}
         AND type_id=${rights.schema.type} AND endpoint_id=${body.endpoint}::uuid AND expires_at>clock_timestamp() FOR UPDATE`;
        const selected = storedSubmission.safeParse(current);
        if (
          !selected.success ||
          JSON.stringify(scope.data) !== JSON.stringify(selected.data.scope)
        )
          return false;
        const row = selected.data;
        if (
          !acceptsCredential(row, body.credential) ||
          (row.config.persistent &&
            row.binding !== schemaBinding(rights.schema, row.config))
        )
          return false;
        const actor = await participant(tx, row, accountId);
        if (!actor) return false;
        const { endpoint, deliveryId } = body;
        const admitted =
          await tx.$executeRaw`UPDATE extension_submission_endpoints SET
       window_count=CASE WHEN window_at<=statement_timestamp()-interval '1 minute' THEN 1 ELSE window_count+1 END,
       window_at=CASE WHEN window_at<=statement_timestamp()-interval '1 minute' THEN statement_timestamp() ELSE window_at END
       WHERE endpoint_id=${endpoint}::uuid AND expires_at>clock_timestamp()
         AND (window_count<60 OR window_at<=statement_timestamp()-interval '1 minute')`;
        if (admitted !== 1) return false;
        const values = valuesFor(rights, row, body);
        if (!values) return false;
        const digest = payloadDigest(actor, body);
        const [prior] = await tx.$queryRaw<{ payload_digest: string }[]>`
       SELECT payload_digest FROM extension_submission_receipts WHERE endpoint_id=${endpoint}::uuid AND delivery_id=${deliveryId}::uuid`;
        if (prior)
          return (
            prior.payload_digest === digest && Date.now() < row.config.expiresAt
          );
        if (row.accepted >= row.config.limit) return false;
        // Renewing cannot reset the rolling anti-abuse ceiling.
        if (row.config.persistent) {
          const [full] = await tx.$queryRaw<
            { full: number }[]
          >`SELECT 1 AS full FROM extension_submission_receipts
          WHERE endpoint_id=${endpoint}::uuid AND accepted_at>=clock_timestamp()-interval '24 hours'
          OFFSET 999 LIMIT 1`;
          if (full) return false;
        }
        const id = randomUUID();
        if (!mayWriteSubmission(rights, id, values)) return false;
        await tx.$executeRaw`SAVEPOINT submission_write`;
        const result = await this.records.perform(tx, rights, {
          retryKey: createRetryKey(),
          origin: randomUUID(),
          operations: [
            {
              id,
              type: rights.schema.type,
              version: rights.schema.version,
              values,
            },
          ],
        });
        if (result.status !== 'committed') {
          await tx.$executeRaw`ROLLBACK TO SAVEPOINT submission_write`;
          await tx.$executeRaw`RELEASE SAVEPOINT submission_write`;
          return false;
        }
        await tx.$executeRaw`RELEASE SAVEPOINT submission_write`;
        await tx.$executeRaw`INSERT INTO extension_submission_receipts(endpoint_id,delivery_id,payload_digest)
       VALUES(${endpoint}::uuid,${deliveryId}::uuid,${digest})`;
        const counted =
          await tx.$executeRaw`UPDATE extension_submission_endpoints SET accepted=accepted+1
        WHERE endpoint_id=${endpoint}::uuid AND revision=${row.version}::uuid AND accepted<${row.config.limit} AND expires_at>clock_timestamp()`;
        if (counted !== 1) throw new Error('Submission endpoint unavailable');
        this.authority.checkDeadline(row.config.expiresAt);
        return true;
      }
    );
    return allowed === true;
  }
}
