import assert from 'node:assert/strict';
import { test } from 'node:test';

import { BehaviorSubject, startWith } from 'rxjs';

import { collaboration } from './collaboration-fixture.mjs';
import { app } from './documents-fixture.mjs';
import { id as plugin } from './host-fixture.mjs';

const denied = { code: 'permission_denied' };
const invalid = { code: 'invalid' };
const stale = { code: 'stale' };
const unavailable = { code: 'unavailable' };
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(test) {
  for (let i = 0; i < 200; i++) {
    if (test()) return;
    await wait(10);
  }
  assert.fail('No synchronization update');
}
const healthy = {
  ready: true,
  loaded: true,
  updating: false,
  synced: true,
  syncing: false,
  syncRetrying: false,
  syncErrorMessage: null,
  syncErrorName: null,
  syncRemoved: false,
  localError: null,
};
const refusal = {
  ...healthy,
  synced: false,
  syncErrorName: 'DOC_ACTION_DENIED',
  syncErrorMessage: 'sensitive error',
};
async function setup(t, cloud = true, native = false) {
  const reviews = [];
  const controls = { review: () => false };
  const page = await collaboration(t, {
    cloud,
    personal: true,
    hostClass: app.Host,
    manifest: {
      sdkVersion: '1.1.0',
      capabilities: [
        'notes.read',
        'workspace.write',
        'sync.read',
        'sync.retry',
      ],
    },
    review: async change => {
      reviews.push(change);
      return controls.review(change);
    },
  });
  const { ctx, ws, engine, workspace, server, topic, host } = page;
  const create = title =>
    ctx.docs.create(ws, {
      title,
      blocks: [{ flavour: 'affine:paragraph', text: 'Keep me' }],
    });
  const a = await create('First · نخست');
  const b = await create('Restricted name');
  const docs = new Set([a, b]);
  server.catalog = ({ only }, audience) => ({
    ...audience,
    hasMore: false,
    ids: only.filter(id => docs.has(id)).toSorted(),
  });
  server.realtime.subscribe = name =>
    topic(name).pipe(startWith({ type: 'ready' }));
  await Promise.all([a, b].map(id => engine.waitForUpdated(id)));
  const queried = [];
  const grants = (name, value) =>
    host.grants.set(host.entries.get(plugin), [name], value);
  const peer = new BehaviorSubject({
    syncRetrying: false,
    syncErrorMessage: null,
    total: 119,
    syncing: 78,
  });
  const inventory = new BehaviorSubject({
    ready: true,
    docs: [{ id: 'secret-block' }],
  });
  const streams = new Map(
    [a, b].map(id => [id, new BehaviorSubject({ ...healthy })])
  );
  const dispatch = [];
  const tickets = new Map();
  let refreshed = 0;
  if (!native) {
    engine.state$ = peer;
    const state = engine.docState$.bind(engine);
    engine.docState$ = id => {
      queried.push(id);
      return streams.get(id) ?? state(id);
    };
    workspace.engine.client = {
      async refusedDelivery(
        { workspaceId, accountId, docId, reason, ticket },
        signal
      ) {
        signal.throwIfAborted();
        if (
          workspaceId !== ws.id ||
          accountId !== 'alice' ||
          streams.get(docId)?.value.syncErrorName !== reason
        )
          return null;
        const current = tickets.get(docId);
        if (!ticket) return current ?? null;
        if (ticket !== current) return null;
        tickets.delete(docId);
        dispatch.push([docId, ticket]);
        return current;
      },
    };
    engine.refreshWorkspaceState = async () => {
      refreshed++;
    };
  }
  const installInventory = () => {
    workspace.engine.usesWorkspaceState = true;
    engine.workspaceState$ = inventory;
  };
  const emit = (id, value) => {
    if (value.syncErrorName) tickets.set(id, 'failure');
    else tickets.delete(id);
    streams.get(id).next({ ...healthy, ...value });
  };
  const status = (docIds = [a], extra = {}) =>
    ctx.sync.status(ws, { docIds, ...extra });
  const retry = (id = a, extra) =>
    ctx.sync.requestRetry(ws, { kind: 'note', docId: id }, extra);
  const refresh = () => ctx.sync.requestRetry(ws, { kind: 'workspace' });
  return {
    ...page,
    a,
    b,
    docs,
    peer,
    inventory,
    streams,
    dispatch,
    tickets,
    queried,
    reviews,
    controls,
    grants,
    installInventory,
    emit,
    status,
    retry,
    refresh,
    refreshed: () => refreshed,
  };
}

test('workspace connectivity has separate read scope, no inventory counts and fresh membership enforcement', async t => {
  const s = await setup(t);
  assert.ok(s.ctx.env.supports('sync-diagnostics'));
  s.grants('notes.read', false);
  s.installInventory();
  const status = () => s.ctx.sync.status(s.ws);
  const before = s.calls.length;
  assert.deepEqual(await status(), {
    status: 'ready',
    connection: 'online',
    pending: null,
    stalled: null,
    lastSuccessAt: null,
    notes: [],
  });
  assert.equal(
    s.calls
      .slice(before)
      .some(call => call.name === 'workspace.documents.page'),
    false
  );
  assert.deepEqual(s.queried, []);
  s.inventory.next({ ready: false });
  assert.equal((await status()).connection, 'connecting');
  s.peer.next({ syncRetrying: true, syncErrorMessage: 'hidden server token' });
  assert.equal((await status()).connection, 'reconnecting');
  await assert.rejects(s.status(), denied);
  s.server.access.permissions.Workspace_Sync = false;
  await assert.rejects(status(), denied);
  s.server.access.permissions.Workspace_Sync = true;
  s.server.access.role = 'Unknown';
  await assert.rejects(status(), denied);
  s.grants('sync.read', false);
  await assert.rejects(status(), denied);
});

test('delivery observations count only requested documents and retain a completed barrier across idle reads', async t => {
  const s = await setup(t);
  s.server.access.role = 'Collaborator';
  const barriers = [];
  s.engine.waitForSynced = async (id, signal, options) => {
    signal.throwIfAborted();
    assert.deepEqual(options, { delivered: true });
    barriers.push(id);
  };
  const start = Date.now();
  const initial = await s.status();
  assert.equal(initial.notes[0].status, 'synced');
  assert.ok(initial.lastSuccessAt >= start);
  assert.equal(initial.pending, 0);
  assert.equal(initial.stalled, 0);
  assert.deepEqual(await s.status(), initial);
  assert.deepEqual(barriers, [s.a]);
  s.emit(s.a, { updating: true });
  s.emit(s.b, { syncing: true, synced: false });
  const changing = await s.status([s.a, s.b]);
  assert.equal(changing.pending, 2);
  assert.deepEqual(
    changing.notes.map(row => row.status),
    ['saving', 'syncing']
  );
  assert.equal(changing.lastSuccessAt, initial.lastSuccessAt);
  await wait(2);
  s.emit(s.a, {});
  const settled = await s.status();
  assert.ok(settled.lastSuccessAt > initial.lastSuccessAt);
  assert.deepEqual(barriers, [s.a, s.a]);
  assert.equal(s.topic('doc.grants.changed').observed, false);
  assert.equal(s.streams.get(s.a).observed, false);
});

test('permission loss or trash never leaks a denied clock, pending count or error text', async t => {
  const s = await setup(t);
  s.docs.delete(s.b);
  await assert.rejects(s.status([s.a, s.b]), denied);
  assert.equal(s.queried.includes(s.b), false);
  s.server.responseScope = () => ({ accountId: 'other' });
  await assert.rejects(s.status(), denied);
  s.server.responseScope = undefined;
  const pending = Promise.withResolvers();
  const go = Promise.withResolvers();
  s.engine.waitForSynced = async () => {
    pending.resolve();
    await go.promise;
  };
  const late = s.status();
  await pending.promise;
  s.docs.delete(s.a);
  go.resolve();
  await assert.rejects(late, denied);
  s.docs.add(s.a);
  s.emit(s.a, refusal);
  const limited = await s.status();
  assert.equal(limited.stalled, 1);
  assert.equal(limited.notes[0].problem, 'permission');
  assert.ok(!JSON.stringify(limited).includes('sensitive'));
  assert.ok(!JSON.stringify(limited).includes('Restricted'));
  await s.ctx.docs.trash(s.ws, s.a);
  await assert.rejects(s.status(), denied);
});

test('stalled items separate local storage, quota, removed items, network, size and unsupported errors', async t => {
  const s = await setup(t);
  for (const [event, status, problem] of [
    [
      { localError: { name: 'QuotaExceededError', message: 'private' } },
      'stalled',
      'quota',
    ],
    [
      { localError: { name: 'StorageError', message: 'private' } },
      'stalled',
      'storage',
    ],
    [{ syncRemoved: true }, 'stalled', 'removed'],
    [{ syncErrorName: 'DOC_UPDATE_TOO_LARGE' }, 'stalled', 'size'],
    [{ syncRetrying: true, syncErrorMessage: 'private' }, 'waiting', 'network'],
    [
      { syncErrorName: 'SECRET', syncErrorMessage: 'private' },
      'stalled',
      'sync',
    ],
    [{ synced: false }, 'unknown', null],
  ]) {
    s.emit(s.a, event);
    const result = await s.status();
    const [row] = result.notes;
    assert.equal(row.status, status);
    assert.equal(row.problem, problem);
    assert.equal(row.retry, null);
    assert.ok(!JSON.stringify(result).includes('private'));
    if (status === 'unknown') {
      assert.equal(result.stalled, null);
      assert.equal(result.pending, null);
    }
  }
  await assert.rejects(s.retry(), unavailable);
  assert.equal(s.reviews.length, 0);
});

test('strict limits reject unknown fields, malformed IDs, unbounded and duplicate inputs', async t => {
  const s = await setup(t);
  for (const ids of [
    [s.a, s.a],
    [s.ws.id],
    ['../bad'],
    Array.from({ length: 33 }, (_, i) => 'id-' + i),
  ])
    await assert.rejects(s.status(ids), invalid);
  await assert.rejects(s.status([], { inventory: true }), invalid);
  await assert.rejects(
    s.ctx.sync.requestRetry(s.ws, { kind: 'workspace', docId: s.a }),
    invalid
  );
  await assert.rejects(
    s.ctx.sync.requestRetry(s.ws, { kind: 'reset' }),
    invalid
  );
  assert.throws(() => s.ctx.sync.watch(s.ws, {}, null), invalid);
  assert.equal(s.reviews.length, 0);
});

test('reviewing a refused note retries only that item after a fresh write grant, and cancellation never dispatches', async t => {
  const s = await setup(t);
  s.emit(s.a, refusal);
  assert.equal((await s.status()).notes[0].retry, 'note');
  const checks = [];
  s.host.binding.permission = async (_, action, id, mode) => {
    checks.push([action, id, mode]);
    return true;
  };
  assert.equal(await s.retry(), 'cancelled');
  assert.deepEqual(s.dispatch, []);
  assert.equal(s.reviews[0].kind, 'sync-retry');
  assert.equal(s.reviews[0].target, 'note');
  assert.deepEqual(s.reviews[0].note, { id: s.a, name: 'First · نخست' });
  assert.ok(!JSON.stringify(s.reviews[0]).includes('sensitive'));
  s.controls.review = () => true;
  checks.length = 0;
  assert.equal(await s.retry(), 'requested');
  assert.equal(s.reviews.length, 2);
  assert.ok(checks.length >= 2);
  assert.ok(
    checks.every(
      ([action, id, mode]) =>
        action === 'Doc_Update' && id === s.a && mode === 'fresh'
    )
  );
  assert.deepEqual(s.dispatch, [[s.a, 'failure']]);
  await assert.rejects(s.retry(), stale);
  assert.equal(s.reviews.length, 2);
  assert.equal(s.dispatch.length, 1);
});

test('stale approvals fail when a note recovers or loses access, including during the final check', async t => {
  const s = await setup(t);
  s.emit(s.a, refusal);
  s.controls.review = () => {
    s.emit(s.a, {});
    return true;
  };
  await assert.rejects(s.retry(), stale);
  s.emit(s.a, refusal);
  s.controls.review = () => {
    s.docs.delete(s.a);
    return true;
  };
  await assert.rejects(s.retry(), denied);
  s.docs.add(s.a);
  s.controls.review = () => {
    s.host.binding.permission = async () => false;
    return true;
  };
  await assert.rejects(s.retry(), denied);
  s.host.binding.permission = async () => true;
  s.controls.review = () => {
    s.topic('doc.grants.changed').next({ changed: true });
    return true;
  };
  await assert.rejects(s.retry(), denied);
  assert.deepEqual(s.dispatch, []);
});

test('workspace retries ask to refresh only the authorized cloud inventory without clearing local storage', async t => {
  const s = await setup(t);
  s.grants('notes.read', false);
  await assert.rejects(s.refresh(), unavailable);
  s.installInventory();
  assert.equal(await s.refresh(), 'cancelled');
  assert.equal(s.refreshed(), 0);
  s.controls.review = () => true;
  assert.equal(await s.refresh(), 'requested');
  assert.equal(s.refreshed(), 1);
  assert.equal(s.reviews[1].target, 'workspace');
  assert.equal(s.reviews[1].note, undefined);
  s.grants('sync.retry', false);
  await assert.rejects(s.refresh(), denied);
  const local = await setup(t, false, true);
  await assert.rejects(local.refresh(), unavailable);
  assert.equal(local.reviews.length, 0);
});

test('protocol 1 inventory retry pins the approved workspace, account, protocol and client', async t => {
  const s = await setup(t);
  const calls = [];
  const client = {
    async retryWorkspaceInventory(workspace, account, signal) {
      signal.throwIfAborted();
      calls.push({ workspace, account });
    },
  };
  s.workspace.engine.client = client;
  assert.equal(await s.refresh(), 'cancelled');
  s.controls.review = () => {
    s.workspace.engine.client = { ...client };
    return true;
  };
  await assert.rejects(s.refresh(), stale);
  assert.deepEqual(calls, []);
  s.controls.review = () => true;
  assert.equal(await s.refresh(), 'requested');
  assert.deepEqual(calls, [{ workspace: s.ws.id, account: 'alice' }]);
  assert.equal(s.refreshed(), 0);
  assert.deepEqual(s.queried, []);
  s.controls.review = () => {
    s.installInventory();
    return true;
  };
  await assert.rejects(s.refresh(), stale);
  assert.equal(calls.length, 1);
  assert.equal(s.refreshed(), 0);
});

test('actual local storage refusal retries the approved note with its later edits, without replacing the body', async t => {
  const s = await setup(t, false, true);
  const handle = await s.ctx.docs.get(s.ws, s.a);
  t.after(() => handle.dispose());
  const paragraph = handle
    .blocks()
    .find(block => block.flavour === 'affine:paragraph');
  const body = s.text(s.a).get(paragraph.id).get('prop:text');
  const storage = s.engine.storage;
  const original = storage.pushDocUpdate.bind(storage);
  let broken = true;
  const warnings = [];
  const log = console.error;
  t.mock.method(console, 'error', (...args) => {
    if (args[0] === 'Local doc storage failed, retrying')
      warnings.push(args[1]);
    else log(...args);
  });
  storage.pushDocUpdate = async (update, origin) => {
    if (update.docId === s.a && broken)
      throw Object.assign(new Error('private storage'), {
        name: 'QuotaExceededError',
      });
    return original(update, origin);
  };
  body.insert(body.length, ' before');
  await until(() => s.engine.canRetryHeldDoc(s.a));
  const result = await s.status();
  assert.equal(result.connection, 'local');
  assert.equal(result.stalled, 1);
  assert.equal(result.notes[0].retry, 'local');
  assert.equal(result.notes[0].problem, 'quota');
  assert.equal(await s.retry(), 'cancelled');
  assert.equal(s.engine.canRetryHeldDoc(s.a), true);
  s.controls.review = change => {
    assert.equal(change.target, 'local');
    body.insert(body.length, ' later');
    broken = false;
    return true;
  };
  assert.equal(await s.retry(), 'requested');
  await s.engine.waitForUpdated(s.a);
  assert.equal(s.engine.localState(s.a).localError, null);
  assert.equal(body.toString(), 'Keep me before later');
  assert.equal((await s.status()).notes[0].status, 'synced');
  assert.deepEqual(warnings, [s.a]);
  await assert.rejects(s.retry(), unavailable);
  assert.equal(s.reviews.length, 2);
});

test('a live sample reports changing delivery, deduplicates idle reads and withdraws access on revocation', async t => {
  const s = await setup(t);
  const events = [];
  const sub = s.ctx.sync.watch(s.ws, { docIds: [s.a] }, snapshot =>
    events.push(snapshot)
  );
  t.after(() => sub.dispose());
  await until(() => events.length > 0);
  assert.equal(events[0].notes[0].status, 'synced');
  s.emit(s.a, { syncing: true, synced: false });
  await until(() => events.length > 1);
  assert.equal(events.at(-1).pending, 1);
  s.emit(s.a, {});
  await until(() => events.length > 2);
  assert.equal(events.at(-1).pending, 0);
  s.emit(s.a, {});
  await wait(550);
  assert.equal(events.length, 3);
  s.topic('doc.grants.changed').next({ changed: true });
  await until(() => events.length > 3);
  assert.deepEqual(events.at(-1), {
    status: 'permission_denied',
    connection: 'unknown',
    notes: [],
    pending: null,
    stalled: null,
    lastSuccessAt: null,
  });
  assert.equal(s.streams.get(s.a).observed, false);
  sub.dispose();
  assert.equal(s.topic('workspace.access.changed').observed, false);
});

test('cloud disconnect withholds note data, aborted probes stop listeners, accounts and grants close watches', async t => {
  const s = await setup(t);
  const events = [];
  const sub = s.ctx.sync.watch(s.ws, { docIds: [s.a] }, snapshot =>
    events.push(snapshot)
  );
  t.after(() => sub.dispose());
  await until(() => events.length === 1);
  s.topic('workspace.members.changed').complete();
  assert.deepEqual(events.at(-1), {
    status: 'offline',
    connection: 'offline',
    notes: [],
    pending: null,
    stalled: null,
    lastSuccessAt: null,
  });
  assert.equal(s.streams.get(s.a).observed, false);
  sub.dispose();
  const local = await setup(t, false, true);
  const control = new AbortController();
  const started = Promise.withResolvers();
  const held = Promise.withResolvers();
  local.engine.waitForSynced = async (_, signal) => {
    started.resolve(signal);
    await held.promise;
  };
  const action = local.status([local.a], { signal: control.signal });
  const signal = await started.promise;
  control.abort();
  await assert.rejects(action, { name: 'AbortError' });
  assert.equal(signal.aborted, true);
  held.resolve();
  const account = await setup(t);
  for (const lose of [
    () => account.server.account$.next({ id: 'bob' }),
    () => account.grants('sync.read', false),
  ]) {
    account.server.account$.next({ id: 'alice' });
    const watch = account.ctx.sync.watch(
      account.ws,
      { docIds: [account.a] },
      () => {}
    );
    await until(() => account.streams.get(account.a).observed);
    lose();
    assert.equal(account.streams.get(account.a).observed, false);
    watch.dispose();
  }
});

test('automatic or overlapping retries cannot reuse an approval after revocation', async t => {
  const s = await setup(t);
  s.emit(s.a, refusal);
  const start = Promise.withResolvers();
  const done = Promise.withResolvers();
  s.controls.review = change => {
    start.resolve(change.signal);
    return done.promise;
  };
  const action = s.retry();
  const signal = await start.promise;
  await assert.rejects(s.retry(), { code: 'busy' });
  s.grants('sync.retry', false);
  assert.ok(signal.aborted);
  done.resolve(true);
  await assert.rejects(action);
  assert.deepEqual(s.dispatch, []);
  assert.equal(s.reviews.length, 1);
  assert.equal(s.topic('doc.grants.changed').observed, false);
});
test('a resumed and refused-again transfer needs new approval even when the error code repeats', async t => {
  const s = await setup(t);
  s.emit(s.a, refusal);
  s.controls.review = () => {
    s.emit(s.a, {});
    s.emit(s.a, refusal);
    return true;
  };
  await assert.rejects(s.retry(), stale);
  assert.deepEqual(s.dispatch, []);
});

test('a fresh post-approval probe catches recovery before a throttled observer publishes it', async t => {
  const s = await setup(t);
  s.emit(s.a, refusal);
  const recovered = new BehaviorSubject(healthy);
  s.controls.review = () => {
    // A previous subscription is still inside its one-second throttle.
    const original = s.engine.docState$.bind(s.engine);
    s.engine.docState$ = id => (id === s.a ? recovered : original(id));
    return true;
  };
  await assert.rejects(s.retry(), stale);
  assert.deepEqual(s.dispatch, []);
  assert.equal(recovered.observed, false);
  assert.equal(s.streams.get(s.a).observed, false);
});
test('revoking sync.retry cancels an in-flight inventory check before it can apply changes', async t => {
  const s = await setup(t);
  const started = Promise.withResolvers();
  const gate = Promise.withResolvers();
  const applied = [];
  s.workspace.engine.client = {
    async retryWorkspaceInventory(workspace, account, signal) {
      started.resolve(signal);
      await gate.promise;
      signal.throwIfAborted();
      applied.push({ workspace, account });
    },
  };
  s.controls.review = () => true;
  const action = s.refresh();
  const signal = await started.promise;
  assert.equal(signal.aborted, false);
  s.grants('sync.retry', false);
  assert.ok(signal.aborted);
  gate.resolve();
  await assert.rejects(action);
  assert.deepEqual(applied, []);
});
test('worker-side refusal replacement is stale even when both sampled error codes are identical', async t => {
  const s = await setup(t);
  s.emit(s.a, refusal);
  s.controls.review = () => {
    // Recovery and a second refusal both occurred inside the worker throttle.
    s.tickets.set(s.a, 'second');
    return true;
  };
  await assert.rejects(s.retry(), stale);
  assert.deepEqual(s.dispatch, []);
  assert.equal(s.tickets.get(s.a), 'second');
  s.controls.review = () => true;
  assert.equal(await s.retry(), 'requested');
  assert.deepEqual(s.dispatch, [[s.a, 'second']]);
});
