import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';

import * as Y from 'yjs';

import { collaboration } from './collaboration-fixture.mjs';
import { app } from './documents-fixture.mjs';
import { id as plugin } from './host-fixture.mjs';

const capabilities = [
  'members.read',
  'history.read',
  'history.restore',
  'workspace.write',
];
const title = 'نسخهٔ امروز';
const older = 'عنوان قبلی';
const now = Date.now();
const time = now - 30000;
const author = { id: 'bob', name: 'علی' };
const encoded = doc =>
  Buffer.from(Y.encodeStateAsUpdate(doc)).toString('base64');

function content() {
  const doc = new Y.Doc();
  const blocks = doc.getMap('blocks');
  function add(id, flavour, text) {
    const block = new Y.Map();
    blocks.set(id, block);
    block.set('sys:id', id);
    block.set('sys:flavour', flavour);
    block.set('prop:other', { hidden: 'private-field' });
    const line = new Y.Text(text);
    block.set(flavour === 'affine:page' ? 'prop:title' : 'prop:text', line);
    return line;
  }
  const header = add('r', 'affine:page', older);
  const items = new Y.Array();
  blocks.get('r').set('sys:children', items);
  items.push(['fmt', 'moved', 'removed', 'fixed']);
  const fmt = add('fmt', 'affine:paragraph', 'Same words');
  for (const id of ['moved', 'fixed', 'removed'])
    add(id, 'affine:paragraph', id);
  doc.getMap('ext:somebody').set('key', 'private-value');
  const snapshot = encoded(doc);
  fmt.format(0, 4, { bold: true });
  header.delete(0, header.length);
  header.insert(0, title);
  items.delete(1, 2);
  items.insert(1, ['added', 'moved']);
  blocks.delete('removed');
  add('added', 'affine:paragraph', 'x'.repeat(4095) + '💡end');
  doc.getMap('ext:somebody').set('key', 'other-private-value');
  const current = encoded(doc);
  doc.destroy();
  return { snapshot, current };
}
async function setup(t, answer = () => true, inventory = false) {
  const commits = [],
    prompts = [],
    sync = [];
  const space = await collaboration(t, {
    manifest: { capabilities },
    review: async change => {
      prompts.push(change);
      return answer(change);
    },
  });
  const { ctx, ws, engine, workspace, server, scope } = space;
  const id = await ctx.docs.create(ws, { title });
  space.take();
  workspace.engine.usesWorkspaceState = inventory;
  engine.waitForSynced = async (target, signal, options) => {
    sync.push(target);
    signal.throwIfAborted();
    assert.equal(options.delivered, true);
  };
  const entry = {
    timestamp: time,
    expiresAt: now + 86400000,
    author,
    version: '101',
  };
  const state = {
    entry: structuredClone(entry),
    ...content(),
    sharedTitle: inventory ? null : title,
    reviewedAt: now,
    generation: '7',
    title: older,
    published: true,
    connectionId: 'test',
    revision: {
      updatedAt: now - 50,
      rootUpdatedAt: inventory ? null : now - 100,
      lifecycleUpdatedAt: null,
      trashedAt: null,
    },
  };
  server.realtime.status = async () => ({ connected: !state.offline });
  server.history = (name, { docId, mode, review, before, limit }, audience) => {
    const common = { docId, ...audience };
    const selected = structuredClone(state.entry);
    if (state.failure) return { error: state.failure };
    switch (name) {
      case 'doc.history.list': {
        const items = [
          selected,
          { ...entry, timestamp: time - 2, author: null },
        ].filter(item => !before || item.timestamp < before);
        return {
          ...common,
          items: items.slice(0, limit),
          more: items.length > limit,
          ...state.list,
        };
      }
      case 'doc.history.inspect':
        return {
          ...common,
          selected,
          updatedAt: state.revision.updatedAt,
          permissionGeneration: state.generation,
          title: mode === 'check' ? null : state.title,
          snapshot: mode === 'check' ? null : state.snapshot,
          current: mode === 'compare' ? state.current : null,
          ...state.inspect,
        };
      case 'doc.history.review':
        return {
          sharedTitle: state.sharedTitle,
          review: {
            ...common,
            selected,
            connectionId: state.connectionId,
            permissionGeneration: state.generation,
            title: state.title,
            reviewedAt: state.reviewedAt++,
            published: state.published,
            revision: state.revision,
            ...state.overrides,
          },
        };
      case 'doc.history.apply':
        commits.push(review);
        return state.conflict
          ? { error: 'stale' }
          : {
              accountId: 'alice',
              workspaceId: ws.id,
              docId: id,
              timestamp: time,
              updatedAt: now + 100,
              archivedAt: now - 50,
              ...state.receipt,
            };
      default:
        throw new Error('Unexpected request');
    }
  };
  const api = ctx.history;
  return {
    ...space,
    api,
    id,
    state,
    commits,
    prompts,
    sync,
    dialogs: scope.get(app.WorkspaceDialogService),
    restore: options => api.requestRestore(ws, id, time, options),
    open: options => api.open(ws, id, time, options),
    compare: options => api.compare(ws, id, time, options),
  };
}

test('history checks independent data, people and write grants before any request', async t => {
  for (const absent of capabilities) {
    const { ctx, ws, calls } = await collaboration(t, {
      manifest: { capabilities: capabilities.filter(name => name !== absent) },
    });
    assert.equal(ctx.env.supports('page-history'), true);
    if (absent.endsWith('.read')) {
      for (const call of [
        () => ctx.history.list(ws, 'id'),
        () => ctx.history.open(ws, 'id', time),
        () => ctx.history.compare(ws, 'id', time),
      ])
        await assert.rejects(call(), { code: 'missing_capability' });
    }
    await assert.rejects(ctx.history.requestRestore(ws, 'id', time), {
      code: 'missing_capability',
    });
    assert.equal(calls.length, 0);
  }
  const { ctx, ws } = await collaboration(t, {
    cloud: false,
    manifest: { capabilities },
  });
  for (const call of [
    () => ctx.history.list(ws, 'id'),
    () => ctx.history.open(ws, 'id', time),
    () => ctx.history.compare(ws, 'id', time),
    () => ctx.history.requestRestore(ws, 'id', time),
  ])
    await assert.rejects(call(), { code: 'unavailable' });
});

test('history list validates pages and identities without returning database or profile fields', async t => {
  const { state, ws, api, id, calls, server } = await setup(t);
  for (const options of [
    { before: 0 },
    { limit: 51 },
    { limit: 1.5 },
    { limit: null },
    { before: '12' },
  ]) {
    await assert.rejects(api.list(ws, id, options), { code: 'invalid' });
  }
  await assert.rejects(api.open(ws, id, Infinity), { code: 'invalid' });
  await assert.rejects(api.compare(ws, id, time, { after: 'raw' }), {
    code: 'invalid',
  });
  await assert.rejects(api.requestRestore(ws, ws.id, time), {
    code: 'invalid',
  });
  assert.equal(calls.length, 0);
  state.entry.author.email = 'secret';
  const page = await api.list(ws, id, { limit: 1 });
  assert.deepEqual(page, {
    items: [{ timestamp: time, expiresAt: now + 86400000, author }],
    nextBefore: time,
  });
  assert.deepEqual(await api.list(ws, id, { before: page.nextBefore }), {
    items: [{ timestamp: time - 2, expiresAt: now + 86400000, author: null }],
  });
  state.entry.author.name = 'Edited by Alex@example.invalid';
  assert.equal((await api.list(ws, id)).items[0].author.name, 'Edited by Alex');
  state.list = { items: [state.entry, state.entry] };
  await assert.rejects(api.list(ws, id), { code: 'unavailable' });
  state.list = { items: [], more: true };
  await assert.rejects(api.list(ws, id), { code: 'unavailable' });
  server.actor = 'other';
  await assert.rejects(api.list(ws, id), { code: 'permission_denied' });
});

test('compares formatting, movement, removals and title with only bounded excerpts', async t => {
  const { compare, state } = await setup(t);
  const first = await compare({ limit: 2 });
  const second = await compare({ after: first.nextAfter });
  assert.equal(first.total, 5);
  assert.equal(second.nextAfter, undefined);
  const items = [...first.items, ...second.items];
  assert.deepEqual(
    items.map(item => [item.blockId, item.kind]),
    [
      ['added', 'added'],
      ['fmt', 'changed'],
      ['moved', 'moved'],
      ['r', 'changed'],
      ['removed', 'removed'],
    ]
  );
  assert.equal(items[0].previous, null);
  assert.equal(items[0].current.truncated, true);
  assert.equal(items[0].current.text, 'x'.repeat(4095));
  assert.deepEqual(items[1].previous, items[1].current);
  assert.equal(items[2].previous.index, 1);
  assert.equal(items[2].current.index, 2);
  assert.equal(items[3].previous.text, older);
  assert.equal(items[3].current.text, title);
  assert.equal(items[4].current, null);
  assert.doesNotMatch(JSON.stringify(items), /private|ext:|prop:|sys:/);
  state.revision.updatedAt++;
  await assert.rejects(compare({ after: first.nextAfter }), { code: 'stale' });
  state.current = state.snapshot;
  assert.equal((await compare()).total, 0);
  state.current = 'bad';
  await assert.rejects(compare(), { code: 'unavailable' });
  state.current = 'x'.repeat(12 * 1024 * 1024);
  await assert.rejects(compare(), { code: 'limit' });
});

test('compare rechecks access and the exact versions after reading the two snapshots', async t => {
  const { compare, server, state } = await setup(t);
  for (const [cause, code] of [
    ['doc', 'unavailable'],
    ['scope', 'permission_denied'],
    ['note', 'stale'],
    ['entry', 'stale'],
    ['access', 'stale'],
  ]) {
    server.actor = undefined;
    state.inspect = undefined;
    server.before = async (_, input) => {
      if (input.mode !== 'check') return;
      if (cause === 'scope') server.actor = 'different';
      if (cause === 'doc') state.inspect = { docId: 'different' };
      if (cause === 'note') state.revision.updatedAt++;
      if (cause === 'access') state.generation += '1';
      if (cause === 'entry') state.entry.version += '1';
    };
    await assert.rejects(compare(), { code });
  }
});

test('a delayed check cannot keep the preview open past expiry', async t => {
  const { open, dialogs, state, server } = await setup(t);
  const blocked = Promise.withResolvers();
  let checks = 0;
  server.before = async (_, input) => {
    if (input.mode === 'check' && ++checks > 1) await blocked.promise;
  };
  state.entry.expiresAt = Date.now() + 200;
  const pending = open();
  const outcome = pending.catch(e => e.code);
  for (let i = 0; i < 100 && !dialogs.dialogs$.value.length; i++)
    await setImmediate();
  assert.equal(dialogs.dialogs$.value.length, 1);
  try {
    assert.equal(
      await Promise.race([
        outcome,
        new Promise(resolve => setTimeout(() => resolve('late'), 650)),
      ]),
      'stale'
    );
    assert.equal(dialogs.dialogs$.value.length, 0);
  } finally {
    blocked.resolve();
  }
});

test('preview is temporary and closes on dismissal, loss of access, disconnect, cancel and stop', async t => {
  for (const [cause, code] of [
    ['dismiss'],
    ['cancel'],
    ['account', 'closed'],
    ['access', 'permission_denied'],
    ['lost', 'permission_denied'],
    ['disconnect', 'offline'],
    ['changed', 'stale'],
    ['stop', 'disposed'],
  ]) {
    const { open, dialogs, id, topic, state, host, server } = await setup(t);
    const stop = new AbortController();
    const pending = open({ signal: stop.signal });
    const asserted = code
      ? assert.rejects(pending, { code })
      : cause === 'cancel'
        ? assert.rejects(pending, { name: 'AbortError' })
        : pending;
    for (let i = 0; i < 100 && !dialogs.dialogs$.value.length; i++)
      await setImmediate();
    const dialog = dialogs.dialogs$.value[0];
    assert.equal(dialog?.type, 'page-revision');
    assert.equal(dialog.props.docId, id);
    assert.equal(dialog.props.author, author.name);
    assert.equal(
      Buffer.from(dialog.props.snapshot).toString('base64'),
      state.snapshot
    );
    await assert.rejects(open(), { code: 'busy' });
    switch (cause) {
      case 'dismiss':
        dialogs.close(dialog.id, 'closed');
        break;
      case 'cancel':
        stop.abort();
        break;
      case 'account':
        server.account$.next({ id: 'another' });
        break;
      case 'access':
        host.grants.set(host.entries.get(plugin), ['history.read'], false);
        break;
      case 'lost':
        topic('doc.grants.changed').error(new Error('access lost'));
        break;
      case 'disconnect':
        state.offline = true;
        topic('doc.grants.changed').next({});
        break;
      case 'changed':
        state.entry.version = '654';
        topic('workspace.access.changed').next({});
        break;
      case 'stop':
        host.entries.get(plugin).lifetime.dispose();
        break;
    }
    if (cause === 'dismiss') assert.equal(await asserted, 'closed');
    else await asserted;
    assert.equal(dialogs.dialogs$.value.length, 0);
    for (const name of [
      'doc.grants.changed',
      'doc.share-state.changed',
      'workspace.access.changed',
      'workspace.members.changed',
      'workspace.config.changed',
    ])
      assert.equal(topic(name).observed, false, name);
  }
});

test('restoring always prompts with the real author and public visibility, resyncs and uses the original version once', async t => {
  for (const inventory of [false, true]) {
    let accepted = false;
    const { restore, sync, prompts, commits, id, ws, state } = await setup(
      t,
      () => accepted,
      inventory
    );
    assert.equal(await restore(), 'cancelled');
    assert.equal(commits.length, 0);
    const review = prompts[0];
    assert.equal(review.kind, 'restore-history');
    assert.deepEqual(review.author, author);
    assert.deepEqual(review.doc, { id, title });
    assert.equal(review.timestamp, time);
    assert.equal(review.published, true);
    assert.equal(review.title, older);
    accepted = true;
    assert.deepEqual(await restore(), {
      status: 'restored',
      archivedAt: now - 50,
      updatedAt: now + 100,
    });
    assert.equal(commits.length, 1);
    assert.equal(commits[0].reviewedAt, now + 1);
    assert.deepEqual(
      sync,
      Array.from({ length: 3 }, () => (inventory ? [id] : [id, ws.id])).flat()
    );
    state.entry.author = null;
    state.published = false;
    state.conflict = true;
    await assert.rejects(restore(), { code: 'stale' });
    assert.equal(prompts[2].author, null);
    assert.equal(prompts[2].published, false);
    assert.equal(commits.length, 2);
  }
});

test('no prior approval survives changes to the note, target, account, permission or sync connection', async t => {
  for (const [cause, code] of [
    ['author', 'stale'],
    ['publish', 'stale'],
    ['account', 'closed'],
    ['permission', 'permission_denied'],
    ['current', 'stale'],
    ['title', 'stale'],
    ['source', 'stale'],
    ['connection', 'stale'],
    ['local', 'stale'],
    ['mode', 'stale'],
    ['sync', 'offline'],
    ['cancel', 'cancel'],
  ]) {
    const abort = new AbortController();
    const { restore, commits, state, server, host, engine, id, workspace } =
      await setup(t, () => {
        switch (cause) {
          case 'author':
            state.entry.author.name = 'someone else';
            break;
          case 'publish':
            state.published = false;
            break;
          case 'account':
            server.account$.next({ id: 'other' });
            break;
          case 'permission':
            host.grants.set(
              host.entries.get(plugin),
              ['history.restore'],
              false
            );
            break;
          case 'current':
            state.revision.updatedAt++;
            break;
          case 'title':
            state.title = 'Changed';
            break;
          case 'source':
            state.entry.version = '102';
            break;
          case 'connection':
            state.connectionId = 'other';
            break;
          case 'local':
            workspace.docCollection.docs
              .get(id)
              .spaceDoc.getText('test')
              .insert(0, 'edit');
            break;
          case 'mode':
            workspace.engine.usesWorkspaceState = true;
            break;
          case 'sync':
            engine.waitForSynced = async () => {
              throw new Error('offline');
            };
            break;
          case 'cancel':
            abort.abort();
            break;
        }
        return true;
      });
    await assert.rejects(
      restore({ signal: abort.signal }),
      code === 'cancel' ? { name: 'AbortError' } : { code }
    );
    assert.equal(commits.length, 0, cause);
  }
});

test('explicit server failures, malformed responses and unknown outcomes never cause a retry', async t => {
  const { state, restore, compare, open, prompts, commits } = await setup(t);
  for (const code of [
    'limit',
    'unavailable',
    'not_found',
    'stale',
    'unknown',
  ]) {
    state.failure = code;
    for (const call of [restore, compare, open])
      await assert.rejects(call(), {
        code: code === 'unknown' ? 'unavailable' : code,
      });
  }
  delete state.failure;
  state.overrides = { published: undefined };
  await assert.rejects(restore(), { code: 'unavailable' });
  assert.equal(prompts.length, 0);
  state.overrides = {};
  state.receipt = { archivedAt: -1 };
  await assert.rejects(restore(), { code: 'unavailable' });
  assert.equal(commits.length, 1);
});
