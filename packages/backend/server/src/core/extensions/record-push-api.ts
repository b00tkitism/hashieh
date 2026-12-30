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
import { type AuthSessionPrincipal, Public, Session } from '../auth';
import { ExtensionCoreModule } from './index';
import { RecordPushDevices } from './record-push-devices';
import { recordPushWorker } from './record-push-script';
import { nativePlatform, subscriptionKeys } from './record-push-transport';
import { RecordTickets } from './record-tickets';

const account = z.string().min(1).max(512);
const endpoint = z.string().min(1).max(2048);
const key = z.string().regex(/^[A-Za-z0-9_-]{87}$/);
const deviceKey = z
  .string()
  .regex(/^[A-Za-z0-9_-]{43}$/)
  .refine(raw => Buffer.from(raw, 'base64url').toString('base64url') === raw);
const nativeEndpoint = endpoint.max(1000);
const nativeBase = z.object({ account, platform: nativePlatform }).strict();
const nativeInput = z.discriminatedUnion('action', [
  nativeBase.extend({
    action: z.literal('status'),
    endpoint: nativeEndpoint.optional(),
    credential: deviceKey.optional(),
  }),
  nativeBase.extend({
    action: z.literal('enable'),
    key,
    endpoint: nativeEndpoint,
    distributor: z.string().min(1).max(255),
    credential: deviceKey,
    keys: subscriptionKeys,
  }),
  nativeBase.extend({ action: z.literal('disable') }),
]);
const wakeBase = z
  .object({ platform: nativePlatform, previous: nativeEndpoint })
  .strict();
const wakeInput = z.discriminatedUnion('action', [
  wakeBase.extend({ action: z.literal('claim') }),
  wakeBase.extend({ action: z.literal('rotate'), endpoint: nativeEndpoint }),
  wakeBase.extend({ action: z.literal('expire') }),
]);

function nativeRequest(req: RawBodyRequest<Request>) {
  return (
    req.get('X-Affine-Client-Kind') === 'native' &&
    req.get('X-Affine-Record-Push') === '1' &&
    !req.get('Cookie') &&
    !req.get('Origin') &&
    !req.get('Sec-Fetch-Site') &&
    req.is('application/json') &&
    !!req.rawBody &&
    req.rawBody.length <= 8192 &&
    !Object.keys(req.query).length
  );
}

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
  @Post('native')
  @HttpCode(200)
  async native(
    @Req() req: RawBodyRequest<Request>,
    @Res() res: Response,
    @Session() session: AuthSessionPrincipal,
    @Body() body: unknown
  ) {
    res.setHeader('Cache-Control', 'no-store');
    const deny = () => res.status(403).json({ enabled: false });
    try {
      if (
        req.authType !== 'jwt' ||
        !session?.id ||
        !session.authSessionId ||
        !session.user?.id ||
        session.user.disabled ||
        !nativeRequest(req)
      )
        return deny();
      const request = nativeInput.parse(body);
      if (request.account !== session.user.id) return deny();
      const user = {
        accountId: session.user.id,
        session: session.id,
        native: { platform: request.platform, session: session.authSessionId },
      };
      if (request.action === 'status') {
        const status = await this.devices.nativeStatus(
          user,
          request.endpoint,
          request.credential
        );
        return status ? res.json(status) : deny();
      }
      if (request.action === 'disable') {
        await this.devices.disable(user);
        return res.json({ enabled: false });
      }
      const { key, endpoint, credential, distributor, keys } = request;
      if (
        !(await this.devices.enable(user, {
          key,
          endpoint,
          native: { credential, distributor, keys },
        }))
      )
        return deny();
      return res.json({ enabled: true });
    } catch {
      return deny();
    }
  }

  // The D-Bus service and Android receiver wake without a browser or an
  // account access token. This credential may only operate on one existing
  // registration. It never authenticates other endpoints or returns content.
  @Public()
  @Throttle('default', { limit: 120, ttl: 60000 })
  @Post('wake')
  @HttpCode(200)
  async wake(
    @Req() req: RawBodyRequest<Request>,
    @Res() res: Response,
    @Body() body: unknown
  ) {
    res.setHeader('Cache-Control', 'no-store');
    const deny = () => res.status(403).json({ show: false });
    try {
      if (!nativeRequest(req)) return deny();
      const bearer = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(
        req.get('Authorization') ?? ''
      );
      const credential = deviceKey.parse(bearer?.[1]);
      const request = wakeInput.parse(body);
      const { platform, previous } = request;
      const device = await this.devices.nativeDevice(
        platform,
        credential,
        previous
      );
      if (!device) return deny();
      if (request.action === 'expire') {
        await this.devices.disable(device.user, previous);
        return res.json({ enabled: false });
      }
      if (request.action === 'rotate') {
        const ok = await this.devices.rotateNative(
          device,
          previous,
          request.endpoint,
          credential
        );
        return ok ? res.json({ enabled: true }) : deny();
      }
      return res.json({
        show: await this.tickets.claimPush(device.user, previous),
      });
    } catch {
      return deny();
    }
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
