import assert from 'node:assert/strict';
import { test } from 'node:test';

import { startWith } from 'rxjs';

import { loadModule } from './load-module.mjs';
import { archiveFixture, capabilities } from './record-archives-fixture.mjs';

const granted = [...capabilities, 'records.notify', 'records.connections'];
const uuid = () => crypto.randomUUID();
const stale = { code: 'stale' },
  denied = { code: 'permission_denied' },
  invalid = { code: 'invalid' },
  unavailable = { code: 'unavailable' };
async function fixture(t, cloud = true) {
  const s = await archiveFixture(t, { cloud, granted });
  const {
    key: { type },
    api,
    entry,
    host,
    ws,
    server,
  } = s;
  const delivery = api.delivery;
  const control = {
    enrollmentId: uuid(),
    policyVersion: uuid(),
    modify: () => {},
    before: () => {},
  };
  const calls = [];
  const ticket = { connectionId: 'test', decisionId: uuid() };
  const follow = {
    action: 'follow',
    id: uuid(),
    actions: ['update'],
    channels: ['inbox', 'mobile'],
    record: uuid(),
  };
  const send = {
    action: 'send',
    id: uuid(),
    connection: uuid(),
    actions: ['update'],
    fields: ['name'],
  };
  const destination = {
    origin: 'https://test.invalid',
    service: 'Fixture',
    account: 'آزمایش',
    expiresAt: Date.now() + 3600000,
  };
  const change = (step = follow, opts) =>
    delivery.change(ws, { type, change: step }, opts);
  const grant = (name, on) => host.grants.set(entry, [name], on);
  const routes = new Map();
  if (cloud) {
    server.realtime.subscribe = name =>
      s.topic(name).pipe(startWith({ type: 'ready' }));
    const original = server.realtime.request;
    server.realtime.request = async (name, input, opts) => {
      if (!name.startsWith('workspace.records'))
        return original(name, input, opts);
      const { task, review, ...identity } = input;
      control.before(task.action);
      if (name === 'workspace.records.access')
        return {
          ...identity,
          result: {
            status: 'connected',
            authority: {
              enrollmentId: control.enrollmentId,
              policyVersion: control.policyVersion,
              leaseId: uuid(),
            },
          },
        };
      const respond = data => {
        const reply = structuredClone({ ...identity, result: data });
        control.modify(task.action, reply);
        return reply;
      };
      if (task.action === 'routes')
        return respond({
          status: 'routes',
          items: [...routes.values()].filter(r => r.kind === task.kind),
        });
      if (task.action === 'delivery-log')
        return respond({ status: 'log', items: [] });
      const { id, revision, ...settings } = task.change;
      const before = routes.get(id);
      if (task.action === 'delivery-plan')
        return respond({
          status: 'review',
          review: ticket,
          validFor: 60000,
          ...(before ? { before } : {}),
          ...(settings.action === 'send' ? { destination } : {}),
        });
      assert.equal(name, 'workspace.records.delivery.apply');
      assert.deepEqual(review, ticket);
      calls.push(task.change);
      assert.equal(revision, before?.revision);
      if (settings.action === 'remove') {
        routes.delete(id);
        return respond({ status: 'removed', id });
      }
      const mute = settings.action === 'mute';
      const route = {
        id,
        revision: uuid(),
        type,
        owner: identity.accountId,
        updatedAt: Date.now(),
        state: mute ? 'muted' : 'active',
        kind: mute ? before.kind : settings.action,
        settings: mute ? before.settings : settings,
      };
      routes.set(id, route);
      return respond({ status: 'saved', route });
    };
  }
  return {
    ...s,
    grant,
    follow,
    send,
    destination,
    routes,
    control,
    change,
    calls,
    type,
    delivery,
  };
}
test('inbox opt-in requires current read and notification grants, managed transfers need separate access', async t => {
  const local = await fixture(t, false);
  await assert.rejects(local.change(), unavailable);
  await assert.rejects(
    local.delivery.list(local.ws, local.type, 'send'),
    unavailable
  );
  const s = await fixture(t);
  await assert.rejects(
    s.change({ ...s.follow, channels: ['desktop'] }),
    invalid
  );
  await assert.rejects(
    s.change({ ...s.follow, recipient: 'someone' }),
    invalid
  );
  await assert.rejects(
    s.change({ ...s.send, url: 'https://test.invalid' }),
    invalid
  );
  await assert.rejects(
    s.change({ ...s.send, fields: ['name', 'name'] }),
    invalid
  );
  await assert.rejects(
    s.delivery.history(s.ws, s.type, 'follow', { first: 33 }),
    invalid
  );
  for (const grant of [
    'records.notify',
    'records.read',
    'records.manage',
    'records.export',
    'records.connections',
  ]) {
    s.grant(grant, false);
    await assert.rejects(
      s.change(grant === 'records.notify' ? s.follow : s.send),
      denied
    );
    s.grant(grant, true);
  }
  assert.equal(s.review.log.length, 0);
  assert.equal(s.calls.length, 0);
});
test('a follow review binds channels, record, owner and prior revision, with explicit mute and removal', async t => {
  const s = await fixture(t);
  s.review.decide = () => false;
  assert.equal(await s.change(), 'cancelled');
  assert.equal(s.calls.length, 0);
  s.review.decide = () => {
    s.follow.channels.push('email');
    return true;
  };
  const item = await s.change();
  assert.deepEqual(item.settings.channels, ['inbox', 'mobile']);
  assert.equal(s.review.log[1].kind, 'record-follow');
  assert.equal(s.review.log[1].ownerId, item.owner);
  assert.equal(s.review.log[1].change.record, s.follow.record);
  assert.notEqual(s.routes.get(item.id).revision, item.revision);
  assert.deepEqual(await s.delivery.list(s.ws, s.type, 'follow'), [item]);
  const ref = { id: item.id, kind: item.kind, revision: item.revision };
  s.review.decide = () => true;
  const muted = await s.change({ ...ref, action: 'mute' });
  assert.equal(muted.state, 'muted');
  await assert.rejects(s.change({ ...ref, action: 'remove' }), stale);
  assert.equal(
    await s.change({ ...ref, action: 'remove', revision: muted.revision }),
    'removed'
  );
  assert.deepEqual(await s.delivery.list(s.ws, s.type, 'follow'), []);
  assert.equal(s.calls.length, 3);
});
test('outgoing review displays exact destination and fields and refuses substituted responses', async t => {
  const s = await fixture(t);
  s.control.modify = (_, reply) => {
    reply.result.destination.origin = 'https://test.invalid/hidden';
  };
  await assert.rejects(s.change(s.send), denied);
  assert.equal(s.review.log.length, 0);
  s.control.modify = () => {};
  const route = await s.change(s.send);
  const proposal = s.review.log[0];
  assert.equal(proposal.kind, 'record-delivery');
  assert.deepEqual(proposal.destination, s.destination);
  const { deliveryFields } = await loadModule(
    '../src/record-delivery-review.ts',
    {},
    {
      '@affine/i18n': {
        I18n: new Proxy({}, { get: (_target, key) => () => String(key) }),
      },
    }
  );
  const text = JSON.stringify(deliveryFields(proposal));
  for (const value of [
    s.destination.account,
    s.destination.service,
    s.destination.origin,
    s.send.connection,
    'name',
  ])
    assert.ok(text.includes(value));
  s.control.modify = (_, reply) => {
    reply.result.items[0].owner = 'other';
  };
  await assert.rejects(s.delivery.list(s.ws, s.type, 'send'), denied);
  s.control.modify = (_, reply) => {
    reply.authority.leaseId = uuid();
  };
  await assert.rejects(s.delivery.history(s.ws, s.type, 'send'), denied);
  s.control.modify = () => {};
  s.control.policyVersion = uuid();
  await assert.rejects(
    s.change({ ...s.send, revision: route.revision }),
    stale
  );
  assert.equal(s.calls.length, 1);
});
test('delivery review cancellation and grant, policy or account loss prevent application', async t => {
  const s = await fixture(t);
  s.review.decide = () => {
    s.grant('records.notify', false);
    s.grant('records.notify', true);
    return true;
  };
  await assert.rejects(s.change());
  s.review.decide = () => {
    s.grant('records.export', false);
    s.grant('records.export', true);
    return true;
  };
  await assert.rejects(s.change(s.send));
  s.review.decide = () => {
    s.control.policyVersion = uuid();
    return true;
  };
  await assert.rejects(s.change(), stale);
  const stop = new AbortController();
  s.review.decide = () => {
    s.control.before = action => {
      if (action === 'connect') stop.abort();
    };
    return true;
  };
  await assert.rejects(s.change(s.follow, { signal: stop.signal }));
  s.review.decide = () => {
    s.server.account$.next({ id: 'another', label: 'other' });
    return true;
  };
  await assert.rejects(s.change());
  assert.equal(s.calls.length, 0);
});
