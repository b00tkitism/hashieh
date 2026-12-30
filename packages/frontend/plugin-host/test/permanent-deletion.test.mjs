import assert from 'node:assert/strict';
import { test } from 'node:test';

import { collaboration } from './collaboration-fixture.mjs';
import { id as plugin } from './host-fixture.mjs';
import { Y } from './load-module.mjs';

async function setup(t, review, options = {}) {
  const space = await collaboration(t, { cloud: false, review, ...options });
  const { ctx, ws } = space;
  const id = await ctx.docs.create(ws, { title: 'برنامه Weekend' });
  await ctx.docs.trash(ws, id);
  space.take();
  const ask = opts => ctx.docs.requestPermanentDeletion(ws, id, opts);
  return { ...space, id, ask };
}

test('destructive change requires its own permission, write access and a trashed note', async t => {
  const questions = [];
  const review = async change => {
    questions.push(change);
    return true;
  };
  for (const capabilities of [['workspace.write'], ['docs.delete']]) {
    const { ctx, ws } = await collaboration(t, {
      cloud: false,
      manifest: { capabilities },
      review,
    });
    await assert.rejects(ctx.docs.requestPermanentDeletion(ws, 'missing'), {
      code: 'missing_capability',
    });
  }
  const { ctx, ws, ask, id, host } = await setup(t, review);
  assert.equal(ctx.env.supports('permanent-deletion'), true);
  for (const key of ['', null, ws.id, 42]) {
    await assert.rejects(ctx.docs.requestPermanentDeletion(ws, key), {
      code: 'invalid',
    });
  }
  await assert.rejects(ctx.docs.requestPermanentDeletion(ws, 'missing'), {
    code: 'not_found',
  });
  host.binding.canWriteWorkspace = false;
  await assert.rejects(ask(), { code: 'read_only' });
  host.binding.canWriteWorkspace = true;
  await ctx.docs.restore(ws, id);
  await assert.rejects(ask(), { code: 'stale' });
  assert.deepEqual(ctx.docs.list(ws), [id]);
  assert.deepEqual(questions, []);
});

test('host receives the exact request each time, refusal leaves Trash intact and success survives reopen', async t => {
  const questions = [];
  const { ctx, ws, ask, id, take } = await setup(t, async change => {
    questions.push(change);
    return questions.length === 2;
  });
  const unrelated = await ctx.docs.create(ws, { title: 'Untouched' });
  take();
  assert.equal(await ask(), 'cancelled');
  assert.deepEqual(ctx.docs.list(ws, { trashed: true }), [id]);
  assert.deepEqual(take(), []);
  const [first] = questions;
  assert.equal(first.kind, 'permanent-deletion');
  assert.equal(first.plugin.id, plugin);
  assert.equal(first.workspace.id, ws.id);
  assert.equal(first.doc.id, id);
  assert.equal(first.doc.title, 'برنامه Weekend');
  assert.equal(first.doc.trashedAt, ctx.docs.meta(ws, [id])[0].trashedAt);
  assert.equal(first.account, undefined);
  assert.equal(await ask(), 'deleted');
  assert.equal(questions.length, 2);
  assert.notEqual(questions[0], questions[1]);
  assert.deepEqual(
    take().map(({ docId, kind, source }) => [docId, kind, source]),
    [[id, 'deleted', 'plugin']]
  );
  assert.deepEqual(ctx.docs.list(ws, { trashed: true }), []);
  await assert.rejects(ask(), { code: 'not_found' });
  assert.equal(questions.length, 2);
  const reopened = await collaboration(t, { cloud: false, name: ws.id });
  assert.deepEqual(reopened.ctx.docs.list(ws), [unrelated]);
  assert.deepEqual(reopened.ctx.docs.list(ws, { trashed: true }), []);
  assert.equal(reopened.workspace.docCollection.docs.has(id), false);
});

test('the account must still have access at the moment of deletion', async t => {
  for (const decision of [false, undefined]) {
    let calls = 0;
    const { ctx, ws, host, ask, id } = await setup(t, async () => true);
    host.binding.permission = async (_, action, doc) => {
      assert.equal(action, 'Doc_Delete');
      assert.equal(doc, id);
      return ++calls === 1 ? true : decision;
    };
    await assert.rejects(ask(), {
      code: decision === false ? 'permission_denied' : 'unavailable',
    });
    assert.equal(calls, 2);
    assert.deepEqual(ctx.docs.list(ws, { trashed: true }), [id]);
  }
});

test('an approval cannot follow a restore, retrash, rename or replacement', async t => {
  for (const action of ['restore', 'retrash', 'rename', 'replacement']) {
    const { ctx, ws, workspace, id, ask } = await setup(t, async () => {
      if (action === 'restore' || action === 'retrash')
        await ctx.docs.restore(ws, id);
      if (action === 'retrash') await ctx.docs.trash(ws, id);
      if (action === 'rename')
        workspace.docCollection.meta.setDocMeta(id, { title: 'new' });
      if (action === 'replacement') {
        const original = workspace.docCollection.docs.get(id);
        workspace.docCollection.docs.set(id, Object.create(original));
      }
      return true;
    });
    await assert.rejects(ask(), { code: 'stale' });
    assert.equal(workspace.docCollection.docs.has(id), true);
  }
});

test('only one decision can be pending and late answers cannot delete after cancellation', async t => {
  for (const action of ['abort', 'revoke', 'switch', 'stop', 'reinstall']) {
    const answer = Promise.withResolvers(),
      opened = Promise.withResolvers();
    const { host, ask, workspace, id } = await setup(t, change => {
      opened.resolve(change);
      return answer.promise;
    });
    const external = new AbortController();
    const result = ask({ signal: external.signal });
    const change = await opened.promise;
    await assert.rejects(ask(), { code: 'busy' });
    if (action === 'abort') external.abort();
    if (action === 'revoke')
      host.grants.set(host.entries.get(plugin), ['docs.delete'], false);
    if (action === 'switch') host.binding.set();
    if (action === 'stop') host.entries.get(plugin).lifetime.dispose();
    if (action === 'reinstall')
      host.storage.setItem('installation:' + plugin, 'next-installation');
    if (action === 'reinstall') answer.resolve(true);
    await assert.rejects(
      result,
      action === 'abort'
        ? { name: 'AbortError' }
        : {
            code:
              action === 'revoke'
                ? 'permission_denied'
                : action === 'switch'
                  ? 'closed'
                  : 'disposed',
          }
    );
    assert.equal(change.signal.aborted, true);
    answer.resolve(true);
    await new Promise(setImmediate);
    assert.equal(workspace.docCollection.meta.getDocMeta(id)?.trash, true);
  }
});

test('a change to the body while in Trash invalidates a local review, even from another tab', async t => {
  for (const source of ['doc', 'storage']) {
    const { workspace, engine, id, ask } = await setup(t, async () => {
      if (source === 'doc') {
        workspace.docCollection.docs
          .get(id)
          .spaceDoc.getMap('body')
          .set('edited', true);
      } else {
        const tab = new Y.Doc();
        tab.getMap('body').set('edited', true);
        await engine.storage.pushDocUpdate({
          docId: id,
          bin: Y.encodeStateAsUpdate(tab),
        });
        tab.destroy();
      }
      return true;
    });
    await assert.rejects(ask(), { code: 'stale' }, source);
    assert.equal(workspace.docCollection.meta.getDocMeta(id)?.trash, true);
    assert(await engine.storage.getDocTimestamp(id));
  }
});

test('abort after dispatch stops the caller, but the native save still finishes and releases the hold', async t => {
  const started = Promise.withResolvers(),
    complete = Promise.withResolvers(),
    released = Promise.withResolvers();
  const { host, ask, workspace, id } = await setup(t, async () => true);
  const documents = host.binding.documents(workspace);
  host.binding.documents = () => ({
    ...documents,
    hold() {
      const done = documents.hold();
      return () => {
        done();
        released.resolve();
      };
    },
    async deleteLocalTrash(...args) {
      started.resolve();
      await complete.promise;
      return documents.deleteLocalTrash(...args);
    },
  });
  const external = new AbortController();
  const pending = ask({ signal: external.signal });
  await started.promise;
  external.abort();
  const observed = Promise.race([
    pending,
    new Promise(resolve => setImmediate(() => resolve('late'))),
  ]);
  try {
    await assert.rejects(observed, { name: 'AbortError' });
  } finally {
    complete.resolve();
    await released.promise;
  }
  assert.equal(workspace.docCollection.docs.has(id), false);
});

test('an unanswered approval expires and a late answer cannot be reused', async t => {
  const opened = Promise.withResolvers(),
    answer = Promise.withResolvers();
  const { workspace, id, ask } = await setup(t, change => {
    opened.resolve(change);
    return answer.promise;
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const result = ask();
  const change = await opened.promise;
  t.mock.timers.tick(120001);
  await assert.rejects(result, { code: 'stale' });
  assert(change.signal.aborted);
  answer.resolve(true);
  await new Promise(setImmediate);
  assert.equal(workspace.docCollection.meta.getDocMeta(id)?.trash, true);
});

async function cloudTrash(t, review, inventory = false) {
  const space = await setup(t, review, { cloud: true });
  const { workspace, engine, ctx, ws, id, server } = space;
  const barriers = [];
  const commits = [];
  workspace.engine.usesWorkspaceState = inventory;
  engine.waitForSynced = async (doc, signal, options) => {
    barriers.push(doc);
    signal.throwIfAborted();
    assert.equal(options.delivered, true);
  };
  engine.applyDocLifecycle = async (doc, change) => {
    commits.push([doc, change]);
    if (server.commit) return server.commit();
    workspace.docCollection.removeDoc(doc);
    return { timestamp: new Date(), deletedDocIds: [doc] };
  };
  server.sharedTitle = inventory ? null : 'برنامه Weekend';
  server.review = {
    kind: 'delete_trashed',
    docId: id,
    workspaceId: ws.id,
    accountId: 'alice',
    trashedAt: ctx.docs.meta(ws, [id])[0].trashedAt,
    updatedAt: 123,
    reviewedAt: 100,
    rootUpdatedAt: inventory ? null : 123,
  };
  return { ...space, barriers, commits };
}

test('cloud proposals wait for delivery, recheck both sync modes and bind the first review to one actor', async t => {
  for (const inventory of [false, true]) {
    const { ws, id, server, calls, barriers, commits, ask } = await cloudTrash(
      t,
      async change => {
        assert.equal(change.account.id, 'alice');
        server.review.reviewedAt++;
        return true;
      },
      inventory
    );
    assert.equal(await ask(), 'deleted');
    assert.deepEqual(barriers, inventory ? [id, id] : [id, ws.id, id, ws.id]);
    assert.deepEqual(
      calls.map(c => c.name),
      ['doc.trash.review', 'doc.trash.review']
    );
    assert.deepEqual(commits, [[id, { ...server.review, reviewedAt: 100 }]]);
  }
});

test('cloud deletion refuses a missing or stale review, offline sync, and authority changes', async t => {
  for (const [action, code] of [
    ['account', 'closed'],
    ['wrong-actor', 'permission_denied'],
    ['doc', 'stale'],
    ['workspace', 'stale'],
    ['restored', 'stale'],
    ['missing', 'unavailable'],
    ['unsupported', 'unavailable'],
    ['changed-mode', 'stale'],
    ['offline', 'offline'],
    ['denied', 'permission_denied'],
  ]) {
    const { ask, server, commits, engine, workspace, id } = await cloudTrash(
      t,
      async () => {
        switch (action) {
          case 'account':
            server.account$.next({ id: 'bob', label: 'Bob' });
            break;
          case 'wrong-actor':
            server.review.accountId = 'bob';
            break;
          case 'doc':
            server.review.updatedAt++;
            break;
          case 'workspace':
            server.review.rootUpdatedAt++;
            break;
          case 'restored':
            server.review = null;
            break;
          case 'missing':
            server.review = undefined;
            break;
          case 'unsupported':
            server.review.kind = 'delete';
            break;
          case 'changed-mode':
            return assert.fail('an incompatible review reached the user');
          case 'offline':
            engine.waitForSynced = async () => {
              throw new Error('offline');
            };
            break;
          case 'denied':
            server.before = () => {
              throw Object.assign(new Error('unknown'), { status: 403 });
            };
            break;
        }
        return true;
      }
    );
    if (action === 'changed-mode') server.review.rootUpdatedAt = null;
    await assert.rejects(ask(), { code }, action);
    assert.deepEqual(commits, [], action);
    assert.equal(workspace.docCollection.meta.getDocMeta(id)?.trash, true);
  }
});

test('a different server title for a shared list blocks the prompt and a late rename blocks deletion', async t => {
  for (const atStart of [true, false]) {
    let count = 0;
    const { ask, server, commits } = await cloudTrash(t, async () => {
      ++count;
      server.sharedTitle = 'Renamed on another device';
      return true;
    });
    if (atStart) server.sharedTitle = 'An earlier unsynced rename';
    await assert.rejects(ask(), { code: 'stale' });
    assert.equal(count, atStart ? 0 : 1);
    assert.deepEqual(commits, []);
  }
});

test('server conflicts and incomplete acknowledgements never become successful deletions or retries', async t => {
  for (const [reply, code] of [
    [{ stale: true }, 'stale'],
    [{}, 'unavailable'],
    [{ deletedDocIds: ['another'] }, 'unavailable'],
  ]) {
    const { ask, server, commits } = await cloudTrash(t, async () => true);
    server.commit = () => reply;
    await assert.rejects(ask(), { code });
    assert.equal(commits.length, 1);
  }
});

test('a late save by another worker cannot recreate a deleted body, even after reopening', async t => {
  const { ws, ask, id } = await setup(t, async () => true);
  const tab = await collaboration(t, { cloud: false, name: ws.id });
  const body = new Y.Doc();
  body.getText('text').insert(0, 'edit already in flight');
  const late = { docId: id, bin: Y.encodeStateAsUpdate(body) };
  body.destroy();
  assert(await tab.engine.storage.getDoc(id));
  assert.equal(await ask(), 'deleted');
  const reopened = await collaboration(t, { cloud: false, name: ws.id });
  for (const client of [tab, reopened]) {
    await assert.rejects(client.engine.storage.pushDocUpdate(late), {
      name: 'DOC_DELETED',
    });
    assert.equal(await client.engine.storage.getDoc(id), null);
    assert.equal(await client.engine.storage.getDocTimestamp(id), null);
  }
  // The fake worker intentionally has no BroadcastChannel. Even the tab
  // with an old list could not write, and a fresh list omits the note.
  assert(!reopened.workspace.docCollection.docs.has(id));
});
