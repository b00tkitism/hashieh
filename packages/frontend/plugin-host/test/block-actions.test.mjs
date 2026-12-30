import assert from 'node:assert/strict';
import { test } from 'node:test';

import { collaboration } from './collaboration-fixture.mjs';
import { app } from './documents-fixture.mjs';
import { id as plugin } from './host-fixture.mjs';

const read = 'notes.read';
const write = 'workspace.write';
const stale = { code: 'stale' };
const denied = { code: 'permission_denied' };
const invalid = { code: 'invalid' };
const { transferHooks, Text } = app.modules['@blocksuite/affine/store'];

async function setup(t, cloud = false) {
  const reviews = [];
  const controls = { answer: () => true, delivery: () => {} };
  const page = await collaboration(t, {
    cloud,
    personal: true,
    hostClass: app.Host,
    manifest: { capabilities: [read, write] },
    review: async change => {
      reviews.push(change);
      return controls.answer(change);
    },
  });
  const { ctx, host, ws, server, workspace, engine } = page;
  const { binding } = host;
  const { blockActions: api, docs } = ctx;
  const target = await docs.create(ws, { title: 'Destination' });
  const id = await docs.create(ws, {
    title: 'Source',
    blocks: ['Parent', 'Second', 'Last'].map(text => ({
      flavour: 'affine:paragraph',
      text,
    })),
  });
  const visible = new Set([id, target]);
  const deliveries = [];
  server.catalog = ({ only }, audience) => ({
    ...audience,
    ids: only.filter(key => visible.has(key)).toSorted(),
    hasMore: false,
  });
  engine.waitForSynced = async (key, signal, opts) => {
    signal?.throwIfAborted();
    if (opts?.delivered) {
      deliveries.push(key);
      await controls.delivery(key);
    }
  };
  transferHooks.beforeReplace.add(app.convertBlockData);
  transferHooks.beforeDelete.add(app.removeBlockData);
  t.after(() => {
    transferHooks.beforeReplace.delete(app.convertBlockData);
    transferHooks.beforeDelete.delete(app.removeBlockData);
  });
  const source = workspace.docCollection.docs.get(id);
  const store = source.getStore({ id }).load();
  const editor = {
    isConnected: true,
    store,
    view: {
      getBlock: key =>
        store.getBlock(key) && {
          isConnected: true,
          host: editor,
          viewType: 'display',
          closest: selector =>
            selector === 'editor-host' ? editor : { closest: () => editor },
        },
    },
    std: {
      store,
      range: { binding: { isComposing: false } },
      selection: { value: [] },
      command: {
        exec(command, options) {
          let ok = false;
          command({ std: editor.std, ...options }, () => {
            ok = true;
          });
          return [ok, {}];
        },
      },
    },
  };
  binding.set(workspace, id);
  binding.editor = body =>
    body === store.spaceDoc ? { store, Text } : undefined;
  host.input.current = () => editor;
  t.after(binding.attach(store.spaceDoc, store.history.undoManager));
  const doc = await docs.get(ws, id);
  const other = await docs.get(ws, target);
  t.after(() => {
    doc.dispose();
    other.dispose();
  });
  const parentOf = handle =>
    handle.blocks().find(row => row.flavour === 'affine:note').id;
  const parent = parentOf(doc);
  const [first, second, last] = doc.block(parent).children;
  const get = (block = first, options) => api.get(ws, id, block, options);
  const submit = ({ blockId, version }, action, fields = {}, opts) =>
    api.request(ws, id, { action, blockId, version, ...fields }, opts);
  const run = async (block, action, fields) =>
    submit(await get(block), action, fields);
  const move = async (block = first) =>
    run(block, 'move-to-note', { destination: target });
  const grant = (name, value) =>
    host.grants.set(host.entries.get(plugin), [name], value);
  const child = (key = first, text = 'Child') =>
    store.addBlock('affine:paragraph', { text: new Text(text) }, key);
  const text = key => page.text(id).get(key).get('prop:text');
  return {
    ...page,
    id,
    target,
    binding,
    doc,
    other,
    parent,
    targetParent: parentOf(other),
    first,
    second,
    last,
    visible,
    store,
    editor,
    reviews,
    controls,
    deliveries,
    get,
    submit,
    run,
    move,
    grant,
    child,
    content: text,
  };
}

test('a supported turn-into preserves rich text, nested children, plugin data and native history', async t => {
  const s = await setup(t);
  const {
    ctx,
    id,
    doc,
    store,
    parent,
    first,
    second,
    last,
    run,
    get,
    content,
  } = s;
  assert(ctx.env.supports('native-block-actions'));
  const child = s.child();
  const line = content(first);
  line.format(0, 3, { bold: true });
  const metadata = {
    'meta:createdAt': 17,
    'meta:createdBy': 'author',
    'meta:updatedAt': 41,
    'meta:updatedBy': 'editor',
  };
  store.updateBlock(first, metadata);
  doc.transact(() => doc.records(first).set('example', { value: 'ثبت' }));
  const before = line.toDelta();
  const view = await get();
  assert(view.types.includes('todo') && view.types.includes('h2'));
  assert(!view.types.includes('text') && !view.actions.includes('indent'));
  const heading = await run(first, 'turn-into', { type: 'h2' });
  assert.equal(heading.blockId, first);
  assert.equal(doc.block(first).props.type, 'h2');
  const { blockId, ids, docId } = await run(first, 'turn-into', {
    type: 'todo',
  });
  assert.equal(docId, id);
  assert.notEqual(blockId, first);
  assert.deepEqual(ids, [{ from: first, to: blockId }]);
  assert.deepEqual(doc.block(parent).children, [blockId, second, last]);
  assert.deepEqual(doc.block(blockId).children, [child]);
  assert.equal(doc.block(blockId).props.type, 'todo');
  assert.deepEqual(content(blockId).toDelta(), before);
  for (const [field, value] of Object.entries(metadata))
    assert.equal(
      s
        .text(id)
        .get(blockId)
        .get('prop:' + field),
      value
    );
  assert.deepEqual(doc.records(blockId).get('example'), { value: 'ثبت' });
  store.undo();
  assert.deepEqual(doc.block(parent).children, [first, second, last]);
  assert.equal(doc.block(first).props.type, 'h2');
  assert.deepEqual(doc.records(first).get('example'), { value: 'ثبت' });
  store.redo();
  assert.deepEqual(doc.block(parent).children, [blockId, second, last]);
  assert.deepEqual(doc.records(blockId).get('example'), { value: 'ثبت' });
});

test('native indent, outdent and collapse respect sibling order and preserve trailing children', async t => {
  const s = await setup(t);
  const { doc, get, run, parent, first, second, last } = s;
  assert((await get(second)).actions.includes('indent'));
  await run(second, 'indent');
  const nested = s.child(first);
  assert.deepEqual(doc.block(first).children, [second, nested]);
  await run(second, 'outdent');
  assert.deepEqual(doc.block(parent).children, [first, second, last]);
  assert.deepEqual(doc.block(second).children, [nested]);
  const { blockId } = await run(second, 'turn-into', { type: 'bulleted' });
  await run(blockId, 'fold');
  assert.equal(doc.block(blockId).props.collapsed, true);
  await run(blockId, 'unfold');
  assert.equal(doc.block(blockId).props.collapsed, false);
  await run(first, 'turn-into', { type: 'h1' });
  await run(first, 'fold');
  assert.deepEqual((await get(first)).actions, ['unfold']);
  await run(first, 'unfold');
  assert.deepEqual(doc.block(parent).children, [first, blockId, last]);
});

function linkedChild(s) {
  const child = s.child();
  s.content(child).insert(1, ' ', {
    reference: {
      type: 'LinkedPage',
      pageId: s.id,
      params: { blockIds: [s.first], mode: 'page' },
    },
  });
  s.doc.transact(() => s.doc.records(child).set('value', 27));
  return child;
}

test('duplicate remaps a complete subtree, internal block links, media IDs and plugin records in one undo step', async t => {
  const s = await setup(t);
  const { doc, parent, first, second, last, store, run, content } = s;
  const child = linkedChild(s);
  const file = store.addBlock(
    'affine:attachment',
    {
      name: 'Report.pdf',
      type: 'application/pdf',
      sourceId: 'native-asset',
      size: 12,
    },
    first
  );
  const { status, blockId, ids } = await run(first, 'duplicate');
  assert.equal(status, 'applied');
  assert.deepEqual(
    ids.map(item => item.from),
    [first, child, file]
  );
  const [, next, attachment] = ids.map(item => item.to);
  assert.deepEqual(doc.block(parent).children, [first, blockId, second, last]);
  assert.deepEqual(doc.block(blockId).children, [next, attachment]);
  assert.equal(doc.block(attachment).props.sourceId, 'native-asset');
  assert.equal(doc.records(next).get('value'), 27);
  const links = key =>
    content(key).toDelta()[1].attributes.reference.params.blockIds;
  assert.deepEqual(links(child), [first]);
  assert.deepEqual(links(next), [blockId]);
  store.undo();
  assert.deepEqual(doc.block(parent).children, [first, second, last]);
  assert(!s.text(s.id).has(next));
  store.redo();
  assert.deepEqual(doc.block(blockId).children, [next, attachment]);
});

test('move requires explicit host consent and saves the remapped destination before deleting the source', async t => {
  const s = await setup(t, true);
  const {
    id,
    target,
    doc,
    other,
    move,
    first,
    parent,
    second,
    last,
    targetParent,
    controls,
  } = s;
  const child = linkedChild(s);
  const before = other.blocks();
  controls.answer = () => false;
  assert.deepEqual(await move(), { status: 'cancelled' });
  assert.deepEqual(other.blocks(), before);
  const review = s.reviews[0];
  assert.equal(review.kind, 'move-block');
  assert.equal(review.doc.id, id);
  assert.deepEqual(review.target, { id: target, name: 'Destination' });
  assert.equal(review.blockId, first);
  assert.equal(review.count, 2);
  assert.match(review.excerpt, /Parent/);
  controls.answer = () => true;
  let observed = false;
  controls.delivery = key => {
    if (key !== target || !other.blocks().some(b => b.text === 'Parent'))
      return;
    assert.equal(doc.block(first).text, 'Parent');
    observed = true;
  };
  const { status, blockId, ids, docId } = await move();
  assert(observed);
  assert.equal(status, 'applied');
  assert.equal(docId, target);
  assert.equal(other.block(targetParent).children.at(-1), blockId);
  assert.deepEqual(
    ids.map(item => item.from),
    [first, child]
  );
  assert.deepEqual(doc.block(parent).children, [second, last]);
  assert(!s.text(id).has(first));
  assert(!s.text(id).has(child));
  const copy = ids[1].to;
  assert.equal(other.records(copy).get('value'), 27);
  const ref = s.text(target).get(copy).get('prop:text').toDelta()[1]
    .attributes.reference;
  assert.equal(ref.pageId, target);
  assert.deepEqual(ref.params.blockIds, [blockId]);
  s.store.undo();
  assert.deepEqual(doc.block(first).children, [child]);
  assert.equal(other.block(targetParent).children.at(-1), blockId);
});

test('versions expire on nested edits, grant changes, active editor changes and retries', async t => {
  const s = await setup(t, true);
  const { get, submit, grant, content, doc, first, parent, editor, binding } =
    s;
  const child = s.child();
  const version = await get();
  assert.equal((await get()).version, version.version);
  content(child).insert(1, 'x');
  content(child).delete(1, 1);
  await assert.rejects(submit(version, 'duplicate'), stale);
  const prior = await get();
  grant(write, false);
  assert.deepEqual((await get()).actions, []);
  await assert.rejects(submit(prior, 'duplicate'), denied);
  grant(write, true);
  await assert.rejects(submit(prior, 'duplicate'), stale);
  const next = await get();
  grant(read, false);
  await assert.rejects(get(), denied);
  grant(read, true);
  await assert.rejects(submit(next, 'duplicate'), stale);
  const closed = await get();
  editor.isConnected = false;
  await assert.rejects(submit(closed, 'duplicate'), { code: 'unavailable' });
  editor.isConnected = true;
  binding.readOnly = true;
  assert.deepEqual((await get()).actions, []);
  binding.readOnly = false;
  const again = await get();
  const insert = submit(again, 'duplicate');
  await assert.rejects(submit(again, 'duplicate'), { code: 'busy' });
  await insert;
  await assert.rejects(submit(again, 'duplicate'), stale);
  assert.equal(doc.block(parent).children.length, 4);
  assert.deepEqual(doc.block(first).children, [child]);
});

test('unsupported types, non-page content, redundant conversions and malformed locations are refused', async t => {
  const s = await setup(t);
  const { get, run, first, id, doc, parent } = s;
  const before = doc.blocks();
  await assert.rejects(get('..'), invalid);
  await assert.rejects(get('missing'), { code: 'not_found' });
  await assert.rejects(get(parent));
  await assert.rejects(run(first, 'indent'), invalid);
  await assert.rejects(run(first, 'outdent'), invalid);
  await assert.rejects(run(first, 'fold'), invalid);
  await assert.rejects(run(first, 'turn-into', { type: 'text' }), invalid);
  await assert.rejects(run(first, 'turn-into', { type: 'html' }), invalid);
  await assert.rejects(run(first, 'duplicate', { type: 'h1' }), invalid);
  await assert.rejects(
    run(first, 'move-to-note', { destination: id }),
    invalid
  );
  await assert.rejects(
    run(first, 'move-to-note', { destination: '..' }),
    invalid
  );
  await assert.rejects(run(first, 'move-to-note', { destination: 'unknown' }), {
    code: 'not_found',
  });
  assert.deepEqual(doc.blocks(), before);
  assert.equal(s.reviews.length, 0);
});

test('annotations and mentions on descendants cannot be copied or moved to another note', async t => {
  const s = await setup(t);
  const child = s.child();
  const line = s.content(child);
  for (const active of [true, false]) {
    line.format(1, 1, { 'comment-private': active });
    const { actions, types } = await s.get();
    assert(!actions.includes('duplicate'));
    assert(!actions.includes('move-to-note'));
    assert(!types.includes('bulleted'));
    assert(types.includes('h2'));
    await assert.rejects(s.move(), invalid);
    line.format(1, 1, { 'comment-private': null });
  }
  assert((await s.get()).actions.includes('duplicate'));
  line.insert(1, ' ', { mention: { member: 'private' } });
  await assert.rejects(s.run(s.first, 'duplicate'), invalid);
  line.delete(1, 1);
  s.store.updateBlock(child, { comments: { private: false } });
  await assert.rejects(s.move(), invalid);
  assert.equal(s.reviews.length, 0);
});

test('footnotes carrying a file can move only with the native attachment', async t => {
  const s = await setup(t);
  const blobId = 'cited-file';
  s.content(s.first).insert(1, ' ', {
    footnote: {
      label: '1',
      reference: { type: 'attachment', blobId, fileName: 'a.pdf' },
    },
  });
  assert(!(await s.get()).actions.includes('move-to-note'));
  s.store.addBlock(
    'affine:attachment',
    {
      name: 'a.pdf',
      type: 'application/pdf',
      sourceId: blobId,
      size: 12,
    },
    s.first
  );
  assert((await s.get()).actions.includes('move-to-note'));
  const result = await s.move();
  assert.equal(result.status, 'applied');
  assert.equal(s.other.block(result.ids[1].to).props.sourceId, blobId);
});

test('approval is bound to the exact source, destination and authorizations', async t => {
  const s = await setup(t, true);
  const { first, doc, other, controls, binding, target, visible, move } = s;
  const before = other.blocks();
  await assert.rejects(
    s.run(first, 'move-to-note', { destination: 'unknown' }),
    denied
  );
  visible.delete(target);
  await assert.rejects(move(), denied);
  assert.equal(s.reviews.length, 0);
  visible.add(target);
  controls.answer = () => {
    s.content(first).insert(0, 'X');
    return true;
  };
  await assert.rejects(move(), stale);
  controls.answer = () => {
    doc.transact(() => doc.records(first).set('reviewed', false));
    return true;
  };
  await assert.rejects(move(), stale);
  controls.answer = () => {
    binding.permission = async (_ws, action, id) =>
      action !== 'Doc_Update' || id !== target;
    return true;
  };
  await assert.rejects(move(), denied);
  binding.permission = async () => true;
  controls.answer = () => {
    visible.delete(target);
    return true;
  };
  await assert.rejects(move(), denied);
  visible.add(target);
  assert.deepEqual(other.blocks(), before);
  const cancellation = new AbortController();
  controls.answer = () => {
    cancellation.abort();
    return true;
  };
  await assert.rejects(
    s.submit(
      await s.get(),
      'move-to-note',
      { destination: target },
      { signal: cancellation.signal }
    )
  );
  assert.deepEqual(other.blocks(), before);
  assert.equal(doc.block(first).text, 'XParent');
});

test('failed staging rolls back every block and keeps the original in place', async t => {
  const s = await setup(t);
  s.child();
  const source = s.doc.blocks();
  const target = s.other.blocks();
  const original = s.store.addBlock.bind(s.store);
  let count = 0;
  s.store.addBlock = (...args) => {
    if (++count === 2) throw new Error('Second insert failed');
    return original(...args);
  };
  await assert.rejects(s.run(s.first, 'duplicate'), /Second insert failed/);
  assert.equal(count, 2);
  assert.deepEqual(s.doc.blocks(), source);
  assert.deepEqual(s.other.blocks(), target);
});

test('an interrupted delivery or changed copy preserves the source and consumes the move version', async t => {
  const s = await setup(t, true);
  const { first, target, other, controls, doc, get, submit, content } = s;
  const move = at => submit(at, 'move-to-note', { destination: target });
  for (const reason of ['offline', 'source', 'copy', 'role']) {
    const at = await get();
    const before = other.block(s.targetParent).children.length;
    let committed = false;
    controls.delivery = key => {
      if (key !== target) return;
      const children = other.block(s.targetParent).children;
      if (children.length === before) return;
      committed = true;
      if (reason === 'source') content(first).insert(0, 'Edited ');
      else if (reason === 'copy')
        s.text(target)
          .get(children.at(-1))
          .get('prop:text')
          .insert(0, 'Edited copy ');
      else if (reason === 'role') s.binding.permission = async () => false;
      else throw new Error('Delivery failed');
    };
    const result = await move(at);
    assert(committed);
    assert.equal(result.status, 'copied');
    assert.equal(result.docId, target);
    s.binding.permission = async () => true;
    assert(doc.block(first).text.endsWith('Parent'));
    assert.equal(other.block(s.targetParent).children.at(-1), result.blockId);
    await assert.rejects(move(at), stale);
    assert.equal(other.block(s.targetParent).children.length, before + 1);
  }
});

test('pending input and account changes prevent a move without committing a partial draft', async t => {
  const s = await setup(t, true);
  const { get, submit, target, doc, other, editor, server, controls } = s;
  const before = [doc.blocks(), other.blocks()];
  const state = await get();
  editor.std.range.binding.isComposing = true;
  await assert.rejects(submit(state, 'move-to-note', { destination: target }), {
    code: 'busy',
  });
  assert.equal(s.reviews.length, 0);
  editor.std.range.binding.isComposing = false;
  const version = await get();
  controls.answer = () => {
    server.account$.next({ id: 'bob' });
    server.account$.next({ id: 'alice' });
    return true;
  };
  await assert.rejects(
    submit(version, 'move-to-note', { destination: target }),
    { code: 'closed' }
  );
  await assert.rejects(
    submit(version, 'move-to-note', { destination: target }),
    stale
  );
  assert.deepEqual([doc.blocks(), other.blocks()], before);
});

test('selection follows a converted block without overriding a newer choice made during the edit', async t => {
  const s = await setup(t);
  const { host, id, editor, first, ws, run } = s;
  const selected = [];
  const original = {
    workspace: ws.id,
    doc: id,
    id: first,
    offset: -1,
    length: 0,
    kind: 'block',
  };
  editor.std.selection.value = [{ blockId: first }];
  host.actions.read = () => [original];
  host.actions.select = places => selected.push(...places);
  const list = await run(first, 'turn-into', { type: 'numbered' });
  assert.deepEqual(selected, [{ ...original, id: list.blockId }]);
  original.id = list.blockId;
  editor.std.selection.value = [{ blockId: list.blockId }];
  s.store.spaceDoc.once('update', () => {
    editor.std.selection.value = [{ blockId: s.last }];
  });
  await run(list.blockId, 'turn-into', { type: 'text' });
  assert.equal(selected.length, 1);
});
