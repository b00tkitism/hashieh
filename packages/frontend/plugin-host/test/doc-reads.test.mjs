import assert from 'node:assert/strict';
import { test } from 'node:test';

import { openWorkspace } from './documents-fixture.mjs';
import { id as plugin } from './host-fixture.mjs';
import { Y } from './load-module.mjs';

const code = value => ({ code: value });
const paragraph = (text, extra) => [
  ['sys:flavour', 'affine:paragraph'],
  ['sys:children', new Y.Array()],
  ['prop:text', new Y.Text(text)],
  ...(extra ?? []),
];

/** What a server has of a note. */
function remoteNote(blocks = { line: paragraph('From afar') }) {
  const doc = new Y.Doc();
  for (const [key, fields] of Object.entries(blocks)) {
    doc.getMap('blocks').set(key, new Y.Map(fields));
  }
  return doc;
}

/** The note is in the list, but this device has nothing of its content. */
function list(app, id) {
  app.workspace.docCollection.meta.addDocMeta({
    id,
    title: 'Remote',
    tags: [],
    createDate: 1,
  });
}

const push = ({ engine }, docId, bin) =>
  engine.storage.pushDocUpdate({ docId, bin }, 'sync:server');

async function collect(results) {
  const all = {};
  for await (const { id, ...result } of results) {
    all[id] = result;
  }
  return all;
}

async function eventually(assertion) {
  for (let left = 100; ; left--) {
    try {
      return await assertion();
    } catch (error) {
      if (!left) {
        throw error;
      }
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  }
}

test('an opened note without its content is missing until that arrives', async t => {
  const app = await openWorkspace(t);
  const { ctx, ws, take } = app;
  list(app, 'remote');
  assert.equal(await ctx.docs.readBlocks(ws, 'remote'), undefined);
  const doc = await ctx.docs.get(ws, 'remote');
  assert.equal(doc.ready, false);
  assert.deepEqual(doc.blocks(), []);
  assert.equal(await ctx.docs.readBlocks(ws, 'remote'), undefined);
  assert.equal(await ctx.docs.readBlocks(ws, 'remote', ['line']), undefined);
  assert.deepEqual(await collect(ctx.docs.scan(ws)), {
    remote: { status: 'missing' },
  });
  assert.deepEqual(await ctx.docs.versions(ws), {});

  list(app, 'blank');
  await push(app, 'blank', Y.encodeStateAsUpdate(new Y.Doc()));
  assert.equal(await ctx.docs.readBlocks(ws, 'blank'), undefined);

  take();
  const waiting = ctx.docs.get(ws, 'remote', { requireContent: true });
  const seen = [];
  doc.onDidChange(() => seen.push(doc.ready));
  await push(app, 'remote', Y.encodeStateAsUpdate(remoteNote()));
  assert.equal((await waiting).block('line').text, 'From afar');
  assert.equal(doc.ready, true);
  assert.deepEqual(seen, [true]);
  const [event] = take();
  assert.deepEqual([event.docId, event.kind], ['remote', 'content']);
  assert.equal((await ctx.docs.readBlocks(ws, 'remote')).length, 1);
});

test('a note that arrived in part is not ready', async t => {
  const app = await openWorkspace(t);
  const { ctx, ws } = app;
  const source = remoteNote();
  const first = Y.encodeStateAsUpdate(source);
  const before = Y.encodeStateVector(source);
  source.getMap('blocks').get('line').get('prop:text').insert(0, 'All ');
  const second = Y.encodeStateAsUpdate(source, before);
  list(app, 'closed');
  await push(app, 'closed', second);
  assert.equal(await ctx.docs.readBlocks(ws, 'closed'), undefined);
  await push(app, 'closed', first);
  assert.equal((await ctx.docs.readBlocks(ws, 'closed')).length, 1);

  list(app, 'remote');
  const doc = await ctx.docs.get(ws, 'remote');
  await push(app, 'remote', second);
  await eventually(() =>
    assert.ok(
      app.workspace.docCollection.docs.get('remote').spaceDoc.store
        .pendingStructs
    )
  );
  assert.equal(doc.ready, false);
  assert.equal(await ctx.docs.readBlocks(ws, 'remote'), undefined);
  await push(app, 'remote', first);
  await eventually(() => assert.equal(doc.ready, true));
  const [line] = await ctx.docs.readBlocks(ws, 'remote');
  assert.equal(line.text, 'All From afar');
});

test('a note whose blocks are gone is empty, and not missing', async t => {
  const app = await openWorkspace(t);
  const { ctx, ws } = app;
  const source = remoteNote();
  source.getMap('blocks').delete('line');
  list(app, 'empty');
  await push(app, 'empty', Y.encodeStateAsUpdate(source));
  assert.deepEqual(await ctx.docs.readBlocks(ws, 'empty'), []);
  const doc = await ctx.docs.get(ws, 'empty', { requireContent: true });
  assert.equal(doc.ready, true);
  assert.deepEqual(await ctx.docs.readBlocks(ws, 'empty'), []);

  // Nothing can arrive for a new note, and nothing has to.
  const id = await ctx.docs.create(ws);
  assert.equal((await ctx.docs.get(ws, id)).ready, true);
});

test('waiting for content ends', async t => {
  const app = await openWorkspace(t);
  const { ctx, ws } = app;
  list(app, 'remote');
  await assert.rejects(
    ctx.docs.get(ws, 'remote', { requireContent: true }),
    code('not_downloaded')
  );
  const controller = new AbortController();
  const cancelled = ctx.docs.get(ws, 'remote', {
    requireContent: true,
    signal: controller.signal,
  });
  controller.abort();
  await assert.rejects(cancelled, { name: 'AbortError' });
});

test('records come with the blocks of closed, open and older notes', async t => {
  const app = await openWorkspace(t);
  const { ctx, ws, workspace } = app;
  const source = remoteNote({
    old: paragraph('One'),
    both: paragraph('Two'),
    none: paragraph('Three'),
  });
  const root = `ext:${plugin}`;
  // Older versions kept the records of all blocks in one root.
  source.getMap(root).set('old', new Y.Map([['due', 1]]));
  source.getMap(root).set(
    'both',
    new Y.Map([
      ['due', 1],
      ['deck', 'A'],
    ])
  );
  source.getMap(`${root}:both`).set('due', { day: 2 });
  source.getMap('ext:org.other:both').set('secret', true);
  list(app, 'cards');
  await push(app, 'cards', Y.encodeStateAsUpdate(source));

  const read = async () =>
    Object.fromEntries(
      (
        await ctx.docs.readBlocks(ws, 'cards', undefined, { records: true })
      ).map(({ id, records }) => [id, records])
    );
  const expected = {
    old: { due: 1 },
    both: { due: { day: 2 }, deck: 'A' },
    none: {},
  };
  assert.deepEqual(await read(), expected);
  const scanned = await collect(ctx.docs.scan(ws, { records: true }));
  assert.deepEqual(
    scanned.cards.blocks.map(({ records }) => records),
    Object.values(expected)
  );
  assert.equal(JSON.stringify(scanned).includes('secret'), false);
  assert.equal(workspace.docCollection.docs.get('cards').loaded, false);
  const [plain] = await ctx.docs.readBlocks(ws, 'cards');
  assert.equal('records' in plain, false);

  const doc = await ctx.docs.get(ws, 'cards');
  for (const [id, records] of Object.entries(expected)) {
    assert.deepEqual(doc.records(id).entries(), records);
  }
  assert.deepEqual(await read(), expected);
  doc.transact(() => doc.records('none').set('due', 3));
  assert.deepEqual((await read()).none, { due: 3 });
});

test('only the wanted kinds of blocks are read', async t => {
  const app = await openWorkspace(t);
  const { ctx, ws } = app;
  const id = await ctx.docs.create(ws, {
    blocks: [
      { flavour: 'affine:paragraph', text: 'One' },
      { flavour: 'affine:list', text: 'Two' },
    ],
  });
  const read = async flavours => {
    const { [id]: note } = await collect(ctx.docs.scan(ws, { flavours }));
    assert.equal(note.status, 'ready');
    return note.blocks.map(({ text }) => text);
  };
  assert.deepEqual(await read(['affine:list']), ['Two']);
  assert.deepEqual(await read(['affine:code']), []);
  assert.deepEqual(await read([]), []);
  await assert.rejects(
    ctx.docs.readBlocks(ws, id, undefined, { flavours: 'affine:list' }),
    code('invalid')
  );
  assert.throws(
    () => ctx.docs.scan(ws, { flavours: 'affine:list' }),
    code('invalid')
  );
});

test('a later start reads only the notes that changed', async t => {
  const first = await openWorkspace(t);
  const { ws } = first;
  const ids = [];
  for (const title of ['One', 'Two', 'Three']) {
    ids.push(await first.ctx.docs.create(ws, { title }));
  }
  list(first, 'remote');
  await first.engine.waitForUpdated();
  const index = Object.fromEntries(
    Object.entries(await collect(first.ctx.docs.scan(ws))).flatMap(
      ([id, { version }]) => (version ? [[id, version]] : [])
    )
  );
  assert.deepEqual(Object.keys(index).sort(), [...ids].sort());
  assert.deepEqual(await first.ctx.docs.versions(ws), index);

  const again = await openWorkspace(t, { name: ws.id });
  await again.ctx.properties.list(ws);
  assert.deepEqual(await again.ctx.docs.versions(ws), index);
  const { storage } = again.engine;
  const reads = [];
  const { getDoc } = storage;
  storage.getDoc = id => {
    reads.push(id);
    return getDoc.call(storage, id);
  };
  const since = { since: index };
  assert.deepEqual(await collect(again.ctx.docs.scan(ws, since)), {
    remote: { status: 'missing' },
  });
  // Another device changed one while this one was off.
  const change = remoteNote({ added: paragraph('New') });
  await push(again, ids[1], Y.encodeStateAsUpdate(change));
  reads.length = 0;
  const { remote, ...changed } = await collect(again.ctx.docs.scan(ws, since));
  assert.equal(remote.status, 'missing');
  assert.deepEqual(Object.keys(changed), [ids[1]]);
  assert.notEqual(changed[ids[1]].version, index[ids[1]]);
  assert.deepEqual(reads.sort(), [ids[1], 'remote'].sort());

  assert.equal(
    (await collect(again.ctx.docs.scan(ws, { since: {} })))[ids[0]].status,
    'ready'
  );
});

test('a note has no version while a change is not stored', async t => {
  const app = await openWorkspace(t);
  const { ctx, ws, engine } = app;
  const id = await ctx.docs.create(ws, { title: 'One' });
  const { [id]: version } = await ctx.docs.versions(ws);
  assert.ok(version);
  const doc = await ctx.docs.get(ws, id);
  const [{ id: page }] = doc.blocks();
  const { storage } = engine;
  const { pushDocUpdate } = storage;
  const saving = Promise.withResolvers();
  storage.pushDocUpdate = async (...args) => {
    await saving.promise;
    return pushDocUpdate.apply(storage, args);
  };
  doc.transact(() => doc.records(page).set('due', 1));
  // The storage still has the old one, which must not stand for this content.
  assert.deepEqual(await ctx.docs.versions(ws), {});
  const { [id]: early } = await collect(
    ctx.docs.scan(ws, { since: { [id]: version } })
  );
  assert.equal(early.status, 'ready');
  assert.equal(early.version, '');
  saving.resolve();
  await engine.waitForUpdated(id);
  const { [id]: later } = await ctx.docs.versions(ws);
  assert.ok(Number(later) > Number(version));
  const { [id]: saved } = await collect(ctx.docs.scan(ws));
  assert.equal(saved.version, later);
  assert.deepEqual(
    await collect(ctx.docs.scan(ws, { since: { [id]: later } })),
    {}
  );
});

test('renamed fields of own blocks are decoded in closed notes too', async t => {
  const flavour = `${plugin}:card`;
  const app = await openWorkspace(t, {
    // Nothing shows the block here, so its schema is not used.
    modules: {
      '@blocksuite/affine/store': {
        BlockSchema: { parse: schema => schema },
        BlockSchemaExtension: schema => ({ schema }),
        Text: Y.Text,
        internalPrimitives: { Text: value => new Y.Text(value) },
        defineBlockSchema: ({ flavour, props, metadata }) => ({
          model: { flavour, props },
          metadata,
        }),
      },
    },
    manifest: {
      capabilities: ['workspace.write'],
      contributes: { blockFlavours: [flavour] },
    },
    plugin: {
      configure(host) {
        host.registerBlock({
          flavour,
          version: 2,
          defaults: { amount: '0' },
          storage: {
            defaults: { count: 0 },
            decode: ({ count }) => ({ amount: String(count) }),
            encode: ({ amount }) => ({ count: Number(amount) }),
          },
          mount: () => ({ dispose() {} }),
        });
      },
      activate: ctx => ctx,
    },
  });
  const { ctx, ws } = app;
  const card = count => [
    ...paragraph('Card', [['prop:count', count]]),
    ['sys:flavour', flavour],
  ];
  list(app, 'cards');
  const source = remoteNote({
    good: card(7),
    broken: card('seven'),
    line: paragraph('Line'),
  });
  await push(app, 'cards', Y.encodeStateAsUpdate(source));
  const read = async () =>
    Object.fromEntries(
      (await ctx.docs.readBlocks(ws, 'cards')).map(block => [block.id, block])
    );
  const closed = await read();
  assert.deepEqual(closed.good.props, { count: 7, text: 'Card' });
  assert.deepEqual(closed.good.custom, {
    flavour,
    text: 'Card',
    props: { amount: '7' },
  });
  assert.equal('custom' in closed.broken, false);
  assert.equal(closed.broken.props.count, 'seven');
  assert.equal('custom' in closed.line, false);

  const doc = await ctx.docs.get(ws, 'cards');
  assert.deepEqual(doc.customBlock('good'), closed.good.custom);
  assert.deepEqual(doc.block('good'), closed.good);
  assert.deepEqual(await read(), closed);
});
