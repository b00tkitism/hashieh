import { createHash, timingSafeEqual } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

import {
  generatedSubmissionFields,
  type SubmissionChange,
  type SubmissionConfig,
  type SubmissionReply,
} from '@affine/realtime/record-submissions';
import type { RecordType } from '@affine/realtime/records';
import { Prisma } from '@prisma/client';

import { scopeFor, type Transaction } from './authority';
import { forbidden, type RecordRights, stale, version } from './permissions';
import { scopeOf } from './record-store';
import {
  endpointSummary,
  invitationDigest,
  mayEnableSubmission,
  type StoredSubmission,
  storedSubmission,
  submissionColumns,
} from './record-submission-store';

type Result = SubmissionReply['result'];
type Update = Exclude<SubmissionChange, { action: 'enable' | 'revoke' }>;

// A lease can be renewed for 30 days after its writes have expired.
// Turning writes back on always requires a fresh native approval.
export const retained = Prisma.sql`(expires_at>clock_timestamp() OR
  (config->'persistent'='true'::jsonb AND expires_at>clock_timestamp()-interval '720 hours'))`;

export function acceptsCredential(row: StoredSubmission, credential?: string) {
  if (row.suspended) return false;
  if (!row.config.persistent) return credential === undefined;
  if (!credential || !row.credential) return false;
  const digest = createHash('sha256').update(credential, 'ascii').digest();
  return timingSafeEqual(digest, Buffer.from(row.credential, 'hex'));
}

// Bind the meaning and destination of the approved inputs. An added
// unrelated optional property is compatible. Changes to required fields,
// generated keys, placement or any participating field require a new ID.
export function schemaBinding(schema: RecordType, config: SubmissionConfig) {
  const used = new Set([
    ...config.fields,
    ...Object.keys(config.fixed ?? {}),
    ...generatedSubmissionFields(schema),
  ]);
  return createHash('sha256')
    .update(
      JSON.stringify([
        schema.type,
        schema.scope,
        schema.hierarchy,
        schema.fields
          .filter(f => used.has(f.key) || f.required)
          .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
          .map(f => [
            f.key,
            f.kind,
            f.required ?? false,
            f.unique ?? false,
            f.read ?? schema.read,
            f.write ?? schema.write,
            f.options,
          ]),
      ])
    )
    .digest('hex');
}

export function mayUpdate(
  rights: RecordRights,
  row: StoredSubmission,
  change: Update
) {
  if (!row.config.persistent) return forbidden;
  if (change.action === 'suspend') return row.suspended ? stale : undefined;
  if (
    row.scope.identity.accountId !== rights.identity.accountId ||
    row.credential === change.verifier
  )
    return forbidden;
  if (row.binding !== schemaBinding(rights.schema, row.config)) return version;
  if (change.action === 'rotate') {
    if (
      !isDeepStrictEqual(row.scope, scopeFor(rights)) ||
      !endpointSummary(row, rights).active ||
      !mayEnableSubmission(rights, row.config)
    )
      return forbidden;
    return;
  }
  const { draft } = change;
  const invite = draft.inviteEmail
    ? invitationDigest(row.endpoint, draft.inviteEmail)
    : null;
  if (
    !mayEnableSubmission(rights, draft) ||
    draft.type !== rights.schema.type ||
    draft.audience !== row.config.audience ||
    invite !== row.invite ||
    !isDeepStrictEqual(draft.fixed ?? {}, row.config.fixed ?? {}) ||
    !isDeepStrictEqual(draft.fields, row.config.fields)
  )
    return forbidden;
  return;
}

export async function publishLease(
  tx: Transaction,
  rights: RecordRights,
  change: Update,
  row: StoredSubmission
): Promise<Result> {
  const patch =
    change.action === 'suspend'
      ? Prisma.sql`suspended=true`
      : change.action === 'rotate'
        ? Prisma.sql`credential_digest=${change.verifier}`
        : Prisma.sql`credential_digest=${change.verifier},suspended=false,accepted=0,
      scope=${JSON.stringify(scopeFor(rights))}::jsonb,
      config=${JSON.stringify({ ...row.config, limit: change.draft.limit, expiresAt: change.draft.expiresAt })}::jsonb,
      created_at=clock_timestamp(),expires_at=${new Date(change.draft.expiresAt)}`;
  const [updated] = await tx.$queryRaw<
    unknown[]
  >`UPDATE extension_submission_endpoints
    SET revision=gen_random_uuid(),${patch}
    WHERE endpoint_id=${row.endpoint}::uuid AND revision=${row.version}::uuid AND ${retained}
    RETURNING ${submissionColumns}`;
  if (!updated) return stale;
  const item = endpointSummary(storedSubmission.parse(updated), rights);
  await auditSubmission(tx, rights, item.endpoint, change.action, row.accepted);
  return { status: 'updated', item };
}

export async function auditSubmission(
  tx: Transaction,
  rights: RecordRights,
  endpoint: string,
  action: SubmissionChange['action'],
  accepted: number
) {
  const { workspaceId, extensionId, accountId } = rights.identity;
  await tx.$executeRaw`INSERT INTO extension_submission_audit
    (workspace_id,extension_id,type_id,endpoint_id,actor_id,action,accepted)
    VALUES(${workspaceId},${extensionId},${rights.schema.type},${endpoint}::uuid,${accountId},${action},${accepted})`;
}

export async function auditTrail(
  tx: Transaction,
  rights: RecordRights
): Promise<Result> {
  const scope = scopeOf({ ...rights.identity, type: rights.schema.type });
  const items = await tx.$queryRaw<
    Extract<Result, { status: 'audit' }>['items']
  >`
    SELECT endpoint_id AS endpoint,action,actor_id=${rights.identity.accountId} AS "byYou",
      floor(extract(epoch from occurred_at)*1000)::float8 AS at,accepted
    FROM extension_submission_audit WHERE ${scope}
      AND occurred_at>=clock_timestamp()-interval '2160 hours'
    ORDER BY seq DESC LIMIT 64`;
  return { status: 'audit', items };
}
