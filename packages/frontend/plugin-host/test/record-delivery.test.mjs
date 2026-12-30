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
test('a recipient review names each condition, pins the selected identifiers and rejects lists of accounts', async t => {
  const s = await fixture(t);
  const items = [uuid(), uuid()];
  const selectors = [
    { kind: 'member', field: 'assignee' },
    { kind: 'role', role: 'owner' },
    { kind: 'subscription', records: [...items] },
  ];
  for (const bad of [
    [],
    [...selectors, selectors[0]],
    [{ kind: 'subscription', records: [items[0], items[0]] }],
    [{ kind: 'subscription', records: Array.from({ length: 33 }, uuid) }],
    Array.from({ length: 9 }, (_, i) => ({
      kind: 'member',
      field: 'field' + i,
    })),
    [{ kind: 'member', field: 'assignee', account: uuid() }],
    [{ kind: 'account', id: uuid() }],
  ])
    await assert.rejects(s.change({ ...s.follow, selectors: bad }), invalid);
  assert.equal(s.review.log.length, 0);
  s.review.decide = () => {
    selectors[2].records[0] = uuid();
    return true;
  };
  const changed = await s.change({ ...s.follow, selectors });
  const settings = changed.settings.selectors;
  assert.deepEqual(settings[2].records, items);
  const { deliveryFields } = await loadModule(
    '../src/record-delivery-review.ts',
    {},
    {
      '@affine/i18n': {
        I18n: new Proxy({}, { get: (_, key) => () => String(key) }),
      },
    }
  );
  const shown = JSON.stringify(deliveryFields(s.review.log[0]));
  for (const key of [
    'delivery-any',
    'delivery-member',
    'delivery-set',
    'delivery-role',
    'owner',
    'assignee',
    ...items,
  ])
    assert.ok(shown.includes(key));
});
async function pushFixture(t) {
  const s = await fixture(t);
  const origin = 'https://sharing.example.test';
  const state = {
    configured: true,
    permission: 'default',
    consent: 'granted',
    calls: [],
    unregistered: 0,
    registrations: 0,
    prompts: 0,
  };
  let bytes = new Uint8Array(65).fill(4);
  const key = () => Buffer.from(bytes).toString('base64url');
  const endpoint = 'https://synthetic.qa.invalid/push/' + uuid();
  let sub, saved;
  const patch = (source, key, value) => {
    const prior = Object.getOwnPropertyDescriptor(source, key);
    Object.defineProperty(source, key, { value, configurable: true });
    t.after(() => {
      if (prior) Object.defineProperty(source, key, prior);
      else delete source[key];
    });
  };
  const win = { isSecureContext: true, location: { origin } };
  win.top = win;
  patch(globalThis, 'window', win);
  patch(globalThis, 'PushManager', class {});
  patch(globalThis, 'Notification', {
    get permission() {
      return state.permission;
    },
    requestPermission: async () => {
      state.prompts++;
      state.permission = state.consent;
      return state.consent;
    },
  });
  const reg = {
    scope: origin + '/api/extension-push/',
    active: {
      scriptURL: origin + '/api/extension-push/worker.js',
      state: 'activated',
    },
    pushManager: {
      async getSubscription() {
        return sub;
      },
      async subscribe({ applicationServerKey, userVisibleOnly }) {
        assert.equal(userVisibleOnly, true);
        assert.deepEqual(applicationServerKey, bytes);
        state.beforeSubscribe?.();
        sub = {
          endpoint,
          options: { applicationServerKey: bytes.buffer },
          unsubscribe: async () => {
            state.unregistered++;
            sub = undefined;
            return true;
          },
        };
        return sub;
      },
    },
  };
  patch(navigator, 'serviceWorker', {
    register: async (url, settings) => {
      assert.equal(url, '/api/extension-push/worker.js');
      assert.equal(settings.scope, '/api/extension-push/');
      state.registrations++;
      return reg;
    },
    getRegistration: async () => (state.registrations ? reg : undefined),
  });
  patch(globalThis, 'fetch', async (url, init) => {
    assert.equal(url, origin + '/api/extension-push/device');
    assert.equal(init.redirect, 'error');
    assert.equal(init.mode, 'same-origin');
    const body = JSON.parse(init.body);
    assert.equal(body.account, 'alice');
    state.calls.push(body.action);
    if (body.action === 'status')
      return {
        ok: true,
        json: async () => ({
          enabled: !!saved,
          owned: !!saved,
          replaceable: !!body.endpoint && !state.otherSession,
          publicKey: state.configured ? key() : null,
        }),
      };
    if (body.action === 'enable') {
      if (state.failed) throw new Error(endpoint);
      assert.equal(body.key, key());
      assert.equal(body.endpoint, endpoint);
      saved = true;
    } else if (body.action === 'disable') saved = false;
    return { ok: true, json: async () => ({ enabled: saved }) };
  });
  const push = (action, opts = {}) =>
    s.delivery.push(s.ws, s.type, { action, ...opts });
  function expire() {
    bytes = new Uint8Array(65).fill(5);
    saved = false;
  }
  return { ...s, endpoint, state, push, win, expire };
}

test('push separates browser support, transport and permission without registering a device on status or refusal', async t => {
  const s = await pushFixture(t);
  const { state, push, win } = s;
  win.isSecureContext = false;
  assert.deepEqual(await push('status'), {
    enabled: false,
    supported: false,
    permission: 'unsupported',
    transport: 'unavailable',
  });
  await assert.rejects(push('enable'), unavailable);
  win.isSecureContext = true;
  state.configured = false;
  assert.deepEqual(await push('enable'), {
    enabled: false,
    supported: true,
    permission: 'default',
    transport: 'disabled',
  });
  state.configured = true;
  assert.equal((await push('status')).transport, 'configured');
  s.review.decide = () => false;
  assert.equal(await push('enable'), 'cancelled');
  assert.equal(state.prompts, 0);
  state.consent = 'denied';
  s.review.decide = () => true;
  assert.equal((await push('enable')).permission, 'denied');
  assert.equal(state.prompts, 1);
  assert.equal(state.registrations, 0);
  assert.ok(state.calls.every(x => x === 'status'));
});

test('push shares only status, reviews the signed-in origin, and disables the same browser explicitly', async t => {
  const s = await pushFixture(t);
  await assert.rejects(s.push('enable', { endpoint: s.endpoint }), invalid);
  const enabled = await s.push('enable');
  assert.deepEqual(enabled, {
    enabled: true,
    supported: true,
    permission: 'granted',
    transport: 'configured',
  });
  assert.equal(s.review.log[0].change.id, 'https://sharing.example.test');
  assert.equal(JSON.stringify(s.review.log).includes(s.endpoint), false);
  assert.equal((await s.push('status')).enabled, true);
  assert.equal((await s.push('disable')).enabled, false);
  assert.equal(s.state.unregistered, 1);
  assert.equal(s.state.registrations, 1);
  assert.equal((await s.push('status')).enabled, false);
});

test('push restores only unowned, reviewed subscriptions after a transport key change', async t => {
  const s = await pushFixture(t);
  assert.equal((await s.push('enable')).enabled, true);
  s.expire();
  assert.equal((await s.push('status')).enabled, false);
  assert.equal(s.state.unregistered, 0);
  s.state.otherSession = true;
  await assert.rejects(s.push('enable'), error => error.code === 'unavailable');
  assert.equal(s.state.unregistered, 0);
  s.state.otherSession = false;
  assert.equal((await s.push('enable')).enabled, true);
  assert.equal(s.state.unregistered, 1);
  assert.equal(s.state.calls.filter(action => action === 'enable').length, 2);
  assert.equal(s.review.log.length, 3);
});

test('push drops transient browser registrations when access is lost and hides provider details on failure', async t => {
  const s = await pushFixture(t);
  s.state.failed = true;
  await assert.rejects(
    s.push('enable'),
    error => error.code === 'unavailable' && !error.message.includes(s.endpoint)
  );
  assert.equal(s.state.unregistered, 1);
  s.state.failed = false;
  s.state.beforeSubscribe = () => s.grant('records.notify', false);
  await assert.rejects(s.push('enable'));
  await new Promise(resolve => setTimeout(resolve, 1));
  assert.equal(s.state.unregistered, 2);
  assert.equal(s.state.calls.filter(x => x === 'enable').length, 1);
  await assert.rejects(s.push('status'), denied);
});
