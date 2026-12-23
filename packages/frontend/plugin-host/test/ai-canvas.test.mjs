import assert from 'node:assert/strict';
import { test } from 'node:test';

import { canvasFixture } from './canvas-fixture.mjs';
import { loadModule, Y } from './load-module.mjs';

const { prepareAIEdit } = await loadModule('../src/ai-edits.ts');

async function setup(context) {
  const state = await canvasFixture();
  context.after(() => state.dispose());
  state.view.mode = 'edgeless';
  state.gfx.layer.generateIndex = () => 'a0';
  state.binding.docPermission = async () => () => true;
  const elements = state.store.spaceDoc.getMap('elements');
  const models = new Map();
  const locked = new Set();
  const getModel = id => {
    const data = elements.get(id);
    if (!data) return null;
    let model = models.get(id);
    if (!model || model.yMap !== data) {
      model = {
        id,
        yMap: data,
        type: data.get('type'),
        get xywh() {
          return data.get('xywh');
        },
        isLocked: () => locked.has(id),
      };
      models.set(id, model);
    }
    return model;
  };
  state.gfx.surface.store = state.store;
  state.gfx.surface.getElementById = getModel;
  state.gfx.getElementById = getModel;
  let staged = 0;
  let failAt = Infinity;
  state.gfx.surface.createElementData = (props, id) => {
    if (++staged === failAt)
      throw new Error('Native factory rejected this element');
    return new Y.Map(Object.entries({ id, rotate: 0, ...props }));
  };
  state.history.addToScope(elements);
  const plan = {
    summary: 'Create a connected diagram',
    operations: [
      {
        type: 'canvas.connector',
        key: 'edge',
        source: { key: 'start' },
        target: { key: 'finish' },
        mode: 'orthogonal',
      },
      {
        type: 'canvas.shape',
        key: 'start',
        shape: 'rect',
        bounds: [0, 0, 120, 80],
        text: 'Start 🌏',
        filled: true,
      },
      {
        type: 'canvas.shape',
        key: 'finish',
        shape: 'diamond',
        bounds: [250, 0, 120, 80],
        text: 'Finish',
      },
    ],
  };
  const prepare = (value = plan, signal = new AbortController().signal) =>
    prepareAIEdit(state.binding, 'reviewed-ai')(
      {
        account: 'account',
        workspaceId: 'notes',
        docId: 'note',
        sessionId: 'session',
        clientId: 'client',
        editorStateId: 'state',
      },
      value,
      signal
    );
  const addExisting = () => {
    elements.set(
      'existing',
      new Y.Map(
        Object.entries({
          id: 'existing',
          type: 'shape',
          shapeType: 'ellipse',
          xywh: '[500,0,120,80]',
          text: new Y.Text('Existing'),
        })
      )
    );
    state.history.clear();
    return 'existing';
  };
  return {
    ...state,
    elements,
    locked,
    prepare,
    plan,
    addExisting,
    staged: () => staged,
    failAt: value => {
      failAt = value;
    },
  };
}

test('canvas batches stage native data without writes and apply all forward references in one transaction', async context => {
  const state = await setup(context);
  const updates = [];
  state.store.spaceDoc.on('update', update => updates.push(update));
  const prepared = await state.prepare();
  context.after(() => prepared.dispose());
  assert.equal(state.elements.size, 0);
  assert.equal(updates.length, 0);
  assert.equal(state.history.undoStack.length, 0);
  assert.equal(state.staged(), 3);
  assert.equal(prepared.preview.diagram.shapes.length, 2);
  assert.equal(prepared.preview.diagram.connectors.length, 1);
  state.plan.operations[1].text = 'Unreviewed change';
  const peer = new Y.Doc();
  context.after(() => peer.destroy());
  Y.applyUpdate(peer, Y.encodeStateAsUpdate(state.store.spaceDoc));
  state.store.spaceDoc.on('update', update => Y.applyUpdate(peer, update));
  prepared.apply();
  assert.equal(updates.length, 1);
  assert.equal(state.elements.size, 3);
  const edge = [...state.elements.values()].find(
    data => data.get('type') === 'connector'
  );
  const source = state.elements.get(edge.get('source').id);
  const target = state.elements.get(edge.get('target').id);
  assert.equal(source.get('text').toString(), 'Start 🌏');
  assert.equal(target.get('text').toString(), 'Finish');
  assert.equal(edge.get('mode'), 1);
  assert.deepEqual(edge.get('source').position, [1, 0.5]);
  assert.equal(
    new Set([...state.elements.values()].map(data => data.get('index'))).size,
    3
  );
  assert.deepEqual(peer.getMap('elements').toJSON(), state.elements.toJSON());
  assert.equal(state.history.undoStack.length, 1);
  assert.throws(() => prepared.apply(), { code: 'conflict' });
  state.history.undo();
  assert.equal(state.elements.size, 0);
  assert.equal(peer.getMap('elements').size, 0);
  state.history.redo();
  assert.equal(state.elements.size, 3);
  assert.deepEqual(peer.getMap('elements').toJSON(), state.elements.toJSON());
});

test('factory failure after earlier native drafts never partially applies a batch', async context => {
  const state = await setup(context);
  state.failAt(3);
  await assert.rejects(state.prepare(), /factory rejected/);
  assert.equal(state.elements.size, 0);
  assert.equal(state.history.undoStack.length, 0);
});

test('invalid geometry, duplicate keys and unsupported operations reject before native staging', async context => {
  const state = await setup(context);
  for (const plan of [
    {
      ...state.plan,
      operations: [
        { ...state.plan.operations[1], bounds: [0, 0, Infinity, 80] },
      ],
    },
    {
      ...state.plan,
      operations: [{ ...state.plan.operations[1], bounds: [0, 0, -1, 80] }],
    },
    {
      ...state.plan,
      operations: [state.plan.operations[1], state.plan.operations[1]],
    },
    {
      ...state.plan,
      operations: [{ ...state.plan.operations[1], script: 'arbitrary' }],
    },
  ]) {
    await assert.rejects(state.prepare(plan), { code: 'invalid_request' });
  }
  assert.equal(state.staged(), 0);
  assert.equal(state.elements.size, 0);
});

test('missing, self-connected and connector endpoints cannot produce a proposal', async context => {
  const state = await setup(context);
  for (const target of [
    { key: 'missing' },
    { key: 'start' },
    { key: 'edge' },
  ]) {
    const plan = {
      ...state.plan,
      operations: [
        { ...state.plan.operations[0], target },
        ...state.plan.operations.slice(1),
      ],
    };
    await assert.rejects(state.prepare(plan), { code: 'invalid_request' });
  }
  assert.equal(state.elements.size, 0);
});

test('existing endpoints must stay unlocked and attached to the same canvas', async context => {
  const state = await setup(context);
  const existing = state.addExisting();
  state.plan.operations[0].target = { id: existing };
  state.locked.add(existing);
  await assert.rejects(state.prepare(), { code: 'permission_denied' });
  state.locked.delete(existing);
  const prepared = await state.prepare();
  context.after(() => prepared.dispose());
  assert(
    prepared.preview.diagram.shapes.some(
      shape => shape.existing && shape.id === existing
    )
  );
  state.locked.add(existing);
  assert.throws(() => prepared.apply(), { code: 'conflict' });
  assert.equal(state.elements.size, 1);
  assert.equal(state.history.undoStack.length, 0);
});

test('closed, read-only and cross-document canvases reject without writes', async context => {
  const state = await setup(context);
  state.view.mode = 'page';
  // Outside the canvas, its elements come from the store. This one has none.
  state.store.getModelsByFlavour = () => [];
  await assert.rejects(state.prepare(), { code: 'unavailable' });
  state.view.mode = 'edgeless';
  state.store.readonly = true;
  await assert.rejects(state.prepare(), { code: 'permission_denied' });
  state.store.readonly = false;
  const foreign = new Y.Doc();
  context.after(() => foreign.destroy());
  state.gfx.surface.elements.getValue = () => foreign.getMap('elements');
  await assert.rejects(state.prepare(), { code: 'unavailable' });
  assert.equal(state.elements.size, 0);
  assert.equal(foreign.getMap('elements').size, 0);
});

test('mixed text and canvas edits prevalidate every operation before mutating either surface', async context => {
  const state = await setup(context);
  state.blocks.set(
    'paragraph',
    new Y.Map([
      ['sys:flavour', 'affine:paragraph'],
      ['prop:text', new Y.Text('Before')],
    ])
  );
  state.store.getParent = () => undefined;
  state.history.clear();
  state.plan.operations.push({
    type: 'text.replace',
    blockId: 'paragraph',
    start: 0,
    expected: 'Before',
    replacement: 'After',
  });
  const prepared = await state.prepare();
  context.after(() => prepared.dispose());
  prepared.apply();
  assert.equal(state.elements.size, 3);
  assert.equal(
    state.blocks.get('paragraph').get('prop:text').toString(),
    'After'
  );
  assert.equal(state.history.undoStack.length, 1);
  state.history.undo();
  assert.equal(state.elements.size, 0);
  assert.equal(
    state.blocks.get('paragraph').get('prop:text').toString(),
    'Before'
  );
  state.plan.operations.at(-1).blockId = 'missing';
  await assert.rejects(state.prepare(), { code: 'invalid_request' });
  assert.equal(state.elements.size, 0);
});
