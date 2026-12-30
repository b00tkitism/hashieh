import {
  createECDH,
  generateKeyPairSync,
  randomBytes,
  randomUUID,
} from 'node:crypto';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import ava, { type ExecutionContext } from 'ava';
import { decrypt } from 'http_ece';
import Sinon from 'sinon';
import supertest from 'supertest';

import {
  encryptedWake,
  type NativePlatform,
} from '../../core/extensions/record-push-transport';
import type { TestingApp } from '../utils';
import type { deliveryFixture } from './gateway.spec';

type Fixture = Awaited<ReturnType<typeof deliveryFixture>>;
const providers = ['https://push.example.invalid/subscription/'];
const distributors = {
  android: 'org.example.distributor',
  linux: 'org.unifiedpush.Distributor.Example',
};
async function setup(
  t: ExecutionContext,
  s: Fixture,
  app: TestingApp,
  platform: NativePlatform
) {
  const account = s.owner.user.id;
  const login = await app
    .POST('/api/auth/sign-in')
    .set('x-affine-client-kind', 'native')
    .send({ email: s.owner.user.email, password: s.owner.user.password })
    .expect(200);
  const installationId = randomUUID();
  const exchange = await app
    .POST('/api/auth/session/exchange')
    .set('x-affine-client-kind', 'native')
    .send({
      code: login.body.exchangeCode,
      installationId,
      platform: platform === 'linux' ? 'electron' : 'android',
    })
    .expect(201);
  const native = (body: object) =>
    supertest(app.getHttpServer())
      .post('/api/extension-push/native')
      .set('Authorization', 'Bearer ' + exchange.body.accessToken)
      .set('x-affine-client-kind', 'native')
      .set('x-affine-version', '0.27.5')
      .set('x-affine-record-push', '1')
      .send({ account, platform, ...body });
  const distributor = distributors[platform];
  const endpoint = providers[0] + randomUUID();
  const credential = randomBytes(32).toString('base64url');
  const wake = (body: object = {}, proof = credential) =>
    supertest(app.getHttpServer())
      .post('/api/extension-push/wake')
      .set('Authorization', 'Bearer ' + proof)
      .set('x-affine-client-kind', 'native')
      .set('x-affine-record-push', '1')
      .send({ platform, action: 'claim', previous: endpoint, ...body });

  const previous = process.env.AFFINE_RECORD_PUSH_FILE;
  const dir = await mkdtemp(join(tmpdir(), 'clients-native-push-'));
  const path = join(dir, 'profile.json');
  const transport = Sinon.stub(s.pushTransport(), 'wake').resolves('accepted');
  t.teardown(() => {
    transport.restore();
    if (previous === undefined) delete process.env.AFFINE_RECORD_PUSH_FILE;
    else process.env.AFFINE_RECORD_PUSH_FILE = previous;
  });
  process.env.AFFINE_RECORD_PUSH_FILE = path;
  const status = (url = endpoint) =>
    native({ action: 'status', endpoint: url, credential });
  const signer = () =>
    generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey;
  let privateKey = signer();
  const configure = async (enabled: boolean, rotate = false) => {
    if (rotate) privateKey = signer();
    await writeFile(
      path,
      JSON.stringify({
        version: 1,
        contact: 'push@example.invalid',
        providers,
        privateKey: privateKey
          .export({ format: 'pem', type: 'pkcs8' })
          .toString(),
        ...(enabled ? { native: distributors } : {}),
      }),
      { mode: 0o600 }
    );
  };
  await configure(false);
  t.deepEqual((await status().expect(200)).body, {
    publicKey: null,
    distributor: null,
    enabled: false,
  });
  await configure(true);
  const { body } = await status().expect(200);
  t.is(body.distributor, distributor);
  const recipient = createECDH('prime256v1');
  const keys = {
    p256dh: recipient.generateKeys().toString('base64url'),
    auth: randomBytes(16).toString('base64url'),
  };
  const enable = (input: object = {}) =>
    native({
      action: 'enable',
      credential,
      distributor,
      keys,
      endpoint,
      key: body.publicKey,
      ...input,
    });
  const follow = () => s.saveRoute(s.follow({ channels: ['inbox', 'push'] }));
  const signOut = async () => {
    await app
      .POST('/api/auth/session/revoke')
      .set('x-affine-client-kind', 'native')
      .send({ refreshToken: exchange.body.refreshToken })
      .expect(201);
  };
  return {
    account,
    enable,
    native,
    wake,
    status,
    endpoint,
    follow,
    configure,
    signOut,
    recipient,
    transport,
  };
}

export function registerNativePushCases(
  fixture: typeof deliveryFixture,
  current: () => TestingApp
) {
  for (const platform of ['android', 'linux'] as const) {
    ava.serial(
      'Y12 ' +
        platform +
        ' authenticated opt-in, encrypted generic wake and one authorized claim with clients closed',
      async t => {
        const s = await fixture(t);
        const x = await setup(t, s, current(), platform);
        await x.enable({ distributor: 'org.example.other' }).expect(403);
        await x.enable({ account: s.member.user.id }).expect(403);
        await x
          .enable({ platform: platform === 'linux' ? 'android' : 'linux' })
          .expect(403);
        await x
          .enable({ endpoint: 'https://other.invalid/delivery/1' })
          .expect(403);
        await x
          .enable({ keys: { p256dh: 'x'.repeat(87), auth: 'x'.repeat(22) } })
          .expect(403);
        await x.enable().expect(200);
        t.true((await x.status()).body.enabled);
        await x.follow();
        await s.writeRecord();
        for (const socket of [s.a, s.b, s.c, s.other]) socket.disconnect();
        await s.worker().drain();
        t.is(x.transport.callCount, 1);
        const keys = x.transport.firstCall.args[2];
        if (!keys) throw new Error('Missing native subscription keys');
        const body = encryptedWake(keys);
        const opened = decrypt(Buffer.from(body), {
          version: 'aes128gcm',
          privateKey: x.recipient,
          authSecret: keys.auth,
        });
        t.is(opened.toString(), 'wake');
        await x.wake({}, randomBytes(32).toString('base64url')).expect(403);
        await x.wake({ previous: providers[0] + randomUUID() }).expect(403);
        const replies = await Promise.all([
          x.wake().expect(200),
          x.wake().expect(200),
        ]);
        t.is(replies.filter(reply => reply.body.show === true).length, 1);
        t.true(
          replies.every(reply => Object.keys(reply.body).join() === 'show')
        );
      }
    );

    ava.serial(
      'Y12 ' +
        platform +
        ' operator disable and key changes prevent late display on re-enrollment',
      async t => {
        const s = await fixture(t);
        const x = await setup(t, s, current(), platform);
        await x.enable().expect(200);
        await x.follow();
        await s.writeRecord();
        await s.worker().drain();
        t.is(x.transport.callCount, 1);

        // Remove only the native distributor, keeping the browser key unchanged.
        await x.configure(false);
        t.deepEqual((await x.status().expect(200)).body, {
          publicKey: null,
          distributor: null,
          enabled: false,
        });
        t.false((await x.wake().expect(200)).body.show);
        await x.enable().expect(403);

        // Return with a new application key. A fresh registration of the very
        // same endpoint must not inherit the previous device's accepted ticket.
        await x.configure(true, true);
        const next = await x.status().expect(200);
        t.false(next.body.enabled);
        t.is(next.body.distributor, distributors[platform]);
        await x.enable().expect(403);
        t.false((await x.wake().expect(200)).body.show);
        await x.enable({ key: next.body.publicKey }).expect(200);
        t.true((await x.status().expect(200)).body.enabled);
        t.false((await x.wake().expect(200)).body.show);
        await s.writeRecord();
        await s.worker().drain();
        t.is(x.transport.callCount, 2);
        t.true((await x.wake().expect(200)).body.show);
        t.false((await x.wake().expect(200)).body.show);

        // A permanent provider rejection retires this native device.
        x.transport.resolves('invalid');
        await s.writeRecord();
        await s.worker().drain();
        t.is(x.transport.callCount, 3);
        t.false((await x.status().expect(200)).body.enabled);
        await x.wake().expect(403);
      }
    );

    ava.serial(
      'Y12 ' +
        platform +
        ' rotation, revocation, disable and sign-out invalidate old targets',
      async t => {
        const s = await fixture(t);
        const x = await setup(t, s, current(), platform);
        await x.enable().expect(200);
        await x.follow();
        await s.writeRecord();
        await s.worker().drain();
        const next = providers[0] + randomUUID();
        await x.wake({ action: 'rotate', endpoint: next }).expect(200);
        await x.wake().expect(403);
        t.true((await x.status(next)).body.enabled);
        t.false((await x.wake({ previous: next }).expect(200)).body.show);
        await s.writeRecord();
        await s.worker().drain();
        t.true((await x.wake({ previous: next }).expect(200)).body.show);
        await x.wake({ action: 'expire', previous: next }).expect(200);
        await x.wake({ previous: next }).expect(403);
        await x.enable().expect(200);
        await x.native({ action: 'disable' }).expect(200);
        await x.wake().expect(403);
        await x.enable().expect(200);
        await s.writeRecord();
        await s.worker().drain();
        await x.signOut();
        const late = await x.wake();
        t.true(late.status === 403 || late.body.show === false);
      }
    );
  }
  ava.serial(
    'Y12 muting the follow after dispatch blocks native display',
    async t => {
      const s = await fixture(t);
      const x = await setup(t, s, current(), 'linux');
      await x.enable().expect(200);
      const route = await x.follow();
      await s.writeRecord();
      await s.worker().drain();
      await s.saveRoute({
        action: 'mute',
        id: route.id,
        revision: route.revision,
        kind: 'follow',
      });
      t.false((await x.wake().expect(200)).body.show);
    }
  );
}
