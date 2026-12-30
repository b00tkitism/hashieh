import { isDeepStrictEqual } from 'node:util';

import {
  dataOfRecord,
  type RecordData,
  recordKey,
  type RecordValues,
} from '@affine/realtime/records';
import { z } from 'zod';

import { scopeFor, type Transaction } from './authority';
import { type RecordRights } from './permissions';
import { withinLocations } from './record-authorization-inputs';
import type { ConnectionEvent } from './record-connections';
import type { DeliveryRow } from './record-delivery';
import { accessible } from './record-job-store';
import { receives } from './record-recipients';
import type { RouteRow } from './record-route-store';
import type { ExtensionRecords } from './records';

type Effect = {
  connection_id: string | null;
  connection_revision: string | null;
  fields: unknown;
  revision: string;
  scope: unknown;
  dependencies: unknown;
  owner_id: string;
  queued_at: Date;
  kind: 'notify' | 'request';
  state: string;
  expires_at: Date;
};
type Event = {
  current_value: unknown;
  verified_delete: boolean;
  prior: unknown;
  occurred_at: Date;
  action: 'create' | 'update' | 'delete';
};
export type DeletionAccess = {
  owner: Pick<RecordRights, 'can'>;
  writer: Pick<RecordRights, 'can'>;
};
export type Source = {
  deleted?: DeletionAccess;
  route?: RouteRow;
  effect?: Effect;
  current?: RecordData;
  prior?: RecordData;
  action: ConnectionEvent['action'];
  at: number;
  until: number;
};
const fields = z.array(recordKey).min(1).max(16);

// Reconstruct the approved change only on the server. An effect that read
// an existing row pins that exact revision. For changes, the event stores
// the committed version and the recipient must still be able to read it.
export async function resolveSource(
  tx: Transaction,
  records: ExtensionRecords,
  row: DeliveryRow,
  rights: RecordRights,
  actor: RecordRights,
  deleted?: DeletionAccess
): Promise<Source | undefined> {
  const { workspaceId: w, extensionId: e, accountId: a } = rights.identity;
  const { type: t, version } = rights.schema;
  const id = row.record_id;
  const send = row.channel === 'request';
  if (
    row.workspace_id !== w ||
    row.extension_id !== e ||
    row.type_id !== t ||
    row.owner_id !== a ||
    !(deleted?.writer ?? actor).can('view', id) ||
    !(deleted?.owner ?? rights).can('view', id) ||
    (!!deleted && (!send || !!row.effect_id)) ||
    (!send && (!actor.can('notify', id) || row.target_id !== a))
  )
    return;
  let route: RouteRow | undefined;
  if (row.route_id) {
    [route] = await tx.$queryRaw<
      RouteRow[]
    >`SELECT * FROM extension_record_routes
      WHERE id=${row.route_id}::uuid AND revision=${row.revision}::uuid AND state='active' AND (grant_until IS NULL OR grant_until>clock_timestamp()) AND kind=${send ? 'send' : 'follow'}
      AND workspace_id=${w} AND extension_id=${e} AND type_id=${t} AND owner_id=${a} FOR SHARE`;
    if (
      !route ||
      !isDeepStrictEqual(route.scope_info, scopeFor(rights)) ||
      !withinLocations(rights.access.scopes, route.dependencies) ||
      (route.record_id && route.record_id !== id) ||
      (send && route.connection_id !== row.target_id)
    )
      return;
  }
  if (!route && (!send || !row.effect_id)) return;
  const until = Math.min(
    actor.until,
    rights.until,
    route?.grant_until?.getTime() ?? Infinity
  );
  if (row.effect_id) {
    const [effect] = await tx.$queryRaw<
      Effect[]
    >`SELECT x.connection_id,x.connection_revision,x.fields,x.revision,x.kind,x.queued_at,
       s.scope,s.dependencies,s.owner_id,s.state,s.expires_at FROM extension_job_effects x
      JOIN extension_jobs j ON j.id=x.job_id JOIN extension_schedules s ON s.id=j.schedule_id
      WHERE x.id=${row.effect_id}::uuid AND x.record_id=${id}::uuid AND j.state='completed' AND s.workspace_id=${w}
       AND s.extension_id=${e} AND s.type_id=${t} FOR SHARE OF s,j,x`;
    if (
      !effect ||
      !accessible(actor) ||
      !actor.can('automate', id) ||
      !isDeepStrictEqual(effect.scope, scopeFor(actor)) ||
      !withinLocations(actor.access.scopes, effect.dependencies) ||
      !['active', 'finished'].includes(effect.state) ||
      effect.expires_at.getTime() <= Date.now() ||
      effect.owner_id !== row.actor_id ||
      effect.kind !== (send ? 'request' : 'notify') ||
      (send && effect.connection_id !== row.target_id) ||
      (route && !route.actions.includes('scheduled'))
    )
      return;
    const now = await records.readAuthorized(tx, rights, id);
    if (now.status !== 'ok' || now.record.version !== effect.revision) return;
    if (
      !send &&
      !receives(route?.selectors, rights, actor, now.record, now.record)
    )
      return;
    return {
      route,
      effect,
      current: now.record,
      action: 'scheduled',
      at: effect.queued_at.getTime(),
      until: Math.min(until, effect.expires_at.getTime()),
    };
  }
  const [event] = await tx.$queryRaw<Event[]>`SELECT action,occurred_at,
   CASE WHEN action='delete' THEN NULL ELSE prior END AS prior,current_value,
   (prior->>'id'=record_id::text AND prior->>'type'=type_id AND prior->>'schemaVersion'=schema_version::text) AS verified_delete
   FROM extension_record_events
   WHERE event_id=${row.event_id}::uuid AND account_id=${row.actor_id} AND workspace_id=${w} AND extension_id=${e}
   AND type_id=${t} AND record_id=${id}::uuid AND schema_version=${version}`;
  if (!route || !event || !route.actions.includes(event.action)) return;
  const prior = event.prior ? dataOfRecord.parse(event.prior) : undefined;
  const current = event.current_value
    ? dataOfRecord.parse(event.current_value)
    : undefined;
  if (
    [prior, current].some(
      r => r && (r.id !== id || r.type !== t || r.schemaVersion !== version)
    )
  )
    return;
  if (event.action === 'delete') {
    if (!send || !deleted || !event.verified_delete || current) return;
  } else {
    if (!current || deleted) return;
    const live = await records.readAuthorized(tx, rights, id);
    if (
      live.status !== 'ok' ||
      (!send && !receives(route.selectors, rights, actor, current, live.record))
    )
      return;
  }
  return {
    route,
    deleted,
    prior,
    current,
    action: event.action,
    at: event.occurred_at.getTime(),
    until,
  };
}
function view(rights: RecordRights, data: RecordData) {
  const result = rights.visible(data);
  if (result.status === 'ok') return result.record.values;
  return;
}
export function visibleChange(source: Source, rights: RecordRights) {
  if (!source.current) return false;
  const current = view(rights, source.current);
  if (!current) return false;
  if (!source.prior) return true;
  const previous = view(rights, source.prior);
  return !!previous && !isDeepStrictEqual(previous, current);
}

export function outgoingPayload(
  row: DeliveryRow,
  source: Source,
  rights: RecordRights,
  actor: RecordRights
) {
  const revision =
    source.effect?.connection_revision ?? source.route?.connection_revision;
  const parsed = fields.safeParse(
    source.effect?.fields ?? source.route?.fields
  );
  if (!revision || !parsed.success || !accessible(rights)) return;
  const id = row.record_id;
  const keys = parsed.data;
  for (const who of [
    source.deleted?.owner ?? rights,
    source.deleted?.writer ?? actor,
  ]) {
    for (const action of ['view', 'export'] as const) {
      if (!who.can(action, id) || keys.some(key => !who.can(action, id, key)))
        return;
    }
  }
  const select = (record: RecordData | undefined) => {
    const values: RecordValues = {};
    if (record)
      for (const key of keys) {
        if (Object.hasOwn(record.values, key)) values[key] = record.values[key];
      }
    return values;
  };
  const values = select(source.current);
  if (
    source.action === 'update' &&
    !row.reconciled_request &&
    isDeepStrictEqual(values, select(source.prior))
  )
    return 'unchanged';
  const ref = { id: row.target_id, revision };
  const payload: ConnectionEvent = {
    eventId: row.event_id,
    at: source.at,
    action: source.action,
    id,
    values,
  };
  return { ref, payload };
}
