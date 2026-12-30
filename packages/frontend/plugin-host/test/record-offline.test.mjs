import assert from 'node:assert/strict';
import { test } from 'node:test';

import { startWith } from 'rxjs';

import { archiveFixture, capabilities } from './record-archives-fixture.mjs';

const grant = 'records.offline';
const permissions = [...capabilities, grant, 'records.drafts'];
const denied = { code: 'permission_denied' },
  stale = { code: 'stale' },
  unavailable = { code: 'unavailable' };
const policy = 'workspace.records.policy.changed',
  access = 'workspace.access.changed';
const id = () => crypto.randomUUID();

function disconnect(t) {
  const before = Object.getOwnPropertyDescriptor(navigator, 'onLine');
  const online = value =>
    Object.defineProperty(navigator, 'onLine', { value, configurable: true });
  online(false);
  t.after(() =>
    before
      ? Object.defineProperty(navigator, 'onLine', before)
      : Reflect.deleteProperty(navigator, 'onLine')
  );
  return () => online(true);
}

async function fixture(t) {
  const s = await archiveFixture(t, { cloud: true, granted: permissions });
  const enrollmentId = id();
  const state = {
    logs: [],
    deliveries: [],
    policyVersion: id(),
    before: () => {},
    row: {
      ...s.key,
      version: id(),
      schemaVersion: 1,
      values: { name: 'قابل خواندن' },
    },
    validFor: 60_000,
    report: {
      limits: {
        rows: 5,
        writes: 50000,
        receipts: 50000,
        workspaceFileBytes: 107374182400,
        rowBytes: 100,
        files: 1,
        fileBytes: 10,
        fileSize: 10,
        historyDays: 30,
        historyMinDays: 1,
        historyMaxDays: 30,
        scopes: 64,
        bindingsPerScope: 128,
        scopeBindings: 256,
        workspaceSchedules: 128,
        workspaceJobsPerDay: 2048,
        pageSize: 2,
        schedules: 1,
        jobsPerDay: 4,
        attemptsPerDay: 8,
        queriesPerDay: null,
      },
      resetsAt: Date.now() + 86_400_000,
    },
  };
  s.server.realtime.subscribe = (name, _input, opts) => {
    state.deliveries.push([name, opts?.endOnDisconnect]);
    return s.topic(name).pipe(startWith({ type: 'ready' }));
  };
  s.server.realtime.request = async (_name, { task, ...scope }) => {
    state.logs.push(task);
    const answer = result => ({ ...scope, result });
    if (task.action === 'connect')
      return answer({
        status: 'connected',
        authority: {
          leaseId: id(),
          enrollmentId,
          policyVersion: state.policyVersion,
        },
      });
    if (task.action === 'quotas')
      return answer({ status: 'quotas', report: state.report });
    if (task.action === 'cache') {
      await state.before();
      return answer({
        status: 'cached',
        items: [state.row],
        validFor: state.validFor,
      });
    }
    if (task.action === 'get')
      return answer({ status: 'ok', record: state.row });
    if (
      task.action === 'plan' &&
      task.transaction.operations[0]?.expected !== state.row.version
    )
      return answer({ status: 'rejected', index: 0, code: 'stale' });
    throw new Error('Unexpected online operation');
  };
  const load = (q, opts) => s.api.cache(s.ws, 'entry', q, opts);
  return { ...s, load, state };
}

test('X17 quota replies are scoped and redacted. No local or offline estimates stand in for the server', async t => {
  const { api, ws, state } = await fixture(t);
  const check = () => api.quotas(ws, 'entry');
  assert.deepEqual(await check(), state.report);
  assert.deepEqual(state.logs.at(-1), {
    action: 'quotas',
    spec: { capacity: true },
  });
  state.report.limits.pageSize = 51;
  await assert.rejects(check(), unavailable);
  disconnect(t);
  await assert.rejects(check(), { code: 'offline' });
  assert.equal(state.logs.length, 4);
});

test('X20 a scoped page stays readable during disconnection and a conflicting draft remains recoverable', async t => {
  const { api, ws, load, state, key, topic } = await fixture(t);
  const handle = await load({ first: 1 });
  assert.equal(handle.count, 1);
  assert.ok(handle.expiresAt > Date.now());
  assert.ok(
    state.deliveries.some(([name, end]) => name === policy && end === false)
  );
  const reconnect = disconnect(t);
  const before = state.logs.length;
  const [row] = await handle.read();
  assert.equal(row.id, key.id);
  assert.deepEqual(row.values, { name: 'قابل خواندن' });
  row.values.name = 'Local';
  state.row = {
    ...state.row,
    version: id(),
    values: { name: 'Changed on another device' },
  };
  assert.deepEqual((await handle.read())[0].values, { name: 'قابل خواندن' });
  const edit = {
    ...key,
    action: 'update',
    version: row.version,
    values: row.values,
  };
  const { token } = await api.drafts.queue(ws, edit);
  await assert.rejects(api.drafts.submit(ws, token), { code: 'offline' });
  await assert.rejects(load(), { code: 'offline' });
  assert.equal(state.logs.length, before);
  reconnect();
  topic(policy).next({ type: 'ready' });
  await assert.rejects(handle.read(), stale);
  assert.deepEqual(await api.drafts.submit(ws, token), {
    status: 'rejected',
    index: 0,
    code: 'stale',
  });
  assert.equal((await api.drafts.list(ws))[0].state, 'conflict');
  assert.deepEqual(await api.drafts.recover(ws, token), edit);
  assert.equal(state.row.values.name, 'Changed on another device');
});

test('X20 acquisition requires continuous grants and online confirmation of the current subset', async t => {
  const { host, entry, load, state } = await fixture(t);
  host.grants.set(entry, [grant], false);
  await assert.rejects(load(), denied);
  host.grants.set(entry, [grant], true);
  for (const q of [{ measure: 'size' }, { grouping: [{ field: 'size' }] }])
    await assert.rejects(load(q), { code: 'invalid' });
  assert.equal(state.logs.length, 0);
  state.validFor = 900_001;
  await assert.rejects(load(), unavailable);
  state.validFor = 60000;
  state.row.values = { asset: id() };
  await assert.rejects(load(), unavailable);
  state.row = { ...state.row, values: { name: 'one' }, createdBy: 'hidden' };
  await assert.rejects(load(), unavailable);
});

test('X20 at most four sealed pages per session and no listeners after cancellation or disposal', async t => {
  const { load, topic } = await fixture(t);
  const handles = await Promise.all(Array.from({ length: 4 }, () => load()));
  await assert.rejects(load(), { code: 'limit' });
  const ctrl = new AbortController();
  for (const item of handles) {
    item.dispose();
    item.dispose();
    await assert.rejects(item.read(), stale);
  }
  const last = await load({}, { signal: ctrl.signal });
  ctrl.abort();
  await assert.rejects(last.read(), stale);
  for (const name of [policy, access])
    assert.equal(topic(name).observers.length, 0);
});

test('X20 upload notices do not invalidate a page, access and reconnect notices immediately do', async t => {
  const { load, topic } = await fixture(t);
  for (const [name, event] of [
    [policy, { type: 'change' }],
    [access, { changed: true, reason: 'role-changed' }],
    [access, { type: 'ready' }],
  ]) {
    const page = await load();
    topic(access).next({ changed: true, reason: 'quota-state-changed' });
    assert.equal((await page.read()).length, 1);
    topic(name).next(event);
    await assert.rejects(page.read(), stale);
    assert.throws(() => page.count, stale);
    assert.equal(topic(name).observers.length, 0);
  }
});

for (const label of [
  'logout',
  'account switch',
  'grant loss and restoration',
  'installation change',
]) {
  test('X20 ' + label + ' invalidates offline pages immediately', async t => {
    const { host, entry, server, load } = await fixture(t);
    const page = await load();
    disconnect(t);
    if (label === 'installation change') {
      host.storage.setItem('installation:' + entry.manifest.id, id());
    } else if (label === 'grant loss and restoration') {
      host.grants.set(entry, [grant], false);
      host.grants.set(entry, [grant], true);
    } else {
      server.account$.next(
        label === 'logout' ? null : { id: 'another', label: 'other' }
      );
      server.account$.next({ id: 'alice', label: 'Alice' });
    }
    await assert.rejects(page.read());
    await assert.rejects(page.read(), stale);
  });
}

test('X20 a wall clock rollback, suspended device or elapsed monotonic grant closes the page even when timers are paused', async t => {
  const { load } = await fixture(t);
  let forward = 0,
    monotonic = 0;
  const wall = Date.now.bind(Date),
    time = performance.now.bind(performance);
  t.mock.method(Date, 'now', () => wall() + forward);
  t.mock.method(performance, 'now', () => time() + monotonic);
  const pages = await Promise.all([load(), load(), load()]);
  disconnect(t);
  forward = -3600000;
  await assert.rejects(pages[0].read(), stale);
  forward = 3600000;
  await assert.rejects(pages[1].read(), stale);
  forward = 0;
  monotonic = 3600000;
  await assert.rejects(pages[2].read(), stale);
});

test('X20 response latency consumes the offline grant before delivery', async t => {
  const { load, state } = await fixture(t);
  let forward = 0;
  const wall = Date.now.bind(Date);
  t.mock.method(Date, 'now', () => wall() + forward);
  state.before = () => {
    forward = 65000;
  };
  await assert.rejects(load(), stale);
});

test('X20 a policy notice during a slow response blocks cache installation', async t => {
  const { load, state, topic } = await fixture(t);
  const blocked = Promise.withResolvers(),
    pending = Promise.withResolvers();
  state.before = async () => {
    blocked.resolve();
    await pending.promise;
  };
  const result = load();
  await blocked.promise;
  topic(policy).next({ type: 'change' });
  pending.resolve();
  await assert.rejects(result);
  assert.equal(topic(access).observers.length, 0);
});
