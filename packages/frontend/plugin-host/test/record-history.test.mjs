import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { startWith } from 'rxjs';

import { archiveFixture, capabilities } from './record-archives-fixture.mjs';

const grant = 'records.history';
const uuid = () => crypto.randomUUID();
const cursor = (id = uuid()) => id + '.' + 'a'.repeat(64);
async function until(check) {
  for (let i = 0; i < 200; i++) {
    if (check()) return;
    await delay(10);
  }
  assert.fail('Timed out waiting for the subscription');
}
async function fixture(t) {
  const s = await archiveFixture(t, {
    cloud: true,
    granted: [...capabilities, grant],
  });
  const enrollmentId = uuid(),
    policyVersion = uuid();
  const first = cursor(),
    eventId = uuid(),
    second = cursor(eventId);
  const row = {
    ...s.key,
    version: uuid(),
    values: { name: 'Visible' },
    schemaVersion: 1,
  };
  const event = {
    ...s.key,
    before: null,
    after: row,
    eventId,
    operationId: uuid(),
    action: 'create',
    actor: 'editor',
    at: Date.now(),
  };
  const state = {
    before: () => {},
    queries: [],
    first,
    second,
    event,
    page: q =>
      q.tail
        ? {
            status: 'page',
            cursor: first,
            events: [],
            more: false,
            validFor: 60000,
          }
        : {
            status: 'page',
            cursor: second,
            events: [event],
            more: false,
            validFor: 60000,
          },
    reply: value => value,
  };
  s.server.realtime.subscribe = name =>
    s.topic(name).pipe(startWith({ type: 'ready' }));
  s.server.realtime.request = async (name, { task, ...scope }) => {
    if (name === 'workspace.records.access') {
      assert.equal(task.action, 'connect');
      return {
        ...scope,
        result: {
          status: 'connected',
          authority: { leaseId: uuid(), enrollmentId, policyVersion },
        },
      };
    }
    assert.equal(name, 'workspace.records.history');
    state.queries.push(task.spec);
    await state.before();
    return state.reply({ ...scope, result: state.page(task.spec) });
  };
  return { ...s, state };
}
test('history returns read-only versions and binds each page to the actor, lease, type and row', async t => {
  const { api, ws, key, state } = await fixture(t);
  const page = await api.history(ws, key.type, { id: key.id });
  assert.equal(page.events.length, 1);
  assert.match(page.events[0].after.version, /^history\./);
  await assert.rejects(
    api.update(ws, page.events[0].after, { name: 'wrong revision' }),
    { code: 'stale' }
  );
  await assert.rejects(api.history(ws, key.type, { first: 17 }), {
    code: 'invalid',
  });
  await assert.rejects(
    api.history(ws, key.type, { tail: true, after: page.cursor }),
    { code: 'invalid' }
  );
  await assert.rejects(api.history(ws, key.type, { id: uuid() }), {
    code: 'unavailable',
  });
  const invalid = [
    reply => ({ ...reply, accountId: 'other' }),
    reply => ({ ...reply, type: 'other' }),
    reply => ({ ...reply, authority: { ...reply.authority, leaseId: uuid() } }),
    reply => ({
      ...reply,
      authority: { ...reply.authority, policyVersion: uuid() },
    }),
  ];
  for (const change of invalid) {
    state.reply = change;
    await assert.rejects(api.history(ws, key.type), {
      code: 'permission_denied',
    });
  }
  state.reply = r => r;
  state.event.after.values.unknown = 'hidden';
  await assert.rejects(api.history(ws, key.type), { code: 'unavailable' });
});
test('muting while the initial position is in flight preserves that position and resumes without skipping', async t => {
  const { state, api, ws, key } = await fixture(t);
  const hold = Promise.withResolvers();
  state.before = () => hold.promise;
  const events = [];
  const stream = api.subscribe(ws, key.type, { id: key.id }, page => {
    events.push(...page.events);
  });
  t.after(() => stream.dispose());
  await until(() => state.queries.length === 1);
  stream.mute(true);
  hold.resolve();
  await until(() => stream.cursor === state.first);
  assert.equal(events.length, 0);
  stream.mute(false);
  await until(() => stream.cursor === state.second);
  assert.equal(events.length, 1);
  assert.equal(events[0].id, key.id);
  assert.equal(state.queries[1].after, state.first);
  stream.dispose();
  assert.equal(await stream.closed, 'disposed');
  assert.equal(stream.cursor, state.second);
});
test('Z09 subscriptions stop on policy, membership, account, grant or connection loss before a delayed response', async t => {
  const { api, state, ws, key, host, entry, topic, server } = await fixture(t);
  for (const cause of [
    'workspace.records.policy.changed',
    'workspace.access.changed',
    'account',
    'grant',
    'offline',
  ]) {
    state.queries.length = 0;
    const hold = Promise.withResolvers();
    state.before = () => hold.promise;
    const events = [];
    const sub = api.subscribe(ws, key.type, { after: state.first }, page => {
      events.push(page);
    });
    await until(() => state.queries.length > 0);
    if (cause === 'grant') host.grants.set(entry, [grant], false);
    else if (cause === 'account') {
      // Returning before the reply arrives must not revive the old stream.
      server.account$.next({ id: 'bob' });
      server.account$.next({ id: 'alice' });
    } else if (cause === 'offline')
      topic('workspace.access.changed').complete();
    else
      topic(cause).next({
        changed: true,
        reason:
          cause === 'workspace.access.changed'
            ? 'member-role-changed'
            : 'record-policy-updated',
      });
    hold.resolve();
    const stopped = await sub.closed;
    if (cause === 'offline') assert.equal(stopped, 'offline');
    else if (cause === 'account') assert.equal(stopped, 'closed');
    else if (cause !== 'grant') assert.equal(stopped, 'stale');
    if (cause === 'grant') host.grants.set(entry, [grant], true);
    await delay(10);
    assert.equal(sub.cursor, state.first);
    assert.deepEqual(events, []);
    for (const name of [
      'workspace.members.changed',
      'workspace.access.changed',
      'workspace.records.policy.changed',
    ])
      assert.equal(topic(name).observers.length, 0);
  }
});
test('Z09 an expired history stream cannot resume a muted cursor', async t => {
  const { api, state, ws, key } = await fixture(t);
  const page = state.page;
  state.page = query => ({ ...page(query), validFor: 300 });
  const events = [];
  const stream = api.subscribe(ws, key.type, {}, update => events.push(update));
  t.after(() => stream.dispose());
  stream.mute(true);
  await until(() => stream.cursor === state.first);
  let reason;
  void stream.closed.then(value => {
    reason = value;
  });
  await until(() => reason);
  assert.equal(reason, 'stale');
  stream.mute(false);
  assert.equal(stream.cursor, state.first);
  assert.equal(state.queries.length, 1);
  assert.deepEqual(events, []);
});
test('gaps, cancellation, callback failure and duplicate events preserve the last acknowledged position', async t => {
  const { api, state, ws, key } = await fixture(t);
  const original = state.page;
  const start = listener =>
    api.subscribe(ws, key.type, { after: state.first }, listener);
  const events = [];
  state.page = () => ({ status: 'gap' });
  const gap = start(value => events.push(value));
  assert.equal(await gap.closed, 'gap');
  assert.equal(gap.cursor, state.first);
  state.page = query => ({
    ...original(query),
    events: [state.event, state.event],
  });
  assert.equal(await start(value => events.push(value)).closed, 'unavailable');
  assert.deepEqual(events, []);
  state.page = original;
  const bad = start(() => Promise.reject(new Error('listener failed')));
  assert.equal(await bad.closed, 'failed');
  assert.equal(bad.cursor, state.first);
  const controller = new AbortController();
  const pending = api.subscribe(ws, key.type, {}, () => {}, {
    signal: controller.signal,
  });
  controller.abort();
  assert.equal(await pending.closed, 'cancelled');
  const streams = Array.from({ length: 8 }, () => start(() => {}));
  assert.throws(() => start(() => {}), { code: 'limit' });
  streams.forEach(stream => stream.dispose());
});
