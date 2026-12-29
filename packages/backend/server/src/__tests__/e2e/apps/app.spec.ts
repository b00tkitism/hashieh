import { getCurrentUserQuery } from '@affine/graphql';
import { Body, Controller, Post, type RawBodyRequest } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import type { Request, Response } from 'express';
import request from 'supertest';

import { configureBodyParsers } from '../../../server';
import { Mockers } from '../../mocks';
import { app, e2e } from '../test';

e2e('should create test app correctly', async t => {
  t.truthy(app);
});

e2e('should mock mails work', async t => {
  t.is(app.mails.count('MemberInvitation'), 0);
});

e2e('should handle http request', async t => {
  const res = await app.GET('/info');
  t.is(res.status, 200);
  t.is(res.body.compatibility, env.version);
});

for (const [serverPath, prefix] of [
  ['', ''],
  ['///', ''],
  ['/affine.v1/', '/affine.v1'],
  ['///affine.v1///', '/affine.v1'],
  ['affine//nested', '/affine//nested'],
]) {
  e2e(
    `attachment body limit follows server prefix ${serverPath || '/'}`,
    async t => {
      const module = await Test.createTestingModule({}).compile();
      const http = module.createNestApplication<NestExpressApplication>({
        logger: false,
        rawBody: true,
      });
      configureBodyParsers(http, serverPath);
      http.use((req: RawBodyRequest<Request>, res: Response) =>
        res.json({ size: req.body.length, raw: req.rawBody?.equals(req.body) })
      );
      await http.init();
      await http.listen(0);
      try {
        const large = Buffer.alloc(21 * 1024 * 1024);
        for (const attachmentPath of [
          `${prefix}/api/copilot/chat/session/attachments/key`,
          `${prefix}/API/COPILOT/CHAT/session/attachments/key/?upload=1`,
        ]) {
          const response = await request(http.getHttpServer())
            .put(attachmentPath)
            .set('content-type', 'application/octet-stream')
            .send(large);
          t.is(response.status, 413);
        }
        const accepted = await request(http.getHttpServer())
          .put(`${prefix}/api/copilot/chat/session/attachments/key`)
          .set('content-type', 'application/octet-stream')
          .send(Buffer.alloc(1024));
        t.is(accepted.status, 200);
        t.is(accepted.body.size, 1024);
        t.true(accepted.body.raw);
        const other = await request(http.getHttpServer())
          .put(`${prefix}/api/workspaces/blob`)
          .set('content-type', 'application/octet-stream')
          .send(large);
        t.is(other.status, 200);
        t.is(other.body.size, large.length);
      } finally {
        await http.close();
      }
    }
  );
}

e2e('plugin AI requests can hold 10 MB of files', async t => {
  const module = await Test.createTestingModule({}).compile();
  const http = module.createNestApplication<NestExpressApplication>({
    logger: false,
    rawBody: true,
  });
  configureBodyParsers(http, '/affine');
  http.use((req: Request, res: Response) =>
    res.json({ size: req.body.data.length })
  );
  await http.init();
  await http.listen(0);
  const send = async (path: string, size: number) =>
    await request(http.getHttpServer())
      .post(path)
      .send({ data: 'x'.repeat(size) });
  try {
    const path = '/affine/api/copilot/plugins/generate';
    const files = 14 * 1024 * 1024;
    t.is((await send(path, files)).body.size, files);
    t.is((await send(path, 17 * 1024 * 1024)).status, 413);
  } finally {
    await http.close();
  }
});

@Controller()
class EchoController {
  @Post('/echo')
  echo(@Body() body: unknown) {
    return { body };
  }
}

e2e('own body limits leave ordinary requests readable', async t => {
  const module = await Test.createTestingModule({
    controllers: [EchoController],
  }).compile();
  const http = module.createNestApplication<NestExpressApplication>({
    logger: false,
    rawBody: true,
  });
  configureBodyParsers(http, '');
  await http.init();
  await http.listen(0);
  try {
    const sent = { query: '{serverConfig{initialized}}' };
    const reply = await request(http.getHttpServer()).post('/echo').send(sent);
    t.deepEqual(reply.body, { body: sent });
  } finally {
    await http.close();
  }
});

e2e('should create workspace with owner', async t => {
  const user = await app.signup();
  const workspace = await app.create(Mockers.Workspace, {
    owner: { id: user.id },
  });
  t.truthy(workspace);
});

e2e('should get current user', async t => {
  const user = await app.signup();
  await app.switchUser(user);
  const res = await app.gql({ query: getCurrentUserQuery });
  t.truthy(res.currentUser);
  t.is(res.currentUser!.id, user.id);
});

e2e(
  'service events and public submissions have their own bounded request readers',
  async t => {
    const module = await Test.createTestingModule({}).compile();
    const http = module.createNestApplication<NestExpressApplication>({
      logger: false,
      rawBody: true,
    });
    configureBodyParsers(http, '/affine/');
    http.use((req: RawBodyRequest<Request>, res: Response) =>
      res.json({
        raw: req.rawBody?.length ?? 0,
        signed: Buffer.isBuffer(req.body) && req.rawBody?.equals(req.body),
        title: req.body?.title,
      })
    );
    await http.init();
    await http.listen(0);
    try {
      for (const [suffix, limit, body] of [
        ['events/test', 32768, { status: 'invalid' }],
        ['submissions', 16384, { accepted: false }],
      ] as const) {
        const path = '/affine/api/extension-' + suffix;
        const send = (content: string, type = 'application/json') =>
          request(http.getHttpServer())
            .post(path)
            .set('content-type', type)
            .send(content);
        const input = JSON.stringify({ title: 'نمونه' });
        const padded = input + ' '.repeat(limit - Buffer.byteLength(input));
        const ok = await send(padded);
        t.is(ok.status, 200);
        t.is(ok.body.raw, limit);
        t.is(ok.body.signed, suffix === 'events/test');
        if (suffix === 'submissions') t.is(ok.body.title, 'نمونه');
        for (const res of [
          await send(padded + ' '),
          await send('wrong type', 'text/plain'),
          await send(input).set('content-encoding', 'gzip'),
        ]) {
          t.is(res.status, 400);
          t.is(res.headers['cache-control'], 'no-store');
          t.deepEqual(res.body, body);
        }
        if (suffix === 'submissions')
          t.deepEqual((await send('{"incomplete":')).body, body);
      }
    } finally {
      await http.close();
    }
  }
);
