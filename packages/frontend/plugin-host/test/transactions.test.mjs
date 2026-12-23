import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createHost, dependencyId, fixture, id } from './host-fixture.mjs';
import { loadModule, Y } from './load-module.mjs';
import { nativeCanvas, settled } from './native-fixture.mjs';

const shape = (x, text = 'Box') => ({
  kind: 'shape',
  shape: 'rect',
  bounds: [x, 0, 100, 60],
  text,
});

// A real note with one paragraph, a user who types in it and an online peer.
async function open(t) {
  const note = await nativeCanvas(t);
  const { store, history, host } = note;
  const { spaceDoc } = store;
  const [paragraph] = store.getModelsByFlavour('affine:paragraph');
  const text = () => store.getBlock(paragraph.id).model.props.text.yText;
  const type = (value, index = text().length, attributes) =>
    store.transact(() => text().insert(index, value, attributes));
  type('Hello');
  history.clear();
  history.stopCapturing();
  const peer = new Y.Doc();
  Y.applyUpdate(peer, Y.encodeStateAsUpdate(spaceDoc));
  const seen = [];
  spaceDoc.on('update', update => {
    Y.applyUpdate(peer, update);
    seen.push(peer.getMap('blocks').toJSON());
  });
  return {
    ...note,
    spaceDoc,
    block: paragraph.id,
    parent: store.getParent(paragraph.id).id,
    text,
    type,
    peer,
    seen,
    other: await (await host.activate(dependencyId)).docs.current(),
  };
}

function content(doc) {
  const result = {};
  for (const name of doc.share.keys()) {
    const value = doc.getMap(name).toJSON();
    if (Object.keys(value).length) {
      result[name] = value;
    }
  }
  // Key order says nothing about the content.
  return JSON.parse(
    JSON.stringify(result, (_, value) =>
      value && typeof value === 'object' && !Array.isArray(value)
        ? Object.fromEntries(Object.entries(value).sort())
        : value
    )
  );
}

test('a callback that throws leaves text, records, blocks and the canvas as they were', async t => {
  const note = await open(t);
  const { doc, canvas, block, parent, spaceDoc, history, peer } = note;
  doc.transact(() => {
    doc.records(block).set('kept', { value: 1 });
    canvas.insertElement(doc, shape(0, 'Old'));
  });
  const [element] = canvas.elements('shape');
  const sibling = note.store.addBlock(
    'affine:paragraph',
    { text: new (note.binding.editor().Text)('Sibling') },
    parent
  );
  const before = content(spaceDoc);
  const steps = history.undoStack.length;
  const writes = [
    () => doc.replaceText(block, 0, 5, 'Changed'),
    () => doc.formatText(block, 0, 2, { bold: true }),
    () => doc.records(block).set('kept', { value: 2 }),
    () => doc.records(block).set('added', 1),
    () => doc.records(block).delete('kept'),
    () => doc.insertBlock(parent, { flavour: 'affine:list', text: 'New' }),
    () => doc.deleteBlock(sibling),
    () => doc.moveBlock(sibling, parent, block),
    () => canvas.insertElement(doc, shape(200)),
    () => canvas.updateElement(doc, element, shape(300, 'Moved')),
    () => canvas.removeElement(doc, element),
  ];
  const error = new Error('third value is invalid');
  for (const batch of [...writes.map(write => [write]), writes.slice(0, 6)]) {
    assert.throws(
      () =>
        doc.transact(() => {
          batch.forEach(write => write());
          throw error;
        }),
      reason => reason === error
    );
    assert.deepEqual(content(spaceDoc), before, String(batch));
    assert.deepEqual(content(peer), before, String(batch));
    assert.equal(history.undoStack.length, steps);
    assert.equal(history.redoStack.length, 0);
  }
  await settled();
  // The editor still works on the blocks and elements that came back.
  assert.equal(
    note.store.getBlock(sibling).model.props.text.toString(),
    'Sibling'
  );
  note.store.transact(() =>
    note.store.getBlock(sibling).model.props.text.insert('!', 7)
  );
  assert.equal(doc.block(sibling).text, 'Sibling!');
  assert.equal(note.surface.elementModels.length, 1);
  assert.deepEqual(canvas.elements('shape'), [element]);
  doc.transact(() => canvas.updateElement(doc, element, shape(5, 'Works')));
  assert.equal(note.surface.getElementById(element).text.toString(), 'Works');
});

test('values of a failed transaction never reach listeners or other devices', async t => {
  const { doc, block, seen, spaceDoc, ctx } = await open(t);
  const events = [];
  ctx.docs.onDidChange(ctx.workspaces.current, () =>
    events.push([doc.block(block).text, doc.records(block).entries()])
  );
  const states = [];
  spaceDoc.on('update', update => {
    const copy = new Y.Doc();
    Y.applyUpdate(copy, Y.encodeStateAsUpdate(spaceDoc));
    states.push(content(copy));
    assert.doesNotMatch(Buffer.from(update).toString('latin1'), /half/);
  });
  const before = content(spaceDoc);
  assert.throws(
    () =>
      doc.transact(() => {
        doc.setText(block, 'half finished');
        doc.records(block).set('one', 'half');
        doc.records(block).set('two', () => {});
      }),
    { code: 'invalid' }
  );
  await assert.rejects(async () => {
    doc.transact(async () => doc.setText(block, 'half async'));
  }, /synchronous/);
  for (const [text, records] of events) {
    assert.equal(text, 'Hello');
    assert.deepEqual(records, {});
  }
  states.forEach(state => assert.deepEqual(state, before));
  seen.forEach(state => assert.equal(state[block]['prop:text'], 'Hello'));
});

test('Undo and Redo of the user still work after a failed transaction', async t => {
  const { doc, block, parent, type, history, store, text } = await open(t);
  type(' world');
  history.stopCapturing();
  const added = store.addBlock('affine:paragraph', {}, parent);
  store.transact(() =>
    store.getBlock(added).model.props.text.insert('typed', 0)
  );
  history.undo();
  assert.throws(() =>
    doc.transact(() => {
      doc.setText(block, 'gone');
      doc.records(block).set('x', 1);
      throw new Error('failed');
    })
  );
  history.redo();
  assert.equal(doc.block(added).text, 'typed');
  assert.throws(() =>
    doc.transact(() => {
      doc.deleteBlock(added);
      throw new Error('failed');
    })
  );
  assert.equal(doc.block(added).text, 'typed');
  history.undo();
  assert.equal(doc.block(added), undefined);
  history.undo();
  assert.equal(text().toString(), 'Hello');
  history.redo();
  history.redo();
  assert.equal(text().toString(), 'Hello world');
  assert.equal(doc.block(added).text, 'typed');
});

test('an error handled inside the callback keeps the writes', async t => {
  const { doc, block } = await open(t);
  doc.transact(() => {
    doc.records(block).set('one', 1);
    try {
      doc.records(block).set('two', () => {});
    } catch {
      // The plugin decided to go on without this value.
    }
  });
  assert.deepEqual(doc.records(block).entries(), { one: 1 });
});

test('background writes stay out of Undo and leave Redo alone', async t => {
  const { doc, block, type, history, text } = await open(t);
  type(' a');
  history.stopCapturing();
  type(' b');
  history.undo();
  assert.equal(history.redoStack.length, 1);
  type('');
  for (let i = 0; i < 50; i++) {
    doc.transact(() => doc.records(block).set('status', i), { undo: 'none' });
  }
  assert.equal(history.undoStack.length, 1);
  assert.equal(history.redoStack.length, 1);
  history.redo();
  assert.equal(text().toString(), 'Hello a b');
  // Typing before and after a background write is still one step.
  history.stopCapturing();
  type(' c');
  doc.transact(() => doc.records(block).set('status', 'done'), {
    undo: 'none',
  });
  type(' d');
  assert.equal(history.undoStack.length, 3);
  history.undo();
  assert.equal(text().toString(), 'Hello a b');
  assert.equal(doc.records(block).get('status'), 'done');
});

test('merged writes are one step until something else enters the history', async t => {
  const { doc, other, block, type, history, text } = await open(t);
  const key = { undo: 'merge', mergeKey: 'stroke' };
  const write = (value, options = key, from = doc) =>
    from.transact(() => from.records(block).set('stroke', value), options);
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  for (let i = 1; i <= 50; i++) {
    write(i);
    t.mock.timers.tick(1000);
  }
  assert.equal(history.undoStack.length, 1);
  type('!');
  assert.equal(history.undoStack.length, 2);
  write(51);
  write(52);
  assert.equal(history.undoStack.length, 3);
  history.undo();
  assert.equal(doc.records(block).get('stroke'), 50);
  history.undo();
  assert.equal(text().toString(), 'Hello');
  history.undo();
  assert.equal(doc.records(block).get('stroke'), undefined);
  assert.equal(history.undoStack.length, 0);
  write(1);
  // Another key, another plugin and ordinary steps are never joined.
  write(2, { undo: 'merge', mergeKey: 'other' });
  write(3, { undo: 'merge' });
  write(4, undefined);
  write(5, { undo: 'merge' }, other);
  write(6, { undo: 'merge' });
  assert.equal(history.undoStack.length, 6);
  // Undone steps are gone. Redo makes a step of its own.
  history.undo();
  write(7, { undo: 'merge' });
  assert.equal(history.undoStack.length, 6);
  assert.equal(doc.records(block).get('stroke'), 7);
});

test('two editors of one note keep separate histories in every Undo mode', async t => {
  const { doc, block, binding, history, spaceDoc } = await open(t);
  const second = new Y.UndoManager(spaceDoc.getMap('blocks'), {
    trackedOrigins: new Set(['second']),
  });
  const detach = binding.attach(spaceDoc, second);
  for (const undo of ['step', 'merge', 'merge', 'none']) {
    doc.transact(() => doc.records(block).set(undo, {}), { undo });
  }
  assert.equal(history.undoStack.length, 2);
  assert.equal(second.undoStack.length, 2);
  second.undo();
  assert.deepEqual(Object.keys(doc.records(block).entries()), ['step', 'none']);
  assert.deepEqual([...second.trackedOrigins], ['second', second]);
  detach();
  second.destroy();
});

test('options of a transaction are checked before anything is written', async t => {
  const { doc, block } = await open(t);
  const write = () => doc.records(block).set('x', 1);
  assert.throws(() => doc.transact(write, { undo: 'never' }), {
    code: 'invalid',
  });
  assert.throws(() => doc.transact(write, { undo: 'merge', mergeKey: 1 }), {
    code: 'invalid',
  });
  assert.deepEqual(doc.records(block).entries(), {});
});

test('a transaction without changes does not split what the user types', async t => {
  const { doc, type, history, text } = await open(t);
  type(' a');
  doc.transact(() => {});
  type(' b');
  assert.equal(history.undoStack.length, 1);
  history.undo();
  assert.equal(text().toString(), 'Hello');
});

test('a write made directly in a change listener is a step of its own', async t => {
  const { ctx, doc, block, type, history, text } = await open(t);
  const off = ctx.docs.onDidChange(ctx.workspaces.current, () => {
    const at = doc.block(block).text.indexOf('->');
    if (at >= 0) {
      doc.transact(() => doc.replaceText(block, at, 2, '→'));
    }
  });
  type(' ->');
  assert.equal(text().toString(), 'Hello →');
  off.dispose();
  assert.equal(history.undoStack.length, 2);
  history.undo();
  assert.equal(text().toString(), 'Hello ->');
  history.undo();
  assert.equal(text().toString(), 'Hello');
  history.redo();
  history.redo();
  assert.equal(text().toString(), 'Hello →');
});

test('a plugin can answer the change of another plugin, but not nest in it', async t => {
  const { doc, other, block, history } = await open(t);
  const errors = t.mock.method(console, 'error', () => {});
  const listener = other.onDidChange(({ changed }) => {
    if (changed.includes(block) && !other.records(block).get('seen')) {
      other.transact(() => other.records(block).set('seen', true));
    }
  });
  doc.transact(() => doc.setText(block, 'Changed'));
  assert.equal(other.records(block).get('seen'), true);
  assert.equal(errors.mock.callCount(), 0);
  listener.dispose();
  assert.equal(history.undoStack.length, 2);
  history.undo();
  assert.equal(other.records(block).get('seen'), undefined);
  assert.equal(doc.block(block).text, 'Changed');
  assert.throws(() => doc.transact(() => other.transact(() => {})), /Nested/);
  assert.throws(() => doc.transact(() => doc.transact(() => {})), /Nested/);
});

test('a failed write in a change listener is reverted too', async t => {
  const { ctx, doc, block, parent, type, history, store, spaceDoc, peer } =
    await open(t);
  t.mock.method(console, 'error', () => {});
  t.mock.method(console, 'warn', () => {});
  const sibling = store.addBlock('affine:paragraph', {}, parent);
  history.clear();
  history.stopCapturing();
  const failures = [
    () => doc.setText(block, 'half'),
    () => doc.deleteBlock(sibling),
    () => doc.insertBlock(parent, { flavour: 'affine:paragraph' }),
  ];
  for (const [index, fail] of failures.entries()) {
    const before = content(spaceDoc);
    let caught;
    const off = ctx.docs.onDidChange(ctx.workspaces.current, () => {
      off.dispose();
      try {
        doc.transact(() => {
          fail();
          throw new Error('failed');
        });
      } catch (error) {
        caught = error.message;
      }
    });
    type('!');
    assert.equal(caught, 'failed');
    before.blocks[block]['prop:text'] = 'Hello' + '!'.repeat(index + 1);
    assert.deepEqual(content(spaceDoc), before);
    assert.deepEqual(content(peer), before);
  }
  assert.equal(history.undoStack.length, 1);
  store.transact(() =>
    store.getBlock(sibling).model.props.text.insert('ok', 0)
  );
  assert.equal(doc.block(sibling).text, 'ok');
  assert.equal(
    store.getBlock(parent).model.children.length,
    doc.block(parent).children.length
  );
});

test('listeners that answer each other forever are stopped', async t => {
  const { doc, other, block } = await open(t);
  const errors = t.mock.method(console, 'error', () => {});
  let count = 0;
  for (const handle of [doc, other]) {
    handle.onDidChange(({ self }) => {
      if (!self) {
        handle.transact(() => handle.records(block).set('n', ++count));
      }
    });
  }
  doc.transact(() => doc.records(block).set('n', 0));
  assert.ok(count > 100 && count <= 1000, String(count));
  assert.equal(errors.mock.calls.at(-1).arguments.at(-1).code, 'limit');
  // The next change starts from zero.
  assert.doesNotThrow(() =>
    doc.transact(() => doc.records(block).set('n', -1), { undo: 'none' })
  );
});

test('a failing listener that adds blocks is stopped, and nothing of it stays', async t => {
  const { ctx, doc, parent, type, text, spaceDoc, peer, history } =
    await open(t);
  const errors = t.mock.method(console, 'error', () => {});
  const before = content(spaceDoc);
  const block = Object.keys(before.blocks).find(
    key => before.blocks[key]['prop:text'] === 'Hello'
  );
  let count = 0;
  const off = ctx.docs.onDidChange(ctx.workspaces.current, () =>
    doc.transact(() => {
      count++;
      doc.insertBlock(parent, { flavour: 'affine:paragraph', text: 'half' });
      throw new Error('failed');
    })
  );
  type('!');
  off.dispose();
  assert.ok(count > 100 && count <= 1000, String(count));
  assert.equal(errors.mock.calls.at(-1).arguments.at(-1).code, 'limit');
  before.blocks[block]['prop:text'] = 'Hello!';
  assert.deepEqual(content(spaceDoc), before);
  assert.deepEqual(content(peer), before);
  assert.equal(history.undoStack.length, 1);
  type('?');
  assert.equal(text().toString(), 'Hello!?');
});

test('a listener of the app that throws does not keep failed writes in the note', async t => {
  const { ctx, doc, parent, type, spaceDoc } = await open(t);
  t.mock.method(console, 'error', () => {});
  const { size } = spaceDoc.getMap('blocks');
  const off = ctx.docs.onDidChange(ctx.workspaces.current, () => {
    off.dispose();
    for (let i = 0; i < 3; i++) {
      assert.throws(
        () =>
          doc.transact(() => {
            doc.insertBlock(parent, { flavour: 'affine:paragraph' });
            throw new Error('failed');
          }),
        /failed/
      );
    }
    assert.equal(spaceDoc.getMap('blocks').size, size + 3);
    spaceDoc.on('beforeObserverCalls', transaction => {
      if (transaction.meta.has('blocksuite:rollback')) {
        throw new Error('broken listener');
      }
    });
  });
  assert.throws(() => type('!'), /broken listener/);
  assert.equal(spaceDoc.getMap('blocks').size, size);
});

test('one listener may write many times, and only loops are stopped early', async t => {
  const { ctx, doc, other, block, type, text } = await open(t);
  const errors = t.mock.method(console, 'error', () => {});
  const once = ctx.docs.onDidChange(ctx.workspaces.current, () => {
    once.dispose();
    for (let i = 0; i < 1200; i++) {
      doc.transact(() => doc.records(block).set('item' + i, i));
    }
  });
  type('!');
  assert.equal(errors.mock.callCount(), 0);
  assert.equal(Object.keys(doc.records(block).entries()).length, 1200);
  // With two answers to each change, the depth alone would never end this.
  let count = 0;
  for (const handle of [doc, other]) {
    handle.onDidChange(({ self }) => {
      for (let i = 0; i < 2 && !self; i++) {
        handle.transact(() => handle.records(block).set('n', ++count));
      }
    });
  }
  type('?');
  assert.ok(count > 1000 && count <= 2000, String(count));
  assert.equal(errors.mock.calls.at(-1).arguments.at(-1).code, 'limit');
  assert.equal(text().toString(), 'Hello!?');
});

test('setText keeps what others write elsewhere in the text, and its formatting', async t => {
  const { doc, block, type, text, spaceDoc } = await open(t);
  type(' brave world', 5);
  doc.transact(() => doc.formatText(block, 6, 5, { bold: true }));
  const away = new Y.Doc();
  Y.applyUpdate(away, Y.encodeStateAsUpdate(spaceDoc));
  const remote = away.getMap('blocks').get(block).get('prop:text');
  remote.insert(remote.length, ', again');
  doc.transact(() => doc.setText(block, 'Hello brave planet'));
  const update = Y.encodeStateAsUpdate(spaceDoc);
  Y.applyUpdate(spaceDoc, Y.encodeStateAsUpdate(away));
  Y.applyUpdate(away, update);
  assert.equal(text().toString(), 'Hello brave planet, again');
  assert.equal(remote.toString(), 'Hello brave planet, again');
  assert.deepEqual(doc.textRuns(block)[1], {
    insert: 'brave',
    attributes: { bold: true },
  });
  // Half of a surrogate pair is never written.
  for (const value of ['👍', '👎', 'a👎', '👍👎', '👎', '']) {
    doc.transact(() => doc.setText(block, value));
    assert.equal(text().toString(), value);
    assert(
      text()
        .toDelta()
        .every(({ insert }) => insert.isWellFormed())
    );
  }
});

test('the same setText on two devices does not double the unchanged part', async t => {
  const { doc, block, text, spaceDoc } = await open(t);
  const away = await nativeCanvas(t, Y.encodeStateAsUpdate(spaceDoc));
  for (const device of [doc, away.doc]) {
    device.transact(() => device.setText(block, 'Hello!'));
  }
  const remote = away.store.spaceDoc;
  Y.applyUpdate(spaceDoc, Y.encodeStateAsUpdate(remote));
  Y.applyUpdate(remote, Y.encodeStateAsUpdate(spaceDoc));
  assert.equal(text().toString(), 'Hello!!');
  assert.equal(away.doc.block(block).text, 'Hello!!');
});

test('replacing text can inherit the style of the text before or under it', async t => {
  const { doc, block, spaceDoc } = await open(t);
  const map = spaceDoc.getMap('blocks').get(block);
  const fill = () => {
    const text = new Y.Text();
    map.set('prop:text', text);
    text.insert(0, 'plain', {});
    text.insert(5, 'bold', { bold: true });
    text.insert(9, 'link', { link: 'https://example.org/', 'ext-mark': 'a' });
    text.insert(13, ' ', { reference: { pageId: 'x' }, italic: true });
  };
  const run = (start, length, inherit) => {
    fill();
    doc.transact(() =>
      doc.replaceText(block, start, length, 'NEW', inherit && { inherit })
    );
    const replaced = doc.textRuns(block);
    fill();
    const expected = doc.block(block).text.slice(start, start + length);
    doc.transact(() =>
      doc.applyTextEdits([
        { id: block, start, expected, replacement: 'NEW', inherit },
      ])
    );
    assert.deepEqual(doc.textRuns(block), replaced);
    let offset = 0;
    const found = replaced.find(({ insert }) => {
      offset += insert.length;
      return offset > start;
    });
    return found.attributes ?? {};
  };
  const link = { link: 'https://example.org/', 'ext-mark': 'a' };
  assert.deepEqual(run(6, 2), {});
  assert.deepEqual(run(6, 2, 'none'), {});
  assert.deepEqual(run(6, 2, 'left'), { bold: true });
  assert.deepEqual(run(9, 4, 'left'), { bold: true });
  assert.deepEqual(run(9, 4, 'replaced'), link);
  assert.deepEqual(run(9, 0, 'replaced'), { bold: true });
  assert.deepEqual(run(0, 0, 'left'), {});
  // New text must not turn into a second mention of the same page.
  assert.deepEqual(run(13, 1, 'replaced'), { italic: true });
  assert.deepEqual(run(14, 0, 'left'), { italic: true });
  fill();
  assert.throws(
    () =>
      doc.transact(() =>
        doc.replaceText(block, 0, 1, 'x', { inherit: 'right' })
      ),
    { code: 'invalid' }
  );
  doc.transact(() => doc.setText(block, 'plainbold'));
  doc.transact(() => doc.setText(block, 'plainbolder'));
  assert.deepEqual(doc.textRuns(block).at(-1), {
    insert: 'bolder',
    attributes: { bold: true },
  });
});

test('a write tells the editor to keep the caret with the text around it', async t => {
  const { doc, block, type, spaceDoc } = await open(t);
  const marks = [];
  spaceDoc.on('afterTransaction', tr =>
    marks.push(tr.meta.has('blocksuite:external-edit'))
  );
  type('!');
  doc.transact(() => doc.replaceText(block, 0, 5, 'Goodbye'));
  assert.deepEqual(marks, [false, true]);
});

test('records written while no plugin watches are part of Undo of a deletion', async t => {
  const { Host, removeBlockData } = await loadModule('./host-records.ts', {
    BUILD_CONFIG: {},
  });
  const runtime = createHost({}, Host);
  const doc = new Y.Doc();
  const blocks = doc.getMap('blocks');
  blocks.set('b', new Y.Map());
  const history = new Y.UndoManager(blocks, {
    trackedOrigins: new Set(['user']),
  });
  await runtime.load([{ ...fixture(id), enabled: false }]);
  const listeners = () =>
    [...doc._observers.values()].reduce((sum, { size }) => sum + size, 0);
  const idle = listeners();
  const detach = runtime.binding.attach(doc, history);
  assert.equal(listeners(), idle);
  const remote = new Y.Doc();
  remote.getMap(`ext:${id}:b`).set('question', 'Q');
  Y.applyUpdate(doc, Y.encodeStateAsUpdate(remote));
  doc.transact(() => {
    removeBlockData(doc, 'b');
    blocks.delete('b');
  }, 'user');
  assert.equal(doc.getMap(`ext:${id}:b`).size, 0);
  history.undo();
  assert.equal(doc.getMap(`ext:${id}:b`).get('question'), 'Q');
  detach();
  t.after(() => doc.destroy());
});
