import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

import type {
  DeliveryReply,
  RecipientSelectors,
  Route,
  RouteChange,
} from '@affine/realtime/record-delivery';
import { Prisma } from '@prisma/client';

import { scopeFor, type Transaction } from './authority';
import { forbidden, limit, type RecordRights, stale } from './permissions';
import {
  approvalExpiry,
  followInputs,
  serviceInputs,
  withinLocations,
} from './record-authorization-inputs';
import { retireFollows } from './record-delivery-retention';
import { maySelect } from './record-recipients';
import { scopeOf } from './record-store';

export type RouteRow = {
  grant_until: Date | null;
  id: string;
  revision: string;
  type_id: string;
  kind: Route['kind'];
  state: 'active' | 'muted';
  owner_id: string;
  scope_info: unknown;
  dependencies?: unknown;
  channels: string[];
  fields: string[];
  actions: string[];
  selectors?: RecipientSelectors | null;
  record_id: string | null;
  connection_id: string | null;
  connection_revision: string | null;
  updated_at: Date;
};
type Follow = Extract<RouteChange, { action: 'follow' }>;
type Send = Extract<RouteChange, { action: 'send' }>;
export type Result = DeliveryReply['result'];
export const missing = { status: 'error', code: 'not_found' } as const;
export const conflict = { status: 'error', code: 'conflict' } as const;
export function owning(rights: RecordRights) {
  return Prisma.sql`${scopeOf({ ...rights.identity, type: rights.schema.type })} AND owner_id=${rights.identity.accountId}`;
}
export function display(rights: RecordRights, row: RouteRow): Route {
  const { id, owner_id: owner, type_id: type, kind, revision } = row;
  const identity = {
    id,
    owner,
    type,
    kind,
    revision,
    updatedAt: row.updated_at.getTime(),
  };
  if (
    !isDeepStrictEqual(row.scope_info, scopeFor(rights)) ||
    !withinLocations(rights.access.scopes, row.dependencies) ||
    (row.selectors &&
      !maySelect(rights, row.selectors, row.record_id ?? undefined)) ||
    (row.record_id && !rights.can('view', row.record_id))
  )
    return { ...identity, state: 'inactive' };
  return {
    ...identity,
    state: row.state,
    settings:
      kind === 'follow'
        ? {
            action: 'follow',
            channels: row.channels as Follow['channels'],
            actions: row.actions as Follow['actions'],
            ...(row.selectors ? { selectors: row.selectors } : {}),
            ...(row.record_id ? { record: row.record_id } : {}),
          }
        : {
            action: 'send',
            connection: row.connection_id ?? '',
            fields: row.fields,
            actions: row.actions as Send['actions'],
          },
  };
}
export function kindOf(change: RouteChange) {
  return 'kind' in change ? change.kind : change.action;
}
export async function priorRoute(
  tx: Transaction,
  rights: RecordRights,
  change: RouteChange
) {
  const kind = kindOf(change);
  const [row] = await tx.$queryRaw<
    RouteRow[]
  >`SELECT * FROM extension_record_routes WHERE ${owning(rights)} AND kind=${kind} AND id=${change.id}::uuid FOR UPDATE`;
  if (change.revision) {
    if (!row) return missing;
    if (row.revision !== change.revision) return stale;
    if (change.action === 'send' && row.connection_id !== change.connection)
      return forbidden;
    if (change.action === 'mute') {
      if (display(rights, row).state === 'inactive') return stale;
      if (row.state === 'muted') return conflict;
    }
  } else if (row) return conflict;
  return { status: 'ok' as const, row };
}

// Type writers hold the enrollment lock. The account-level lock also
// serializes opt-ins to unrelated workspaces for the native inbox cap.
async function admission(
  tx: Transaction,
  rights: RecordRights,
  kind: Route['kind'],
  fresh: boolean
) {
  const { workspaceId, extensionId, accountId } = rights.identity;
  const [usage] = await tx.$queryRaw<
    { available: boolean }[]
  >`SELECT count(*)<2048 AS available FROM extension_route_audit
  WHERE workspace_id=${workspaceId} AND extension_id=${extensionId} AND occurred_at>clock_timestamp() - interval '24 hours'`;
  if (!usage.available) return false;
  if (!fresh) return true;
  if (kind === 'follow') {
    await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtextextended(${accountId},29012))`;
    await retireFollows(tx, accountId);
    const [owner] = await tx.$queryRaw<
      { open: boolean }[]
    >`SELECT count(*)<32 AS open FROM extension_record_routes
       WHERE kind='follow' AND owner_id=${accountId}`;
    if (!owner.open) return false;
  }
  const [cap] = await tx.$queryRaw<
    { open: boolean }[]
  >`SELECT count(*)<${kind === 'follow' ? 128 : 32} AS open FROM extension_record_routes
    WHERE ${scopeOf({ ...rights.identity, type: rights.schema.type })} AND kind=${kind}`;
  return cap.open;
}

export function routeInputs(
  rights: RecordRights,
  change: RouteChange,
  recordScope?: string
) {
  const action = change.action;
  const record = action === 'follow' ? change.record : undefined;
  // A member or role selector broadens the match with OR. A single
  // subscription selector alone is a bounded set of concrete records.
  const selector =
    action === 'follow' && change.selectors?.length === 1
      ? change.selectors[0]
      : undefined;
  const watched = record
    ? [record]
    : selector?.kind === 'subscription'
      ? selector.records
      : undefined;
  const inputs = watched
    ? followInputs(rights, watched)
    : serviceInputs(rights, recordScope);
  return inputs;
}
export async function saveRoute(
  tx: Transaction,
  rights: RecordRights,
  change: RouteChange,
  before: RouteRow | undefined,
  linkRevision?: string,
  recordScope?: string
): Promise<Result> {
  const { workspaceId: w, extensionId: e, accountId: a } = rights.identity;
  const { type: t } = rights.schema;
  const { id, action } = change;
  const kind = kindOf(change),
    revision = randomUUID();
  const connection =
    action === 'send' ? change.connection : (before?.connection_id ?? null);
  // Removing or muting a route must remain possible when normal limits bind.
  if (
    (action === 'follow' || action === 'send') &&
    !(await admission(tx, rights, kind, !before))
  )
    return limit;
  let result: Result;
  if (action === 'remove') {
    if (!before) return missing;
    const count =
      await tx.$executeRaw`DELETE FROM extension_record_routes WHERE id=${id}::uuid AND revision=${before.revision}::uuid`;
    if (count !== 1) return stale;
    result = { status: 'removed', id };
  } else {
    let row: RouteRow | undefined;
    if (action === 'mute') {
      if (!before) return missing;
      [row] = await tx.$queryRaw<
        RouteRow[]
      >`UPDATE extension_record_routes SET state='muted',revision=${revision}::uuid,updated_at=clock_timestamp()
      WHERE id=${id}::uuid AND revision=${before.revision}::uuid RETURNING *`;
    } else {
      const fields = action === 'send' ? change.fields : [];
      const channels = action === 'follow' ? change.channels : [];
      const record = action === 'follow' ? change.record : undefined;
      const selectors =
        action === 'follow' && change.selectors
          ? JSON.stringify(change.selectors)
          : null;
      const scope = JSON.stringify(scopeFor(rights));
      const inputs = routeInputs(rights, change, recordScope);
      const dependencies = JSON.stringify(inputs);
      const expiry = approvalExpiry(rights, inputs);
      const until = Number.isFinite(expiry) ? new Date(expiry) : null;
      const [position] = await tx.$queryRaw<
        { last: bigint }[]
      >`SELECT COALESCE(max(position),0) AS last FROM extension_record_events
       WHERE workspace_id=${w} AND extension_id=${e} AND type_id=${t}`;
      if (before) {
        [row] = await tx.$queryRaw<
          RouteRow[]
        >`UPDATE extension_record_routes SET state='active',revision=${revision}::uuid,
       selectors=${selectors}::jsonb,record_id=${record ?? null}::uuid,scope_info=${scope}::jsonb,dependencies=${dependencies}::jsonb,connection_revision=${linkRevision ?? null}::uuid,
       grant_until=${until}::timestamptz,fields=${fields}::text[],actions=${change.actions}::text[],channels=${channels}::text[],after_event=${position.last},
       updated_at=clock_timestamp() WHERE id=${id}::uuid AND revision=${before.revision}::uuid RETURNING *`;
      } else {
        [row] = await tx.$queryRaw<
          RouteRow[]
        >`INSERT INTO extension_record_routes
       (id,workspace_id,extension_id,type_id,owner_id,scope_info,dependencies,kind,revision,state,record_id,connection_id,
        connection_revision,fields,actions,channels,after_event,grant_until,selectors)
       VALUES(${id}::uuid,${w},${e},${t},${a},${scope}::jsonb,${dependencies}::jsonb,${kind},${revision}::uuid,'active',${record ?? null}::uuid,
        ${connection}::uuid,${linkRevision ?? null}::uuid,${fields}::text[],${change.actions}::text[],${channels}::text[],${position.last},${until}::timestamptz,${selectors}::jsonb)
       ON CONFLICT DO NOTHING RETURNING *`;
      }
    }
    if (!row) return conflict;
    result = { status: 'saved', route: display(rights, row) };
  }
  if (before) {
    await tx.$executeRaw`UPDATE extension_record_deliveries SET state='revoked',reason='disabled',lease_id=NULL,ended_at=clock_timestamp()
      WHERE route_id=${before.id}::uuid AND revision=${before.revision}::uuid AND state IN ('pending','running','queued')`;
    if (action !== 'remove')
      await tx.$executeRaw`DELETE FROM extension_record_notices WHERE route_id=${before.id}::uuid AND revision=${before.revision}::uuid`;
  }
  await tx.$executeRaw`INSERT INTO extension_route_audit(revision,workspace_id,extension_id,type_id,route_id,owner_id,action,connection_id)
   VALUES(${revision}::uuid,${w},${e},${t},${id}::uuid,${a},${action},${connection}::uuid)`;
  return result;
}
