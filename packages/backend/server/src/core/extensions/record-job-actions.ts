import { randomUUID } from 'node:crypto';

import {
  createRetryKey,
  type RecordWrite,
  transaction,
} from '@affine/realtime/record-commit';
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
import {
  compatibleInputs,
  loadEvent,
  matchesCondition,
  mayReadEvent,
} from './record-job-input';
import { canRead, JobAccessLost, writeAccess } from './record-job-rights';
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

function mayDispatch(
  rights: RecordRights,
  id: string | undefined,
  effect: Effect
) {
  return (
    rights.can('view', id) &&
    rights.can('automate', id) &&
    (effect.kind === 'notify'
      ? rights.can('notify', id)
      : canRead(rights, id, effect.fields) &&
        rights.can('export', id) &&
        effect.fields.every(field => rights.can('export', id, field)))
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
  event?: string | null;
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
  const operations: RecordWrite[] = [];
  if (!compatibleInputs(rights, draft)) return invalid;
  const looked = new Map<number | 'event', Selected>();
  const deferred = new Set<string>();
  const proposed = new Map<string, RecordRights>();
  if (draft.trigger) {
    if (!mayReadEvent(rights, draft.trigger)) return forbidden;
    if (execution) {
      if (!execution.event) return invalid;
      const source = await loadEvent(
        tx,
        rights,
        draft.trigger,
        execution.event
      );
      if (!source) return stale;
      looked.set('event', source);
    }
  }
  const indices = new Map<number, number>();
  const targets: JobRecipient[] = [];
  const destinations: Definition['destinations'] = [];
  const effects: { step: number; effect: Effect }[] = [];
  let condition = true;
  let tested = false;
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
    if (execution && !tested && draft.condition) {
      if (!matchesCondition(draft.condition, looked))
        return { status: 'skipped' };
      tested = true;
    }
    if (
      step.kind === 'create' ||
      step.kind === 'update' ||
      step.kind === 'updateEvent'
    ) {
      const fromEvent = step.kind === 'updateEvent';
      const source = looked.get('event');
      const current = fromEvent
        ? (source?.id ?? draft.trigger?.record)
        : step.kind === 'update'
          ? step.id
          : undefined;
      const id = current ?? randomUUID();
      if (fromEvent && !execution) deferred.add(id);
      const values: Record<string, unknown> = { ...step.values };
      for (const map of step.map ?? []) {
        const row = looked.get(map.from);
        if (map.from === 'event' && !execution) {
          if (!rights.can('share', draft.trigger?.record, map.field))
            return forbidden;
          deferred.add(id);
          continue;
        }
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
      const keys = [
        ...new Set([
          ...Object.keys(values),
          ...(step.map ?? []).map(item => item.into),
        ]),
      ];
      const subject =
        step.kind === 'create' && rights.schema.scope
          ? undefined
          : fromEvent
            ? current
            : id;
      if (!canRead(rights, subject, keys)) return forbidden;
      if (!execution && fromEvent && !current) {
        if (
          !rights.can('change') ||
          keys.some(k => !rights.can('change', undefined, k))
        )
          return forbidden;
      } else if (
        !rights.writable(step.kind === 'create' ? 'create' : 'change', id, keys)
      )
        return forbidden;
      if (!execution && deferred.has(id)) {
        // A future event has no row image to preview. Validate the literal
        // operands and mapped field kinds now, then the whole transaction
        // with actual values and the exact source version on execution.
        const checked = validateRecord(rights.schema, values);
        if (
          checked.issues.some(
            issue =>
              issue.code !== 'required' ||
              (step.kind === 'create' &&
                !step.map?.some(m => m.into === issue.field)) ||
              Object.hasOwn(values, issue.field)
          )
        )
          return invalid;
      }
      if (!deferred.has(id)) {
        const candidate = await writeAccess(
          tx,
          rights,
          records,
          id,
          step.kind === 'create',
          values
        );
        if (!candidate) return forbidden;
        proposed.set(id, candidate);
      }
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
        ...(step.kind === 'update'
          ? { expected: step.version }
          : fromEvent
            ? { expected: source?.version }
            : {}),
      });
      continue;
    }
    const lookup = looked.get(step.from),
      item = operations[indices.get(step.from) ?? -1];
    const id = lookup?.id ?? item?.id;
    if (!id) return invalid;
    if (lookup && operations.some(o => o.id === id)) return invalid;
    const subject = !execution && deferred.has(id) ? undefined : id;
    if (!mayDispatch(proposed.get(id) ?? rights, subject, step))
      return forbidden;
    if (step.kind === 'request') {
      // A managed destination must match its exact approved revision. There
      // are no caller-supplied URLs, headers or free-form payloads.
      const result = await connections.currentDestination(
        tx,
        rights,
        step.connection
      );
      if (result.status === 'error') return result;
      // Scheduled effects have no revisioned event to synchronize.
      if (result.sync) return forbidden;
      const { recordScope } = result.destination;
      if (
        recordScope &&
        subject &&
        (proposed.get(id) ?? rights).scopeKey(subject) !== recordScope
      )
        return forbidden;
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
      targets.push({
        connection: step.connection,
        origin,
        account,
        service,
        ...(recordScope ? { recordScope } : {}),
      });
    }
    effects.push({ step: index, effect: step });
  }
  let operationId: string | undefined;
  const rows = new Map<number, Pick<RecordData, 'id' | 'version'>>();
  const writes = execution
    ? operations
    : operations.filter(item => !deferred.has(item.id));
  if (writes.length) {
    const checked = transaction.safeParse({
      retryKey: execution?.id ?? createRetryKey(),
      origin: execution?.origin,
      operations: writes,
    });
    if (!checked.success) return invalid;
    const result = await records.perform(tx, rights, checked.data, !execution);
    if (result.status === 'rejected' || result.status === 'error')
      return { status: 'error', code: result.code };
    if (execution && result.status === 'committed') {
      operationId = result.operationId;
      for (const row of writes)
        if (!canRead(rights, row.id, Object.keys(row.values)))
          throw new JobAccessLost();
      if (draft.trigger) {
        const { workspaceId, extensionId } = rights.identity;
        await tx.$executeRaw`UPDATE extension_record_events SET triggered=true
          WHERE operation_id=${operationId}::uuid AND workspace_id=${workspaceId} AND extension_id=${extensionId}`;
      }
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
    if (!mayDispatch(rights, source.id, effect)) throw new JobAccessLost();
    const req = effect.kind === 'request' ? effect : undefined;
    const destination = req && destinations.find(d => d.id === req.connection);
    await tx.$executeRaw`INSERT INTO extension_job_effects(id,job_id,step,kind,record_id,revision,connection_id,connection_revision,fields)
    VALUES(${randomUUID()}::uuid,${execution.id}::uuid,${step},${effect.kind},${source.id}::uuid,${source.version}::uuid,
     ${destination?.id ?? null}::uuid,${destination?.revision ?? null}::uuid,${req ? JSON.stringify(req.fields) : null}::jsonb)`;
  }
  return { status: 'committed', operationId };
}
