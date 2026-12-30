import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';

import ava, { type ExecutionContext } from 'ava';
import { jwtVerify } from 'jose';
import Sinon from 'sinon';

import {
  pushProfile,
  wakeHeaders,
} from '../../core/extensions/record-push-transport';
import type { deliveryFixture } from './gateway.spec';

const test = ava.serial;
type Delivery = Awaited<ReturnType<typeof deliveryFixture>>;
async function synthetic(t: ExecutionContext, s: Delivery) {
  const base = 'https://push.qa.invalid/delivery/';
  const dir = await mkdtemp(resolve(tmpdir(), 'record-push-'));
  const path = resolve(dir, 'profile.json');
  const previous = process.env.AFFINE_RECORD_PUSH_FILE;
  const sender = Sinon.stub(s.pushTransport(), 'wake').resolves('accepted');
  t.teardown(async () => {
    sender.restore();
    if (previous === undefined) delete process.env.AFFINE_RECORD_PUSH_FILE;
    else process.env.AFFINE_RECORD_PUSH_FILE = previous;
    await rm(dir, { recursive: true, force: true });
  });
  process.env.AFFINE_RECORD_PUSH_FILE = path;
  const accountId = s.account(s.a);
  const login = await s.db.userSession.findFirstOrThrow({
    where: { userId: accountId },
    select: { id: true },
  });
  const user = { accountId, session: login.id };
  const devices = s.pushDevices();
  const post = (body: object, origin = 'same-origin') =>
    s
      .pushRequest()
      .set('Cookie', s.owner.cookieHeader)
      .set('X-Affine-Record-Push', '1')
      .set('Sec-Fetch-Site', origin)
      .set('x-affine-version', '0.26.7')
      .send(body);
  const endpoint = base + randomUUID();
  t.deepEqual(await devices.status(user, endpoint), {
    enabled: false,
    owned: false,
    replaceable: true,
    publicKey: null,
  });
  t.false(await devices.enable(user, { key: 'invalid', endpoint }));
  const { privateKey, publicKey } = generateKeyPairSync('ec', {
    namedCurve: 'prime256v1',
  });
  await writeFile(
    path,
    JSON.stringify({
      version: 1,
      contact: 'noreply@push.qa.invalid',
      providers: [base],
      privateKey: privateKey
        .export({ format: 'pem', type: 'pkcs8' })
        .toString(),
    }),
    { mode: 0o600 }
  );
  const { publicKey: key } = await devices.status(user, endpoint);
  if (!key) throw new Error('No synthetic public key');
  const enable = () => devices.enable(user, { key, endpoint });
  const follow = () => s.saveRoute(s.follow({ channels: ['inbox', 'push'] }));
  return {
    user,
    devices,
    post,
    endpoint,
    base,
    key,
    enable,
    follow,
    sender,
    publicKey,
  };
}

export function registerDeliveryCases(fixture: typeof deliveryFixture) {
  test('record push reaches an authorized wake after a page of newly hidden tickets', async t => {
    const s = await fixture(t);
    const x = await synthetic(t, s);
    t.true(await x.enable());
    const account = x.user.accountId;
    await s.saveRoute(
      s.follow({
        channels: ['inbox', 'push'],
        selectors: [{ kind: 'member', field: 'private' }],
      })
    );
    await s.writeRecord({ private: account });
    await s.worker().drain();
    const [first] = (await s.inbox(s.a)).items;
    for (let n = 0; n < 16; n++) {
      const target = await s.writeRecord({ private: account });
      await s.worker().drain();
      t.is(
        (
          await s.run(
            s.a,
            s.save(target.id, { private: 'removed' }, target.version)
          )
        ).status,
        'ok'
      );
    }
    t.is(x.sender.callCount, 17);
    t.true(await s.tickets.claimPush(x.user, x.endpoint));
    t.false(await s.tickets.claimPush(x.user, x.endpoint));
    const [{ id }] = await s.db.$queryRaw<
      { id: string }[]
    >`SELECT t.notice_id AS id FROM extension_push_targets t JOIN extension_push_devices p ON p.id=t.device_id WHERE p.account_id=${account} AND t.claimed_at IS NOT NULL`;
    t.is(id, first.id);
  });
  test('record push authenticates browser registration, enforces configured prefixes and only signs empty wakes', async t => {
    const s = await fixture(t);
    const x = await synthetic(t, s);
    const account = x.user.accountId;
    const status = await x.post({ account, action: 'status' });
    t.is(status.status, 200);
    t.is(status.headers['cache-control'], 'no-store');
    t.true(status.body.publicKey === x.key);
    const request = {
      account,
      action: 'enable',
      endpoint: x.endpoint,
      key: x.key,
    };
    t.is((await x.post(request, 'cross-site')).status, 403);
    t.is((await x.post({ ...request, account: s.account(s.b) })).status, 403);
    t.is(
      (
        await x.post({
          ...request,
          endpoint: 'https://other.invalid/delivery/test',
        })
      ).status,
      403
    );
    t.is((await x.post(request)).status, 200);
    t.true((await x.devices.status(x.user, x.endpoint)).enabled);
    const other = await s.db.userSession.findFirstOrThrow({
      where: { userId: s.account(s.b) },
      select: { id: true },
    });
    t.false(
      (
        await x.devices.status(
          { accountId: s.account(s.b), session: other.id },
          x.endpoint
        )
      ).replaceable
    );
    const profile = await pushProfile();
    if (!profile) throw new Error('Missing test profile');
    const headers = await wakeHeaders(profile, x.endpoint);
    t.deepEqual(Object.keys(headers).sort(), [
      'Authorization',
      'TTL',
      'Urgency',
    ]);
    const jwt = headers.Authorization.split(',')[0].slice('vapid t='.length);
    const { payload } = await jwtVerify(jwt, x.publicKey, {
      audience: new URL(x.endpoint).origin,
      algorithms: ['ES256'],
    });
    t.deepEqual(Object.keys(payload).sort(), ['aud', 'exp', 'sub']);
    t.is(x.sender.callCount, 0);
    t.is((await x.post({ account, action: 'disable' })).status, 200);
    t.false((await x.devices.status(x.user, x.endpoint)).enabled);
  });
  test('record push delivers one simulated browser wake after all clients disconnect with duplicate provider attempts', async t => {
    const s = await fixture(t);
    const x = await synthetic(t, s);
    t.true(await x.enable());
    await x.follow();
    await s.writeRecord();
    for (const socket of [s.a, s.b, s.c, s.other]) socket.disconnect();
    await s.worker().drain();
    t.is(x.sender.callCount, 1);
    t.true(x.sender.firstCall.args[1] === x.endpoint);
    // Simulate a replay after lost transport acknowledgement.
    await s.db
      .$executeRaw`UPDATE extension_record_deliveries SET state='pending',ended_at=NULL,available_at=clock_timestamp()
     WHERE target_id=${x.user.accountId} AND channel='push'`;
    await s.worker().drain();
    t.is(x.sender.callCount, 1);
    t.deepEqual(
      (
        await Promise.all([
          s.tickets.claimPush(x.user, x.endpoint),
          s.tickets.claimPush(x.user, x.endpoint),
        ])
      ).sort((a, b) => Number(a) - Number(b)),
      [false, true]
    );
  });
  test('record push invalidates old endpoints on rotation, sign-out and terminal transport expiry', async t => {
    const s = await fixture(t);
    const x = await synthetic(t, s);
    t.true(await x.enable());
    await x.follow();
    const endpoint = x.base + randomUUID();
    t.false(
      await x.devices.enable(x.user, {
        key: x.key,
        endpoint,
        previous: endpoint,
      })
    );
    t.true(
      await x.devices.enable(x.user, {
        key: x.key,
        endpoint,
        previous: x.endpoint,
      })
    );
    t.false((await x.devices.status(x.user, x.endpoint)).enabled);
    t.true((await x.devices.status(x.user, endpoint)).enabled);
    await s.writeRecord();
    x.sender.resolves('invalid');
    await s.worker().drain();
    t.is(x.sender.callCount, 1);
    t.true(x.sender.firstCall.args[1] === endpoint);
    t.false((await x.devices.status(x.user, endpoint)).enabled);
    t.true((await x.devices.status(x.user, endpoint)).replaceable);
    t.true(await x.enable());
    await s.writeRecord();
    await s.db.userSession.delete({ where: { id: x.user.session } });
    await s.worker().drain();
    t.is(x.sender.callCount, 1);
    t.false(await s.tickets.claimPush(x.user, x.endpoint));
  });
  test('record push rechecks route and role at sending and display time', async t => {
    const s = await fixture(t);
    const x = await synthetic(t, s);
    t.true(await x.enable());
    const route = await x.follow();
    await s.writeRecord();
    await s.worker().drain();
    t.is(x.sender.callCount, 1);
    await s.saveRoute({
      action: 'mute',
      id: route.id,
      revision: route.revision,
      kind: 'follow',
    });
    t.false(await s.tickets.claimPush(x.user, x.endpoint));
    const active = await s.requestRoute(s.a, {
      action: 'routes',
      kind: 'follow',
    });
    if (active.status !== 'routes') throw new Error('Expected own routes');
    await s.saveRoute(
      s.follow({
        id: route.id,
        revision: active.items[0].revision,
        channels: ['inbox', 'push'],
      })
    );
    await s.writeRecord();
    await s.worker().drain();
    t.is(x.sender.callCount, 2);
    await s.writeRecord();
    await s.enroll(s.enrollment.policyVersion, {
      policy: { ...s.policy, enabled: false },
    });
    await s.worker().drain();
    t.is(x.sender.callCount, 2);
    t.false(await s.tickets.claimPush(x.user, x.endpoint));
  });
  test('record recipients require exact assignment both at commit and at delivery, and hide old tickets after reassignment', async t => {
    const s = await fixture(t);
    const id = s.account(s.a);
    const follow = s.follow({
      selectors: [{ kind: 'member', field: 'private' }],
      channels: ['inbox', 'desktop'],
    });
    await s.saveRoute(follow);
    const target = await s.writeRecord({ private: id });
    const other = await s.writeRecord({ private: s.account(s.b) });
    await s.worker().drain();
    const inbox = await s.inbox(s.a);
    t.is(inbox.unread, 1);
    const ticket = inbox.items[0].id;
    t.is((await s.tickets.open(id, ticket))?.id, target.id);
    t.is(
      (
        await s.run(
          s.a,
          s.save(target.id, { private: 'unassigned' }, target.version)
        )
      ).status,
      'ok'
    );
    t.is(await s.tickets.open(id, ticket), null);
    t.is((await s.inbox(s.a)).unread, 0);
    t.deepEqual((await s.log('follow')).items, []);
    t.false(await s.tickets.claimAlert(id, 'desktop'));
    t.is(
      (await s.run(s.a, s.save(other.id, { private: id }, other.version)))
        .status,
      'ok'
    );
    const temporary = await s.writeRecord({ private: id });
    t.is(
      (
        await s.run(
          s.a,
          s.save(temporary.id, { private: 'unassigned' }, temporary.version)
        )
      ).status,
      'ok'
    );
    await s.worker().drain();
    const updated = await s.inbox(s.a);
    t.is(updated.unread, 1);
    t.is((await s.tickets.open(id, updated.items[0].id))?.id, other.id);
  });

  test('record recipients scope the same role differently across visible records and recheck when opening', async t => {
    const s = await fixture(t, true);
    const owner = { role: 'owner', native: 'admin' };
    const reader = { role: 'reader', native: 'admin' };
    const initial = await s.enroll(s.enrollment.policyVersion, {
      policy: {
        ...s.policy,
        bindings: [...s.policy.bindings, reader],
        scopes: [
          { key: 'north', bindings: [owner, reader] },
          { key: 'south', bindings: [owner] },
        ],
      },
    });
    const follow = s.follow({ selectors: [{ kind: 'role', role: 'reader' }] });
    await s.saveRoute(follow);
    const north = await s.writeRecord({ zone: 'north' });
    await s.writeRecord({ zone: 'south' });
    await s.worker().drain();
    const inbox = await s.inbox(s.a);
    t.is(inbox.unread, 1);
    const ticket = inbox.items[0].id;
    t.is((await s.tickets.open(s.account(s.a), ticket))?.id, north.id);
    t.is(
      (await s.run(s.a, s.save(north.id, { zone: 'south' }, north.version)))
        .status,
      'ok'
    );
    t.is(await s.tickets.open(s.account(s.a), ticket), null);
    t.is((await s.inbox(s.a)).unread, 0);
    await s.writeRecord({ zone: 'north' });
    await s.enroll(initial.policyVersion, {
      policy: {
        ...initial.policy,
        scopes: [
          { key: 'north', bindings: [owner] },
          { key: 'south', bindings: [owner] },
        ],
      },
    });
    await s.worker().drain();
    t.is((await s.inbox(s.a)).unread, 0);
  });

  test('record recipients reject hidden fields, invalid roles and substituted subscriptions in a held approval', async t => {
    const s = await fixture(t);
    for (const selector of [
      { kind: 'member', field: 'private' },
      { kind: 'member', field: 'estimate' },
      { kind: 'role', role: 'owner' },
    ])
      t.deepEqual(
        await s.reviewRoute(s.follow({ selectors: [selector] }), s.b),
        { status: 'error', code: 'permission_denied' }
      );
    const one = await s.writeRecord();
    const two = await s.writeRecord();
    const settings = (id: string) => [{ kind: 'subscription', records: [id] }];
    const change = s.follow({ selectors: settings(one.id) });
    const review = await s.reviewRoute(change, s.b);
    if (review.status !== 'review') throw new Error('Review refused');
    t.deepEqual(
      await s.publish(
        { ...change, selectors: settings(two.id) },
        review.review,
        s.b
      ),
      { status: 'error', code: 'stale' }
    );
    await s.saveRoute(change, s.b);
    for (const record of [one, two])
      t.is(
        (await s.run(s.a, s.save(record.id, { estimate: 6 }, record.version)))
          .status,
        'ok'
      );
    await s.worker().drain();
    const inbox = await s.inbox(s.b);
    t.is(inbox.unread, 1);
    t.is((await s.tickets.open(s.account(s.b), inbox.items[0].id))?.id, one.id);
  });
  test('record recipients deduplicate overlapping roles, account fields and approved sets', async t => {
    const s = await fixture(t);
    const item = await s.writeRecord({ private: s.account(s.a) });
    const selectors = [
      { kind: 'member', field: 'private' },
      { kind: 'role', role: 'owner' },
      { kind: 'subscription', records: [item.id] },
    ];
    const route = await s.saveRoute(
      s.follow({ selectors, channels: ['inbox', 'desktop'] })
    );
    t.deepEqual(
      route.settings?.action === 'follow' && route.settings.selectors,
      selectors
    );
    t.is(
      (await s.run(s.a, s.save(item.id, { estimate: 3 }, item.version))).status,
      'ok'
    );
    await Promise.all([s.worker().drain(), s.worker().drain()]);
    const inbox = await s.inbox(s.a);
    t.is(inbox.unread, 1);
    t.is(s.signal.callCount, 1);
    t.true(await s.tickets.claimAlert(s.account(s.a), 'desktop'));
    t.false(await s.tickets.claimAlert(s.account(s.a), 'desktop'));
    const ticket = inbox.items[0].id;
    t.is((await s.tickets.open(s.account(s.a), ticket))?.id, item.id);
    t.is(await s.tickets.open(s.account(s.b), ticket), null);
    await s.saveRoute({
      action: 'mute',
      id: route.id,
      revision: route.revision,
      kind: 'follow',
    });
    t.is(await s.tickets.open(s.account(s.a), ticket), null);
    await s.writeRecord({ private: s.account(s.a) });
    await s.worker().drain();
    t.is((await s.inbox(s.a)).unread, 0);
  });
}
