import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';

import { collaboration } from './collaboration-fixture.mjs';
import { id as plugin } from './host-fixture.mjs';

const read = ['inbox.read'];
const grants = [...read, 'inbox.write'];
const event = 'notification.count.changed';
const access = 'workspace.access.changed';
const ready = count => ({ status: 'ready', count });

async function until(check) {
  for (let i = 0; i < 200 && !check(); i++) await wait(10);
  assert.ok(check(), 'Expected a notification event');
}

async function setup(t, permissions = grants) {
  const space = await collaboration(t, {
    manifest: { capabilities: permissions },
  });
  const { ctx, ws, host, server } = space;
  const doc = await ctx.docs.create(ws, { title: 'گفتگو' });
  const opened = [];
  host.binding.waitForNavigation = async () => {};
  host.binding.openDoc = (id, target) => opened.push({ id, target });
  const item = {
    id: 'n',
    read: false,
    createdAt: Date.now(),
    senderId: 'bob',
    kind: 'comment-mention',
    docId: doc,
    title: 'گفتگو',
    mode: 'edgeless',
    threadId: 'thread',
    replyId: 'reply',
  };
  const state = {
    count: 1,
    item,
    items: [item],
    hasMore: false,
    changed: true,
  };
  server.inbox = (name, input, scope) => {
    assert.equal(input.accountId, 'alice');
    assert.equal(input.workspaceId, ws.id);
    switch (name) {
      case 'inbox.page':
        return { ...scope, items: state.items, hasMore: state.hasMore };
      case 'inbox.get':
        return { ...scope, item: state.item };
      case 'inbox.mark-read':
        return { ...scope, changed: state.changed };
      case 'inbox.unread':
        return { ...scope, count: state.count };
      default:
        throw new Error('Unsupported request');
    }
  };
  return { ...space, opened, item, state, inbox: ctx.inbox, doc };
}

test('inbox distinguishes read and write consent and refuses malformed operations before dispatch', async t => {
  for (const permissions of [[], ['inbox.write']]) {
    const { ctx, ws, calls } = await collaboration(t, {
      manifest: { capabilities: permissions },
    });
    assert.equal(ctx.env.supports('notification-inbox'), true);
    const missing = { code: 'missing_capability' };
    await assert.rejects(ctx.inbox.page(ws), missing);
    await assert.rejects(ctx.inbox.unread(ws), missing);
    await assert.rejects(ctx.inbox.markRead(ws, 'n'), missing);
    await assert.rejects(ctx.inbox.open(ws, 'n'), missing);
    assert.throws(() => ctx.inbox.watchUnread(ws, () => {}), missing);
    assert.equal(calls.length, 0);
  }
  const { ctx, ws, calls } = await collaboration(t, {
    manifest: { capabilities: read },
  });
  await assert.rejects(ctx.inbox.markRead(ws, 'n'), {
    code: 'missing_capability',
  });
  for (const options of [
    { limit: 51 },
    { limit: 0 },
    { limit: 1.5 },
    { after: 'test' },
    { after: { id: '..', createdAt: 42 } },
    { unreadOnly: 1 },
  ])
    await assert.rejects(ctx.inbox.page(ws, options), { code: 'invalid' });
  await assert.rejects(ctx.inbox.open(ws, '/path'), { code: 'invalid' });
  assert.throws(() => ctx.inbox.watchUnread(ws, null), { code: 'invalid' });
  await assert.rejects(ctx.inbox.unread(ws, { signal: AbortSignal.abort() }), {
    name: 'AbortError',
  });
  assert.deepEqual(calls, []);
});

test('inbox entries are detached, paged, in scope and limited to the approved fields', async t => {
  const { inbox, ws, item, calls, state, server } = await setup(t, [
    ...grants,
    'workspace.write',
  ]);
  const after = { createdAt: item.createdAt, id: 'n' };
  state.hasMore = true;
  const first = await inbox.page(ws, { limit: 1, unreadOnly: true });
  assert.deepEqual(first, { items: [item], nextAfter: after });
  assert.equal(calls.at(-1).input.unreadOnly, true);
  first.items[0].title = 'mutated';
  assert.equal(item.title, 'گفتگو');
  await assert.rejects(inbox.page(ws, { limit: 1, after }), {
    code: 'unavailable',
  });
  state.hasMore = false;
  state.items = [{ ...item, id: 'm' }];
  assert.deepEqual(await inbox.page(ws, { after }), { items: state.items });
  for (const items of [
    [{ ...item, privateEmail: 'hidden' }],
    [{ ...item, read: true }],
    [{ ...item, threadId: '' }],
    [{ ...item, docId: ws.id }],
    [item, item],
    [item, { ...item, id: 'o' }],
    [{ ...item, kind: 'invitation', inviteId: 'private' }],
  ]) {
    state.items = items;
    await assert.rejects(inbox.page(ws, { unreadOnly: true }), {
      code: 'unavailable',
    });
  }
  state.count = -1;
  await assert.rejects(inbox.unread(ws), { code: 'unavailable' });
  server.actor = 'changed';
  await assert.rejects(inbox.page(ws), { code: 'permission_denied' });
  await assert.rejects(inbox.unread(ws), { code: 'permission_denied' });
  await assert.rejects(inbox.markRead(ws, 'n'), { code: 'permission_denied' });
});

test('inbox opening waits for navigation and rechecks the exact note, thread and account without marking read', async t => {
  const { inbox, ws, item, calls, host, opened, doc, state } = await setup(t, [
    ...grants,
    'workspace.write',
  ]);
  const ready = Promise.withResolvers();
  host.binding.waitForNavigation = () => ready.promise;
  const pending = inbox.open(ws, item.id);
  await wait(0);
  assert.deepEqual(calls, []);
  ready.resolve();
  assert.deepEqual(await pending, {
    kind: 'comment',
    docId: doc,
    threadId: 'thread',
  });
  const { replyId, threadId, ...note } = item;
  state.item = { ...note, kind: 'mention', mode: 'page', blockId: 'block' };
  assert.deepEqual(await inbox.open(ws, item.id), { kind: 'note', docId: doc });
  assert.deepEqual(opened, [
    { id: doc, target: { commentId: threadId, mode: 'edgeless' } },
    { id: doc, target: { blockId: 'block', mode: 'page' } },
  ]);
  assert.equal(
    calls.some(c => c.name === 'inbox.mark-read'),
    false
  );
  state.item = { ...item, id: replyId };
  await assert.rejects(inbox.open(ws, 'n'), { code: 'unavailable' });
  state.item = { ...item, docId: 'unknown' };
  await assert.rejects(inbox.open(ws, 'n'), { code: 'not_found' });
  state.item = null;
  await assert.rejects(inbox.open(ws, 'n'), { code: 'not_found' });
  assert.equal(opened.length, 2);
  assert.deepEqual(await inbox.markRead(ws, 'n'), { changed: true });
  state.changed = false;
  assert.deepEqual(await inbox.markRead(ws, 'n'), { changed: false });
  state.changed = null;
  await assert.rejects(inbox.markRead(ws, 'n'), { code: 'not_found' });
});

test('live counts never forward global totals, suppress duplicates and share one query until the last listener stops', async t => {
  const { inbox, ws, state, topic, calls } = await setup(t, [
    ...grants,
    'workspace.write',
  ]);
  const a = [],
    b = [];
  const one = inbox.watchUnread(ws, s => a.push(s));
  const two = inbox.watchUnread(ws, s => b.push(s));
  await until(() => a.length && b.length);
  assert.deepEqual(a, [ready(1)]);
  assert.deepEqual(b, [ready(1)]);
  assert.equal(calls.length, 1);
  topic(event).next({ count: 54321, reason: 'created' });
  await until(() => calls.length >= 2);
  assert.deepEqual(a, [ready(1)]);
  one.dispose();
  state.count = 0;
  topic(access).next({ type: 'ready' });
  topic(event).next({ count: 999, reason: 'read' });
  await until(() => b.length === 2);
  assert.deepEqual(b, [ready(1), ready(0)]);
  assert.equal(a.length, 1);
  assert.equal(calls.length, 3);
  assert.equal(topic(event).observed, true);
  two.dispose();
  assert.equal(topic(event).observed, false);
  assert.equal(topic(access).observed, false);
});

test('stale unread responses are discarded and offline counts recover on reconnect', async t => {
  const { inbox, ws, topic, calls, server } = await setup(t, [
    ...grants,
    'workspace.write',
  ]);
  const pending = Promise.withResolvers();
  let answers = [pending.promise, new Error('offline'), 0];
  server.inbox = async (_, input, scope) => {
    const value = await answers.shift();
    if (value instanceof Error) throw value;
    return { ...scope, count: value };
  };
  const events = [];
  const sub = inbox.watchUnread(ws, value => events.push(value));
  await until(() => calls.length === 1);
  topic(access).next({ type: 'changed' });
  pending.resolve(99);
  await until(() => events.length > 0);
  assert.deepEqual(events, [{ status: 'offline' }]);
  topic(event).next({ type: 'ready' });
  await until(() => events.length === 2);
  assert.deepEqual(events.at(-1), ready(0));
  answers = [new Error('denied')];
  topic(access).next({});
  await until(() => events.length === 3);
  assert.deepEqual(events.at(-1), { status: 'permission_denied' });
  assert.equal(topic(event).observed, false);
  sub.dispose();
});

test('constant notifications in another workspace cannot starve this workspace count', async t => {
  const { inbox, ws, topic, calls, server } = await setup(t, [
    ...grants,
    'workspace.write',
  ]);
  const updates = [];
  const gate = Promise.withResolvers();
  let requests = 0;
  server.inbox = async (_, input, scope) => {
    const count = ++requests;
    if (count === 1) await gate.promise;
    return { ...scope, count };
  };
  const sub = inbox.watchUnread(ws, value => updates.push(value));
  await until(() => calls.length === 1);
  for (let i = 0; i < 100; i++) topic(event).next({ count: 1000 + i });
  gate.resolve();
  await until(() => updates.length >= 1);
  assert.deepEqual(updates, [ready(1)]);
  await until(() => updates.length >= 2);
  assert.deepEqual(updates, [ready(1), ready(2)]);
  assert.equal(calls.length, 2);
  sub.dispose();
});

test('revocation, account changes and disposal abort in-flight reads and close both notification listeners', async t => {
  for (const why of ['account', 'revoke', 'dispose']) {
    const { inbox, ws, topic, calls, server, host } = await setup(t, [
      ...grants,
      'workspace.write',
    ]);
    const events = [];
    const pending = Promise.withResolvers();
    server.before = () => pending.promise;
    const sub = inbox.watchUnread(ws, s => events.push(s));
    await until(() => calls.length === 1);
    if (why === 'account') {
      server.account$.next({ id: 'other' });
      server.account$.next({ id: 'alice' });
    }
    if (why === 'revoke')
      host.grants.set(host.entries.get(plugin), read, false);
    if (why === 'dispose') sub.dispose();
    assert.equal(calls[0].signal.aborted, true);
    assert.equal(topic(event).observed, false);
    assert.equal(topic(access).observed, false);
    pending.resolve();
    await wait(1);
    assert.deepEqual(events, []);
  }
});
