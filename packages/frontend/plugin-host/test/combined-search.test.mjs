import assert from 'node:assert/strict';
import { test } from 'node:test';

import { BehaviorSubject } from 'rxjs';

import { collaboration } from './collaboration-fixture.mjs';
import { app } from './documents-fixture.mjs';
import { id as plugin } from './host-fixture.mjs';

async function setup(t, cloud = true) {
  const calls = [];
  const allowed = new Set();
  const sources = { local: [], remote: [] };
  const hook = {};
  const raised = [];
  const state$ = new BehaviorSubject({
    completed: true,
    indexing: 0,
    total: 8,
  });
  const indexer = {
    docTitles$: new BehaviorSubject({}),
    addPriority: () => () => {},
    state$,
    async waitForDocCompletedWithPriority(id, priority, signal) {
      signal.throwIfAborted();
      assert(priority > 1);
      raised.push(id);
    },
  };
  const s = await collaboration(t, {
    personal: true,
    cloud,
    hostClass: app.Host,
    engine: { indexer },
    manifest: { capabilities: ['notes.read', 'workspace.write'] },
    hostOptions: {
      async search(ws, query, opts, signal, mode) {
        const { prefer, limit, cursor } = opts;
        calls.push({ ws, query, opts, signal, mode });
        if (hook.run) await hook.run(prefer, signal);
        const from = Number(cursor ?? 0);
        const all = sources[prefer] ?? [];
        const end = from + Math.min(limit, 3);
        return {
          items: all.slice(from, end).map((docId, i) => ({
            docId,
            title: 'Note ' + docId,
            blockContent: prefer === 'local' ? 'provider poem' : 'server text',
            score: i,
          })),
          ...(end < all.length ? { cursor: String(end) } : {}),
          indexing: false,
        };
      },
    },
  });
  const ids = [];
  for (let i = 0; i < 8; i++) {
    const id = await s.ctx.docs.create(s.ws, { title: 'Note ' + i });
    ids.push(id);
    allowed.add(id);
  }
  s.server.catalog = ({ only }, audience) => ({
    ...audience,
    ids: only.filter(id => allowed.has(id)).toSorted(),
    hasMore: false,
  });
  const read = (opts = {}, query = 'line') =>
    s.ctx.search.query(s.ws, query, { prefer: 'combined', ...opts });
  return { ...s, calls, allowed, sources, ids, read, hook, state$, raised };
}
test('battery saver prioritizes only authorized recent saves in scope once per search', async t => {
  const { read, sources, ids, allowed, state$, raised } = await setup(t);
  state$.next({
    batterySaveMode: true,
    completed: false,
    indexing: 2,
    total: 8,
  });
  allowed.delete(ids[1]);
  sources.local = [ids[0], ids[2]];
  const options = { limit: 1, docIds: ids.slice(0, 3) };
  const { cursor } = await read(options);
  assert(cursor);
  assert.deepEqual(raised.toSorted(), [ids[0], ids[2]].toSorted());
  await read({ ...options, cursor });
  assert.equal(raised.length, 2);
});
test('a stalled server does not discard local matches. The worker request is cancelled', async t => {
  const { read, sources, ids, hook } = await setup(t);
  sources.local = [ids[0]];
  let waiting;
  hook.run = async (prefer, signal) => {
    if (prefer === 'remote') {
      waiting = signal;
      await new Promise(() => {});
    }
  };
  const answer = await read();
  assert.equal(answer.unavailable, 'remote');
  assert.equal(waiting.aborted, true);
  assert.deepEqual(
    answer.items.map(x => x.docId),
    [ids[0]]
  );
});
test('combined search includes local provider text alongside remote notes, deduplicates and never forwards device content', async t => {
  const s = await setup(t);
  const { ids, sources, read, allowed, calls } = s;
  assert(s.ctx.env.supports('combined-search'));
  sources.local = [ids[1], ids[2], ids[3], ids[5], ids[0]];
  sources.remote = [ids[0], ids[2], ids[3], ids[4], ids[6]];
  allowed.delete(ids[3]);
  for (const limit of [1, 2, 3, 7, 100]) {
    const seen = new Set();
    let cursor;
    do {
      const page = await read({ limit, cursor });
      assert(page.items.length > 0 && page.items.length <= limit);
      for (const item of page.items) {
        assert(!seen.has(item.docId));
        seen.add(item.docId);
        if (item.docId === ids[1])
          assert.equal(item.blockContent, 'provider poem');
      }
      cursor = page.cursor;
    } while (cursor);
    assert.deepEqual(
      seen,
      new Set([ids[0], ids[1], ids[2], ids[4], ids[5], ids[6]])
    );
  }
  for (const { mode, query, opts } of calls) {
    assert.equal(mode, 'direct');
    assert.equal(query, 'line');
    assert(['local', 'remote'].includes(opts.prefer));
    assert(!JSON.stringify(opts).includes('provider poem'));
  }
});
test('combined results do not reveal hidden notes or whether there is another page of hidden matches', async t => {
  const { read, sources, allowed, ids } = await setup(t);
  sources.local = ids;
  sources.remote = ids.slice(0, 4);
  allowed.clear();
  const none = await read({ limit: 2 });
  assert.deepEqual(none.items, []);
  assert.equal(none.cursor, undefined);
  allowed.add(ids[2]);
  const one = await read({ limit: 1 });
  assert.deepEqual(
    one.items.map(x => x.docId),
    [ids[2]]
  );
  assert.equal(one.cursor, undefined);
});
test('a continuation belongs to one query, workspace and read grant. A cancelled call can be retried', async t => {
  const { read, host, ids, sources, hook, server } = await setup(t);
  sources.local = ids;
  const { cursor } = await read({ limit: 2 });
  assert(cursor);
  await assert.rejects(read({ cursor }, 'other'), { code: 'stale' });
  await assert.rejects(read({ cursor, flavours: ['affine:paragraph'] }), {
    code: 'stale',
  });
  const started = Promise.withResolvers();
  const cancel = new AbortController();
  hook.run = async (_prefer, signal) => {
    started.resolve(signal);
    await new Promise(() => {});
  };
  const aborted = assert.rejects(read({ cursor, signal: cancel.signal }), {
    name: 'AbortError',
  });
  const pending = await started.promise;
  cancel.abort();
  await aborted;
  assert(pending.aborted);
  hook.run = undefined;
  const next = await read({ cursor, limit: 2 });
  assert(next.cursor);
  const entry = host.entries.get(plugin);
  host.grants.set(entry, ['notes.read'], false);
  await assert.rejects(read(), { code: 'permission_denied' });
  host.grants.set(entry, ['notes.read'], true);
  await assert.rejects(read({ cursor: next.cursor }), { code: 'stale' });
  server.access.permissions.Workspace_Sync = false;
  await assert.rejects(read(), { code: 'permission_denied' });
});
test('a local workspace never submits an enhanced search to the network. Missing remote index is explicit', async t => {
  const local = await setup(t, false);
  local.sources.local = local.ids;
  assert.equal((await local.read({ limit: 8 })).items.length, 8);
  assert(local.calls.every(c => c.opts.prefer === 'local'));
  const cloud = await setup(t);
  cloud.sources.local = cloud.ids;
  cloud.hook.run = p => {
    if (p === 'remote') throw new Error('restricted name');
  };
  const page = await cloud.read({ limit: 4 });
  assert.equal(page.items.length, 4);
  assert.equal(page.unavailable, 'remote');
  cloud.hook.run = () => {
    throw new Error('restricted name');
  };
  await assert.rejects(cloud.read(), { code: 'unavailable' });
});
