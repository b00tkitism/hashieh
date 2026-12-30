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
    () => doc.insertBlock(parent, { flavour: 'affine:paragraph', text: 'New' }),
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

test('a failed deletion loses nothing that another device writes meanwhile', async t => {
  const note = await open(t);
  const { doc, canvas, block, parent, store, spaceDoc, history, surface } =
    note;
  const nested = store.addBlock('affine:paragraph', {}, block);
  doc.transact(() => {
    doc.records(nested).set('kept', 1);
    canvas.insertElement(doc, shape(0, 'Box'));
    canvas.insertElement(doc, shape(200, 'Other'));
  });
  const [element, other] = canvas.elements('shape');
  history.clear();
  history.stopCapturing();
  const away = await nativeCanvas(t, Y.encodeStateAsUpdate(spaceDoc));
  const blocks = away.store.spaceDoc.getMap('blocks');
  away.store.transact(() => {
    blocks.get(block).get('prop:text').insert(5, ' offline');
    blocks.get(nested).get('prop:text').insert(0, 'work');
    away.surface.getElementById(element).text.insert(3, ' offline');
  });
  const before = content(spaceDoc);
  const models = [
    store.getBlock(block).model,
    store.getBlock(nested).model,
    surface.getElementById(element),
  ];
  const events = [];
  doc.onDidChange(({ added, removed }) => events.push(...added, ...removed));
  const failures = [
    () => doc.deleteBlock(block, { recursive: true }),
    () => canvas.removeElement(doc, element),
    () => {
      // Changed by itself first, and mixed with blocks that come and go.
      doc.replaceText(nested, 0, 0, 'half');
      doc.records(nested).set('kept', 2);
      doc.deleteBlock(nested);
      canvas.updateElement(doc, element, shape(5, 'half'));
      canvas.removeElement(doc, element);
      canvas.removeElement(doc, other);
    },
  ];
  for (const fail of failures) {
    assert.throws(
      () =>
        doc.transact(() => {
          fail();
          throw new Error('failed');
        }),
      /^Error: failed$/
    );
    assert.deepEqual(content(spaceDoc), before);
  }
  // Nobody sees blocks go and come back, and the editor keeps its models.
  assert.deepEqual(events, []);
  assert.deepEqual(
    [
      store.getBlock(block).model,
      store.getBlock(nested).model,
      surface.getElementById(element),
    ],
    models
  );
  Y.applyUpdate(spaceDoc, Y.encodeStateAsUpdate(away.store.spaceDoc));
  Y.applyUpdate(away.store.spaceDoc, Y.encodeStateAsUpdate(spaceDoc));
  assert.equal(doc.block(block).text, 'Hello offline');
  assert.equal(doc.block(nested).text, 'work');
  assert.equal(surface.getElementById(element).text.toString(), 'Box offline');
  assert.deepEqual(content(away.store.spaceDoc), content(spaceDoc));
  assert.equal(history.undoStack.length, 0);
  // A deletion that succeeds is still one, here and there.
  doc.transact(() => doc.deleteBlock(block, { recursive: true }));
  Y.applyUpdate(away.store.spaceDoc, Y.encodeStateAsUpdate(spaceDoc));
  assert.equal(blocks.has(block), false);
  assert.equal(doc.block(parent).children.includes(block), false);
  history.undo();
  assert.equal(doc.block(block).text, 'Hello offline');
});

test('any failed mix of edits is undone without a trace for other devices', async () => {
  const { followWrites, transact } = await loadModule('../src/transactions.ts');
  // Always the same numbers, so that a failure can be repeated.
  let seed = 1;
  const random = max => {
    seed = (seed * 48271) % 2147483647;
    return seed % max;
  };
  const create = depth => {
    const kind = random(depth > 2 ? 2 : 4);
    if (kind === 0) {
      return random(100);
    }
    if (kind === 1) {
      return new Y.Text('text' + random(100));
    }
    if (kind === 2) {
      return Y.Array.from(Array.from({ length: 3 }, () => create(depth + 1)));
    }
    return new Y.Map([0, 1, 2].map(key => ['k' + key, create(depth + 1)]));
  };
  const types = doc => {
    const found = [];
    const visit = type => {
      found.push(type);
      if (!(type instanceof Y.Text)) {
        type.forEach(value => value instanceof Y.AbstractType && visit(value));
      }
    };
    visit(doc.getMap('root'));
    return found;
  };
  const edit = doc => {
    const all = types(doc);
    const type = all[random(all.length)];
    const { length } = type;
    if (type instanceof Y.Map) {
      const key = 'k' + random(4);
      random(2) ? type.delete(key) : type.set(key, create(1));
    } else if (length && random(2)) {
      type.delete(random(length), 1);
    } else if (type instanceof Y.Text) {
      const at = random(length + 1);
      random(3) || !length
        ? type.insert(at, 'x' + random(10))
        : type.format(0, random(length) + 1, { bold: random(2) ? true : null });
    } else {
      type.insert(random(length + 1), [create(1)]);
    }
  };
  const read = value => {
    if (value instanceof Y.Text) {
      assert.equal(value.length, value.toString().length);
      return value.toDelta();
    }
    if (value instanceof Y.Array) {
      assert.equal(value.length, value.toArray().length);
      value.forEach((item, index) =>
        // Without the types in the message, which take minutes to print.
        assert.ok(value.get(index) === item, `position ${index}`)
      );
      return value.map(read);
    }
    return value instanceof Y.Map
      ? Object.fromEntries([...value].map(([key, item]) => [key, read(item)]))
      : value;
  };
  const state = doc => read(doc.getMap('root'));
  const exchange = (left, right) => {
    Y.applyUpdate(left, Y.encodeStateAsUpdate(right));
    Y.applyUpdate(right, Y.encodeStateAsUpdate(left));
    assert.deepEqual(state(left), state(right));
  };
  for (let round = 0; round < 300; round++) {
    const doc = new Y.Doc();
    const away = new Y.Doc();
    doc.clientID = 1 + random(1000);
    away.clientID = 2000 + random(1000);
    const stop = followWrites(doc);
    for (const key of ['k0', 'k1', 'k2']) {
      doc.getMap('root').set(key, create(0));
    }
    exchange(doc, away);
    for (let i = 0; i < 5; i++) {
      edit(away);
    }
    exchange(doc, away);
    for (let i = 0; i < 3; i++) {
      edit(away);
    }
    if (round % 4 === 1) {
      // Inside a transaction of the app, which goes on after the failure.
      doc.transact(() => {
        edit(doc);
        const middle = state(doc);
        assert.throws(() =>
          transact(doc, 'com.example.fuzz', () => {
            for (let i = 0; i < 6; i++) {
              edit(doc);
            }
            throw new Error('failed');
          })
        );
        assert.deepEqual(state(doc), middle, `round ${round}`);
        edit(doc);
      });
    }
    const before = state(doc);
    // The same note without the failure.
    const plain = new Y.Doc();
    Y.applyUpdate(plain, Y.encodeStateAsUpdate(doc));
    const onlyDeletes = round % 2 === 0;
    const bytes = Buffer.from(Y.encodeStateAsUpdate(doc));
    const sent = [];
    doc.on('update', update => sent.push(update));
    assert.throws(
      () =>
        transact(doc, 'com.example.fuzz', () => {
          for (let i = 0; i < 6; i++) {
            if (onlyDeletes) {
              // Objects alone, from the middle or the end of the note.
              const objects = types(doc).slice(1);
              const { _item: item } = objects[random(objects.length)] ?? {};
              if (item?.parentSub) {
                item.parent.delete(item.parentSub);
              } else if (item) {
                item.parent.delete(
                  item.parent.toArray().indexOf(item.content.type),
                  1
                );
              }
            } else {
              edit(doc);
            }
          }
          throw new Error('failed');
        }),
      /^Error: failed$/
    );
    assert.deepEqual(state(doc), before, `round ${round}`);
    assert.deepEqual(sent, []);
    assert.ok(bytes.equals(Y.encodeStateAsUpdate(doc)), `round ${round}`);
    // Later edits build on it, and on what others wrote meanwhile.
    edit(doc);
    exchange(doc, away);
    Y.applyUpdate(plain, Y.encodeStateAsUpdate(away));
    assert.deepEqual(state(doc), state(plain), `round ${round}`);
    stop();
  }
});

const failing = (doc, write) =>
  assert.throws(
    () =>
      doc.transact(() => {
        write();
        throw new Error('failed');
      }),
    /^Error: failed$/
  );

test('Undo takes back everything the user typed around a failed write', async t => {
  const failures = {
    none: undefined,
    text: ({ doc, block }) => doc.setText(block, 'zzz'),
    'the same text': ({ doc, block }) => doc.replaceText(block, 0, 14, 'He'),
    formatting: ({ doc, block }) => doc.formatText(block, 2, 9, { bold: true }),
    block: ({ doc, block }) => doc.deleteBlock(block),
  };
  const edits = {
    'a letter inside the word': ({ type }) => type('X', 7),
    Backspace: ({ store, text }) => store.transact(() => text().delete(7, 1)),
  };
  for (const [failure, write] of Object.entries(failures)) {
    for (const [edit, run] of Object.entries(edits)) {
      for (const sameStep of [false, true]) {
        const note = await open(t);
        const { doc, type, text, history } = note;
        type(' world');
        history.clear();
        history.stopCapturing();
        type('abc', 5);
        if (!sameStep) {
          history.stopCapturing();
        }
        if (write) {
          failing(doc, () => write(note));
        }
        run(note);
        const typed = text().toString();
        const name = `${failure}, ${edit}`;
        assert.equal(history.undoStack.length, sameStep ? 1 : 2, name);
        while (history.undoStack.length) {
          history.undo();
        }
        assert.equal(text().toString(), 'Hello world', name);
        while (history.redoStack.length) {
          history.redo();
        }
        assert.equal(text().toString(), typed, name);
      }
    }
  }
});

test('a failed write inside a merged gesture leaves one complete step', async t => {
  const { doc, block, history } = await open(t);
  const records = doc.records(block);
  const write = (value, fail) =>
    doc.transact(
      () => {
        records.set('value', value);
        if (fail) {
          throw new Error('failed');
        }
      },
      { undo: 'merge', mergeKey: 'drag' }
    );
  write(1);
  write(2);
  assert.throws(() => write(3, true), /failed/);
  assert.equal(records.get('value'), 2);
  write(4);
  assert.equal(history.undoStack.length, 1);
  history.undo();
  assert.equal(records.get('value'), undefined);
  assert.equal(history.undoStack.length, 0);
  history.redo();
  assert.equal(records.get('value'), 4);
});

test('failed writes between any edits of the user do not change Undo or Redo', async t => {
  const { doc, block, type, text, store, history } = await open(t);
  let seed = 7;
  const random = max => {
    seed = (seed * 48271) % 2147483647;
    return seed % max;
  };
  for (let round = 0; round < 60; round++) {
    const start = text().toString();
    history.clear();
    history.stopCapturing();
    for (let i = 0; i < 6; i++) {
      const { length } = text();
      if (length && random(3) === 0) {
        const at = random(length);
        store.transact(() =>
          text().delete(at, Math.min(1 + random(3), length - at))
        );
      } else {
        type('abcdef'.slice(random(5)), random(length + 1));
      }
      if (random(2)) {
        history.stopCapturing();
      }
      const now = text().toString();
      failing(doc, () => {
        const { length } = doc.block(block).text;
        const at = random(length + 1);
        doc.replaceText(block, at, random(length - at + 1), 'half');
        doc.setText(block, 'half' + random(9));
      });
      assert.equal(text().toString(), now);
    }
    const end = text().toString();
    while (history.undoStack.length) {
      history.undo();
    }
    assert.equal(text().toString(), start, `round ${round}`);
    while (history.redoStack.length) {
      history.redo();
    }
    assert.equal(text().toString(), end, `round ${round}`);
  }
});

test('a failed write never competes with what another device writes', async t => {
  // Which of two concurrent values wins depends on the random client IDs.
  for (let round = 0; round < 12; round++) {
    const { doc, block, type, spaceDoc } = await open(t);
    type(' world');
    doc.transact(() => {
      doc.records(block).set('changed', 1);
      doc.records(block).set('deleted', 1);
    });
    const away = new Y.Doc();
    Y.applyUpdate(away, Y.encodeStateAsUpdate(spaceDoc));
    const text = away.getMap('blocks').get(block).get('prop:text');
    const records = away.getMap(`ext:${id}:${block}`);
    away.transact(() => {
      text.delete(5, 6);
      records.set('changed', 2);
      records.delete('deleted');
      records.set('added', 2);
    });
    for (const write of [
      () => doc.setText(block, 'zzz'),
      () => doc.formatText(block, 0, 11, { bold: true }),
      () => {
        doc.records(block).set('changed', 3);
        doc.records(block).set('deleted', 3);
        doc.records(block).set('added', 3);
      },
      () => doc.records(block).delete('changed'),
      () => doc.deleteBlock(block),
    ]) {
      failing(doc, write);
    }
    Y.applyUpdate(spaceDoc, Y.encodeStateAsUpdate(away));
    Y.applyUpdate(away, Y.encodeStateAsUpdate(spaceDoc));
    assert.equal(doc.block(block).text, 'Hello');
    assert.deepEqual(doc.records(block).entries(), { changed: 2, added: 2 });
    assert.deepEqual(content(away), content(spaceDoc));
  }
});

test('a write that keeps failing costs neither space nor traffic', async t => {
  const { doc, canvas, block, parent, type, history, spaceDoc } = await open(t);
  type('long text '.repeat(1000));
  history.clear();
  const before = Buffer.from(Y.encodeStateAsUpdate(spaceDoc));
  let sent = 0;
  spaceDoc.on('update', () => sent++);
  const events = [];
  doc.onDidChange(event => events.push(event));
  for (let i = 0; i < 100; i++) {
    failing(doc, () => {
      doc.setText(block, 'half' + i);
      doc.records(block).set('state', i);
      doc.insertBlock(parent, { flavour: 'affine:paragraph', text: 'half' });
      canvas.insertElement(doc, shape(0, 'half'));
      doc.deleteBlock(block);
    });
  }
  assert.equal(sent, 0);
  assert.deepEqual(events, []);
  assert.ok(before.equals(Y.encodeStateAsUpdate(spaceDoc)));
});

test('the models of the editor forget what a failed write told them', async t => {
  const { doc, canvas, block, parent, store, surface, gfx } = await open(t);
  doc.transact(() => {
    for (const [x, text] of [
      [0, 'A'],
      [400, 'B'],
      [0, 'C'],
    ]) {
      canvas.insertElement(doc, shape(x, text));
    }
  });
  const [first, second, third] = canvas.elements('shape');
  doc.transact(() => {
    canvas.insertElement(doc, {
      kind: 'connector',
      source: { id: first },
      target: { id: second },
    });
  });
  await settled();
  const [connector] = canvas.elements('connector');
  const paragraph = store.getBlock(block).model;
  const note = store.getBlock(parent).model;
  const read = () =>
    JSON.parse(
      JSON.stringify({
        text: paragraph.props.text.toString(),
        length: paragraph.props.text.length,
        type: [paragraph.props.type, paragraph.props.type$.value],
        collapsed: [
          paragraph.props.collapsed,
          paragraph.props.collapsed$.value,
        ],
        xywh: [note.props.xywh, note.props.xywh$.value],
        edgeless: [note.props.edgeless, note.props.edgeless$.value],
        background: [note.props.background, note.props.background$.value],
        children: note.children.map(child => child.id),
        elements: surface.elementModels.map(({ id, xywh }) => [id, xywh]),
        shapes: surface.getElementsByType('shape').map(({ id }) => id),
        path: surface.getElementById(connector).path,
        grid: gfx.grid.search(gfx.grid.gridExtent ?? note.elementBound).length,
      })
    );
  const before = read();
  const seen = [];
  for (const slot of ['elementAdded', 'elementRemoved']) {
    const subscription = surface[slot].subscribe(({ id }) =>
      seen.push([slot, id])
    );
    t.after(() => subscription.unsubscribe());
  }
  const updated = [];
  const subscription = store.slots.blockUpdated.subscribe(event =>
    updated.push(event.type)
  );
  t.after(() => subscription.unsubscribe());
  const writes = [
    () => store.updateBlock(paragraph, { type: 'h1', collapsed: true }),
    () =>
      store.updateBlock(paragraph, {
        text: new paragraph.props.text.constructor('half'),
      }),
    () =>
      store.updateBlock(note, {
        xywh: '[5,5,5,5]',
        background: 'red',
        edgeless: { style: { borderSize: 99 } },
      }),
    () => (note.props.edgeless.style.borderSize = 77),
    () => (note.props.edgeless.style = { borderSize: 55 }),
    () => canvas.updateElement(doc, second, shape(900, 'half')),
    () => canvas.removeElement(doc, third),
    () => canvas.insertElement(doc, shape(50, 'half')),
    () => doc.insertBlock(parent, { flavour: 'affine:paragraph' }),
    () => store.updateBlock(note, { children: [] }),
  ];
  const removed = [writes[0], () => doc.deleteBlock(block)];
  for (const batch of [...writes.map(write => [write]), writes, removed]) {
    failing(doc, () => batch.forEach(write => write()));
    await settled();
    assert.deepEqual(read(), before, String(batch));
  }
  assert.deepEqual(seen, []);
  assert.deepEqual([...new Set(updated)], ['update']);
  // They still follow the document afterwards.
  doc.transact(() => {
    store.updateBlock(paragraph, { type: 'h2' });
    store.updateBlock(note, { edgeless: { style: { borderSize: 3 } } });
    canvas.updateElement(doc, second, shape(700, 'B'));
  });
  await settled();
  assert.equal(paragraph.props.type$.value, 'h2');
  assert.equal(note.props.edgeless.style.borderSize, 3);
  assert.notDeepEqual(read().path, before.path);
});

test('models forget what they were told after their block was deleted', async t => {
  const { doc, canvas, spaceDoc, store, surface, frames, parent, history } =
    await open(t);
  const frame = (x, w) => ({ kind: 'frame', title: '', bounds: [x, 0, w, w] });
  doc.transact(() => {
    canvas.insertElement(doc, frame(0, 1000));
    canvas.insertElement(doc, frame(100, 400));
    canvas.insertElement(doc, shape(200));
    canvas.insertElement(doc, shape(700));
  });
  await settled();
  const [outer, inner] = store
    .getModelsByFlavour('affine:frame')
    .sort((a, b) => b.elementBound.w - a.elementBound.w);
  const [deep, item] = canvas.elements('shape');
  const note = store.getBlock(parent).model;
  store.updateBlock(note, { edgeless: { style: { borderSize: 3 } } });
  history.stopCapturing();
  const members = ({ id }) =>
    Object.keys(
      spaceDoc.getMap('blocks').get(id).get('prop:childElementIds').toJSON()
    ).sort();
  const model = ({ childIds, childElements, props }) => {
    const held = [...childIds].sort();
    assert.deepEqual(childElements.map(({ id }) => id).sort(), held);
    assert.deepEqual(Object.keys(props.childElementIds$.value).sort(), held);
    return held;
  };
  assert.deepEqual(model(outer), [inner.id, item].sort());
  assert.deepEqual(model(inner), [deep]);
  const { style } = note.props.edgeless;
  const before = Buffer.from(Y.encodeStateAsUpdate(spaceDoc));
  const steps = history.undoStack.length;
  const remove = (id, contents) =>
    canvas.removeElements(doc, [id], { contents });
  const get = id => surface.getElementById(id);
  for (const write of [
    () => remove(outer.id, 'remove'),
    () => remove(inner.id, 'remove'),
    () => remove(outer.id, 'keep'),
    () => {
      canvas.updateElement(doc, outer.id, frame(50, 900));
      remove(outer.id, 'remove');
    },
    () => {
      canvas.insertElement(doc, shape(720));
      remove(outer.id, 'remove');
    },
    () => {
      store.deleteBlock(inner);
      inner.addChild(get(item));
      inner.removeChildren([get(deep)]);
    },
    () => {
      store.deleteBlock(inner);
      inner.props.childElementIds = {};
    },
    () => {
      store.deleteBlock(note);
      delete note.props.edgeless.style.borderSize;
      note.props.xywh = '[1,1,1,1]';
    },
    () => {
      const shape = get(item);
      surface.deleteElement(item);
      shape.xywh = '[1,1,1,1]';
    },
  ]) {
    failing(doc, write);
    await settled();
    const name = String(write);
    assert.deepEqual(model(outer), members(outer), name);
    assert.deepEqual(model(inner), members(inner), name);
    assert.equal(get(item).group?.id, outer.id, name);
    assert.equal(get(deep).group?.id, inner.id, name);
    assert.deepEqual(note.props.edgeless.style, style, name);
    assert.equal(note.props.edgeless.style.borderSize, 3, name);
    assert.equal(note.props.xywh, '[0,-2000,400,200]', name);
    assert.equal(get(item).xywh, '[700,0,100,60]', name);
    assert.ok(before.equals(Y.encodeStateAsUpdate(spaceDoc)), name);
    assert.equal(history.undoStack.length, steps, name);
  }
  // The editor works with these lists, not with the shared data.
  frames.removeAllChildrenFromFrame(outer);
  assert.deepEqual([members(outer), model(outer)], [[], []]);
});

// A frame that holds the note, with a database and a table of `rows` rows.
async function tables(t, rows) {
  const note = await open(t);
  const { doc, canvas, store, parent, history, spaceDoc } = note;
  const Text = store.getBlock(note.block).model.props.text.constructor;
  const ids = Array.from({ length: rows }, (_, index) => `r${index}`);
  const each = value => Object.fromEntries(ids.map(row => [row, value(row)]));
  const columns = ['a', 'b', 'c'];
  const database = store.addBlock(
    'affine:database',
    {
      columns: columns.map(id => ({ id, type: 'number', name: id, data: {} })),
      cells: each(row => ({
        a: { columnId: 'a', value: row },
        b: { columnId: 'b', value: new Text(row) },
      })),
    },
    parent
  );
  const table = store.addBlock(
    'affine:table',
    {
      rows: each(rowId => ({ rowId, order: rowId })),
      columns: { a: { columnId: 'a', order: 'a' } },
      cells: Object.fromEntries(
        ids.map(row => [`${row}:a`, { text: new Text(row) }])
      ),
    },
    parent
  );
  doc.transact(() =>
    canvas.insertElement(doc, {
      kind: 'frame',
      title: '',
      bounds: [-50, -2050, 900, 900],
    })
  );
  await settled();
  const [frame] = store.getModelsByFlavour('affine:frame');
  assert.deepEqual(frame.childIds, [parent]);
  history.stopCapturing();
  const updated = [];
  const subscription = store.slots.blockUpdated.subscribe(({ id, type }) =>
    updated.push([type, id])
  );
  t.after(() => subscription.unsubscribe());
  return {
    ...note,
    Text,
    updated,
    remove: () =>
      canvas.removeElements(doc, [frame.id], { contents: 'remove' }),
    database: store.getBlock(database).model,
    table: store.getBlock(table).model,
    shared: id => spaceDoc.getMap('blocks').get(id),
  };
}

test('a failed removal of large tables is not announced cell by cell', async t => {
  const { doc, remove, updated, database, table, shared } = await tables(
    t,
    300
  );
  const cell = shared(database.id).get('prop:cells').get('r7');
  let reads = 0;
  const { entries } = Object.getPrototypeOf(cell);
  cell.entries = function () {
    reads++;
    return entries.call(this);
  };
  failing(doc, remove);
  await settled();
  assert.deepEqual(updated, []);
  assert.equal(reads, 0);
  // Only what the models have lost comes back, and is announced. A table also
  // announces the loss itself.
  failing(doc, () => {
    remove();
    delete database.props.cells.r7;
    delete database.props.cells.r8.a;
    delete table.props.cells['r7:a'];
  });
  await settled();
  assert.deepEqual(
    updated.sort(),
    [database, database, table, table].map(({ id }) => ['update', id]).sort()
  );
});

test('the models of tables forget what they were told after their deletion', async t => {
  const { doc, remove, database, table, shared, Text } = await tables(t, 3);
  const values = value => JSON.parse(JSON.stringify(value));
  const read = () => {
    const { columns, cells, columns$, cells$ } = database.props;
    const { props } = table;
    return values([
      [columns, cells],
      [columns$.value, cells$.value],
      [props.rows, props.columns, props.cells],
      [props.rows$.value, props.columns$.value, props.cells$.value],
    ]);
  };
  const before = read();
  for (const write of [
    () => delete database.props.cells.r1,
    () => delete database.props.cells.r1.b,
    () => (database.props.cells.r1.b.value = new Text('half')),
    () => (database.props.cells = {}),
    () => delete database.props.columns,
    () => assert.throws(() => database.props.columns.shift()),
    () => database.props.columns.unshift({ id: 'z' }),
    () => (table.props.cells = {}),
    () => (table.props.rows = { r9: { rowId: 'r9', order: 'r9' } }),
    () => delete table.props.rows.r1,
    () => delete table.props.rows.r1.order,
    () => (table.props.cells['r1:a'].text = new Text('half')),
  ]) {
    for (const first of [remove, () => {}]) {
      if (first !== remove && String(write).includes('throws')) {
        continue;
      }
      failing(doc, () => {
        first();
        write();
      });
      await settled();
      const name = `${first === remove} ${write}`;
      assert.deepEqual(read(), before, name);
      const { r1 } = database.props.cells;
      const cells = shared(database.id).get('prop:cells');
      assert.equal(r1.b.value.yText, cells.get('r1').get('b').get('value'));
      const { text } = table.props.cells['r1:a'];
      assert.equal(text.yText, shared(table.id).get('prop:cells.r1:a.text'));
      assert.equal(text.toString(), 'r1', name);
    }
  }
});

test('writes that keep failing do not make typing slower', async t => {
  const note = await tables(t, 2);
  const { doc, store, block, updated, remove, database, table, Text } = note;
  const paragraph = store.getBlock(block).model;
  const texts = {
    [block]: () => paragraph.props.text,
    [database.id]: () => database.props.cells.r1.b.value,
    [table.id]: () => table.props.cells['r1:a'].text,
  };
  const half = () => new Text('half');
  const listeners = () =>
    Object.values(texts).map(text => text().yText._eH.l.length);
  const replace = [
    () => store.updateBlock(paragraph, { text: half() }),
    () => (database.props.cells.r1.b.value = half()),
    () => (table.props.cells['r1:a'].text = half()),
  ];
  const type = () =>
    Object.entries(texts).map(([id, text]) => {
      updated.length = 0;
      text().insert('x', 0);
      return updated.filter(([, changed]) => changed === id).length;
    });
  assert.deepEqual(type(), [1, 1, 1]);
  for (const write of [remove, ...replace, () => replace.map(run => run())]) {
    failing(doc, write);
    const once = listeners();
    for (let count = 0; count < 20; count++) {
      failing(doc, write);
    }
    // Every change of a cell makes a copy of all cells for `cells$`.
    const [first, , third] = listeners();
    assert.deepEqual([first, third], [once[0], once[2]], String(write));
    assert.deepEqual(type(), [1, 1, 1], String(write));
  }
});

test('a write after a failed one in the same listener sees the canvas as it is', async t => {
  const { doc, canvas, type, spaceDoc, store } = await open(t);
  const frame = (x, w) => ({ kind: 'frame', title: '', bounds: [x, 0, w, w] });
  let item;
  doc.transact(() => {
    canvas.insertElement(doc, frame(0, 1000));
    canvas.insertElement(doc, frame(100, 400));
    item = canvas.insertElement(doc, shape(200));
  });
  await settled();
  const [outer, inner] = store
    .getModelsByFlavour('affine:frame')
    .sort((a, b) => b.elementBound.w - a.elementBound.w)
    .map(({ id }) => id);
  const members = frame =>
    Object.keys(
      spaceDoc.getMap('blocks').get(frame).get('prop:childElementIds').toJSON()
    );
  assert.deepEqual([members(outer), members(inner)], [[inner], [item]]);
  const errors = t.mock.method(console, 'error', () => {});
  const off = doc.onDidChange(() => {
    off.dispose();
    failing(doc, () => canvas.removeElement(doc, outer, { contents: 'keep' }));
    doc.transact(() => canvas.removeElement(doc, inner, { contents: 'keep' }));
  });
  type('!');
  assert.equal(errors.mock.callCount(), 0);
  // The contents go to the frame around, which the failed write had removed.
  assert.deepEqual(members(outer), [item]);
});

test('what a failed write created cannot be written to later', async t => {
  const { doc, canvas, surface, spaceDoc } = await open(t);
  let ghost;
  failing(doc, () => {
    ghost = surface.getElementById(canvas.insertElement(doc, shape(0))).yMap;
  });
  const before = Buffer.from(Y.encodeStateAsUpdate(spaceDoc));
  // It has no place in the note, so other devices could never read the rest.
  assert.throws(() => ghost.set('xywh', '[0,0,1,1]'));
  assert.ok(before.equals(Y.encodeStateAsUpdate(spaceDoc)));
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

for (const undo of ['step', 'merge']) {
  test(`a listener that keeps data up to date with "${undo}" leaves Redo to the user`, async t => {
    const { doc, block, type, history, text } = await open(t);
    const records = doc.records(block);
    doc.onDidChange(({ self }) => {
      if (!self) {
        doc.transact(
          () => records.set('length', doc.block(block).text.length),
          {
            undo,
          }
        );
      }
    });
    type('!');
    history.undo();
    history.undo();
    assert.equal(text().toString(), 'Hello');
    assert.equal(records.get('length'), 5);
    for (let i = 0; i < 6; i++) {
      history.redo();
      assert.equal(text().toString(), 'Hello!');
      assert.equal(records.get('length'), 6);
      history.undo();
      assert.equal(text().toString(), 'Hello');
      assert.equal(records.get('length'), 5);
      assert.equal(history.undoStack.length, 0);
      // The user's step and the plugin's first one.
      assert.equal(history.redoStack.length, 2);
    }
  });
}

test('a listener that answers only Undo or Redo keeps its records and both stacks', async t => {
  const { doc, block, binding, type, history, text, spaceDoc } = await open(t);
  // Another editor of the same note has steps of its own.
  const second = new Y.UndoManager(spaceDoc.getMap('blocks'), {
    trackedOrigins: new Set(['second']),
  });
  t.after(binding.attach(spaceDoc, second));
  spaceDoc.transact(() => text().insert(0, '>'), 'second');
  second.undo();
  const records = doc.records(block);
  const listener = doc.onDidChange(({ source }) => {
    if (source === 'undo' || source === 'redo') {
      doc.transact(() => records.set(source, true));
    }
  });
  type('!');
  history.undo();
  assert.equal(text().toString(), 'Hello');
  assert.deepEqual(records.entries(), { undo: true });
  history.redo();
  assert.equal(text().toString(), 'Hello!');
  assert.deepEqual(records.entries(), { undo: true, redo: true });
  assert.equal(history.undoStack.length, 1);
  assert.equal(history.redoStack.length, 0);
  assert.equal(second.undoStack.length, 0);
  assert.equal(second.redoStack.length, 1);
  listener.dispose();
  // Outside such a listener, writes are steps again.
  doc.transact(() => records.set('later', 1));
  assert.equal(history.undoStack.length, 2);
  second.destroy();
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

test('a failing listener that adds blocks does not answer itself, and nothing of it stays', async t => {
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
  // A write that failed is not a change, so nobody hears of it.
  assert.equal(count, 1);
  assert.match(errors.mock.calls.at(-1).arguments.at(-1).message, /failed/);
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
    assert.equal(spaceDoc.getMap('blocks').size, size);
    spaceDoc.on('beforeObserverCalls', ({ origin }) => {
      if (origin === id) {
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
