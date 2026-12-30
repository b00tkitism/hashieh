import { randomUUID } from 'node:crypto';

import { createRetryKey } from '@affine/realtime/record-commit';
import type { RemoteBinding } from '@affine/realtime/record-connection';
import { type RecordValues, validateRecord } from '@affine/realtime/records';

import type { Transaction } from './authority';
import {
  forbidden,
  limit,
  type RecordRights,
  unavailable,
} from './permissions';
import {
  acknowledge,
  binding,
  capacity,
  conflict,
  deletionAccess,
  type LiveRecord,
  liveRecord,
} from './record-connection-bindings';
import { type Connection, withinService } from './record-connection-store';
import { removeAuthorized } from './record-remove';
import { scopeOf } from './record-store';
import type { ExtensionRecords } from './records';

const invalid = { status: 'invalid' } as const;
const changed = { status: 'conflict' } as const;
type Update = {
  action: RemoteBinding['action'];
  record: string;
  values: RecordValues;
};

export function mayImport(rights: RecordRights, id: string, keys: string[]) {
  return (
    rights.can('view', id) &&
    rights.can('automate', id) &&
    keys.every(
      key => rights.can('view', id, key) && rights.can('automate', id, key)
    )
  );
}

// The same preview and write path is used by signed events and reviewed
// conflict decisions. Existing access and the complete proposed placement
// must both allow the operation.
export async function receiveChange(
  tx: Transaction,
  records: ExtensionRecords,
  rights: RecordRights,
  source: Connection,
  change: Update,
  current: LiveRecord | undefined,
  apply: boolean
) {
  const { id: origin, consent } = source;
  const { action, record: id, values } = change;
  const keys = Object.keys(values);
  if (
    !keys.every(key => consent.receive.includes(key)) ||
    (consent.sync
      ? !consent.sync.receive.includes(action)
      : action !== 'create')
  )
    return forbidden;
  if (
    current &&
    (!withinService(rights, source, id) || !mayImport(rights, id, keys))
  )
    return forbidden;
  if (action === 'delete') {
    if (!current || keys.length) return invalid;
    if (
      !mayImport(
        rights,
        id,
        rights.schema.fields.map(f => f.key)
      )
    )
      return forbidden;
    const operation = { id: randomUUID(), origin };
    const result = await removeAuthorized(
      tx,
      rights,
      id,
      current.revision,
      operation,
      !apply
    );
    if (result.status === 'error') return result;
    return {
      status: 'written',
      version: current.revision,
      operationId: operation.id,
    } as const;
  }
  if (
    !current !== (action === 'create') ||
    (!keys.length && action === 'update')
  )
    return invalid;
  const projected = rights.proposed({
    id,
    values: { ...current?.fields, ...values },
  });
  if (
    !projected?.writable(current ? 'change' : 'create', id, keys) ||
    !withinService(projected, source, id) ||
    !mayImport(projected, id, keys)
  )
    return forbidden;
  const { type, version } = rights.schema;
  const plan = {
    retryKey: createRetryKey(),
    origin,
    operations: [
      {
        type,
        version,
        id,
        values,
        ...(current ? { expected: current.revision } : {}),
      },
    ],
  };
  const preview = await records.perform(tx, rights, plan, true);
  if (preview.status === 'error') return preview;
  if (preview.status === 'rejected') return invalid;
  if (preview.status !== 'preview') return unavailable;
  if (!apply) return { status: 'preview' } as const;
  const result = await records.perform(tx, rights, plan);
  if (result.status !== 'committed')
    throw new Error('Connection state changed');
  return {
    status: 'written',
    version: result.items[0].version,
    operationId: result.operationId,
  } as const;
}

export async function positionOf(
  tx: Transaction,
  rights: RecordRights,
  id: string
) {
  const [row] = await tx.$queryRaw<
    { position: bigint }[]
  >`SELECT position FROM extension_record_events
   WHERE ${scopeOf({ ...rights.identity, type: rights.schema.type })} AND record_id=${id}::uuid ORDER BY position DESC LIMIT 1`;
  return row?.position ?? 0n;
}

export async function receiveEvent(
  tx: Transaction,
  records: ExtensionRecords,
  rights: RecordRights,
  source: Connection,
  event: { sequence: number; values: RecordValues; binding?: RemoteBinding }
) {
  const { binding: link, values, sequence } = event;
  if (!link) {
    if (source.consent.sync) return invalid;
    return receiveChange(
      tx,
      records,
      rights,
      source,
      { action: 'create', record: randomUUID(), values },
      undefined,
      true
    );
  }
  const policy = source.consent.sync;
  if (!policy || !policy.receive.includes(link.action)) return forbidden;
  const pair = await binding(tx, source, { externalId: link.externalId });
  const record = pair?.record_id ?? randomUUID();
  const current = pair ? await liveRecord(tx, rights, record) : undefined;
  const access =
    pair && !current ? await deletionAccess(tx, rights, record) : rights;
  if (
    !access ||
    (pair &&
      (!withinService(access, source, record) ||
        !mayImport(access, record, Object.keys(values))))
  )
    return forbidden;
  if (
    pair?.pending ||
    pair?.removed ||
    link.revision !== Number(pair?.remote_revision ?? 0) + 1
  )
    return changed;
  if (!pair && link.action !== 'create') return changed;
  if (!pair && !(await capacity(tx, source))) return limit;
  if (
    pair &&
    link.action === 'create' &&
    ((!pair.awaiting && !pair.pending_create) || pair.remote_revision !== 0n)
  )
    return changed;
  const action = pair && link.action === 'create' ? 'update' : link.action;
  if (!policy.receive.includes(action)) return forbidden;
  if (pair && !current) {
    // A verified, still-authorized tombstone can agree with a signed delete
    // or hold a service update for an explicit keep-deleted decision.
    // Never resurrect or infer a deletion from a failed read.
    const operationId = randomUUID();
    if (link.action === 'delete') {
      if (Object.keys(values).length) return invalid;
      await acknowledge(
        tx,
        source,
        pair,
        {
          id: record,
          version: pair.local_revision,
          position: await positionOf(tx, rights, record),
        },
        link
      );
      return { status: 'written', operationId } as const;
    }
    if (action !== 'update') return changed;
    if (
      !Object.keys(values).length ||
      validateRecord(rights.schema, values).issues.some(
        issue => issue.code !== 'required'
      )
    )
      return invalid;
    if (!(await capacity(tx, source, true))) return limit;
    await conflict(tx, source, pair, {
      sequence,
      revision: link.revision,
      action: 'update',
      values,
    });
    return { status: 'held', operationId } as const;
  }
  const held =
    !!pair &&
    (pair.position === 0n ||
      pair.awaiting ||
      current?.revision !== pair.local_revision);
  const outcome = await receiveChange(
    tx,
    records,
    rights,
    source,
    { record, action, values },
    current,
    !held
  );
  if (outcome.status === 'error' || outcome.status === 'invalid')
    return outcome;
  if (held && pair && action !== 'create') {
    if (!(await capacity(tx, source, true))) return limit;
    await conflict(tx, source, pair, {
      sequence,
      revision: link.revision,
      action,
      values,
    });
    return { status: 'held', operationId: randomUUID() } as const;
  }
  if (outcome.status !== 'written') throw new Error('Missing change receipt');
  const position = await positionOf(tx, rights, record);
  await acknowledge(
    tx,
    source,
    pair,
    { id: record, version: outcome.version, position },
    link
  );
  return outcome;
}
