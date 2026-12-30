import { isDeepStrictEqual } from 'node:util';

import { recordId, type RecordValues } from '@affine/realtime/records';
import { Injectable } from '@nestjs/common';
import { Prisma, PrismaClient } from '@prisma/client';

import {
  durableScope,
  ExtensionAuthority,
  scopeFor,
  type Transaction,
} from './authority';
import type { RecordRights } from './permissions';
import { withinLocations } from './record-authorization-inputs';
import { activeSchema } from './record-connection-store';
import {
  consumeWake,
  deviceScope,
  endpointKey,
  type PushUser,
} from './record-push-store';
import { acceptsEndpoint, pushProfile } from './record-push-transport';
import { uuidSet } from './record-query-plan';
import { recipientFilter } from './record-recipients';
import { ExtensionRecords } from './records';

type Summary = { id: string; at: number; read: boolean };
type Route = { id: string; revision: string; scope_info: unknown };
type Live = {
  dependencies: unknown;
  channels: string[];
  selectors: unknown;
  record_id: string | null;
  grant_until: Date | null;
};
type Ticket = {
  id: string;
  event_id: string;
  record_id: string;
  actor_id: string;
  read_at: Date | null;
  issued_at: Date;
};
type Access = {
  tx: Transaction;
  rights: RecordRights;
  route: Route & Live;
  until: number;
};
type Detail = {
  validUntil: number;
  workspaceId: string;
  extensionId: string;
  type: string;
  id: string;
  values?: RecordValues;
};

function cursor(after?: string) {
  if (after === undefined) return;
  const [time, id, extra] = after.split('.');
  if (
    extra !== undefined ||
    !/^[0-9]{1,16}$/.test(time) ||
    !recordId.safeParse(id).success ||
    !Number.isSafeInteger(Number(time)) ||
    Number(time) > 8640000000000000
  )
    throw new Error('Invalid inbox cursor');
  return { at: Number(time), id };
}

// Only a ticket issued for the currently approved route can be opened.
// Apply row exceptions before counts or page limits. Joins remove deleted
// records from every surface even if retention has not run yet.
function visible({ rights, route }: Access) {
  const { workspaceId, extensionId, accountId } = rights.identity;
  const excluded = rights.excluded();
  return Prisma.sql`FROM extension_record_notices n
 JOIN extension_records r ON r.workspace_id=${workspaceId} AND r.extension_id=${extensionId}
   AND r.type_id=${rights.schema.type} AND r.record_id=n.record_id
 WHERE n.recipient_id=${accountId} AND n.route_id=${route.id}::uuid AND n.revision=${route.revision}::uuid
   ${recipientFilter(rights, route.selectors)}
   AND n.issued_at>clock_timestamp() - 30 * interval '24 hours'
   ${route.record_id ? Prisma.sql`AND n.record_id=${route.record_id}::uuid` : Prisma.empty}
   ${excluded.length ? Prisma.sql`AND n.record_id NOT IN (${uuidSet(excluded)})` : Prisma.empty}`;
}

@Injectable()
export class RecordTickets {
  constructor(
    private readonly db: PrismaClient,
    private readonly authority: ExtensionAuthority,
    private readonly records: ExtensionRecords
  ) {}

  private async allowed<T>(
    accountId: string,
    route: Route,
    work: (ctx: Access) => Promise<T>
  ) {
    const scope = durableScope.safeParse(route.scope_info);
    if (!scope.success || scope.data.identity.accountId !== accountId) return;
    const result = await this.authority.background(
      scope.data,
      async (tx, rights) => {
        const [live] = await tx.$queryRaw<
          Live[]
        >`SELECT channels,record_id,grant_until,selectors,dependencies FROM extension_record_routes
       WHERE id=${route.id}::uuid AND revision=${route.revision}::uuid AND state='active'
         AND kind='follow' AND (grant_until IS NULL OR grant_until>clock_timestamp()) AND owner_id=${accountId} AND workspace_id=${rights.identity.workspaceId}
         AND extension_id=${rights.identity.extensionId} AND type_id=${rights.schema.type} FOR SHARE`;
        if (
          !live ||
          !isDeepStrictEqual(scope.data, scopeFor(rights)) ||
          !withinLocations(rights.access.scopes, live.dependencies) ||
          !live.channels.includes('inbox') ||
          (live.record_id && !rights.can('view', live.record_id)) ||
          !(await activeSchema(tx, rights))
        )
          return { status: 'hidden' as const };
        const ctx: Access = {
          tx,
          rights,
          route: { ...route, ...live },
          until: Math.min(
            rights.until,
            live.grant_until?.getTime() ?? Infinity
          ),
        };
        const value = await work(ctx);
        this.authority.checkDeadline(ctx.until);
        return { status: 'visible' as const, value, until: ctx.until };
      }
    );
    if (result.status === 'error' && result.code === 'unavailable')
      throw new Error('Inbox access unavailable');
    if (result.status === 'visible' && result.until > Date.now()) return result;
    return;
  }
  private async ticket<T>(
    accountId: string,
    id: string,
    work: (ctx: Access, ticket: Ticket) => Promise<T>
  ) {
    if (!recordId.safeParse(id).success) return;
    const [route] = await this.db.$queryRaw<
      Route[]
    >`SELECT r.id,r.revision,r.scope_info
      FROM extension_record_notices n JOIN extension_record_routes r ON r.id=n.route_id AND r.revision=n.revision
      WHERE n.id=${id}::uuid AND n.recipient_id=${accountId} AND r.owner_id=${accountId}`;
    if (!route) return;
    const result = await this.allowed(accountId, route, async ctx => {
      const [ticket] = await ctx.tx.$queryRaw<
        Ticket[]
      >`SELECT n.* ${visible(ctx)} AND n.id=${id}::uuid FOR UPDATE OF n`;
      if (ticket) return work(ctx, ticket);
      return;
    });
    return result?.value;
  }
  async list(accountId: string, opts: { first?: number; after?: string } = {}) {
    const first = opts.first ?? 16;
    if (!Number.isInteger(first) || first < 1 || first > 32)
      throw new Error('Invalid page size');
    const start = cursor(opts.after);
    const routes = await this.db.$queryRaw<
      Route[]
    >`SELECT id,revision,scope_info FROM extension_record_routes
    WHERE owner_id=${accountId} AND state='active' AND kind='follow' ORDER BY id LIMIT 32`;
    const pages: { items: Summary[]; unread: number; until: number }[] = [];
    for (const route of routes) {
      const page = await this.allowed(accountId, route, async ctx => {
        const from = visible(ctx);
        const [count] = await ctx.tx.$queryRaw<
          { unread: number; oldest: Date | null }[]
        >`SELECT count(*)::int AS unread, min(n.issued_at) AS oldest ${from} AND n.read_at IS NULL`;
        const items = await ctx.tx.$queryRaw<Summary[]>`SELECT n.id,
       floor(extract(epoch from n.issued_at)*1000)::float8 AS at,n.read_at IS NOT NULL AS read ${from}
       ${start ? Prisma.sql`AND (date_trunc('milliseconds',n.issued_at),n.id)<(${new Date(start.at)}::timestamptz,${start.id}::uuid)` : Prisma.empty}
       ORDER BY date_trunc('milliseconds',n.issued_at) DESC,n.id DESC LIMIT ${first + 1}`;
        const oldest = Math.min(
          count.oldest?.getTime() ?? Infinity,
          ...items.map(item => item.at)
        );
        ctx.until = Math.min(ctx.until, oldest + 30 * 24 * 60 * 60 * 1000);
        return { items, unread: count.unread };
      });
      if (page) pages.push({ ...page.value, until: page.until });
    }
    const valid = pages.filter(page => Date.now() < page.until);
    const all = valid
      .flatMap(p => p.items)
      .sort((a, b) => b.at - a.at || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
    const items = all.slice(0, first),
      last = items[items.length - 1];
    const unread = valid.reduce((sum, page) => sum + page.unread, 0);
    return {
      validUntil: Math.min(
        Date.now() + 120000,
        ...valid.map(page => page.until)
      ),
      items,
      unread,
      ...(all.length > first ? { next: last.at + '.' + last.id } : {}),
    };
  }

  async open(accountId: string, id: string): Promise<Detail | null> {
    return (
      (await this.ticket(
        accountId,
        id,
        async ({ tx, rights, until }, ticket) => {
          const result = await this.records.readAuthorized(
            tx,
            rights,
            ticket.record_id
          );
          if (result.status !== 'ok') return null;
          const { workspaceId, extensionId } = rights.identity;
          return {
            workspaceId,
            extensionId,
            type: rights.schema.type,
            validUntil: Math.min(
              until,
              ticket.issued_at.getTime() + 30 * 24 * 60 * 60 * 1000,
              Date.now() + 60000
            ),
            id: ticket.record_id,
            values: result.record.values,
          };
        }
      )) ?? null
    );
  }
  async mark(accountId: string, id: string, read: boolean) {
    return (
      (await this.ticket(accountId, id, async ({ tx }, ticket) => {
        if (!!ticket.read_at === read) return false;
        return (
          (await tx.$executeRaw`UPDATE extension_record_notices SET read_at=${read ? new Date() : null}::timestamptz
      WHERE id=${id}::uuid AND recipient_id=${accountId}`) === 1
        );
      })) ?? false
    );
  }
  private async sender(ctx: Access, ticket: Ticket) {
    const { tx, rights } = ctx;
    const sender = await this.authority.asAccount(tx, rights, ticket.actor_id);
    if (sender) ctx.until = Math.min(ctx.until, sender.until);
    return (
      !!sender &&
      sender.can('notify', ticket.record_id) &&
      sender.can('view', ticket.record_id) &&
      sender.until > Date.now()
    );
  }
  async mayEmail(accountId: string, id: string, email: string) {
    return (
      (await this.ticket(accountId, id, async (ctx, ticket) => {
        if (
          !ctx.route.channels.includes('email') ||
          ticket.read_at ||
          !(await this.sender(ctx, ticket))
        )
          return false;
        const [job] = await ctx.tx.$queryRaw<
          { id: string }[]
        >`SELECT id FROM extension_record_deliveries
       WHERE event_id=${ticket.event_id}::uuid AND target_id=${accountId} AND channel='email'
        AND revision=${ctx.route.revision}::uuid AND state IN ('running','queued')
        AND created_at>clock_timestamp() - interval '24 hours'`;
        return (
          !!job &&
          !!(await ctx.tx.user.findUnique({
            where: {
              id: accountId,
              email,
              disabled: false,
              registered: true,
              emailVerifiedAt: { not: null },
            },
            select: { id: true },
          }))
        );
      })) ?? false
    );
  }
  // A native queue callback is not permission to send. Match one existing
  // channel attempt to the issued ticket and never resurrect a stopped route.
  async emailResult(ticketId: string, status: 'sent' | 'failed' | 'revoked') {
    if (!recordId.safeParse(ticketId).success) return;
    const reason =
      status === 'failed'
        ? 'delivery_failed'
        : status === 'revoked'
          ? 'permission_denied'
          : null;
    await this.db.$executeRaw`WITH ended AS (
      UPDATE extension_record_deliveries d SET state=${status},reason=${reason},ended_at=clock_timestamp(),lease_id=NULL
       FROM extension_record_notices n WHERE n.id=${ticketId}::uuid AND n.event_id=d.event_id
        AND n.revision=d.revision AND d.channel='email' AND d.target_id=n.recipient_id
        AND d.state IN ('queued','running')
       RETURNING d.id,d.attempts,d.state,d.reason)
     INSERT INTO extension_delivery_attempts(delivery_id,attempt,state,reason)
       SELECT id,attempts,state,reason FROM ended`;
  }
  // A push wake-up is deliberately empty. Opening the service worker
  // is never authority to display an alert, even after transport acceptance.
  async claimPush(user: PushUser, endpoint: string) {
    const profile = await pushProfile();
    if (
      !profile ||
      !acceptsEndpoint(profile, endpoint) ||
      (user.native &&
        (!user.native.device ||
          !user.native.distributor ||
          profile.native?.[user.native.platform] !== user.native.distributor))
    )
      return false;
    const digest = endpointKey(endpoint);
    // Expired visibility is conclusive for that particular wake. Drain
    // rejected targets in small batches so they cannot mask an older valid
    // alert on every call. Transient authority errors abort before deletion.
    for (let page = 0; page < 2; page++) {
      const rows = await this.db.$queryRaw<
        { id: string }[]
      >`SELECT n.id FROM extension_push_targets t
      JOIN extension_record_notices n ON n.id=t.notice_id
      JOIN extension_push_devices p ON p.id=t.device_id
      JOIN extension_record_deliveries d ON d.event_id=n.event_id AND d.target_id=n.recipient_id
       AND d.channel='push' AND d.revision=n.revision AND d.state IN ('sent','pending','running')
      WHERE p.user_session_id=${user.session} AND p.account_id=${user.accountId}
       AND ${deviceScope(user)}
       AND p.endpoint_key=${digest} AND p.application_key=${profile.publicKey}
       AND n.recipient_id=${user.accountId} AND n.read_at IS NULL AND t.claimed_at IS NULL
       AND d.attempts>0 AND d.created_at>clock_timestamp()-interval '24 hours'
      ORDER BY n.issued_at DESC,n.id LIMIT 16`;
      for (const row of rows)
        if (
          await this.ticket(user.accountId, row.id, async (ctx, ticket) => {
            if (
              ticket.read_at ||
              !ctx.route.channels.includes('push') ||
              !(await this.sender(ctx, ticket))
            )
              return false;
            return consumeWake(ctx.tx, user, row.id, digest, profile.publicKey);
          })
        )
          return true;
      if (!rows.length) return false;
      await this.db
        .$executeRaw`DELETE FROM extension_push_targets t USING extension_push_devices p
        WHERE t.device_id=p.id AND p.user_session_id=${user.session} AND p.account_id=${user.accountId}
        AND ${deviceScope(user)}
        AND p.endpoint_key=${digest} AND p.application_key=${profile.publicKey}
        AND t.notice_id=ANY(${rows.map(row => row.id)}::uuid[]) AND t.claimed_at IS NULL`;
      if (rows.length < 16) return false;
    }
    return false;
  }
  async claimAlert(accountId: string, channel: 'desktop' | 'mobile') {
    if (!['desktop', 'mobile'].includes(channel)) return false;
    const rows = await this.db.$queryRaw<
      { id: string }[]
    >`SELECT n.id FROM extension_record_deliveries d
     JOIN extension_record_notices n ON n.event_id=d.event_id AND n.recipient_id=d.target_id
     JOIN extension_record_routes r ON r.id=n.route_id AND r.revision=n.revision
     JOIN extension_records live ON live.workspace_id=r.workspace_id AND live.extension_id=r.extension_id AND live.type_id=r.type_id AND live.record_id=n.record_id
     WHERE d.target_id=${accountId} AND d.channel=${channel} AND d.state='pending' AND n.read_at IS NULL
       AND d.created_at>clock_timestamp() - interval '24 hours' AND r.state='active'
     ORDER BY d.created_at,d.id LIMIT 32`;
    for (const row of rows) {
      if (
        await this.ticket(accountId, row.id, async (ctx, ticket) => {
          if (
            !ctx.route.channels.includes(channel) ||
            ticket.read_at ||
            !(await this.sender(ctx, ticket))
          )
            return false;
          const [sent] = await ctx.tx.$queryRaw<
            { id: string }[]
          >`UPDATE extension_record_deliveries
       SET state='sent',ended_at=clock_timestamp(),attempts=1
       WHERE event_id=${ticket.event_id}::uuid AND target_id=${accountId} AND channel=${channel}
        AND revision=${ctx.route.revision}::uuid AND state='pending' AND created_at>clock_timestamp() - interval '24 hours'
       RETURNING id`;
          if (sent)
            await ctx.tx
              .$executeRaw`INSERT INTO extension_delivery_attempts(delivery_id,attempt,state) VALUES(${sent.id}::uuid,1,'sent')`;
          return !!sent;
        })
      )
        return true;
      // A definitive denial or a concurrently read ticket should not starve
      // older alerts. An unavailable authority throws before this point.
      await this.db
        .$executeRaw`UPDATE extension_record_deliveries d SET state='skipped',ended_at=clock_timestamp()
      FROM extension_record_notices n WHERE n.id=${row.id}::uuid AND n.event_id=d.event_id
        AND n.recipient_id=${accountId} AND d.target_id=n.recipient_id AND d.channel=${channel} AND d.state='pending'`;
    }
    return false;
  }
}
