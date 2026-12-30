import {
  type ApprovalChange,
  type ApprovalDraft,
  approvalDraft,
  type ApprovalEffects,
  approvalEffects,
  type ApprovalNotice,
  type ApprovalRequest,
  type ApprovalSummary,
  type ApprovalVote,
} from '@affine/realtime/record-approval';
import { Prisma } from '@prisma/client';

import type { Transaction } from './authority';
import type { RecordRights } from './permissions';
import type { AuthorizationInputs } from './record-authorization-inputs';
import { scopeOf } from './record-store';

export type ApprovalState = Exclude<ApprovalSummary['state'], 'invalidated'>;
export type StoredApproval = {
  id: string;
  revision: string;
  requester: string;
  status: ApprovalState;
  number: number;
  draft: unknown;
  effects: ApprovalEffects | null;
  placement: readonly (readonly [string, string | undefined, string])[] | null;
  operation: string | null;
};
export type ApprovalRow = Omit<StoredApproval, 'draft'> & {
  draft: ApprovalDraft;
};

function scope(rights: RecordRights) {
  return scopeOf({ ...rights.identity, type: rights.schema.type });
}

function eligibleScope(rights: RecordRights) {
  const { accountId } = rights.identity;
  return Prisma.sql`${scope(rights)}
    AND enrollment_id=${rights.enrollment.enrollmentId}::uuid
    AND policy_version=${rights.enrollment.policyVersion}::uuid
    AND schema_version=${rights.schema.version} AND permission_generation=${rights.access.generation}
    AND (requester_id=${accountId} OR (p.draft->'reviewers') ? ${accountId})`;
}

function parse(row: StoredApproval): ApprovalRow {
  return {
    ...row,
    draft: approvalDraft.parse(row.draft),
    effects: approvalEffects.nullable().parse(row.effects),
  };
}

const columns = Prisma.sql`request_id AS id,revision,requester_id AS requester,status,
  revision_number AS number,p.draft,p.placement,p.effects,operation_id AS operation`;
const requests = Prisma.sql`extension_record_approvals AS a
  JOIN extension_record_proposals AS p USING(workspace_id,extension_id,type_id,request_id,revision)`;

export async function storedApproval(
  tx: Transaction,
  rights: RecordRights,
  id: string,
  lock: boolean
) {
  const [row] = await tx.$queryRaw<StoredApproval[]>`
    SELECT ${columns} FROM ${requests}
    WHERE ${eligibleScope(rights)} AND request_id=${id}::uuid
    ${lock ? Prisma.sql`FOR UPDATE OF a` : Prisma.sql`FOR SHARE OF a`}`;
  if (row) return parse(row);
  return undefined;
}

const targetsCurrent = Prisma.sql`NOT EXISTS (
        SELECT 1 FROM jsonb_array_elements(p.draft->'updates') change
        LEFT JOIN extension_records r ON (r.workspace_id,r.extension_id,r.type_id,r.record_id)=
          (a.workspace_id,a.extension_id,a.type_id,(change->>'id')::uuid)
        WHERE r.revision IS DISTINCT FROM (change->>'version')::uuid OR (
          change->>'version' IS NULL AND EXISTS (
            SELECT 1 FROM extension_record_removed d WHERE (d.workspace_id,d.extension_id,d.type_id,d.record_id)=
              (a.workspace_id,a.extension_id,a.type_id,(change->>'id')::uuid)
          )
        )
      ) AND NOT EXISTS (
        SELECT 1 FROM jsonb_array_elements(nullif(p.placement,'null'::jsonb)) ancestor
        LEFT JOIN extension_records r ON (r.workspace_id,r.extension_id,r.type_id,r.record_id)=
          (a.workspace_id,a.extension_id,a.type_id,(ancestor->>0)::uuid)
        WHERE r.revision IS DISTINCT FROM (ancestor->>1)::uuid
      ) AND NOT EXISTS (
        SELECT 1 FROM jsonb_array_elements(p.effects->'records') point
        LEFT JOIN extension_records r ON (r.workspace_id,r.extension_id,r.type_id,r.record_id)=
          (a.workspace_id,a.extension_id,point->>'type',(point->>'id')::uuid)
        WHERE r.revision IS DISTINCT FROM (point->>'version')::uuid
      ) AND NOT EXISTS (
        SELECT 1 FROM jsonb_array_elements(p.effects->'files') item
        LEFT JOIN extension_record_files f ON (f.workspace_id,f.extension_id,f.type_id,f.file_id)=
          (a.workspace_id,a.extension_id,a.type_id,(item->>'file')::uuid)
        WHERE f.file_id IS NULL OR (item->>'kind'='after' AND (f.expires_at IS NULL OR f.expires_at<=clock_timestamp()))
      )`;

// A changed policy, generation, schema or target makes the proposal
// ineligible to execute. Retain the audit independently of open limits.
export async function canSubmit(
  tx: Transaction,
  rights: RecordRights,
  id: string,
  replacing: boolean
) {
  const { workspaceId: w, extensionId: e, accountId: a } = rights.identity;
  const [prior] = await tx.$queryRaw<{ present: boolean }[]>`
    SELECT true AS present FROM extension_record_approvals WHERE ${scope(rights)} AND request_id=${id}::uuid`;
  if (!!prior !== replacing) return false;
  const [row] = await tx.$queryRaw<{ ok: boolean }[]>`
    SELECT count(*)<2048 AND count(*) FILTER(WHERE active)<256
      AND count(*) FILTER(WHERE active AND requester_id=${a})<64 AS ok
    FROM (
      SELECT requester_id, (
        status='pending' AND expires_at>now() AND enrollment_id=${rights.enrollment.enrollmentId}::uuid
        AND policy_version=${rights.enrollment.policyVersion}::uuid
        AND permission_generation=${rights.access.generation}
        AND schema_version=(t.definition->>'version')::integer AND ${targetsCurrent}
      ) AS active
      FROM ${requests} JOIN extension_record_types AS t USING(workspace_id,extension_id,type_id)
      WHERE workspace_id=${w} AND extension_id=${e}
        AND NOT(request_id=${id}::uuid AND type_id=${rights.schema.type})
    ) AS requests_by_owner`;
  return row?.ok === true;
}

export function asSummary(row: ApprovalRow, type: string): ApprovalSummary {
  const {
    id,
    revision,
    requester,
    status,
    operation,
    draft: { reviewers, required, expiresAt },
  } = row;
  const state =
    status === 'pending' && expiresAt <= Date.now() ? 'expired' : status;
  return {
    type,
    id,
    revision,
    requester,
    reviewers,
    required,
    expiresAt,
    state,
    ...(operation ? { operationId: operation } : {}),
  };
}

export async function approvalVotes(
  tx: Transaction,
  rights: RecordRights,
  row: ApprovalRow
): Promise<ApprovalVote[]> {
  const votes = await tx.$queryRaw<
    (Omit<ApprovalVote, 'reason'> & { reason: string | null })[]
  >`
    SELECT actor_id AS reviewer, kind, floor(extract(epoch from occurred_at)*1000)::float8 AS at, reason
    FROM extension_record_decisions WHERE ${scope(rights)} AND request_id=${row.id}::uuid
    AND revision=${row.revision}::uuid AND kind IN ('approve','reject','withdraw') ORDER BY position LIMIT 33`;
  if (votes.length > 32) throw new Error('Invalid approval history');
  return votes.map(({ reason, ...vote }) =>
    reason ? { ...vote, reason } : vote
  );
}

async function notify(
  tx: Transaction,
  rights: RecordRights,
  row: ApprovalRow,
  kind: ApprovalNotice['kind'],
  reason?: string
) {
  const { workspaceId: w, extensionId: e, accountId: a } = rights.identity;
  const { type } = rights.schema;
  const [event] = await tx.$queryRaw<{ position: bigint }[]>`
    INSERT INTO extension_record_decisions(workspace_id,extension_id,type_id,request_id,revision,actor_id,kind,reason)
    VALUES(${w},${e},${type},${row.id}::uuid,${row.revision}::uuid,${a},${kind},${reason ?? null})
    RETURNING position`;
  const recipients = [row.requester, ...row.draft.reviewers];
  await tx.$executeRaw`
    INSERT INTO extension_approval_inbox(workspace_id,extension_id,type_id,recipient_id,position)
    VALUES ${Prisma.join(recipients.map(recipient => Prisma.sql`(${w},${e},${type},${recipient},${event.position})`))}`;
}

export async function saveApproval(
  tx: Transaction,
  rights: RecordRights,
  row: ApprovalRow,
  change: ApprovalChange,
  dependencies: AuthorizationInputs
) {
  const { workspaceId: w, extensionId: e } = rights.identity;
  const { type } = rights.schema;
  const { id, revision, number, draft, status, operation } = row;
  if (change.kind === 'submit') {
    await tx.$executeRaw`
      INSERT INTO extension_record_approvals(workspace_id,extension_id,type_id,request_id,requester_id,
        enrollment_id,policy_version,permission_generation,schema_version,revision,revision_number,status,expires_at)
      VALUES(${w},${e},${type},${id}::uuid,${row.requester},${rights.enrollment.enrollmentId}::uuid,
        ${rights.enrollment.policyVersion}::uuid,${rights.access.generation},${rights.schema.version},${revision}::uuid,
        1,'pending',${new Date(draft.expiresAt)})`;
  } else {
    const changed = await tx.$executeRaw`UPDATE extension_record_approvals SET
      revision=${revision}::uuid, revision_number=${number},status=${status},operation_id=${operation}::uuid,
      expires_at=${new Date(draft.expiresAt)}, updated_at=clock_timestamp()
      WHERE ${scope(rights)} AND request_id=${id}::uuid AND revision=${change.revision}::uuid AND status='pending'`;
    if (changed !== 1) throw new Error('Approval changed');
  }
  if ('draft' in change)
    await tx.$executeRaw`
    INSERT INTO extension_record_proposals(workspace_id,extension_id,type_id,request_id,revision,draft,placement,effects,dependencies)
    VALUES(${w},${e},${type},${id}::uuid,${revision}::uuid,${JSON.stringify(draft)}::jsonb,${JSON.stringify(row.placement)}::jsonb,${row.effects ? JSON.stringify(row.effects) : null}::jsonb,${JSON.stringify(dependencies)}::jsonb)`;
  await notify(
    tx,
    rights,
    row,
    change.kind,
    'reason' in change ? change.reason : undefined
  );
  if (status === 'applied' || status === 'failed')
    await notify(tx, rights, row, status);
}

type PageTask = Extract<
  ApprovalRequest['task'],
  { action: 'approval-updates' | 'approval-pending' }
>;
export async function approvalList(
  tx: Transaction,
  rights: RecordRights,
  task: PageTask,
  visible: (row: ApprovalRow) => boolean
) {
  const { type } = rights.schema;
  const { accountId } = rights.identity;
  const { first, after } = task;
  if (task.action === 'approval-pending') {
    // All active requests share the same 256-item namespace quota. Filter
    // target revision and eligibility before measuring the requested page.
    const all = await tx.$queryRaw<StoredApproval[]>`
      SELECT ${columns} FROM ${requests}
      WHERE ${eligibleScope(rights)} AND status='pending' AND expires_at>clock_timestamp()
      ${after ? Prisma.sql`AND request_id>${after}::uuid` : Prisma.empty}
      AND ${targetsCurrent}
      ORDER BY request_id LIMIT 256`;
    const items: ApprovalSummary[] = [];
    for (const entry of all) {
      const row = parse(entry);
      if (!visible(row)) continue;
      if (items.length === first)
        return {
          status: 'pending' as const,
          items,
          next: items[items.length - 1].id,
        };
      items.push(asSummary(row, type));
    }
    return { status: 'pending' as const, items };
  }

  const items: ApprovalNotice[] = [];
  let position: bigint | undefined;
  if (after) {
    const [anchor] = await tx.$queryRaw<{ position: bigint }[]>`
      SELECT position FROM extension_approval_inbox
      JOIN extension_record_decisions USING(workspace_id,extension_id,type_id,position)
      WHERE ${scope(rights)} AND recipient_id=${accountId} AND event_id=${after}::uuid`;
    if (!anchor) return { status: 'error' as const, code: 'stale' as const };
    position = anchor.position;
  }
  type Alert = StoredApproval &
    Pick<ApprovalNotice, 'eventId' | 'at' | 'kind'> & { position: bigint };
  // Walk only this participant's notifications. Recheck access after every
  // enrollment change and never return a hidden event ID as a cursor.
  for (let page = 0; page < 16; page++) {
    const alerts: Alert[] = await tx.$queryRaw<Alert[]>`
      SELECT ${columns},position,event_id AS "eventId",kind,
        floor(extract(epoch from occurred_at)*1000)::float8 AS at
      FROM ${requests}
      JOIN extension_record_decisions USING(workspace_id,extension_id,type_id,request_id,revision)
      JOIN extension_approval_inbox USING(workspace_id,extension_id,type_id,position)
      WHERE ${eligibleScope(rights)} AND recipient_id=${accountId}
      ${position !== undefined ? Prisma.sql`AND position<${position}` : Prisma.empty}
      ORDER BY position DESC LIMIT 32`;
    for (const entry of alerts) {
      position = entry.position;
      if (!visible(parse(entry))) continue;
      if (items.length === first)
        return {
          status: 'updates' as const,
          items,
          next: items[items.length - 1].eventId,
        };
      const { id, revision, eventId, at, kind } = entry;
      items.push({ type, id, revision, eventId, at, kind });
    }
    if (alerts.length < 32) return { status: 'updates' as const, items };
  }
  return { status: 'error' as const, code: 'limit' as const };
}
