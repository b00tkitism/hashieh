import assert from 'node:assert/strict';
import { test } from 'node:test';

import { startWith } from 'rxjs';

import { collaboration } from './collaboration-fixture.mjs';
import { id, memory } from './host-fixture.mjs';
import { capabilities, source } from './record-archives-fixture.mjs';

const fresh = () => crypto.randomUUID();
const samples = {
  type: 'sample',
  version: 1,
  fields: [
    { key: 'reading', kind: 'number', required: true },
    { key: 'observer', kind: 'text' },
  ],
};
const policy = 'workspace.records.policy.changed';
const denied = { code: 'permission_denied' };
const unavailable = { code: 'unavailable' };
const stale = { code: 'stale' };
const missing = { code: 'not_found' };
const markers = storage =>
  storage.keys().filter(key => key.startsWith('host:record-page:'));

function property(t, object, key, value) {
  const prior = Object.getOwnPropertyDescriptor(object, key);
  const set = value =>
    Object.defineProperty(object, key, {
      configurable: true,
      value,
    });
  set(value);
  t.after(() =>
    prior
      ? Object.defineProperty(object, key, prior)
      : Reflect.deleteProperty(object, key)
  );
  return set;
}

function state(t) {
  const events = new EventTarget();
  property(
    t,
    globalThis,
    'addEventListener',
    events.addEventListener.bind(events)
  );
  property(
    t,
    globalThis,
    'removeEventListener',
    events.removeEventListener.bind(events)
  );
  const online = property(t, navigator, 'onLine', true);
  const secure = property(t, globalThis, 'isSecureContext', true);
  return {
    online,
    secure,
    pagehide: () => events.dispatchEvent(new Event('pagehide')),
    reconnect() {
      online(true);
      events.dispatchEvent(new Event('online'));
    },
    storage: memory(),
    login: { binding: '1'.repeat(64), until: Date.now() + 86_400_000 },
    name: fresh(),
    review: () => true,
    requests: [],
    questions: [],
    enrollmentId: fresh(),
    policyVersion: fresh(),
    acknowledgement: true,
    values: { entry: { name: 'متن نمونه' }, sample: { reading: 4 } },
    version: fresh(),
    validFor: 60_000,
  };
}

async function launch(t, device) {
  const platform = device.platform ?? 'desktop';
  const s = await collaboration(t, {
    cloud: true,
    personal: true,
    name: device.name,
    manifest: {
      platforms: [platform],
      sdkVersion: '1.1.0',
      capabilities: [...capabilities, 'records.offline', 'records.drafts'],
    },
    hostOptions: {
      platform,
      storage: device.storage,
      recordSession: async ({ origin }) =>
        origin === 'https://sharing.example.test' ? device.login : null,
      async confirmChange(question) {
        device.questions.push(question);
        return device.review(question);
      },
    },
    plugin: {
      configure(host) {
        for (const spec of [source, samples]) host.registerRecordType(spec);
      },
      activate: ctx => ctx,
    },
  });
  const entry = s.host.entries.get(id);
  const approval = 'sha256:' + '1'.repeat(64);
  Object.assign(entry.source, {
    deployment: device.deployment !== false,
    approval,
    savedApproval: approval,
    hashes: new Set([approval]),
  });
  s.host.setDataAccount('alice');
  const target = { accountId: 'alice', workspaceId: device.name };
  const gate = s.host.useWorkspacePolicy(async () => ({
    target,
    origin: s.server.baseUrl,
    serverKey: s.server.baseUrl,
    same: () => true,
    watchAccount: () => () => {},
    access: async () => ({ ...target, access: s.server.access }),
    subscribe: (_modern, observer) => {
      observer.ready();
      return () => {};
    },
  }));
  s.host.binding.set(s.workspace);
  await gate.settled();
  const api = s.ctx.records;
  t.after(() => s.host.grants.set(entry, ['records.offline'], false));
  s.server.realtime.subscribe = name =>
    s.topic(name).pipe(startWith({ type: 'ready' }));
  s.server.realtime.request = async (_name, { task, ...scope }) => {
    device.requests.push(task);
    const answer = result => ({ ...scope, result });
    const row = {
      type: scope.type,
      id: device.name,
      schemaVersion: 1,
      version: device.version,
      values: device.values[scope.type],
    };
    if (task.action === 'connect') {
      if (device.revoked)
        return answer({ status: 'error', code: 'permission_denied' });
      return answer({
        status: 'connected',
        authority: {
          leaseId: fresh(),
          enrollmentId: device.enrollmentId,
          policyVersion: device.policyVersion,
        },
      });
    }
    if (task.action === 'cache')
      return answer({
        status: 'cached',
        validFor: device.validFor,
        items: [row],
        ...(task.persist && device.acknowledgement ? { persistent: true } : {}),
      });
    if (
      task.action === 'plan' &&
      task.transaction.operations[0]?.expected !== row.version
    )
      return answer({ status: 'rejected', index: 0, code: 'stale' });
    if (task.action === 'get') return answer({ status: 'ok', record: row });
    throw new Error('Unexpected online call');
  };
  return {
    ...s,
    api,
    entry,
    save: (
      type = 'entry',
      fields = type === 'entry' ? ['name'] : ['reading']
    ) => api.cache(s.ws, type, {}, { persist: { fields } }),
    restore: (type = 'entry') => api.restoreCache(s.ws, type),
  };
}

test('Y07 approved fields of two schemas survive offline restart and only a separate draft can be submitted after revalidation', async t => {
  const d = state(t);
  const first = await launch(t, d);
  assert.equal(await first.api.cacheSupport(first.ws), 'persistent');
  const page = await first.save();
  assert.equal(page.persistent, true);
  const [before] = await page.read();
  assert.equal(d.questions[0].kind, 'record-persist');
  assert.deepEqual(d.questions[0].fields, ['name']);
  assert.equal(d.questions[0].count, 1);
  assert.equal(d.questions[0].expiresAt, page.expiresAt);
  assert.equal(d.questions[0].origin, 'https://sharing.example.test');
  assert.equal(JSON.stringify(d.questions).includes(before.values.name), false);
  page.dispose();
  (await first.save('sample')).dispose();
  assert.equal(markers(d.storage).length, 2);
  assert.equal(
    JSON.stringify(
      markers(d.storage).map(k => [k, d.storage.getItem(k)])
    ).includes(before.values.name),
    false
  );
  d.pagehide();
  assert.equal(first.topic(policy).observers.length, 0);
  d.online(false);
  const calls = d.requests.length;
  const second = await launch(t, d);
  const restored = await second.restore();
  assert.equal(restored.expiresAt, page.expiresAt);
  assert.equal(restored.count, 1);
  const [item] = await restored.read();
  assert.deepEqual(item.values, { name: 'متن نمونه' });
  assert.notEqual(before.version, item.version);
  assert.deepEqual((await (await second.restore('sample')).read())[0].values, {
    reading: 4,
  });
  item.values.name = 'Edited';
  assert.equal((await restored.read())[0].values.name, 'متن نمونه');
  const edit = {
    id: item.id,
    type: item.type,
    action: 'update',
    version: item.version,
    values: item.values,
  };
  const draft = await second.api.drafts.queue(second.ws, edit);
  assert.equal(d.requests.length, calls);
  await assert.rejects(second.api.drafts.submit(second.ws, draft.token), {
    code: 'offline',
  });
  d.values.entry = { name: 'Shared edit' };
  d.version = fresh();
  d.reconnect();
  await assert.rejects(restored.read(), stale);
  await second.host.binding.policy.settled();
  assert.equal(markers(d.storage).length, 0);
  assert.deepEqual(await second.api.drafts.submit(second.ws, draft.token), {
    status: 'rejected',
    index: 0,
    code: 'stale',
  });
  assert.equal((await second.api.drafts.list(second.ws))[0].state, 'conflict');
  const recovered = await second.api.drafts.recover(second.ws, draft.token);
  assert.notEqual(recovered.version, edit.version);
  assert.equal(recovered.version.slice(37), edit.version.slice(37));
  assert.deepEqual(recovered, { ...edit, version: recovered.version });
  assert.equal(d.values.entry.name, 'Shared edit');
  assert.equal(
    d.requests.some(q => q.action === 'save' || q.action === 'apply'),
    false
  );
});

test('Y07 offline revocation is learned on reconnect before any refresh, write or recovery of private draft content', async t => {
  const d = state(t);
  const s = await launch(t, d);
  (await s.save()).dispose();
  d.pagehide();
  d.online(false);
  d.revoked = true;
  const after = await launch(t, d);
  const restored = await after.restore();
  const [item] = await restored.read();
  const { token } = await after.api.drafts.queue(after.ws, {
    type: item.type,
    id: item.id,
    version: item.version,
    action: 'update',
    values: { name: 'Pending' },
  });
  const calls = d.requests.length;
  d.reconnect();
  await assert.rejects(restored.read(), stale);
  await after.host.binding.policy.settled();
  await assert.rejects(after.save(), denied);
  await assert.rejects(after.api.drafts.recover(after.ws, token), denied);
  await after.api.drafts
    .submit(after.ws, token)
    .catch(error => assert.equal(error.code, 'permission_denied'));
  assert.ok(d.requests.slice(calls).every(q => q.action === 'connect'));
  assert.equal((await after.api.drafts.list(after.ws)).length, 1);
});

for (const platform of ['web', 'mobile', 'ios', 'android', 'desktop']) {
  test(
    'Y07 only offline-capable native deployments allow persistence on ' +
      platform,
    async t => {
      const d = state(t);
      d.platform = platform;
      const s = await launch(t, d);
      const native = platform === 'android' || platform === 'desktop';
      assert.equal(
        s.ctx.env.compatibility(['record-persistent-cache']).supported,
        native
      );
      assert.equal(
        await s.api.cacheSupport(s.ws),
        native ? 'persistent' : 'session'
      );
      s.entry.source.deployment = false;
      assert.equal(await s.api.cacheSupport(s.ws), 'session');
      await assert.rejects(s.save(), unavailable);
      s.entry.source.deployment = true;
      d.storage.setItem(
        'workspace-extension-policy:' +
          JSON.stringify([s.server.baseUrl, 'alice', d.name]),
        'restricted'
      );
      assert.equal(await s.api.cacheSupport(s.ws), 'session');
      await assert.rejects(s.save(), unavailable);
      assert.equal(d.requests.length, 0);
      assert.equal(d.questions.length, 0);
    }
  );
}

test('Y07 unsupported storage retains session access without accepting a persistent request', async t => {
  const d = state(t);
  const s = await launch(t, d);
  d.secure(false);
  assert.equal(await s.api.cacheSupport(s.ws), 'session');
  await assert.rejects(s.save(), unavailable);
  assert.equal(d.questions.length, 0);
  assert.equal(d.requests.length, 0);
  const page = await s.api.cache(s.ws, 'entry');
  assert.equal(page.persistent, false);
  page.dispose();
  assert.equal(markers(d.storage).length, 0);
  d.secure(true);
  property(t, globalThis, 'indexedDB', undefined);
  assert.equal(await s.api.cacheSupport(s.ws), 'session');
  await assert.rejects(s.save(), unavailable);
});

test('Y07 a renewed online page needs a fresh review and supersedes only that approved page', async t => {
  const d = state(t);
  const s = await launch(t, d);
  const first = await s.save();
  d.values.entry = { name: 'Updated' };
  d.review = () => false;
  await assert.rejects(s.save(), denied);
  assert.equal((await first.read())[0].values.name, 'متن نمونه');
  d.review = () => true;
  const replacement = await s.save();
  assert.equal(d.questions.length, 3);
  assert.equal((await replacement.read())[0].values.name, 'Updated');
  assert.equal(markers(d.storage).length, 1);
  await assert.rejects(first.read(), stale);
  d.pagehide();
  d.online(false);
  const restarted = await launch(t, d);
  assert.equal(
    (await (await restarted.restore()).read())[0].values.name,
    'Updated'
  );
});

test('Y07 expired, locked or replaced native sign-ins cannot open saved pages', async t => {
  const d = state(t);
  const s = await launch(t, d);
  d.login.until = Date.now() + 30_000;
  const page = await s.save();
  assert.equal(page.expiresAt, d.login.until);
  d.login.until = Date.now() - 1;
  assert.equal(await s.api.cacheSupport(s.ws), 'session');
  await assert.rejects(page.read(), stale);
  assert.equal(markers(d.storage).length, 0);
  d.login = null;
  await assert.rejects(s.save(), unavailable);
  d.login = { binding: '1'.repeat(64), until: Date.now() + 30_000 };
  (await s.save()).dispose();
  d.pagehide();
  d.online(false);
  d.login = { ...d.login, binding: '2'.repeat(64) };
  const replacement = await launch(t, d);
  await assert.rejects(replacement.restore(), stale);
  assert.equal(markers(d.storage).length, 0);
});

test('Y07 missing server opt-in, unselected fields, cancelled or stale device review never save a page', async t => {
  const d = state(t);
  const s = await launch(t, d);
  for (const fields of [[], ['name', 'name'], ['asset'], ['missing']])
    await assert.rejects(s.save('entry', fields), { code: 'invalid' });
  d.acknowledgement = false;
  await assert.rejects(s.save(), unavailable);
  d.acknowledgement = true;
  d.values.entry.size = 10;
  await assert.rejects(s.save(), unavailable);
  delete d.values.entry.size;
  assert.equal(d.questions.length, 0);
  d.review = () => false;
  await assert.rejects(s.save(), denied);
  d.review = () => {
    d.policyVersion = fresh();
    return true;
  };
  await assert.rejects(s.save(), denied);
  assert.equal(markers(d.storage).length, 0);
});

for (const reason of [
  'policy',
  'account',
  'logout',
  'grant',
  'uninstall',
  'explicit',
]) {
  test(
    'Y07 saved copies clear on ' +
      reason +
      ' even after putting away the handle',
    async t => {
      const d = state(t);
      const s = await launch(t, d);
      (await s.save()).dispose();
      d.online(false);
      if (reason === 'policy') s.topic(policy).next({ type: 'changed' });
      if (reason === 'account' || reason === 'logout')
        s.server.account$.next(
          reason === 'account' ? { id: 'bob', label: 'Bob' } : null
        );
      if (reason === 'grant') {
        s.host.grants.set(s.entry, ['records.offline'], false);
        s.host.grants.set(s.entry, ['records.offline'], true);
      }
      if (reason === 'uninstall') {
        s.entry.source.installed = false;
        s.host.update();
      }
      if (reason === 'explicit') await s.api.forgetCache(s.ws, 'entry');
      assert.equal(markers(d.storage).length, 0);
      if (reason === 'account' || reason === 'logout')
        s.server.account$.next({ id: 'alice', label: 'Alice' });
      if (reason !== 'uninstall') await assert.rejects(s.restore(), missing);
    }
  );
}

test('Y07 expiry while offline and clock rollback across a restart reject the grant', async t => {
  const d = state(t);
  const s = await launch(t, d);
  let move = 0;
  const clock = Date.now.bind(Date);
  t.mock.method(Date, 'now', () => clock() + move);
  for (const ms of [3_600_000, -3_600_000]) {
    (await s.save()).dispose();
    d.pagehide();
    d.online(false);
    move = ms;
    await assert.rejects(s.restore(), stale);
    assert.equal(markers(d.storage).length, 0);
    move = 0;
    d.online(true);
  }
});

test('Y07 stored ciphertext is bound to this identity, local authorization, exact release and original expiry', async t => {
  const d = state(t);
  const s = await launch(t, d);
  (await s.save()).dispose();
  d.pagehide();
  d.online(false);
  const [key] = markers(d.storage);
  const saved = JSON.parse(d.storage.getItem(key));
  const digest = s.entry.source.approval;
  const replacement = 'sha256:' + '2'.repeat(64);
  Object.assign(s.entry.source, {
    approval: replacement,
    savedApproval: replacement,
  });
  s.entry.source.hashes.add(replacement);
  await assert.rejects(s.restore(), missing);
  Object.assign(s.entry.source, { approval: digest, savedApproval: digest });
  d.storage.setItem(
    key,
    JSON.stringify({ ...saved, until: saved.until + 20_000 })
  );
  await assert.rejects(s.restore(), stale);
  assert.equal(markers(d.storage).length, 0);
});

test('Y07 a different account and a modified local authorization cannot use the saved key', async t => {
  const d = state(t);
  const s = await launch(t, d);
  (await s.save()).dispose();
  d.pagehide();
  d.online(false);
  s.server.account$.next({ id: 'bob', label: 'Bob' });
  await assert.rejects(s.restore(), unavailable);
  s.server.account$.next({ id: 'alice', label: 'Alice' });
  const [key] = markers(d.storage);
  const saved = JSON.parse(d.storage.getItem(key));
  d.storage.setItem(key, JSON.stringify({ ...saved, nonce: fresh() }));
  await assert.rejects(s.restore(), unavailable);
  assert.equal(markers(d.storage).length, 0);
});
