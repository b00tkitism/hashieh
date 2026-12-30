import {
  Body,
  Controller,
  Get,
  HttpCode,
  Module,
  Post,
  type RawBodyRequest,
  Req,
  Res,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { z } from 'zod';

import { Throttle } from '../../base';
import { Public, Session } from '../auth';
import { ExtensionCoreModule } from './index';
import { RecordPushDevices } from './record-push-devices';
import { recordPushWorker } from './record-push-script';
import { RecordTickets } from './record-tickets';

const account = z.string().min(1).max(512);
const endpoint = z.string().min(1).max(2048);
const key = z.string().regex(/^[A-Za-z0-9_-]{87}$/);
const input = z.discriminatedUnion('action', [
  z
    .object({
      action: z.literal('status'),
      account,
      endpoint: endpoint.optional(),
    })
    .strict(),
  z.object({ action: z.literal('enable'), account, endpoint, key }).strict(),
  z.object({ action: z.literal('disable'), account }).strict(),
  z.object({ action: z.literal('claim'), endpoint }).strict(),
  z
    .object({ action: z.literal('rotate'), previous: endpoint, endpoint, key })
    .strict(),
  z.object({ action: z.literal('expire'), previous: endpoint }).strict(),
]);

@Controller('/api/extension-push')
export class RecordPushController {
  constructor(
    private readonly devices: RecordPushDevices,
    private readonly tickets: RecordTickets
  ) {}
  @Public()
  @Get('worker.js')
  worker(@Res() res: Response) {
    return res
      .setHeader('Cache-Control', 'no-store')
      .setHeader('X-Content-Type-Options', 'nosniff')
      .setHeader('Service-Worker-Allowed', '/api/extension-push/')
      .type('application/javascript')
      .send(recordPushWorker);
  }
  @Throttle('default', { limit: 120, ttl: 60000 })
  @Post('device')
  @HttpCode(200)
  async device(
    @Req() req: RawBodyRequest<Request>,
    @Res() res: Response,
    @Session() session: Session,
    @Body() body: unknown
  ) {
    res.setHeader('Cache-Control', 'no-store');
    const deny = () => res.status(403).json({ enabled: false });
    try {
      if (
        req.authType !== 'session' ||
        !session?.id ||
        !session.user?.id ||
        session.user.disabled ||
        req.get('Sec-Fetch-Site') !== 'same-origin' ||
        req.get('X-Affine-Record-Push') !== '1' ||
        !req.is('application/json') ||
        !req.rawBody ||
        req.rawBody.length > 8192 ||
        Object.keys(req.query).length
      )
        return deny();
      const checked = input.safeParse(body);
      const user = { accountId: session.user.id, session: session.id };
      if (!checked.success) return deny();
      const request = checked.data;
      if ('account' in request && user.accountId !== request.account)
        return deny();
      switch (request.action) {
        case 'status':
          return res.json(await this.devices.status(user, request.endpoint));
        case 'enable':
        case 'rotate':
          if (!(await this.devices.enable(user, request))) return deny();
          return res.json({ enabled: true });
        case 'disable':
        case 'expire':
          await this.devices.disable(
            user,
            'previous' in request ? request.previous : undefined
          );
          return res.json({ enabled: false });
        case 'claim':
          return res.json({
            show: await this.tickets.claimPush(user, request.endpoint),
          });
      }
    } catch {
      return deny();
    }
  }
}

@Module({
  imports: [ExtensionCoreModule],
  controllers: [RecordPushController],
})
export class RecordPushModule {}
