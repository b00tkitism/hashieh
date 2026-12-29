import { createHash, randomUUID } from 'node:crypto';

import {
  createRetryKey,
  liveRetryKey,
  retryKey,
} from '@affine/realtime/record-commit';
import { incomingEventBytes } from '@affine/realtime/record-connection';
import {
  boundedValues,
  recordId,
  recordValues,
} from '@affine/realtime/records';
import {
  Controller,
  Module,
  Param,
  Post,
  type RawBodyRequest,
  Req,
  Res,
} from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import type { Request, Response } from 'express';
import { z } from 'zod';

import { Throttle } from '../../base';
import { Public } from '../auth';
import { durableScope, ExtensionAuthority } from './authority';
import { ExtensionCoreModule } from './index';
import { forbidden, limit, unavailable } from './permissions';
import {
  profileHash,
  readProfiles,
  verifiedIncoming,
} from './record-connection-profiles';
import { activeConnection } from './record-connection-store';
import { ExtensionRecords } from './records';

const eventShape = z
  .object({
    eventId: retryKey,
    sequence: z
      .number()
      .int()
      .positive()
      .max(Number.MAX_SAFE_INTEGER - 1),
    values: recordValues.refine(boundedValues),
  })
  .strict();

const invalid = { status: 'invalid' } as const;
const unauthorized = { status: 'unauthorized' } as const;

@Public()
@Throttle('default', { limit: 120, ttl: 60_000 })
@Controller('/api/extension-events')
export class IncomingConnectionController {
  constructor(
    private readonly authority: ExtensionAuthority,
    private readonly records: ExtensionRecords,
    private readonly db: PrismaClient
  ) {}

  @Post(':id')
  async receive(
    @Param('id') id: string,
    @Req() req: RawBodyRequest<Request>,
    @Res() res: Response
  ) {
    res.header('Cache-Control', 'no-store');
    const reply = (code: number, status: string, next?: number) =>
      res.status(code).json(next === undefined ? { status } : { status, next });
    try {
      const result = await this.accept(id, req);
      switch (result.status) {
        case 'unauthorized':
          return reply(401, 'unauthorized');
        case 'invalid':
          return reply(422, 'invalid');
        case 'accepted':
        case 'duplicate':
          return reply(200, result.status, result.next);
        case 'gap':
        case 'conflict':
          return reply(409, result.status, result.next);
        case 'error':
          if (result.code === 'unavailable') return reply(503, 'unavailable');
          if (result.code === 'limit') return reply(429, 'limit');
          return reply(403, 'disabled');
      }
    } catch {
      // Neither validation input, signed headers nor database details
      // belong in application logs or the service's response.
      return reply(503, 'unavailable');
    }
  }

  private async accept(id: string, req: RawBodyRequest<Request>) {
    const body = req.rawBody;
    const revision = req.header('x-affine-connection-revision') ?? '';
    const time = req.header('x-affine-timestamp') ?? '';
    const signature = req.header('x-affine-signature') ?? '';
    if (
      !recordId.safeParse(id).success ||
      !recordId.safeParse(revision).success ||
      !body?.length ||
      body.length > incomingEventBytes ||
      req.originalUrl.includes('?') ||
      req.header('content-encoding') ||
      !req.is('application/json')
    )
      return unauthorized;
    const configured = await readProfiles();
    const provider = configured?.find(item => item.id === id);
    if (
      !provider ||
      !verifiedIncoming(provider, revision, time, signature, body)
    )
      return unauthorized;

    let input: unknown;
    try {
      input = JSON.parse(
        new TextDecoder('utf-8', { fatal: true }).decode(body)
      );
    } catch {
      return invalid;
    }
    const checked = eventShape.safeParse(input);
    if (!checked.success || !liveRetryKey(checked.data.eventId)) return invalid;
    const { eventId, sequence, values } = checked.data;
    const keys = Object.keys(values).sort();
    const hash = createHash('sha256')
      .update(
        JSON.stringify([eventId, sequence, keys.map(key => [key, values[key]])])
      )
      .digest('hex');

    // Scope and identity are stored by the consenting principal, never
    // selected by the webhook body. Re-resolve them again under the lock.
    const [stored] = await this.db.$queryRaw<{ scope_info: unknown }[]>`
      SELECT scope_info FROM extension_record_connections
      WHERE connection_id=${id}::uuid AND revision=${revision}::uuid AND state='active'`;
    const scope = durableScope.safeParse(stored?.scope_info);
    if (!scope.success) return forbidden;
    return this.authority.background(scope.data, async (tx, rights) => {
      const source = await activeConnection(tx, rights, id, revision);
      if (source.status !== 'active') return source;
      const { consent, incoming_sequence: cursor } = source.row;
      if (
        profileHash(source.profile) !== profileHash(provider) ||
        !consent.receive.length ||
        keys.some(key => !consent.receive.includes(key))
      )
        return forbidden;
      const deadline = Math.min(consent.expiresAt, Number(time) + 300000);
      if (Date.now() >= deadline || !liveRetryKey(eventId)) return unauthorized;
      const next = Number(cursor) + 1;
      const [old] = await tx.$queryRaw<
        { sequence: bigint; event_id: string; payload_hash: string }[]
      >`
        SELECT sequence,event_id,payload_hash FROM extension_incoming_events
        WHERE connection_id=${id}::uuid AND (sequence=${sequence} OR event_id=${eventId}::uuid)`;
      if (old || sequence < next) {
        return {
          status:
            old?.event_id === eventId &&
            old.payload_hash === hash &&
            Number(old.sequence) === sequence
              ? 'duplicate'
              : 'conflict',
          next,
        } as const;
      }
      if (sequence !== next) return { status: 'gap', next } as const;
      const record = randomUUID();
      if (
        !rights.writable('create', record, keys) ||
        !rights.can('automate', record) ||
        keys.some(
          key =>
            !rights.can('automate', record, key) ||
            !rights.can('view', record, key)
        )
      )
        return forbidden;
      const [quota] = await tx.$queryRaw<{ used: bigint }[]>`
        SELECT count(*) AS used FROM extension_incoming_events
        WHERE connection_id=${id}::uuid AND received_at>clock_timestamp() - interval '24 hours'`;
      if (quota.used >= 2048n) return limit;

      const { type, version } = rights.schema;
      const plan = {
        retryKey: createRetryKey(),
        origin: id,
        operations: [{ type, version, id: record, values }],
      };
      const preview = await this.records.perform(tx, rights, plan, true);
      if (preview.status === 'error') return preview;
      if (preview.status === 'rejected') return invalid;
      if (preview.status !== 'preview') return unavailable;
      const result = await this.records.perform(tx, rights, plan);
      if (result.status !== 'committed')
        throw new Error('Connection state changed');
      await tx.$executeRaw`INSERT INTO extension_incoming_events
        (connection_id,sequence,event_id,operation_id,payload_hash)
        VALUES(${id}::uuid,${sequence},${eventId}::uuid,${result.operationId}::uuid,${hash})`;
      const updated = await tx.$executeRaw`UPDATE extension_record_connections
        SET incoming_sequence=${sequence},last_received_at=clock_timestamp()
        WHERE connection_id=${id}::uuid AND revision=${revision}::uuid AND state='active'
        AND incoming_sequence=${cursor}`;
      if (updated !== 1) throw new Error('Connection changed');
      this.authority.checkDeadline(deadline);
      return { status: 'accepted', next: sequence + 1 } as const;
    });
  }
}

@Module({
  imports: [ExtensionCoreModule],
  controllers: [IncomingConnectionController],
})
export class ExtensionIncomingModule {}
