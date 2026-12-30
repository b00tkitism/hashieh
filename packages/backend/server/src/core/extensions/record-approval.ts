import { createHash, randomUUID } from 'node:crypto';

import {
  type ApprovalApply,
  type ApprovalChange,
  type ApprovalDetails,
  type ApprovalDraft,
  approvalLifetime,
  type ApprovalReply,
  type ApprovalRequest,
  type ApprovalVote,
} from '@affine/realtime/record-approval';
import { createRetryKey } from '@affine/realtime/record-commit';
import {
  recordType,
  type RecordValues,
  sameDefinition,
  validateRecord,
} from '@affine/realtime/records';
import { Prisma } from '@prisma/client';

import {
  type ExtensionAuthority,
  identityOf,
  type Transaction,
} from './authority';
import {
  forbidden,
  limit,
  type RecordRights,
  stale,
  unavailable,
  version,
} from './permissions';
import {
  approvalList,
  type ApprovalRow,
  approvalVotes,
  asSummary,
  canSubmit,
  saveApproval,
  storedApproval,
} from './record-approval-store';
import { type Execute, executeTransaction } from './record-commit';
import { scopeOf } from './record-store';

type Result = ApprovalReply['result'];
type Request = ApprovalRequest | ApprovalApply;
const invalid = { status: 'error', code: 'invalid' } as const;
const conflict = { status: 'error', code: 'conflict' } as const;
const size = (data: unknown) => Buffer.byteLength(JSON.stringify(data));

// The same row can move with its parent without changing its own revision.
// Recompute the full containment path on every decision, including ancestor
// versions. An earlier review cannot be replayed after leaving and returning.
function placement(rights: RecordRights, draft: ApprovalDraft) {
  if (!rights.schema.scope) return null;
  // New roots carry the scope in their reviewed initial values. For existing
  // rows keep ancestor versions so the active-request quota can check them.
  return draft.updates.flatMap(item =>
    item.version === null
      ? []
      : (rights.access.scopes?.placement(rights.schema.type, item.id) ?? [])
  );
}

/** A person may inspect a request only for a role they can still perform.
 * Keep destructive actions, file publication and relationship updates out
 * of this operation. Their own consent paths remain mandatory. */
function eligible(rights: RecordRights, row: ApprovalRow) {
  const actor = rights.identity.accountId;
  if (rights.access.guest) return false;
  const owner = actor === row.requester;
  if (!owner && !row.draft.reviewers.includes(actor)) return false;
  if (
    row.status === 'pending' &&
    JSON.stringify(row.placement) !==
      JSON.stringify(placement(rights, row.draft))
  )
    return false;
  for (const { id, values, version } of row.draft.updates) {
    const creating = version === null;
    let access = rights;
    if (creating) {
      if (!rights.schema.scope) return false;
      if (
        row.status === 'pending' &&
        rights.access.scopes?.has(rights.schema.type, id)
      )
        return false;
      const clean = validateRecord(rights.schema, values);
      if (clean.issues.length) return false;
      const target = rights.proposed({ id, values: clean.values });
      if (!target) return false;
      access = target;
    } else if (
      rights.schema.scope &&
      Object.hasOwn(values, rights.schema.scope.field)
    )
      return false;
    if (!access.can('view', id)) return false;
    const keys = Object.keys(values);
    if (
      owner
        ? !access.writable(creating ? 'create' : 'change', id, keys)
        : !access.can('approve', id)
    )
      return false;
    for (const key of keys) {
      const field = rights.schema.fields.find(item => item.key === key);
      if (
        !field ||
        field.kind === 'attachment' ||
        field.kind === 'reference' ||
        !access.can('view', id, key) ||
        (!owner && !access.can('approve', id, key))
      )
        return false;
    }
  }
  return true;
}

async function participants(
  tx: Transaction,
  authority: ExtensionAuthority,
  rights: RecordRights,
  row: ApprovalRow
) {
  let requester: RecordRights | undefined;
  const reviewers: RecordRights[] = [];
  if (row.draft.reviewers.includes(row.requester)) return;
  for (const id of [row.requester, ...row.draft.reviewers]) {
    const who =
      id === rights.identity.accountId
        ? rights
        : await authority.asAccount(tx, rights, id);
    if (!who || !eligible(who, row) || who.until < row.draft.expiresAt) return;
    if (id === row.requester) requester = who;
    else reviewers.push(who);
  }
  return requester ? { requester, reviewers, draft: row.draft } : undefined;
}

async function details(
  tx: Transaction,
  rights: RecordRights,
  row: ApprovalRow,
  votes: ApprovalVote[]
) {
  const summary = asSummary(row, rights.schema.type);
  const result: ApprovalDetails = { ...summary, updates: [], decisions: votes };
  if (summary.state !== 'pending') return result;
  const scope = scopeOf({ ...rights.identity, type: rights.schema.type });
  const targets = Prisma.join(
    row.draft.updates.map(item => Prisma.sql`${item.id}::uuid`)
  );
  const rows = await tx.$queryRaw<
    { id: string; revision: string; fields: RecordValues }[]
  >`
    SELECT record_id AS id,revision,fields FROM extension_records
    WHERE ${scope} AND record_id IN (${targets}) ORDER BY record_id FOR SHARE`;
  if (row.draft.updates.some(u => u.version === null)) {
    const [retired] = await tx.$queryRaw<
      { present: boolean }[]
    >`SELECT true AS present FROM extension_record_removed
      WHERE ${scope} AND record_id IN (${targets}) LIMIT 1`;
    if (retired) {
      result.state = 'invalidated';
      return result;
    }
  }
  for (const update of row.draft.updates) {
    const target = rows.find(item => item.id === update.id);
    if ((target?.revision ?? null) !== update.version) {
      result.state = 'invalidated';
      result.updates = [];
      return result;
    }
    const before: RecordValues = {};
    for (const key of Object.keys(update.values))
      if (target && Object.hasOwn(target.fields, key))
        before[key] = target.fields[key];
    result.updates.push({ ...update, before });
  }
  if (size(result.updates) > 128 * 1024) return;
  return result;
}

function mayDecide(
  row: ApprovalRow,
  votes: ApprovalVote[],
  actor: string,
  change: ApprovalChange
) {
  const owner = actor === row.requester;
  if (
    change.kind === 'submit' ||
    change.kind === 'revise' ||
    change.kind === 'cancel'
  )
    return owner;
  if (owner || !row.draft.reviewers.includes(actor)) return false;
  const current = [...votes]
    .reverse()
    .find(vote => vote.reviewer === actor)?.kind;
  return change.kind === 'withdraw'
    ? current === 'approve'
    : !current || current === 'withdraw';
}

async function checkSchema(tx: Transaction, rights: RecordRights) {
  const [stored] = await tx.$queryRaw<{ definition: unknown }[]>`
    SELECT definition FROM extension_record_types
    WHERE ${scopeOf({ ...rights.identity, type: rights.schema.type })} FOR SHARE`;
  const spec = recordType.safeParse(stored?.definition);
  return spec.success && sameDefinition(spec.data, rights.schema);
}

async function handle(
  tx: Transaction,
  authority: ExtensionAuthority,
  execute: Execute,
  rights: RecordRights,
  input: Request,
  connection: string
): Promise<Result> {
  const {
    accountId: actor,
    type,
    version: currentVersion,
    task,
    authority: lease,
  } = input;
  if (rights.access.guest) return forbidden;
  if (!(await checkSchema(tx, rights))) return version;
  if (task.action === 'approval-pending' || task.action === 'approval-updates')
    return await approvalList(tx, rights, task, row => eligible(rights, row));
  if (task.action === 'approval-get') {
    const row = await storedApproval(tx, rights, task.id, false);
    if (!row || !eligible(rights, row)) return forbidden;
    const votes = await approvalVotes(tx, rights, row);
    const request = await details(tx, rights, row, votes);
    return request ? { status: 'details', request } : limit;
  }
  const { change } = task;
  const apply = 'review' in input;
  const prior =
    change.kind === 'submit'
      ? undefined
      : await storedApproval(tx, rights, change.id, true);
  if (change.kind !== 'submit') {
    if (!prior || !eligible(rights, prior)) return forbidden;
    if (
      prior.revision !== change.revision ||
      prior.status !== 'pending' ||
      prior.draft.expiresAt <= Date.now()
    )
      return stale;
  }
  const votes = prior ? await approvalVotes(tx, rights, prior) : [];
  // A concurrent vote by another approved reviewer can count toward this
  // same immutable revision. A second ticket from this voter cannot survive
  // a decision and withdrawal by that voter, or an amended proposal.
  const revision =
    task.action === 'approval-apply'
      ? task.revision
      : 'draft' in change
        ? randomUUID()
        : change.revision;
  const key =
    'approval:' +
    createHash('sha256')
      .update(
        JSON.stringify([
          rights.identity,
          lease.enrollmentId,
          lease.policyVersion,
          type,
          currentVersion,
          change,
          'draft' in change
            ? placement(rights, change.draft)
            : prior?.placement,
          revision,
          votes.filter(v => v.reviewer === actor).length,
        ])
      )
      .digest('hex');
  const until = apply
    ? authority.consume(connection, rights.access.generation, key, input.review)
    : Math.min(rights.until, Date.now() + 120000);
  if (!until) return stale;

  let row: ApprovalRow;
  if ('draft' in change) {
    if (prior && prior.requester !== actor) return forbidden;
    if (prior && prior.number >= 8) return limit;
    if (!(await canSubmit(tx, rights, change.id, !!prior))) return limit;
    const { draft } = change;
    if (
      draft.expiresAt <= Date.now() ||
      draft.expiresAt > Date.now() + approvalLifetime
    )
      return invalid;
    row = {
      id: change.id,
      revision,
      number: (prior?.number ?? 0) + 1,
      requester: actor,
      placement: placement(rights, draft),
      draft,
      status: 'pending',
      operation: null,
    };
    for (const { values } of draft.updates) {
      const checked = validateRecord(rights.schema, values);
      if (checked.issues.some(issue => issue.code !== 'required'))
        return invalid;
    }
  } else {
    if (!prior || revision !== change.revision) return stale;
    row = prior;
    if (!mayDecide(row, votes, actor, change)) return conflict;
    if (change.kind !== 'cancel' && votes.length >= 32) return limit;
  }
  const decision = await participants(tx, authority, rights, row);
  if (!decision) return forbidden;
  const { requester } = decision;
  const reviewed: Execute = (client, request, access, operation) =>
    execute(client, request, access, operation, decision);
  const deadline = Math.min(
    until,
    row.draft.expiresAt,
    prior?.draft.expiresAt ?? Infinity
  );
  const shown = await details(tx, rights, row, 'draft' in change ? [] : votes);
  if (!shown) return limit;
  if (shown.state !== 'pending') return stale;
  const transaction = {
    retryKey: createRetryKey(),
    operations: row.draft.updates.map(({ id, version, values }) => ({
      type,
      id,
      version: currentVersion,
      ...(version !== null ? { expected: version } : {}),
      values,
    })),
  };
  const scope = {
    ...requester.identity,
    type,
    version: currentVersion,
    authority: lease,
  };
  if ('draft' in change) {
    const check = await executeTransaction(
      tx,
      requester,
      scope,
      transaction,
      reviewed,
      true
    );
    if (check.status === 'error') return check;
    if (check.status === 'rejected')
      return { status: 'error', code: check.code };
    if (check.status !== 'preview') return unavailable;
  }
  authority.checkDeadline(deadline);
  if (!apply) {
    const review = authority.reserve(
      connection,
      rights.access.generation,
      key,
      deadline
    );
    if (!review) return limit;
    return {
      status: 'review',
      request: shown,
      review,
      validFor: Math.max(0, deadline - Date.now()),
    };
  }

  if (change.kind === 'reject') row.status = 'rejected';
  if (change.kind === 'cancel') row.status = 'cancelled';
  if (change.kind === 'approve') {
    const current = new Set<string>();
    for (const vote of votes) {
      if (vote.kind === 'approve') current.add(vote.reviewer);
      else current.delete(vote.reviewer);
    }
    current.add(actor);
    if (current.size >= row.draft.required) {
      // Execute as the requester, under this enrollment lock. No external
      // callback can run between recording the decision and the G14 commit.
      const saved = await executeTransaction(
        tx,
        requester,
        scope,
        transaction,
        reviewed
      );
      if (saved.status === 'error') return saved;
      if (saved.status === 'committed') {
        row.status = 'applied';
        row.operation = saved.operationId;
      } else if (saved.status === 'rejected') row.status = 'failed';
      else throw new Error('Unexpected approval outcome');
    }
  }
  await saveApproval(tx, rights, row, change);
  authority.checkDeadline(deadline);
  return { status: 'saved', request: asSummary(row, type) };
}

export async function handleApproval(
  authority: ExtensionAuthority,
  execute: Execute,
  actor: string,
  input: Request,
  connection?: string
): Promise<ApprovalReply> {
  const { type, version, authority: lease } = input;
  const result = connection
    ? await authority.run(actor, input, connection, (tx, rights) =>
        handle(tx, authority, execute, rights, input, connection)
      )
    : unavailable;
  return { ...identityOf(input), type, version, authority: lease, result };
}
