import { randomUUID } from 'node:crypto';

import {
  createRetryKey,
  type RecordTransaction,
  transaction,
} from '@affine/realtime/record-commit';
import { attachmentField } from '@affine/realtime/record-files';
import {
  type JobDraft,
  type JobReason,
  type JobRecipient,
  type JobStep,
} from '@affine/realtime/record-jobs';
import { type RecordData, validateRecord } from '@affine/realtime/records';

import type { Transaction } from './authority';
import { forbidden, type RecordRights, stale } from './permissions';
import type { RecordConnections } from './record-connections';
import { accessible, type Definition, invalid } from './record-job-store';
import type { ExtensionRecords } from './records';

type Effect = Extract<JobStep, { kind: 'request' | 'notify' }>;
type Selected = Pick<RecordData, 'id' | 'version' | 'values'>;
type ActionResult =
  | {
      status: 'error';
      code: Extract<
        JobReason,
        | 'not_found'
        | 'permission_denied'
        | 'conflict'
        | 'stale'
        | 'version'
        | 'invalid'
        | 'limit'
        | 'unavailable'
      >;
    }
  | { status: 'skipped' }
  | { status: 'ready'; targets: JobRecipient[]; definition: Definition }
  | { status: 'committed'; operationId?: string };

function canRead(rights: RecordRights, id: string, keys: string[]) {
  return (
    rights.can('view', id) &&
    rights.can('automate', id) &&
    keys.every(
      key =>
        !attachmentField(rights.schema, key) &&
        rights.can('view', id, key) &&
        rights.can('automate', id, key)
    )
  );
}

function visibleValues(rights: RecordRights, row: Selected, keys: string[]) {
  return (
    canRead(rights, row.id, keys) &&
    keys.every(key => {
      const field = rights.schema.fields.find(item => item.key === key);
      // A redacted reference must never turn into an empty condition or a
      // cleared value in a copy. Require the complete target scope.
      if (!field?.targetType) return true;
      const target = rights.related(field.targetType);
      return (
        target.can('view') &&
        !target.excluded().length &&
        target.can('automate') &&
        !target.excluded('automate').length
      );
    })
  );
}

type Execution = {
  id: string;
  origin: string;
  destinations: Definition['destinations'];
};
export async function planActions(
  tx: Transaction,
  rights: RecordRights,
  draft: JobDraft,
  records: ExtensionRecords,
  connections: Pick<RecordConnections, 'currentDestination'>,
  execution?: Execution
): Promise<ActionResult> {
  if (!accessible(rights)) return forbidden;
  const { type, version } = rights.schema;
  const operations: RecordTransaction['operations'] = [];
  const looked = new Map<number, Selected>();
  const indices = new Map<number, number>();
  const targets: JobRecipient[] = [];
  const destinations: Definition['destinations'] = [];
  const effects: { step: number; effect: Effect }[] = [];
  let condition = true;
  for (const [index, step] of draft.steps.entries()) {
    if (step.kind === 'lookup') {
      if (!canRead(rights, step.id, step.fields)) return forbidden;
      const reply = await records.readAuthorized(tx, rights, step.id);
      if (reply.status !== 'ok')
        return reply.status === 'error' ? reply : invalid;
      const row = reply.record;
      if (!visibleValues(rights, row, step.fields)) return forbidden;
      for (const c of step.when ?? []) {
        if (
          c.equals !== null &&
          validateRecord(rights.schema, { [c.field]: c.equals }).issues.some(
            issue => issue.code !== 'required'
          )
        )
          return invalid;
        if (
          JSON.stringify(row.values[c.field] ?? null) !==
          JSON.stringify(c.equals)
        )
          condition = false;
      }
      if (execution && !condition) return { status: 'skipped' };
      looked.set(index, row);
      continue;
    }
    if (step.kind === 'create' || step.kind === 'update') {
      const id = step.kind === 'create' ? randomUUID() : step.id;
      const values: Record<string, unknown> = { ...step.values };
      for (const map of step.map ?? []) {
        const row = looked.get(map.from);
        if (
          !row ||
          !rights.can('share', row.id, map.field) ||
          !rights.canSeeValue(map.field, row.values, 'share')
        )
          return forbidden;
        const value = row.values[map.field];
        if (value === undefined) return invalid;
        values[map.into] = value;
      }
      const keys = Object.keys(values);
      if (
        !canRead(rights, id, keys) ||
        !rights.writable(step.kind === 'create' ? 'create' : 'change', id, keys)
      )
        return forbidden;
      for (const key of keys) {
        const target = rights.schema.fields.find(
          field => field.key === key
        )?.targetType;
        if (
          target &&
          typeof values[key] === 'string' &&
          !rights.related(target).can('automate', values[key])
        )
          return forbidden;
      }
      indices.set(index, operations.length);
      operations.push({
        type,
        version,
        id,
        values,
        ...(step.kind === 'update' ? { expected: step.version } : {}),
      });
      continue;
    }
    const lookup = looked.get(step.from),
      item = operations[indices.get(step.from) ?? -1];
    const id = lookup?.id ?? item?.id;
    if (!id) return invalid;
    if (lookup && operations.some(o => o.id === id)) return invalid;
    if (step.kind === 'notify') {
      if (!rights.can('notify', id)) return forbidden;
    } else {
      if (
        !canRead(rights, id, step.fields) ||
        !rights.can('export', id) ||
        !step.fields.every(field => rights.can('export', id, field))
      )
        return forbidden;
      // A managed destination must match its exact approved revision. There
      // are no caller-supplied URLs, headers or free-form payloads.
      const result = await connections.currentDestination(
        tx,
        rights,
        step.connection
      );
      if (result.status === 'error') return result;
      const { revision, origin, account, service, fields, expiresAt } =
        result.destination;
      if (expiresAt <= Date.now() || step.fields.some(f => !fields.includes(f)))
        return forbidden;
      if (
        execution &&
        !execution.destinations.some(
          d => d.id === step.connection && d.revision === revision
        )
      )
        return stale;
      destinations.push({ id: step.connection, revision });
      targets.push({ connection: step.connection, origin, account, service });
    }
    effects.push({ step: index, effect: step });
  }
  let operationId: string | undefined;
  const rows = new Map<number, Pick<RecordData, 'id' | 'version'>>();
  if (operations.length) {
    const checked = transaction.safeParse({
      retryKey: execution?.id ?? createRetryKey(),
      origin: execution?.origin,
      operations,
    });
    if (!checked.success) return invalid;
    const result = await records.perform(tx, rights, checked.data, !execution);
    if (result.status === 'rejected' || result.status === 'error')
      return { status: 'error', code: result.code };
    if (execution && result.status === 'committed') {
      operationId = result.operationId;
      for (const [index, n] of indices) rows.set(index, result.items[n]);
    } else if (result.status !== 'preview' || execution) {
      // A receipt in a still-running job would violate our atomic boundary.
      // Abort rather than reporting a partial job as completed.
      throw new Error('Unexpected durable record transaction state');
    }
  }
  if (!execution)
    return { status: 'ready', targets, definition: { draft, destinations } };
  for (const { step, effect } of effects) {
    const source = looked.get(effect.from) ?? rows.get(effect.from);
    if (!source) throw new Error('Missing reviewed action source');
    const req = effect.kind === 'request' ? effect : undefined;
    const destination = req && destinations.find(d => d.id === req.connection);
    await tx.$executeRaw`INSERT INTO extension_job_effects(id,job_id,step,kind,record_id,revision,connection_id,connection_revision,fields)
    VALUES(${randomUUID()}::uuid,${execution.id}::uuid,${step},${effect.kind},${source.id}::uuid,${source.version}::uuid,
     ${destination?.id ?? null}::uuid,${destination?.revision ?? null}::uuid,${req ? JSON.stringify(req.fields) : null}::jsonb)`;
  }
  return { status: 'committed', operationId };
}
