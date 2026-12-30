import { createHash } from 'node:crypto';

import {
  type DeliveryApply,
  deliveryApply,
  type DeliveryReceipt,
  type DeliveryReply,
  type DeliveryRequest,
  deliveryRequest,
  type Route,
  type RouteChange,
  type RouteDestination,
} from '@affine/realtime/record-delivery';
import { Injectable, type OnModuleInit, Optional } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { RealtimeRegistry } from '../realtime/registry';
import {
  ExtensionAuthority,
  identityOf,
  scopeFor,
  type Transaction,
} from './authority';
import {
  forbidden,
  limit,
  type RecordRights,
  stale,
  version,
} from './permissions';
import { RecordChannels } from './record-channels';
import { accepts, activeSchema } from './record-connection-store';
import { RecordConnections } from './record-connections';
import { accessible } from './record-job-store';
import { uuidSet } from './record-query-plan';
import { maySelect, recipientFilter } from './record-recipients';
import {
  display,
  kindOf,
  owning,
  priorRoute,
  type Result,
  routeInputs,
  type RouteRow,
  saveRoute,
} from './record-route-store';
import { ExtensionRecords } from './records';

type Log = Extract<DeliveryRequest['task'], { action: 'delivery-log' }>;
export type DeliveryRow = {
  id: string;
  event_id: string;
  reconciled_request?: string | null;
  workspace_id: string;
  extension_id: string;
  type_id: string;
  actor_id: string;
  owner_id: string;
  target_id: string;
  record_id: string;
  channel: DeliveryReceipt['channel'];
  route_id: string | null;
  revision: string | null;
  effect_id: string | null;
  state: DeliveryReceipt['state'];
  reason: DeliveryReceipt['reason'] | null;
  attempts: number;
  lease_id: string | null;
  available_at: Date;
  created_at: Date;
};
type Audit = {
  delivery_id: string;
  occurred_at: Date;
  attempt: number;
  state: DeliveryReceipt['state'];
  reason: DeliveryReceipt['reason'] | null;
};
async function log(
  tx: Transaction,
  rights: RecordRights,
  { first, after, kind }: Log
): Promise<Result> {
  const send = kind === 'send';
  let recipient = Prisma.empty;
  if (!send) {
    const [active] = await tx.$queryRaw<
      RouteRow[]
    >`SELECT * FROM extension_record_routes
       WHERE ${owning(rights)} AND kind='follow' AND state='active'
       AND (grant_until IS NULL OR grant_until>clock_timestamp()) FOR SHARE`;
    if (!active || display(rights, active).state !== 'active')
      return { status: 'log', items: [] };
    recipient = recipientFilter(rights, active.selectors);
  }
  const hidden = [
    ...new Set([
      ...rights.excluded(),
      ...(send
        ? [...rights.excluded('export'), ...rights.excluded('automate')]
        : []),
    ]),
  ];
  const filter = Prisma.sql`${owning(rights)}
  ${
    send
      ? Prisma.sql`AND channel='request'`
      : Prisma.sql`AND channel<>'request' AND EXISTS(
    SELECT 1 FROM extension_record_notices n WHERE n.event_id=d.event_id AND n.recipient_id=d.owner_id AND n.revision=d.revision
      AND EXISTS(SELECT 1 FROM extension_records r WHERE r.workspace_id=d.workspace_id AND r.extension_id=d.extension_id
      AND r.type_id=d.type_id AND r.record_id=d.record_id ${recipient}))`
  }
  ${hidden.length ? Prisma.sql`AND record_id NOT IN (${uuidSet(hidden)})` : Prisma.empty}
  AND d.created_at>clock_timestamp() - 30 * interval '24 hours'`;
  const rows = await tx.$queryRaw<
    DeliveryRow[]
  >`SELECT * FROM extension_record_deliveries d WHERE ${filter}
   ${
     after
       ? Prisma.sql`AND (d.created_at,d.id)<(SELECT created_at,id FROM extension_record_deliveries d
      WHERE d.id=${after}::uuid AND ${filter})`
       : Prisma.empty
   }
   ORDER BY created_at DESC,id DESC LIMIT ${first + 1}`;
  const page = rows.slice(0, first);
  const attempts = page.length
    ? await tx.$queryRaw<Audit[]>`SELECT * FROM extension_delivery_attempts
   WHERE delivery_id IN (${Prisma.join(page.map(d => Prisma.sql`${d.id}::uuid`))}) ORDER BY seq`
    : [];
  const items = page.map((d): DeliveryReceipt => ({
    id: d.id,
    event: d.event_id,
    channel: d.channel,
    ...(send ? { connection: d.target_id } : {}),
    state: d.state,
    attempts: d.attempts,
    createdAt: d.created_at.getTime(),
    ...(d.state === 'pending' || d.state === 'running'
      ? { nextAt: d.available_at.getTime() }
      : {}),
    ...(d.reason ? { reason: d.reason } : {}),
    history: attempts
      .filter(a => a.delivery_id === d.id)
      .map(a => ({
        at: a.occurred_at.getTime(),
        state: a.state,
        attempt: a.attempt,
        ...(a.reason ? { reason: a.reason } : {}),
      })),
  }));
  return {
    status: 'log',
    items,
    ...(rows.length > first ? { next: page[first - 1].id } : {}),
  };
}

@Injectable()
export class WorkspaceRecordDelivery implements OnModuleInit {
  constructor(
    private readonly authority: ExtensionAuthority,
    private readonly records: ExtensionRecords,
    private readonly connections: RecordConnections,
    private readonly channels: RecordChannels,
    @Optional() private readonly registry?: RealtimeRegistry
  ) {}
  onModuleInit() {
    this.registry?.registerRequest({
      name: 'workspace.records.delivery',
      input: deliveryRequest,
      handle: (user, input, ctx) => this.run(user.id, input, ctx?.connectionId),
    });
    this.registry?.registerRequest({
      name: 'workspace.records.delivery.apply',
      input: deliveryApply,
      handle: (user, input, ctx) => this.run(user.id, input, ctx?.connectionId),
    });
  }
  async run(
    actor: string,
    input: DeliveryRequest | DeliveryApply,
    connection?: string
  ): Promise<DeliveryReply> {
    const { authority, type, version: expected, task } = input;
    const result = await this.authority.run<Result>(
      actor,
      input,
      connection,
      async (tx, rights) => {
        const kind = 'kind' in task ? task.kind : kindOf(task.change);
        if (
          !connection ||
          (kind === 'send' && (!accessible(rights) || !rights.can('export')))
        )
          return forbidden;
        if (task.action === 'routes') {
          const rows = await tx.$queryRaw<
            RouteRow[]
          >`SELECT * FROM extension_record_routes WHERE ${owning(rights)} AND kind=${kind} ORDER BY id LIMIT 32`;
          const items: Route[] = [];
          for (const row of rows) {
            const route = display(rights, row);
            if (
              row.kind === 'send' &&
              row.connection_id &&
              row.connection_revision &&
              route.state === 'active'
            ) {
              const link = await this.connections.destination(tx, rights, {
                id: row.connection_id,
                revision: row.connection_revision,
              });
              if (link.status !== 'ok') route.state = 'inactive';
            }
            items.push(route);
          }
          return { status: 'routes', items };
        }
        if (!(await activeSchema(tx, rights))) return version;
        if (task.action === 'delivery-log') return log(tx, rights, task);
        return this.review(
          tx,
          rights,
          task.change,
          connection,
          'review' in input ? input.review : undefined
        );
      }
    );
    if (
      task.action === 'delivery-apply' &&
      kindOf(task.change) === 'follow' &&
      task.change.revision &&
      (result.status === 'saved' || result.status === 'removed')
    ) {
      // Updating a follow retires tickets issued under its previous revision.
      // Invalidate only after commit. A refresh failure cannot undo the update.
      try {
        await this.channels.changed(actor);
      } catch {
        /* Clients also refresh on focus. */
      }
    }
    return { ...identityOf(input), authority, type, version: expected, result };
  }
  private async review(
    tx: Transaction,
    rights: RecordRights,
    change: RouteChange,
    connection: string,
    ticket?: DeliveryApply['review']
  ): Promise<Result> {
    const prior = await priorRoute(tx, rights, change);
    if (prior.status !== 'ok') return prior;
    const before = prior.row && display(rights, prior.row);
    let destination: RouteDestination | undefined;
    let revision: string | undefined;
    if (change.action === 'send') {
      if (!accepts(rights, { receive: [], send: change.fields }))
        return forbidden;
      const link = await this.connections.currentDestination(
        tx,
        rights,
        change.connection
      );
      if (link.status !== 'ok') return link;
      const { destination: target, sync } = link;
      // A synchronized send acknowledges the complete local revision. Its
      // rule must cover every selected field and only approved operations.
      if (
        !change.fields.every(f => target.fields.includes(f)) ||
        (sync &&
          (change.fields.length !== target.fields.length ||
            change.actions.some(action => !sync.send.includes(action))))
      )
        return forbidden;
      const { origin, account, service, expiresAt } = target;
      destination = {
        origin,
        account,
        service,
        expiresAt,
        ...(target.recordScope ? { recordScope: target.recordScope } : {}),
      };
      revision = target.revision;
    } else if (change.action === 'follow') {
      if (
        change.selectors &&
        !maySelect(rights, change.selectors, change.record)
      )
        return forbidden;
      const ids = new Set(
        change.selectors?.flatMap(s =>
          s.kind === 'subscription' ? s.records : []
        )
      );
      if (change.record) ids.add(change.record);
      if (ids.size) {
        const [count] = await tx.$queryRaw<
          { n: number }[]
        >`SELECT count(*)::int AS n FROM extension_records
          WHERE workspace_id=${rights.identity.workspaceId} AND extension_id=${rights.identity.extensionId}
          AND type_id=${rights.schema.type} AND record_id=ANY(${[...ids]}::uuid[])`;
        if (count?.n !== ids.size) return forbidden;
      }
      if (
        change.record &&
        (await this.records.readAuthorized(tx, rights, change.record))
          .status !== 'ok'
      )
        return forbidden;
    }
    const generation = rights.access.generation;
    const digest = createHash('sha256')
      .update(
        JSON.stringify([
          'delivery',
          scopeFor(rights),
          routeInputs(rights, change, destination?.recordScope),
          change,
          before,
          destination,
          revision,
        ])
      )
      .digest('hex');
    if (!ticket) {
      const now = Date.now();
      const deadline = Math.min(
        now + 120000,
        rights.until,
        destination?.expiresAt ?? Infinity
      );
      if (deadline <= now) return stale;
      const review = this.authority.reserve(
        connection,
        generation,
        digest,
        deadline
      );
      if (!review) return limit;
      return {
        status: 'review',
        validFor: deadline - now,
        review,
        ...(before ? { before } : {}),
        ...(destination ? { destination } : {}),
      };
    }
    const deadline = this.authority.consume(
      connection,
      generation,
      digest,
      ticket
    );
    if (!deadline) return stale;
    const result = await saveRoute(
      tx,
      rights,
      change,
      prior.row,
      revision,
      destination?.recordScope
    );
    this.authority.checkDeadline(deadline);
    return result;
  }
}
