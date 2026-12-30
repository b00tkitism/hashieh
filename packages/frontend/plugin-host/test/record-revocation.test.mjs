import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { startWith } from 'rxjs';

import { archiveFixture, capabilities } from './record-archives-fixture.mjs';

const names = ['workspace.records.policy.changed', 'workspace.access.changed'];
const ready = { type: 'ready' };
const changed = { changed: true, reason: 'record-policy-updated' };
const denied = { code: 'permission_denied' };
const uuid = () => crypto.randomUUID();
const cursor = (id = uuid()) => id + '.' + 'a'.repeat(64);

async function fixture(t) {
  const s = await archiveFixture(t, {
    cloud: true,
    granted: [
      ...capabilities,
      'records.history',
      'records.jobs',
      'records.drafts',
    ],
  });
  const enrollmentId = uuid(),
    policyVersion = uuid();
  const ticket = { connectionId: 'test', decisionId: uuid() };
  const row = {
    ...s.key,
    version: uuid(),
    schemaVersion: 1,
    values: { name: 'Protected', size: 77 },
    createdBy: 'creator',
    updatedBy: 'updater',
    createdAt: 123,
    updatedAt: 456,
    sequence: 12,
  };
  const event = {
    ...s.key,
    action: 'create',
    actor: 'alice',
    before: null,
    after: row,
    eventId: uuid(),
    operationId: uuid(),
    at: Date.now(),
  };
  const state = { revoked: false, held: new Map(), sent: [], scheduled: [] };
  const hold = action => {
    const slot = {
      started: Promise.withResolvers(),
      release: Promise.withResolvers(),
    };
    state.held.set(action, slot);
    return slot;
  };
  s.server.realtime.subscribe = name => {
    // This member may read records but has no Workspace.Users.Read grant.
    assert.ok(names.includes(name), 'Unexpected topic: ' + name);
    return s.topic(name).pipe(startWith(ready));
  };
  s.server.realtime.request = async (
    name,
    { task, review, ...scope },
    { signal }
  ) => {
    state.sent.push(task.action);
    const reply = async result => {
      const response = structuredClone({ ...scope, result });
      const slot = state.held.get(task.action);
      if (slot) {
        slot.started.resolve(signal);
        // Deliver even if the native request was already cancelled.
        await slot.release.promise;
      }
      return response;
    };
    if (state.revoked)
      return reply({ status: 'error', code: 'permission_denied' });
    if (task.action === 'connect')
      return reply({
        status: 'connected',
        authority: { leaseId: uuid(), enrollmentId, policyVersion },
      });
    if (task.action === 'job-plan')
      return reply({
        status: 'review',
        validFor: 60000,
        review: ticket,
        targets: [],
        draft: task.change.draft,
      });
    if (task.action === 'job-apply') {
      assert.equal(name, 'workspace.records.jobs.apply');
      assert.deepEqual(review, ticket);
      const schedule = {
        id: task.change.id,
        type: scope.type,
        state: 'active',
        owner: scope.accountId,
        revision: uuid(),
        createdAt: Date.now(),
        nextAt: task.change.draft.startAt,
        expiresAt: task.change.draft.expiresAt,
      };
      state.scheduled.push(schedule);
      return reply({ status: 'saved', schedule });
    }
    if (task.action === 'schedules')
      return reply({ status: 'schedules', items: state.scheduled });
    if (task.action === 'history')
      return reply({
        status: 'page',
        cursor: cursor(event.eventId),
        events: [event],
        more: false,
        validFor: 60000,
      });
    if (task.action === 'query' || task.action === 'export')
      return reply({
        status: 'page',
        snapshot: 'd'.repeat(64),
        items: [row],
        total: 1,
      });
    if (state.refusal && ['save', 'stage', 'prepare'].includes(task.action))
      return reply(state.refusal);
    if (task.action === 'prepare') return reply({ status: 'ready' });
    if (task.action === 'get' || task.action === 'save')
      return reply({ status: 'ok', record: row });
    if (task.action === 'read')
      return reply({
        status: 'file',
        file: task.file,
        mime: 'text/plain',
        bytes: 'b2s=',
      });
    if (task.action === 'stage')
      return reply({ status: 'staged', file: uuid() });
    throw new Error('Unexpected record operation ' + task.action);
  };
  return { ...s, state, hold };
}
async function waitFor(check) {
  for (let tries = 0; tries < 200; tries++) {
    if (check()) return;
    await delay(10);
  }
  assert.fail('Timed out waiting for record read readiness');
}

test('one policy change stops history and a pending export, blocks an offline draft and prevents further scheduling', async t => {
  const s = await fixture(t);
  const { api, ws, key, state, hold } = s;
  const nav = Object.getOwnPropertyDescriptor(navigator, 'onLine');
  let online = false;
  Object.defineProperty(navigator, 'onLine', {
    get: () => online,
    configurable: true,
  });
  t.after(() =>
    nav
      ? Object.defineProperty(navigator, 'onLine', nav)
      : Reflect.deleteProperty(navigator, 'onLine')
  );
  const { token } = await api.drafts.queue(ws, {
    ...key,
    action: 'create',
    values: { name: 'Offline' },
  });
  assert.equal(state.sent.length, 0);
  online = true;
  const now = Date.now();
  const schedule = await api.jobs.schedule(ws, {
    type: key.type,
    id: uuid(),
    draft: {
      version: 1,
      startAt: now + 60000,
      expiresAt: now + 600000,
      timeZone: 'UTC',
      attempts: 2,
      missed: 'latest',
      steps: [{ kind: 'create', values: { name: 'Later' } }],
    },
  });
  assert.equal(schedule.state, 'active');
  assert.equal(state.scheduled.length, 1);
  const blocked = hold('history'),
    events = [];
  const sub = api.subscribe(ws, key.type, { after: cursor() }, page =>
    events.push(page)
  );
  await blocked.started.promise;
  const review = Promise.withResolvers(),
    show = Promise.withResolvers();
  s.review.decide = proposal => {
    assert.equal(proposal.kind, 'record-archive');
    show.resolve();
    return review.promise;
  };
  const failed = assert.rejects(api.exportArchive(ws), error =>
    ['permission_denied', 'stale'].includes(error.code)
  );
  await show.promise;
  state.revoked = true;
  s.topic(names[0]).next(changed);
  blocked.release.resolve();
  review.resolve(true);
  await failed;
  assert.equal(await sub.closed, 'stale');
  assert.deepEqual(events, []);
  assert.equal(s.saved.length, 0);
  await assert.rejects(api.drafts.submit(ws, token), denied);
  await assert.rejects(api.drafts.recover(ws, token), denied);
  assert.equal((await api.drafts.list(ws))[0].state, 'blocked');
  await assert.rejects(api.jobs.list(ws, key.type), denied);
  await assert.rejects(api.query(ws, key.type, {}), denied);
  assert.equal(state.sent.includes('commit'), false);
  assert.equal(state.scheduled.length, 1);
  assert.equal(s.saved.length, 0);
  for (const name of names) assert.equal(s.topic(name).observers.length, 0);
});

test('one-shot record, file, history, aggregate and schedule reads discard late replies after a received revocation', async t => {
  const s = await fixture(t);
  const { ws, key, api, hold } = s;
  const reads = [
    ['get', () => api.get(ws, key)],
    ['read', () => s.read(uuid())],
    ['history', () => api.history(ws, key.type, {})],
    ['query', () => api.query(ws, key.type, {})],
    ['schedules', () => api.jobs.list(ws, key.type)],
  ];
  for (const [action, start] of reads) {
    const block = hold(action);
    const pending = assert.rejects(start(), { code: 'stale' });
    const signal = await block.started.promise;
    s.topic(names[0]).next(changed);
    block.release.resolve();
    await pending;
    assert.equal(signal.aborted, true);
    for (const name of names) assert.equal(s.topic(name).observers.length, 0);
  }
});

test('a late read cannot invalidate the acknowledgement of an independent record write or file staging', async t => {
  const s = await fixture(t);
  const query = s.hold('query'),
    save = s.hold('save'),
    stage = s.hold('stage');
  const protectedPage = assert.rejects(s.api.query(s.ws, s.key.type, {}), {
    code: 'stale',
  });
  const write = s.create({ name: 'Protected' });
  const upload = s.stage();
  await Promise.all([
    query.started.promise,
    save.started.promise,
    stage.started.promise,
  ]);
  s.topic(names[1]).next({ changed: true, reason: 'member-role-changed' });
  for (const item of [query, save, stage]) item.release.resolve();
  await protectedPage;
  const result = await write;
  assert.equal(result.status, 'ok');
  assert.equal(typeof result.record.version, 'string');
  assert.deepEqual(result.record, {
    ...s.key,
    schemaVersion: 1,
    version: result.record.version,
    receiptOnly: true,
    values: {},
  });
  assert.equal(typeof (await upload), 'string');
});

test('wait for every policy listener before reading, coalesce concurrent reads, ignore quota noise and distinguish disconnects', async t => {
  const s = await fixture(t);
  s.server.realtime.subscribe = name => s.topic(name);
  const read = () => s.api.get(s.ws, s.key);
  const result = Promise.all([read(), read()]);
  await waitFor(() => names.every(name => s.topic(name).observers.length > 0));
  for (const name of names) assert.equal(s.topic(name).observers.length, 1);
  s.topic(names[0]).next(ready);
  s.topic(names[0]).next(ready);
  await delay(0);
  assert.equal(s.state.sent.includes('get'), false);
  s.topic(names[1]).next({ changed: true, reason: 'quota-state-changed' });
  s.topic(names[1]).next(ready);
  assert.deepEqual(
    (await result).map(row => row.values.name),
    ['Protected', 'Protected']
  );
  for (const name of names) assert.equal(s.topic(name).observers.length, 0);
  const disconnected = assert.rejects(read(), { code: 'offline' });
  await waitFor(() => s.topic(names[0]).observers.length === 1);
  s.topic(names[0]).complete();
  await disconnected;
  for (const name of names) assert.equal(s.topic(name).observers.length, 0);
  assert.equal(s.state.sent.filter(action => action === 'get').length, 2);
});

test('cancelling one waiting caller preserves the other reader and a synchronous policy refusal releases all listeners', async t => {
  const s = await fixture(t);
  const controller = new AbortController();
  s.server.realtime.subscribe = name => s.topic(name);
  const cancelled = assert.rejects(
    s.api.get(s.ws, s.key, { signal: controller.signal }),
    { name: 'AbortError' }
  );
  const retained = s.api.get(s.ws, s.key);
  await waitFor(
    () =>
      s.state.sent.filter(action => action === 'connect').length === 2 &&
      names.every(name => s.topic(name).observers.length > 0)
  );
  controller.abort();
  await cancelled;
  for (const name of names) {
    assert.equal(s.topic(name).observers.length, 1);
    s.topic(name).next(ready);
  }
  assert.equal((await retained).values.name, 'Protected');
  for (const name of names) assert.equal(s.topic(name).observers.length, 0);
  s.topic(names[0]).error({ status: 403 });
  await assert.rejects(s.api.get(s.ws, s.key), denied);
  assert.equal(s.state.sent.filter(action => action === 'get').length, 1);
  for (const name of names) assert.equal(s.topic(name).observers.length, 0);
});

test('a policy notice before readiness prevents the save, after dispatch the update acknowledges only its revision', async t => {
  const s = await fixture(t);
  const row = await s.api.get(s.ws, s.key);
  assert.equal(row.values.size, 77);
  const update = () => s.api.update(s.ws, row, { name: 'Changed' });
  const subscribed = s.server.realtime.subscribe;
  s.server.realtime.subscribe = name => s.topic(name);
  const blocked = assert.rejects(update(), { code: 'stale' });
  await waitFor(() => names.every(name => s.topic(name).observers.length > 0));
  s.topic(names[0]).next(changed);
  await blocked;
  assert.equal(s.state.sent.includes('save'), false);
  s.server.realtime.subscribe = subscribed;
  const item = s.hold('save');
  const late = update();
  const live = await item.started.promise;
  s.topic(names[0]).next(changed);
  assert.equal(live.aborted, false);
  item.release.resolve();
  const receipt = await late;
  assert.equal(receipt.status, 'ok');
  assert.deepEqual(receipt.record, {
    ...s.key,
    schemaVersion: 1,
    version: receipt.record.version,
    receiptOnly: true,
    values: {},
  });
  assert.equal(s.state.sent.filter(action => action === 'save').length, 1);
  const fresh = await s.api.get(s.ws, s.key);
  assert.equal(fresh.receiptOnly, undefined);
  assert.equal(fresh.values.size, 77);
  const normal = await update();
  assert.equal(normal.record.receiptOnly, undefined);
  assert.equal(normal.record.values.size, 77);
  for (const name of names) assert.equal(s.topic(name).observers.length, 0);
});

test('a synchronous transport rejection on abort preserves the access change reason', async t => {
  const s = await fixture(t);
  const item = s.hold('get');
  const original = s.server.realtime.request;
  s.server.realtime.request = (name, input, options) => {
    if (input.task.action !== 'get') return original(name, input, options);
    return new Promise((resolve, reject) => {
      options.signal.addEventListener(
        'abort',
        () => reject(new Error('Transport aborted')),
        { once: true }
      );
      original(name, input, options).then(resolve, reject);
    });
  };
  const failed = assert.rejects(s.api.get(s.ws, s.key), { code: 'stale' });
  await item.started.promise;
  s.topic(names[0]).next(changed);
  item.release.resolve();
  await failed;
  for (const name of names) assert.equal(s.topic(name).observers.length, 0);
});

test('a late failed save never exposes validation, duplicates, conditions or record existence after a policy notice', async t => {
  const s = await fixture(t);
  for (const result of [
    { status: 'invalid', issues: [{ field: 'name', code: 'duplicate' }] },
    { status: 'invalid', issues: [{ field: 'size', code: 'condition' }] },
    { status: 'error', code: 'not_found' },
    { status: 'error', code: 'conflict' },
    { status: 'error', code: 'permission_denied' },
  ]) {
    s.state.refusal = result;
    const save = s.hold('save');
    const pending = assert.rejects(s.create({ name: 'Restricted' }), error => {
      assert.equal(error.code, 'stale');
      assert.equal(error.cause, undefined);
      assert.equal(error.issues, undefined);
      return true;
    });
    const signal = await save.started.promise;
    s.topic(names[0]).next(changed);
    assert.equal(signal.aborted, false);
    save.release.resolve();
    await pending;
    for (const name of names) assert.equal(s.topic(name).observers.length, 0);
    // Current, authorized refusals retain their original meaning.
    if (result.status === 'invalid') assert.deepEqual(await s.create(), result);
    else await assert.rejects(s.create(), { code: result.code });
  }
});

test('preparation and file staging acknowledge success but withhold stale schema, quota and row errors', async t => {
  const s = await fixture(t);
  for (const [action, call, code] of [
    ['prepare', () => s.api.prepare(s.ws, s.key.type), 'version'],
    ['stage', () => s.stage(), 'limit'],
    ['stage', () => s.stage(), 'permission_denied'],
  ]) {
    s.state.refusal = undefined;
    const saved = s.hold(action);
    const success = call();
    const signal = await saved.started.promise;
    s.topic(names[1]).next({ changed: true, reason: 'members-updated' });
    assert.equal(signal.aborted, false);
    saved.release.resolve();
    const result = await success;
    if (action === 'prepare')
      assert.deepEqual(result, {
        status: 'ready',
        scope: 'server',
        sequence: false,
      });
    else assert.equal(typeof result, 'string');
    s.state.refusal = { status: 'error', code };
    const refusal = s.hold(action);
    const hidden = assert.rejects(call(), { code: 'stale' });
    await refusal.started.promise;
    s.topic(names[0]).next(changed);
    refusal.release.resolve();
    await hidden;
    await assert.rejects(call(), { code });
    for (const name of names) assert.equal(s.topic(name).observers.length, 0);
  }
});

test('caller cancellation releases access listeners even if the dispatched transport ignores abort', async t => {
  const s = await fixture(t);
  const controller = new AbortController();
  const dispatched = s.hold('save');
  t.after(() => dispatched.release.resolve());
  const pending = assert.rejects(
    s.api.create(
      s.ws,
      { ...s.key, values: { name: 'Pending' } },
      { signal: controller.signal }
    ),
    { name: 'AbortError' }
  );
  const signal = await dispatched.started.promise;
  controller.abort();
  await pending;
  assert.equal(signal.aborted, true);
  await waitFor(() =>
    names.every(name => s.topic(name).observers.length === 0)
  );
  dispatched.release.resolve();
  assert.equal(s.state.sent.filter(action => action === 'save').length, 1);
});
