import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

import {
  type ApprovalApply,
  type ApprovalChange,
  approvalChanges,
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
import { inspectEffects, mayInspectEffects } from './record-approval-effects';
import {
  approvalList,
  type ApprovalRow,
  approvalVotes,
  asSummary,
  canSubmit,
  saveApproval,
  storedApproval,
} from './record-approval-store';
import { approvalExpiry, approvalInputs } from './record-authorization-inputs';
import { type Execute, executeTransaction } from './record-commit';
import type { ScopeDirectory } from './record-scopes';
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
 * Never disclose changed fields or reference targets before authorization. */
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
  for (const target of row.effects?.records ?? []) {
    const access = rights.related(target.type);
    if (target.version === null && row.status !== 'applied') continue;
    if (!access.can('view', target.id)) return false;
    if (
      !owner &&
      target.type === rights.schema.type &&
      (target.inherited ||
        row.draft.relationships?.some(edge =>
          [edge.from, edge.to].some(
            end => end.type === target.type && end.id === target.id
          )
        )) &&
      !access.can('approve', target.id)
    )
      return false;
  }
  let planned = rights;
  for (const { id, values, version } of row.draft.updates) {
    const creating = version === null;
    let access = rights;
    if (creating) {
      if (
        row.status === 'pending' &&
        rights.access.scopes?.has(rights.schema.type, id)
      )
        return false;
      const clean = validateRecord(rights.schema, values);
      if (clean.issues.length) return false;
      const target = planned.proposed({ id, values: clean.values });
      if (!target) return false;
      planned = target;
      access = target;
    }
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
  row: ApprovalRow,
  directory?: ScopeDirectory
) {
  let requester: RecordRights | undefined;
  const reviewers: RecordRights[] = [];
  if (row.draft.reviewers.includes(row.requester)) return;
  for (const id of [row.requester, ...row.draft.reviewers]) {
    const who =
      id === rights.identity.accountId
        ? rights
        : await authority.asAccount(tx, rights, id);
    if (
      !who ||
      !eligible(who, row) ||
      !mayInspectEffects(who, row, directory) ||
      who.until <= Date.now()
    )
      return;
    if (id === row.requester) requester = who;
    else reviewers.push(who);
  }
  if (!requester) return;
  const dependencies = approvalInputs(requester, row, reviewers);
  const people = [requester, ...reviewers];
  if (people.some(p => approvalExpiry(p, dependencies) < row.draft.expiresAt))
    return;
  return {
    requester,
    reviewers,
    draft: row.draft,
    effects: row.effects,
    dependencies,
    until: Math.min(...people.map(p => p.until)),
  };
}

async function details(
  tx: Transaction,
  rights: RecordRights,
  row: ApprovalRow,
  votes: ApprovalVote[],
  capture = false
): Promise<
  | { request: ApprovalDetails; directory?: ScopeDirectory }
  | { error: typeof forbidden | typeof stale | typeof limit }
> {
  const summary = asSummary(row, rights.schema.type);
  const result: ApprovalDetails = { ...summary, updates: [], decisions: votes };
  if (summary.state !== 'pending') return { request: result };
  const invalidated = () => ({
    request: { ...result, state: 'invalidated' as const, updates: [] },
  });
  const full = new Map<string, RecordValues>();
  const scope = scopeOf({ ...rights.identity, type: rights.schema.type });
  const targets = row.draft.updates.length
    ? Prisma.join(row.draft.updates.map(item => Prisma.sql`${item.id}::uuid`))
    : Prisma.sql`NULL::uuid`;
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
    if (retired) return invalidated();
  }
  for (const update of row.draft.updates) {
    const target = rows.find(item => item.id === update.id);
    if ((target?.revision ?? null) !== update.version) return invalidated();
    if (target) full.set(update.id, target.fields);
    const before: RecordValues = {};
    for (const key of Object.keys(update.values))
      if (target && Object.hasOwn(target.fields, key))
        before[key] = target.fields[key];
    result.updates.push({ ...update, before });
  }
  const assessed = await inspectEffects(tx, rights, row, result.updates, full);
  if ('status' in assessed)
    return !capture && assessed.code === 'stale'
      ? invalidated()
      : { error: assessed };
  if (capture) row.effects = assessed.effects;
  else if (!isDeepStrictEqual(row.effects, assessed.effects))
    return invalidated();
  if (!mayInspectEffects(rights, row, assessed.directory))
    return { error: forbidden };
  if (row.effects) result.effects = row.effects;
  if (row.draft.relationships) result.relationships = row.draft.relationships;
  if (size(result) > 128 * 1024) return { error: limit };
  return { request: result, directory: assessed.directory };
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
    const shown = await details(tx, rights, row, votes);
    return 'error' in shown
      ? shown.error
      : { status: 'details', request: shown.request };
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
      effects: null,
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
  const plan = approvalChanges(type, currentVersion, row.draft);
  if (!plan) return invalid;
  const shown = await details(
    tx,
    rights,
    row,
    'draft' in change ? [] : votes,
    'draft' in change
  );
  if ('error' in shown) return shown.error;
  if (shown.request.state !== 'pending') return stale;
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
          row.effects,
          revision,
          votes.filter(v => v.reviewer === actor).length,
        ])
      )
      .digest('hex');
  const until = apply
    ? authority.consume(connection, rights.access.generation, key, input.review)
    : Math.min(rights.until, Date.now() + 120000);
  if (!until) return stale;

  const decision = await participants(
    tx,
    authority,
    rights,
    row,
    shown.directory
  );
  if (!decision) return forbidden;
  const { requester } = decision;
  const deadline = Math.min(
    until,
    decision.until,
    row.draft.expiresAt,
    prior?.draft.expiresAt ?? Infinity
  );
  const transaction = { retryKey: createRetryKey(), ...plan };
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
      execute,
      true,
      decision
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
      request: shown.request,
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
        execute,
        false,
        decision
      );
      if (saved.status === 'error') return saved;
      if (saved.status === 'committed') {
        row.status = 'applied';
        row.operation = saved.operationId;
      } else if (saved.status === 'rejected') row.status = 'failed';
      else throw new Error('Unexpected approval outcome');
    }
  }
  await saveApproval(tx, rights, row, change, decision.dependencies);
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
