import assert from 'node:assert/strict';
import { test } from 'node:test';

import { collaboration } from './collaboration-fixture.mjs';
import { app } from './documents-fixture.mjs';
import { id as plugin } from './host-fixture.mjs';

const read = 'notes.read',
  write = 'workspace.write',
  external = 'embeds.external';
const permissions = [read, write, external, 'storage'];
const invalid = { code: 'invalid' },
  stale = { code: 'stale' },
  denied = { code: 'permission_denied' };
const bounds = [120, 130, 320, 180];
const linked = pageId => ({
  flavour: 'affine:embed-linked-doc',
  props: { pageId, caption: 'کارت' },
});
const bookmark = url => ({
  flavour: 'affine:bookmark',
  props: { url, style: 'horizontal' },
});
const html = {
  flavour: 'affine:embed-html',
  props: { html: '<strong>برگه</strong>' },
};
const ref = ({ blockId, version }) => ({ blockId, version });
async function setup(t, cloud = false, capabilities = permissions) {
  const approval = { review: () => true };
  const calls = [],
    files = new Map();
  const space = await collaboration(t, {
    hostClass: app.Host,
    cloud,
    personal: true,
    manifest: { capabilities },
    review: async change => {
      calls.push(change);
      return approval.review(change);
    },
    engine: {
      blob: {
        registerSource: async () => {},
        unregisterSource: async () => {},
        get: async id => files.get(id),
        set: async file => {
          files.set(file.key, file);
        },
      },
    },
  });
  const { ctx, ws, host, server } = space;
  host.binding.canvasTools = app.canvasTools;
  const id = await ctx.docs.create(ws, { title: 'Whiteboard' });
  const target = await ctx.docs.create(ws, { title: 'Visible note' });
  const other = await ctx.docs.create(ws, { title: 'Other note' });
  const visible = new Set([id, target, other]);
  server.catalog = ({ only }, audience) => ({
    ...audience,
    ids: only.filter(id => visible.has(id)).toSorted(),
    hasMore: false,
  });
  const doc = await ctx.docs.get(ws, id);
  t.after(() => doc.dispose());
  const api = ctx.nativeEmbeds;
  return {
    ...space,
    approval,
    calls,
    doc,
    id,
    canvas: doc.canvas,
    target,
    other,
    visible,
    place: (block, box = bounds, opts) =>
      api.requestCanvasInsert(ws, id, { bounds: box, block }, opts),
    update: (state, block, opts) =>
      api.requestCanvasUpdate(ws, id, { ...ref(state), block }, opts),
    get: key => api.getCanvas(ws, id, key),
    set: (name, yes) => host.grants.set(host.entries.get(plugin), [name], yes),
  };
}

test('canvas embeds use explicit host review, keep native placement and refuse synchronous sources', async t => {
  const {
    ctx,
    ws,
    id,
    calls,
    approval,
    doc,
    canvas,
    target,
    other,
    place,
    get,
    update,
  } = await setup(t);
  assert(ctx.env.supports('native-canvas-elements'));
  approval.review = () => false;
  assert.deepEqual(await place(linked(target)), { status: 'cancelled' });
  assert.deepEqual(canvas.elements('embed'), []);
  assert.equal(calls[0].kind, 'native-embed');
  assert.equal(calls[0].after.target.name, 'Visible note');
  assert(calls[0].location.includes(JSON.stringify(bounds)));
  approval.review = () => true;
  const { blockId } = await place(linked(target));
  const card = canvas.element(blockId);
  assert.equal(card.kind, 'embed');
  assert.equal(card.flavour, 'affine:embed-linked-doc');
  assert.deepEqual(card.bounds, bounds);
  assert(!('props' in card) && !('pageId' in card));
  assert.deepEqual(canvas.elements('embed'), [blockId]);
  assert.deepEqual(
    canvas.query({ kinds: ['embed'] }).map(v => v.id),
    [blockId]
  );
  assert.equal(doc.block(blockId).props.pageId, target);
  await assert.rejects(ctx.nativeEmbeds.get(ws, id, blockId), invalid);
  const state = await get(blockId);
  assert.equal(state.block.props.pageId, target);
  assert.equal(state.block.props.caption, 'کارت');
  doc.transact(() => {
    assert.throws(() => canvas.insertElement(doc, card), invalid);
    assert.throws(
      () =>
        canvas.updateElement(doc, blockId, { kind: 'embed', pageId: other }),
      invalid
    );
    assert.throws(
      () =>
        canvas.updateElement(doc, blockId, {
          kind: 'embed',
          flavour: html.flavour,
        }),
      invalid
    );
    assert.throws(
      () => canvas.updateElement(doc, blockId, { kind: 'unsupported', bounds }),
      stale
    );
  });
  const result = await update(state, linked(other));
  assert.deepEqual(result, { status: 'updated', blockId });
  assert.equal((await get(blockId)).block.props.pageId, other);
  assert.deepEqual(canvas.element(blockId), card);
  assert.equal(calls.at(-1).before.target.name, 'Visible note');
  assert.equal(calls.at(-1).after.target.name, 'Other note');
  await assert.rejects(update(state, linked(target)), stale);
  doc.transact(() => canvas.removeElement(doc, blockId));
  assert.equal(canvas.element(blockId), undefined);
});

test('native cards preserve access boundaries and support every safe canvas provider', async t => {
  const s = await setup(t);
  const { place, get, target, doc, canvas } = s;
  const web = (kind, url) => ({
    flavour: 'affine:embed-' + kind,
    props: { url },
  });
  const sources = [
    html,
    linked(target),
    { flavour: 'affine:embed-synced-doc', props: { pageId: target } },
    web('github', 'https://github.com/example/cards/issues/42'),
    web('loom', 'https://www.loom.com/share/' + 'a'.repeat(32)),
    web('youtube', 'https://www.youtube.com/watch?v=abcDef_45-y'),
    web(
      'figma',
      'https://www.figma.com/design/abcdefghijklmnopqrstuv/Document'
    ),
    web('iframe', 'https://docs.google.com/document/d/Board/edit?usp=sharing'),
    bookmark('https://example.test/guide'),
  ];
  for (const [i, block] of sources.entries()) {
    const { blockId } = await place(block, [i * 500, 100, 320, 180]);
    const state = await get(blockId);
    assert.equal(state.block.flavour, block.flavour);
    for (const [key, value] of Object.entries(block.props))
      assert.deepEqual(state.block.props[key], value);
    assert.equal(doc.block(blockId).flavour, block.flavour);
    const card = canvas.element(blockId);
    assert.equal(card.flavour, block.flavour);
    assert.equal(card.kind, 'embed');
    assert.deepEqual(card.bounds, [i * 500, 100, 320, 180]);
  }
  assert.equal(canvas.elements('embed').length, sources.length);
  assert.equal(s.calls.length, sources.length);
});

test('an untrusted address, scoped embed or wrong placement never reaches the approval dialog', async t => {
  const { place, id, target, calls, canvas } = await setup(t);
  const bad = [
    ...[
      'http://example.test',
      'https://user:pass@example.test/',
      'https://localhost/',
      'https://192.168.0.1/',
      'https://board.local/',
      'javascript:void(0)',
    ].map(bookmark),
    linked(id),
    {
      ...linked(target),
      props: { pageId: target, params: { blockIds: ['x'] } },
    },
    { flavour: 'affine:embed-html', props: { html: '<script>run()</script>' } },
    {
      flavour: 'affine:embed-iframe',
      props: { url: 'https://example.test', iframeUrl: 'https://example.test' },
    },
  ];
  for (const block of bad) await assert.rejects(place(block), invalid);
  for (const box of [
    [0, 0, 0, 1],
    [0, 0, 200000, 1],
    [0, NaN, 1, 1],
    [1, 2, 3],
  ])
    await assert.rejects(place(html, box), invalid);
  assert.deepEqual(calls, []);
  assert.deepEqual(canvas.elements('embed'), []);
});

test('rechecking source, target, grant and lock prevents replaying a stale confirmation', async t => {
  const {
    place,
    update,
    get,
    canvas,
    doc,
    id,
    target,
    other,
    approval,
    visible,
    set,
    calls,
  } = await setup(t, true);
  const { blockId } = await place(linked(target));
  const initial = await get(blockId);
  visible.delete(target);
  await assert.rejects(get(blockId), denied);
  await assert.rejects(update(initial, linked(other)), denied);
  assert.equal(calls.length, 1);
  visible.add(target);
  approval.review = () => {
    visible.delete(other);
    return true;
  };
  await assert.rejects(update(initial, linked(other)), denied);
  visible.add(other);
  approval.review = () => {
    doc.transact(() =>
      canvas.updateElement(doc, blockId, {
        kind: 'embed',
        bounds: [30, 20, 280, 130],
      })
    );
    return true;
  };
  await assert.rejects(update(initial, linked(other)), stale);
  const moved = await get(blockId);
  assert.equal(moved.block.props.pageId, target);
  doc.transact(() => canvas.arrange(doc, [blockId], { locked: true }));
  const locked = await get(blockId);
  await assert.rejects(update(locked, linked(other)), { code: 'read_only' });
  doc.transact(() => canvas.arrange(doc, [blockId], { locked: false }));
  approval.review = () => {
    set(read, false);
    set(read, true);
    return true;
  };
  await assert.rejects(update(await get(blockId), linked(other)));
  assert.equal((await get(blockId)).block.props.pageId, target);
  visible.delete(id);
  await assert.rejects(get(blockId), denied);
});

test('website sources require separate consent and never use the synchronous block patch', async t => {
  const { place, doc, canvas, set, get } = await setup(t);
  const website = bookmark('https://example.test/guide');
  set(external, false);
  await assert.rejects(place(website), { code: 'permission_denied' });
  set(external, true);
  const { blockId } = await place(website);
  const card = canvas.element(blockId);
  assert(!('url' in card));
  doc.transact(() => {
    assert.throws(
      () =>
        canvas.updateElement(doc, blockId, {
          kind: 'embed',
          url: 'https://example.test/bypass',
        }),
      invalid
    );
  });
  assert.equal((await get(blockId)).block.props.url, website.props.url);
});

test('attachment creation requires a known file, uses its metadata and keeps its source fixed', async t => {
  const { doc, ctx, canvas } = await setup(t);
  const sourceId = await ctx.storage.blobs.put(
    new Blob(['hello'], { type: 'text/plain' })
  );
  const spec = {
    kind: 'attachment',
    sourceId,
    name: 'برگه.txt',
    bounds,
    caption: 'Read me',
  };
  for (const bad of [
    { sourceId: 'unknown' },
    { mime: 'image/png' },
    { size: 500 },
    { name: '../note.txt' },
    { name: 'x\u202e.txt' },
  ]) {
    assert.throws(
      () => doc.transact(() => canvas.insertElement(doc, { ...spec, ...bad })),
      { code: bad.sourceId ? 'not_found' : 'invalid' }
    );
  }
  let id;
  doc.transact(() => {
    id = canvas.insertElement(doc, spec);
    assert.deepEqual(canvas.element(id), {
      ...spec,
      locked: false,
      size: 5,
      mime: 'text/plain',
    });
    canvas.updateElement(doc, id, {
      kind: 'attachment',
      name: 'updated.txt',
      caption: 'Revised',
    });
  });
  const result = canvas.element(id);
  assert.equal(result.name, 'updated.txt');
  assert.equal(result.caption, 'Revised');
  assert.equal(doc.block(id).props.sourceId, sourceId);
  for (const bad of [
    { sourceId: 'other' },
    { size: 100 },
    { mime: 'image/jpeg' },
  ]) {
    assert.throws(
      () =>
        doc.transact(() =>
          canvas.updateElement(doc, id, { kind: 'attachment', ...bad })
        ),
      invalid
    );
  }
  doc.transact(() => canvas.removeElement(doc, id));
  assert.equal(canvas.element(id), undefined);
});

test('native equations use an editable child of an edgeless text box and images keep their API', async t => {
  const { doc, canvas } = await setup(t);
  let id, image;
  doc.transact(() => {
    id = canvas.insertElement(doc, {
      kind: 'edgeless-text',
      bounds,
      latex: 'x^2',
    });
    image = canvas.insertImage(doc, {
      sourceId: 'example',
      size: 5,
      caption: 'Still an image',
      bounds,
    });
  });
  const box = canvas.element(id);
  assert.equal(box.kind, 'edgeless-text');
  assert.equal(box.children.length, 1);
  const child = box.children[0];
  assert.equal(doc.block(child).flavour, 'affine:latex');
  assert.equal(doc.block(child).props.latex, 'x^2');
  const expected = doc.block(child);
  doc.transact(() => doc.updateBlock(child, { latex: 'y^2' }, expected));
  assert.equal(doc.block(child).props.latex, 'y^2');
  assert.equal(canvas.element(image).kind, 'unsupported');
  assert.equal(doc.image(image).caption, 'Still an image');
  for (const bad of [
    { text: 'line', latex: 'x' },
    { children: [child] },
    { latex: ' ' },
    { text: '\n'.repeat(256) },
  ])
    assert.throws(
      () =>
        doc.transact(() =>
          canvas.insertElement(doc, { kind: 'edgeless-text', bounds, ...bad })
        ),
      invalid
    );
});

test('page updates, moves and relative placement cannot create a canvas card or change its source', async t => {
  const { doc, place, get, target, other, canvas } = await setup(t);
  const { blockId } = await place(linked(target));
  const { blockId: website } = await place(
    bookmark('https://example.test/guide')
  );
  const note = doc.blocks().find(block => block.flavour === 'affine:note').id;
  const surface = doc
    .blocks()
    .find(block => block.flavour === 'affine:surface').id;
  let line;
  doc.transact(() => {
    line = doc.insertBlock(note, linked(other));
  });
  const before = doc.blocks();
  for (const action of [
    () => doc.updateBlock(blockId, { pageId: other }),
    () => doc.updateBlock(website, { url: 'https://example.test/other' }),
    () => doc.insertBlock(surface, linked(other)),
    () => doc.moveBlock(line, surface),
    () => doc.moveBlock(line, { after: website }),
    () => doc.moveBlock(line, { before: blockId }),
    () => doc.moveBlock(blockId, note),
    () => doc.deleteBlock(blockId),
  ])
    assert.throws(() => doc.transact(action), invalid);
  assert.deepEqual(doc.blocks(), before);
  assert.equal((await get(blockId)).block.props.pageId, target);
  assert.equal(
    (await get(website)).block.props.url,
    'https://example.test/guide'
  );
  assert.equal(canvas.elements('embed').length, 2);
});

test('native document duplication retains card sources and independent geometry, never edit versions', async t => {
  const { ctx, ws, id, place, get, target, canvas } = await setup(t);
  const { blockId } = await place(linked(target));
  const first = await get(blockId);
  const copy = await ctx.docs.duplicate(ws, id);
  const doc = await ctx.docs.get(ws, copy);
  t.after(() => doc.dispose());
  const [copied] = doc.canvas.elements('embed');
  assert(copied);
  assert.notEqual(copied, blockId);
  const state = await ctx.nativeEmbeds.getCanvas(ws, copy, copied);
  assert.deepEqual(state.block, first.block);
  assert.notEqual(state.version, first.version);
  await assert.rejects(
    ctx.nativeEmbeds.requestCanvasUpdate(ws, copy, {
      blockId: copied,
      version: first.version,
      block: linked(id),
    }),
    stale
  );
  doc.transact(() =>
    doc.canvas.updateElement(doc, copied, {
      kind: 'embed',
      bounds: [20, 40, 50, 50],
    })
  );
  assert.deepEqual(canvas.element(blockId).bounds, bounds);
});

test('placing an image by key does not authorize an attachment with that key', async t => {
  const { doc, canvas } = await setup(t);
  const sourceId = 'only-in-an-image';
  doc.transact(() => {
    const image = canvas.insertImage(doc, {
      sourceId,
      bounds,
      size: 123,
      caption: '',
    });
    assert.throws(
      () =>
        canvas.insertElement(doc, {
          kind: 'attachment',
          sourceId,
          bounds,
          name: 'made-up.bin',
        }),
      { code: 'not_found' }
    );
    canvas.removeImage(doc, image);
  });
  assert.deepEqual(canvas.elements('attachment'), []);
});

test('attachment writes recheck grants and canvas reads keep only geometry on loss of note read', async t => {
  const { ctx, doc, canvas, set } = await setup(t);
  const sourceId = await ctx.storage.blobs.put(
    new Blob(['text'], { type: 'text/plain' })
  );
  const input = {
    kind: 'attachment',
    name: 'actual.txt',
    sourceId,
    bounds,
  };
  const insert = () => doc.transact(() => canvas.insertElement(doc, input));
  for (const grant of [read, 'storage']) {
    set(grant, false);
    assert.throws(insert, denied);
    set(grant, true);
    assert.deepEqual(canvas.elements('attachment'), []);
  }
  let id;
  doc.transact(() => {
    id = canvas.insertElement(doc, input);
  });
  assert.equal(canvas.element(id).sourceId, sourceId);
  set(read, false);
  assert.deepEqual(canvas.elements('attachment'), []);
  assert.deepEqual(canvas.query({ kinds: ['attachment'] }), []);
  assert.deepEqual(canvas.element(id), {
    kind: 'unsupported',
    type: 'affine:attachment',
    locked: false,
    bounds,
  });
  set(read, true);
  assert.equal(canvas.element(id).sourceId, sourceId);
});

test('verified attachment metadata is local to the workspace that supplied the bytes', async t => {
  const first = await setup(t);
  const second = await setup(t);
  const file = new Blob(['alpha'], { type: 'text/plain' });
  const sourceId = await first.ctx.storage.blobs.put(file);
  first.host.binding.set(second.workspace);
  const doc = await first.ctx.docs.get(second.ws, second.id);
  t.after(() => doc.dispose());
  const place = () =>
    doc.transact(() =>
      doc.canvas.insertElement(doc, {
        kind: 'attachment',
        name: 'file.txt',
        bounds,
        sourceId,
      })
    );
  assert.throws(place, { code: 'not_found' });
  await second.ctx.storage.blobs.put(file);
  // A different host's cache by itself cannot authorize this handle either.
  assert.throws(place, { code: 'not_found' });
  assert.equal((await first.ctx.storage.blobs.get(sourceId)).size, 5);
  place();
  const [id] = doc.canvas.elements('attachment');
  assert.equal(doc.canvas.element(id).size, 5);
});

test('neither page nor canvas review accepts a card held by both after a concurrent move', async t => {
  const { ctx, ws, doc, text, id, place, get, update, calls } = await setup(t);
  const parent = doc.blocks().find(block => block.flavour === 'affine:note').id;
  const { blockId } = await place(html);
  const state = await get(blockId);
  const blocks = text(id);
  const children = blocks.get(parent).get('sys:children');
  children.push([blockId]);
  await assert.rejects(get(blockId), invalid);
  await assert.rejects(ctx.nativeEmbeds.get(ws, id, blockId), invalid);
  await assert.rejects(update(state, html), invalid);
  await assert.rejects(
    ctx.nativeEmbeds.requestUpdate(ws, id, { ...ref(state), block: html }),
    invalid
  );
  assert.equal(calls.length, 1);
  assert.equal(blocks.get(blockId).get('prop:html'), html.props.html);
});

test('native card aliases survive a concurrent change during retargeting', async t => {
  const { id, text, place, get, update, target, other, approval, canvas } =
    await setup(t);
  for (const flavour of [
    'affine:embed-linked-doc',
    'affine:embed-synced-doc',
  ]) {
    const link = pageId => ({ flavour, props: { pageId } });
    approval.review = () => true;
    const { blockId } = await place(link(target));
    const previous = await get(blockId);
    const block = text(id).get(blockId);
    approval.review = () => {
      block.set('prop:title', 'عنوان ویژه');
      block.set('prop:description', 'Handwritten summary');
      return true;
    };
    await assert.rejects(update(previous, link(other)), {
      code: 'unavailable',
    });
    await assert.rejects(get(blockId), { code: 'unavailable' });
    assert.equal(block.get('prop:pageId'), target);
    assert.equal(block.get('prop:title'), 'عنوان ویژه');
    assert.equal(block.get('prop:description'), 'Handwritten summary');
    assert.equal(canvas.element(blockId).kind, 'embed');
  }
});

test('closing a workspace expires file proofs and disallows late storage results after reopen', async t => {
  const { ctx, ws, id, host, workspace } = await setup(t);
  const blobs = ctx.storage.blobs;
  const sourceId = await blobs.put(new Blob(['first'], { type: 'text/plain' }));
  const reading = blobs.get(sourceId);
  const writing = blobs.put(new Blob(['second']));
  host.binding.set();
  host.binding.set(workspace);
  await Promise.all([
    assert.rejects(reading, { code: 'closed' }),
    assert.rejects(writing, { code: 'closed' }),
  ]);
  const doc = await ctx.docs.get(ws, id);
  t.after(() => doc.dispose());
  const insert = () =>
    doc.transact(() =>
      doc.canvas.insertElement(doc, {
        kind: 'attachment',
        name: 'first.txt',
        bounds,
        sourceId,
      })
    );
  assert.throws(insert, { code: 'not_found' });
  assert.equal((await blobs.get(sourceId)).size, 5);
  insert();
  assert.equal(doc.canvas.elements('attachment').length, 1);
});

test('derived file metadata must round-trip through the attachment reader', async t => {
  const { ctx, doc, canvas } = await setup(t);
  const sourceId = await ctx.storage.blobs.put(
    new Blob(['one'], { type: 'text/plain; name=' + 'a'.repeat(256) })
  );
  assert.throws(
    () =>
      doc.transact(() =>
        canvas.insertElement(doc, {
          kind: 'attachment',
          bounds,
          name: 'one.txt',
          sourceId,
        })
      ),
    invalid
  );
  assert.equal(
    doc.blocks().filter(block => block.flavour === 'affine:attachment').length,
    0
  );
});
