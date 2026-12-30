import { createHash } from 'node:crypto';

import { liveRetryKey, retryKey } from '@affine/realtime/record-commit';
import {
  incomingEventBytes,
  remoteBinding,
} from '@affine/realtime/record-connection';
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
import { forbidden, limit } from './permissions';
import {
  type AdapterResponse,
  mapIncoming,
  nativeSignature,
} from './record-adapters';
import {
  profileHash,
  readProfiles,
  verifiedIncoming,
} from './record-connection-profiles';
import { receiveEvent } from './record-connection-receive';
import { activeConnection } from './record-connection-store';
import { ExtensionRecords } from './records';

const eventShape = z
  .object({
    eventId: retryKey,
    binding: remoteBinding.optional(),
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
    let mapping: AdapterResponse | undefined;
    const reply = (code: number, status: string, next?: number) => {
      if (!mapping)
        return res
          .status(code)
          .json(next === undefined ? { status } : { status, next });
      return res.status(code === 200 ? mapping.accepted : code).json({
        [mapping.status]: status,
        ...(next === undefined ? {} : { [mapping.next]: next }),
      });
    };
    try {
      const result = await this.accept(id, req, value => {
        mapping = value;
      });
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

  private async accept(
    id: string,
    req: RawBodyRequest<Request>,
    respond: (value: AdapterResponse) => void
  ) {
    const body = req.rawBody;
    if (
      !recordId.safeParse(id).success ||
      !body?.length ||
      body.length > incomingEventBytes ||
      req.originalUrl.includes('?') ||
      req.header('content-encoding') ||
      !req.is('application/json')
    )
      return unauthorized;
    const configured = await readProfiles();
    const provider = configured?.find(item => item.id === id);
    const adapter = provider?.receive?.adapter;
    const headers = adapter?.signature ?? nativeSignature;
    const revision = req.header(headers.revision) ?? '';
    const time = req.header(headers.timestamp) ?? '';
    const signature = req.header(headers.signature) ?? '';
    if (
      !provider ||
      !recordId.safeParse(revision).success ||
      !verifiedIncoming(provider, revision, time, signature, body)
    )
      return unauthorized;
    if (adapter?.response) respond(adapter.response);

    let input: unknown;
    try {
      input = JSON.parse(
        new TextDecoder('utf-8', { fatal: true }).decode(body)
      );
    } catch {
      return invalid;
    }
    const checked = eventShape.safeParse(
      adapter ? mapIncoming(input, adapter) : input
    );
    if (!checked.success || !liveRetryKey(checked.data.eventId)) return invalid;
    const { eventId, sequence, values } = checked.data;
    const keys = Object.keys(values).sort();
    const hash = createHash('sha256')
      .update(
        JSON.stringify([
          eventId,
          sequence,
          keys.map(key => [key, values[key]]),
          ...(checked.data.binding ? [checked.data.binding] : []),
        ])
      )
      .digest('hex');

    // Scope and identity are stored by the consenting principal, never
    // selected by the webhook body. Re-resolve them again under the lock.
    const [stored] = await this.db.$queryRaw<{ scope_info: unknown }[]>`
      SELECT scope_info FROM extension_record_connections
      WHERE connection_id=${id}::uuid AND revision=${revision}::uuid AND state='active'`;
    const scope = durableScope.safeParse(stored?.scope_info);
    if (!scope.success) return forbidden;
    return this.authority.background(
      scope.data,
      async (tx, rights) => {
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
        if (Date.now() >= deadline || !liveRetryKey(eventId))
          return unauthorized;
        const next = Number(cursor) + 1;
        const [old] = await tx.$queryRaw<
          {
            sequence: bigint;
            event_id: string;
            payload_hash: string;
            conflicted: boolean;
          }[]
        >`
        SELECT sequence,event_id,payload_hash,conflicted FROM extension_incoming_events
        WHERE connection_id=${id}::uuid AND (sequence=${sequence} OR event_id=${eventId}::uuid)`;
        if (old || sequence < next) {
          return {
            status:
              old?.event_id === eventId &&
              !old.conflicted &&
              old.payload_hash === hash &&
              Number(old.sequence) === sequence
                ? 'duplicate'
                : 'conflict',
            next,
          } as const;
        }
        if (sequence !== next) return { status: 'gap', next } as const;
        const [quota] = await tx.$queryRaw<{ used: bigint }[]>`
        SELECT count(*) AS used FROM extension_incoming_events
        WHERE connection_id=${id}::uuid AND received_at>clock_timestamp() - interval '24 hours'`;
        if (quota.used >= 2048n) return limit;

        const result = await receiveEvent(
          tx,
          this.records,
          rights,
          source.row,
          checked.data
        );
        if (result.status === 'preview') throw new Error('Missing receipt');
        if (result.status === 'conflict')
          return { status: 'conflict', next } as const;
        if (result.status === 'error' || result.status === 'invalid')
          return result;
        await tx.$executeRaw`INSERT INTO extension_incoming_events
        (connection_id,sequence,event_id,operation_id,payload_hash,conflicted)
        VALUES(${id}::uuid,${sequence},${eventId}::uuid,${result.operationId}::uuid,${hash},${result.status === 'held'})`;
        const updated = await tx.$executeRaw`UPDATE extension_record_connections
        SET incoming_sequence=${sequence},last_received_at=clock_timestamp()
        WHERE connection_id=${id}::uuid AND revision=${revision}::uuid AND state='active'
        AND incoming_sequence=${cursor}`;
        if (updated !== 1) throw new Error('Connection changed');
        this.authority.checkDeadline(deadline);
        return {
          status: result.status === 'held' ? 'conflict' : 'accepted',
          next: sequence + 1,
        } as const;
      },
      { kind: 'connection', id }
    );
  }
}

@Module({
  imports: [ExtensionCoreModule],
  controllers: [IncomingConnectionController],
})
export class ExtensionIncomingModule {}
