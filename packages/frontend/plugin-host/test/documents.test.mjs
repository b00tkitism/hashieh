import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createHost, dependencyId, fixture, id } from './host-fixture.mjs';
import { loadModule, Y } from './load-module.mjs';

test('the first remote metadata update is observable and survives delete and undo', () => {
  const { binding } = createHost();
  const doc = new Y.Doc();
  const remote = new Y.Doc();
  const blocks = doc.getMap('blocks');
  blocks.set('b', new Y.Map());
  binding.set({
    id: 'notes',
    rootYDoc: new Y.Doc(),
    docCollection: {
      docs: new Map([['d', { spaceDoc: doc, loaded: true }]]),
      slots: { docListUpdated: { subscribe: () => ({ unsubscribe() {} }) } },
    },
  });
  const history = new Y.UndoManager(blocks);
  const detach = binding.attach(doc, history);
  const events = [];
  binding.changes.subscribe(event => events.push(event));
  const key = 'ext:' + id;
  const data = new Y.Map([['answer', 42]]);
  remote.getMap(key).set('b', data);
  Y.applyUpdate(doc, Y.encodeStateAsUpdate(remote));
  assert.deepEqual(
    events.map(event => event.changed),
    [['b']]
  );
  data.set('answer', 43);
  Y.applyUpdate(doc, Y.encodeStateAsUpdate(remote));
  assert.equal(events.length, 2);
  assert.deepEqual(events.at(-1).changed, ['b']);
  blocks.delete('b');
  assert.equal(doc.getMap(key).has('b'), false);
  history.undo();
  assert.equal(blocks.has('b'), true);
  assert.equal(doc.getMap(key).get('b').get('answer'), 43);
  history.redo();
  assert.equal(doc.getMap(key).has('b'), false);
  detach();
  history.destroy();
  binding.set();
  doc.destroy();
  remote.destroy();
});

test('ordinary snapshots need no recovery note or extra IDs', async () => {
  const { archiveNotice } = await loadModule('../src/archive-notice.ts');
  const page = { blocks: { children: [{ children: [] }] } };
  assert.equal(archiveNotice([page], assert.fail), undefined);
});

test('snapshot reads never open closed notes, invalidate on sync and reject stale results', async () => {
  const runtime = createHost();
  const y = new Y.Doc();
  const block = new Y.Map();
  y.getMap('blocks').set('b', block);
  block.set('sys:flavour', 'affine:paragraph');
  block.set('prop:text', new Y.Text('saved'));
  const bin = Y.encodeStateAsUpdate(y);
  const d = { loaded: false, spaceDoc: y, load: () => assert.fail('opened') };
  let update;
  let removed;
  let reads = 0;
  const storage = {
    async getDoc() {
      reads++;
      return { bin };
    },
    subscribeDocUpdate(cb) {
      assert.equal(update, undefined);
      update = cb;
      return () => {
        update = undefined;
      };
    },
    subscribeDocDelete(cb) {
      removed = cb;
      return () => {
        removed = undefined;
      };
    },
  };
  const ws = {
    id: 'w',
    rootYDoc: new Y.Doc(),
    docCollection: {
      docs: new Map([['d', d]]),
      slots: { docListUpdated: { subscribe: () => ({ unsubscribe() {} }) } },
    },
    engine: { doc: { storage, waitForDocLoaded: async () => {} } },
  };
  runtime.binding.set(ws);
  await runtime.load([fixture(id, {}, { activate: ctx => ctx })]);
  await runtime.start();
  const { docs } = await runtime.activate(id);
  const changes = [];
  docs.onDidChange(ws, e => changes.push(e));
  assert.equal(await docs.readBlocks(ws, 'unknown'), undefined);
  assert.equal(reads, 0);
  const [snapshot] = await docs.readBlocks(ws, 'd');
  assert.equal(snapshot.text, 'saved');
  assert.equal('textRuns' in snapshot, false);
  snapshot.props.text = 'detached';
  assert.deepEqual(await docs.readBlocks(ws, 'd', ['missing']), []);
  update({ docId: 'other' });
  update({ docId: 'd' });
  removed('d');
  assert.deepEqual(
    changes.map(c => c.docId),
    ['d', 'd']
  );
  const racing = docs.readBlocks(ws, 'd', ['b', 'b']);
  d.loaded = true;
  block.set('prop:text', new Y.Text('live'));
  assert.deepEqual(
    (await racing).map(b => b.text),
    ['live']
  );
  assert.equal((await docs.readBlocks(ws, 'd'))[0].props.text, 'live');
  assert.equal(reads, 3);
  d.loaded = false;
  const stale = docs.readBlocks(ws, 'd');
  runtime.binding.set();
  await assert.rejects(stale, /Closed document/);
  assert.equal(update, undefined);
  assert.equal(removed, undefined);
  y.destroy();
  ws.rootYDoc.destroy();
});

test('optional snapshot runs preserve detached marks in closed and live notes', async () => {
  const runtime = createHost();
  const y = new Y.Doc();
  const blocks = y.getMap('blocks');
  const text = new Y.Text();
  blocks.set('rich', new Y.Map([['prop:text', text]]));
  blocks.set('plain', new Y.Map([['prop:text', 'custom']]));
  const mark = { reference: { pageId: 'target' } };
  text.insert(0, ' ', mark);
  const bin = Y.encodeStateAsUpdate(y);
  text.insert(1, ' more', {});
  const doc = { loaded: false, spaceDoc: y, load: () => assert.fail('opened') };
  const ws = {
    id: 'notes',
    rootYDoc: new Y.Doc(),
    docCollection: {
      docs: new Map([['d', doc]]),
      slots: { docListUpdated: { subscribe: () => ({ unsubscribe() {} }) } },
    },
    engine: {
      doc: {
        storage: {
          getDoc: async () => ({ bin }),
          subscribeDocUpdate: () => () => {},
          subscribeDocDelete: () => () => {},
        },
        waitForDocLoaded: async () => {},
      },
    },
  };
  runtime.binding.set(ws);
  await runtime.load([fixture(id, {}, { activate: ctx => ctx })]);
  await runtime.start();
  const { docs } = await runtime.activate(id);
  const options = { textRuns: true };
  const closed = docs.readBlocks(ws, 'd', ['rich', 'plain'], options);
  options.textRuns = false;
  const [rich, plain] = await closed;
  assert.deepEqual(rich.textRuns, [{ insert: ' ', attributes: mark }]);
  assert.deepEqual(plain.textRuns, []);
  assert.equal(doc.loaded, false);
  doc.loaded = true;
  const [live] = await docs.readBlocks(ws, 'd', ['rich'], { textRuns: true });
  assert.deepEqual(live.textRuns, [...rich.textRuns, { insert: ' more' }]);
  live.textRuns[0].attributes.reference.pageId = 'changed';
  const handle = await docs.get(ws, 'd');
  assert.equal(
    handle.textRuns('rich')[0].attributes.reference.pageId,
    'target'
  );
  assert.equal('textRuns' in handle.block('rich'), false);
  assert.equal(
    'textRuns' in (await docs.readBlocks(ws, 'd', ['rich'], options))[0],
    false
  );
  runtime.binding.set();
  y.destroy();
  ws.rootYDoc.destroy();
});

test('document and workspace permissions change without replacing a handle', async () => {
  const runtime = createHost();
  let editable = false;
  const ws = {
    id: 'w',
    rootYDoc: new Y.Doc(),
    docCollection: {
      docs: new Map([['d', { spaceDoc: new Y.Doc(), loaded: true }]]),
      slots: { docListUpdated: { subscribe: () => ({ unsubscribe() {} }) } },
    },
    engine: { doc: { waitForDocLoaded: async () => {} } },
  };
  runtime.binding.set(ws, 'd');
  runtime.binding.docPermission = async () => () => editable;
  await runtime.load([
    fixture(
      id,
      { capabilities: ['storage', 'workspace.write'] },
      { activate: ctx => ctx }
    ),
  ]);
  await runtime.start();
  const ctx = await runtime.activate(id);
  const doc = await ctx.docs.get(ws, 'd');
  assert.throws(() => doc.transact(() => {}), /Read-only/);
  editable = true;
  doc.transact(() => {});
  runtime.binding.set(ws);
  let permissionAtSelection;
  runtime.binding.selected.subscribe(() => {
    permissionAtSelection = runtime.binding.readOnly;
  });
  runtime.binding.set(ws, 'd', true);
  assert.equal(permissionAtSelection, true);
  assert.throws(() => doc.transact(() => {}), /Read-only/);
  runtime.binding.canWriteWorkspace = false;
  assert.throws(() => ctx.storage.workspace.set('key', 1), /Read-only/);
  assert.throws(() => runtime.save(id, { key: 1 }, true), /Read-only/);
  const count = ctx.subscriptions.length;
  doc.onDidChange(() => {});
  assert.equal(ctx.subscriptions.length, count + 1);
  runtime.binding.set();
  assert.equal(ctx.subscriptions.length, count);
  await runtime.enable(id, false);
  assert.throws(() => ctx.settings.get('x'), /disposed/);
  assert.throws(() => ctx.docs.list(ws), /disposed/);
});

async function openDocument(waitForDocLoaded = async () => {}, options = {}) {
  const runtime = createHost(options);
  const original = { spaceDoc: new Y.Doc(), loaded: true };
  const docs = new Map([['d', original]]);
  let refresh;
  const ws = {
    id: 'notes',
    rootYDoc: new Y.Doc(),
    docCollection: {
      docs,
      slots: {
        docListUpdated: {
          subscribe(callback) {
            refresh = callback;
            return { unsubscribe() {} };
          },
        },
      },
    },
    engine: { doc: { waitForDocLoaded } },
  };
  await runtime.load([fixture(id, {}, { activate: ctx => ctx })]);
  await runtime.start();
  const ctx = await runtime.activate(id);
  runtime.binding.set(ws, 'd');
  return { runtime, ctx, ws, original, docs, refresh };
}

test('trash hides retained notes from plugin lists, reads, search and navigation until restored', async () => {
  const pending = Promise.withResolvers();
  const { runtime, ctx, ws, docs, original, refresh } = await openDocument(
    undefined,
    { search: () => pending.promise }
  );
  const meta = { title: 'Moon archive', trash: false };
  ws.docCollection.meta = {
    getDocMeta: key => (key === 'd' ? meta : undefined),
  };
  docs.set('live', { loaded: true, spaceDoc: new Y.Doc() });
  refresh();
  const changes = [];
  ctx.docs.onDidChange(ws, event => changes.push(event.docId));
  const old = await ctx.docs.get(ws, 'd');
  const search = ctx.search.query(ws, 'Moon');
  const opened = [];
  runtime.binding.openDoc = key => opened.push(key);
  meta.trash = true;
  refresh();
  refresh();
  pending.resolve({ items: [{ docId: 'live' }, { docId: 'd' }] });
  assert.deepEqual(ctx.docs.list(ws), ['live']);
  assert.equal(ctx.docs.title(ws, 'd'), undefined);
  assert.equal(await ctx.docs.current(), undefined);
  assert.deepEqual((await search).items, [{ docId: 'live' }]);
  assert.throws(() => ctx.docs.open(ws, 'd'), /no longer available/);
  assert.deepEqual(opened, []);
  await assert.rejects(ctx.docs.get(ws, 'd'), /Unknown document/);
  assert.equal(await ctx.docs.readBlocks(ws, 'd'), undefined);
  assert.throws(() => old.blocks(), /Closed document/);
  original.spaceDoc.getMap('blocks').set('retained', new Y.Map());
  assert.deepEqual(changes, ['d']);
  meta.trash = false;
  refresh();
  assert.deepEqual(changes, ['d', 'd']);
  assert.deepEqual(ctx.docs.list(ws).sort(), ['d', 'live']);
  assert.equal(ctx.docs.title(ws, 'd'), meta.title);
  assert.throws(() => old.blocks(), /Closed document/);
  assert.equal((await ctx.docs.current()).block('retained').id, 'retained');
  ctx.docs.open(ws, 'd');
  assert.deepEqual(opened, ['d']);
  runtime.binding.set();
});

test('trash on initial bind suppresses storage reads and invalidates a snapshot even across immediate restore', async () => {
  const { runtime, ctx, ws, original } = await openDocument();
  runtime.binding.set();
  let trash = true;
  let update;
  let refresh;
  let reads = 0;
  original.loaded = false;
  ws.docCollection.meta = { getDocMeta: () => ({ trash }) };
  ws.docCollection.slots.docListUpdated.subscribe = fn => {
    refresh = fn;
    return { unsubscribe() {} };
  };
  ws.engine.doc.storage = {
    async getDoc() {
      reads++;
      return null;
    },
    subscribeDocUpdate(fn) {
      update = fn;
      return () => {};
    },
  };
  runtime.binding.set(ws);
  assert.deepEqual(ctx.docs.list(ws), []);
  assert.equal(await ctx.docs.readBlocks(ws, 'd'), undefined);
  assert.equal(reads, 0);
  const changes = [];
  ctx.docs.onDidChange(ws, event => changes.push(event.docId));
  trash = false;
  refresh();
  const snapshot = ctx.docs.readBlocks(ws, 'd');
  trash = true;
  refresh();
  update({ docId: 'd' });
  trash = false;
  refresh();
  await assert.rejects(snapshot, /Closed document/);
  assert.equal(reads, 1);
  assert.deepEqual(changes, ['d', 'd', 'd']);
  runtime.binding.set();
});

test('document handles and listeners stay bound to the original document', async () => {
  const { runtime, ctx, ws, original, docs, refresh } = await openDocument();
  const replacement = { spaceDoc: new Y.Doc(), loaded: true };
  const handle = await ctx.docs.current();
  const events = [];
  const count = ctx.subscriptions.length;
  handle.onDidChange(event => events.push(event));
  original.spaceDoc.getMap('blocks').set('first', new Y.Map());
  docs.set('d', replacement);
  refresh();
  replacement.spaceDoc.getMap('blocks').set('second', new Y.Map());
  assert.deepEqual(
    events.map(event => event.added),
    [['first']]
  );
  assert.equal(ctx.subscriptions.length, count);
  assert.throws(() => handle.onDidChange(assert.fail), /Closed document/);
  assert.throws(() => handle.blocks(), /Closed document/);
  runtime.binding.set();
  original.spaceDoc.destroy();
  replacement.spaceDoc.destroy();
  ws.rootYDoc.destroy();
});

test('a pending current document lookup cannot return a previous selection', async () => {
  const loaded = Promise.withResolvers();
  const { runtime, ctx, ws } = await openDocument(() => loaded.promise);
  const current = ctx.docs.current();
  runtime.binding.set(ws);
  loaded.resolve();
  assert.equal(await current, undefined);
  assert.equal((await ctx.docs.get(ws, 'd')).id, 'd');
});

test('closing a document, workspace or plugin cancels pending engine reads', async () => {
  for (const reason of ['document', 'trash', 'workspace', 'plugin']) {
    const signals = [];
    const { runtime, ctx, ws, docs, refresh } = await openDocument(
      (_, signal) => {
        signals.push(signal);
        return new Promise((_, reject) => {
          signal?.addEventListener('abort', () => reject(signal.reason), {
            once: true,
          });
        });
      }
    );
    const reads = [ctx.docs.current(), ctx.docs.readBlocks(ws, 'd')];
    const results = Promise.allSettled(reads);
    if (reason === 'document') {
      docs.delete('d');
      refresh();
    } else if (reason === 'trash') {
      ws.docCollection.meta = { getDocMeta: () => ({ trash: true }) };
      refresh();
    } else if (reason === 'workspace') {
      runtime.binding.set();
    } else {
      await runtime.enable(id, false);
    }
    assert.deepEqual(
      signals.map(signal => signal?.aborted),
      [true, true]
    );
    for (const result of await results) {
      assert.equal(result.status, 'rejected');
    }
  }
});

test('cloud workspace stays read-only during open until the permission check completes', async () => {
  const runtime = createHost();
  await runtime.load([
    fixture(
      id,
      { capabilities: ['storage', 'workspace.write'] },
      { activate: c => c }
    ),
  ]);
  await runtime.start();
  const ctx = await runtime.activate(id);
  const ws = {
    id: 'remote',
    flavour: 'cloud',
    rootYDoc: new Y.Doc(),
    docCollection: {
      docs: new Map(),
      slots: { docListUpdated: { subscribe: () => ({ unsubscribe() {} }) } },
    },
  };
  let blocked = false;
  ctx.workspaces.onDidOpen(() => {
    assert.throws(() => ctx.storage.workspace.set('key', 1), /Read-only/);
    blocked = true;
  });
  runtime.binding.set(ws);
  assert.equal(blocked, true);
  runtime.binding.canWriteWorkspace = true;
  ctx.storage.workspace.set('key', 2);
  assert.equal(ctx.storage.workspace.get('key'), 2);
});

test('active doc, partial rich text, live permissions and workspace storage subscriptions', async () => {
  const runtime = createHost();
  const doc = new Y.Doc();
  const ws = {
    id: 'w',
    rootYDoc: new Y.Doc(),
    docCollection: {
      meta: { getDocMeta: () => ({ title: 'Field notes' }) },
      docs: new Map([['d', { spaceDoc: doc, loaded: true }]]),
      slots: { docListUpdated: { subscribe: () => ({ unsubscribe() {} }) } },
    },
    engine: { doc: { waitForDocLoaded: async () => {} } },
  };
  await runtime.load([
    fixture(
      id,
      { capabilities: ['storage', 'workspace.write'] },
      { activate: c => c }
    ),
  ]);
  await runtime.start();
  const a = await runtime.activate(id);
  const changes = [];
  const active = [];
  a.docs.onDidChangeActive(ws => active.push(ws?.activeDocId));
  a.storage.workspace.onDidChange(keys => changes.push(keys));
  runtime.binding.set(ws, 'd');
  const blocks = doc.getMap('blocks');
  const note = new Y.Map();
  const block = new Y.Map();
  note.set('sys:children', Y.Array.from(['b']));
  block.set('prop:text', new Y.Text('A😀C'));
  blocks.set('n', note);
  blocks.set('b', block);
  const d = await a.docs.current();
  assert.equal(a.docs.title(ws, 'd'), 'Field notes');
  assert.equal(a.docs.title(ws, 'missing'), undefined);
  const second = await a.docs.get(ws, 'd');
  assert.throws(() => d.transact(() => second.transact(() => {})), /Nested/);
  assert.equal(d.canWrite, true);
  assert.equal(d.parent('b'), 'n');
  assert.throws(() => d.replaceText('b', 0, 1, 'X'), /transact/);
  assert.throws(
    () => d.transact(() => d.replaceText('b', 2, 1, 'X')),
    /Unicode/
  );
  assert.throws(() => d.transact(() => d.formatText('b', 0, 20, {})), /range/);
  assert.throws(() =>
    d.transact(() => d.formatText('b', 0, 1, { link: 'javascript:alert(1)' }))
  );
  assert.throws(
    () => d.transact(() => d.insertBlock('n', { flavour: 'affine:list' })),
    /editable/
  );
  d.transact(() => {
    d.replaceText('b', 1, 2, 'B');
    d.formatText('b', 1, 1, { bold: true });
  });
  assert.equal(d.block('b').text, 'ABC');
  const runs = d.textRuns('b');
  assert.deepEqual(runs[1], { insert: 'B', attributes: { bold: true } });
  runs[1].attributes.bold = false;
  assert.equal(d.textRuns('b')[1].attributes.bold, true);
  assert.deepEqual(block.get('prop:text').toDelta()[1], {
    insert: 'B',
    attributes: { bold: true },
  });
  d.transact(() => d.formatText('b', 1, 1, { bold: false }));
  assert.deepEqual(block.get('prop:text').toDelta(), [{ insert: 'ABC' }]);
  runtime.binding.set(ws, 'd', true);
  assert.equal(d.canWrite, false);
  assert.throws(() => d.transact(() => {}), /Read-only/);
  a.storage.workspace.set('key', { k: 2 });
  const snapshot = a.storage.workspace.entries();
  snapshot.key.k = 0;
  assert.equal(a.storage.workspace.get('key').k, 2);
  runtime.binding.set();
  assert.equal(await a.docs.current(), undefined);
  ws.rootYDoc.getMap('plugin:' + id).delete('key');
  assert.deepEqual(changes, [['key']]);
  assert.deepEqual(active, ['d', undefined]);
});

test('real Y.Doc tracks transaction origin, immutable reads, ext cleanup, workspace close', async () => {
  const runtime = createHost();
  const doc = new Y.Doc();
  const rootYDoc = new Y.Doc();
  const ws = {
    id: 'w',
    rootYDoc,
    docCollection: {
      docs: new Map([['d', { spaceDoc: doc, loaded: true }]]),
      slots: { docListUpdated: { subscribe: () => ({ unsubscribe() {} }) } },
    },
    engine: { doc: { waitForDocLoaded: async () => {} } },
  };
  runtime.binding.set(ws, 'd');
  const blocks = doc.getMap('blocks');
  const block = new Y.Map();
  block.set('prop:text', new Y.Text('abc'));
  blocks.set('b', block);
  await runtime.load([
    fixture(
      id,
      { capabilities: ['workspace.write', 'storage'] },
      { activate: c => c }
    ),
    fixture(dependencyId, {}, { activate: c => c }),
  ]);
  await runtime.start();
  const a = await runtime.activate(id);
  const b = await runtime.activate(dependencyId);
  const write = await a.docs.get(ws, 'd');
  const read = await b.docs.get(ws, 'd');
  assert.throws(() => read.transact(() => {}), /capability/);
  assert.throws(() => write.records('b').set('x', 1), /transact/);
  const events = [];
  const history = new Y.UndoManager(blocks, { trackedOrigins: new Set() });
  const detach = runtime.binding.attach(doc, history);
  write.onDidChange(e => events.push(e));
  write.transact(() => {
    write.setText('b', 'new');
    write.records('b').set('x', { y: 5 });
  });
  assert.equal(events.length, 1);
  assert.deepEqual(events[0].changed, ['b']);
  assert.equal(events[0].origin, id);
  assert.equal(read.block('b').text, 'new');
  assert.equal(read.records('b').get('x'), undefined);
  block.get('prop:text').insert(3, '!');
  assert.deepEqual(events.at(-1).changed, ['b']);
  assert.equal(events.length, 2);
  write.transact(() => write.records('b').set('next', true));
  assert.deepEqual(events.at(-1).changed, ['b']);
  assert.equal(events.length, 3);
  history.undo();
  assert.equal(write.records('b').get('next'), undefined);
  history.undo();
  // The untracked edit by another origin survives the plugin's undo.
  assert.equal(write.block('b').text, 'abc!');
  assert.equal(write.records('b').get('x'), undefined);
  history.redo();
  history.redo();
  detach();
  history.destroy();
  const val = write.records('b').get('x');
  val.y = 6;
  assert.equal(write.records('b').get('x').y, 5);
  const records = write.records('b');
  assert.throws(() => records.set('a', 1), /transact/);
  assert.throws(() => read.records('b').set('a', 1), /capability/);
  const remote = new Y.Doc();
  Y.applyUpdate(remote, Y.encodeStateAsUpdate(doc));
  remote.getMap(`ext:${id}:b`).set('remote', { text: 'peer' });
  write.transact(() => records.set('local', 2));
  const count = events.length;
  Y.applyUpdate(doc, Y.encodeStateAsUpdate(remote));
  assert.equal(events.length, count + 1);
  assert.deepEqual(events.at(-1).changed, ['b']);
  assert.deepEqual(records.entries(), {
    x: { y: 5 },
    next: true,
    remote: { text: 'peer' },
    local: 2,
  });
  assert.deepEqual(read.records('b').keys(), []);
  records.get('remote').text = 'mutated';
  assert.equal(records.get('remote').text, 'peer');
  blocks.delete('b');
  assert.deepEqual(records.keys(), []);
  assert.equal(doc.getMap('ext:' + id).has('b'), false);
  assert.deepEqual(events.at(-1).removed, ['b']);
  runtime.binding.set();
  assert.throws(() => records.keys(), /Closed/);
  assert.throws(() => write.blocks(), /Closed/);
});
