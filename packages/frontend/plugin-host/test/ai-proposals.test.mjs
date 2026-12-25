import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { createHost, fixture, id, memory } from './host-fixture.mjs';
import { loadModule, Y } from './load-module.mjs';

const { prepareAIEdit } = await loadModule('../src/ai-edits.ts');
const { PluginError } = await loadModule('../src/errors.ts');
const string = maxLength => ({ type: 'string', maxLength });
const object = properties => ({
  type: 'object',
  properties,
  required: Object.keys(properties),
  additionalProperties: false,
});
const outputSchema = object({
  summary: string(400),
  operations: {
    type: 'array',
    maxItems: 32,
    items: object({
      type: { ...string(20), enum: ['text.replace'] },
      blockId: string(256),
      start: { type: 'integer', minimum: 0 },
      expected: string(16384),
      replacement: string(16384),
    }),
  },
});

async function setup(context, options = {}) {
  const storage = memory();
  const reviews = [];
  const runtime = createHost({
    storage,
    aiEdits: async (...args) => {
      const prepared = await prepareAIEdit(
        runtime.binding,
        'reviewed-ai'
      )(...args);
      if (options.holdPreparation) await options.holdPreparation.promise;
      return prepared;
    },
    aiReview: (state, preview, controls) => {
      reviews.push({ state, preview, controls });
      return { dispose() {} };
    },
  });
  runtime.account = 'account';
  runtime.aiAccount = 'account';
  const rootYDoc = new Y.Doc();
  const doc = new Y.Doc();
  const blocks = doc.getMap('blocks');
  const text = new Y.Text('Hello world 🌏');
  blocks.set(
    'block',
    new Y.Map([
      ['sys:flavour', 'affine:paragraph'],
      ['prop:text', text],
    ])
  );
  blocks.set(
    'other',
    new Y.Map([
      ['sys:flavour', 'affine:paragraph'],
      ['prop:text', new Y.Text('Unrelated')],
    ])
  );
  const workspace = {
    id: 'workspace',
    rootYDoc,
    docCollection: {
      docs: new Map([['doc', { loaded: true, spaceDoc: doc }]]),
      meta: { getDocMeta: () => ({ title: 'Document' }) },
      slots: { docListUpdated: { subscribe: () => ({ unsubscribe() {} }) } },
    },
    engine: { doc: { waitForDocLoaded: async () => {} } },
  };
  const store = {
    spaceDoc: doc,
    readonly: false,
    getBlock: () => ({ model: {} }),
    getParent: () => undefined,
  };
  const editor = { store, isConnected: true };
  runtime.binding.editor = () => ({ store, Text: Y.Text });
  runtime.binding.view = () => ({ host: editor, mode: 'page' });
  runtime.binding.docPermission = async () => () => true;
  runtime.binding.set(workspace, 'doc');
  const history = new Y.UndoManager(blocks);
  const detach = runtime.binding.attach(doc, history);
  const source = fixture(
    id,
    { capabilities: ['ai.tools', 'workspace.write'] },
    { activate: value => value }
  );
  source.savedApproval = source.approval;
  storage.setItem(`enabled:${id}`, source.approval);
  await runtime.load([source]);
  await runtime.start();
  const plugin = await runtime.activate(id);
  const plan = options.plan ?? {
    summary: 'Replace one word',
    operations: [
      {
        type: 'text.replace',
        blockId: 'block',
        start: 6,
        expected: 'world',
        replacement: 'friend',
      },
    ],
  };
  const registration = plugin.ai.registerTool({
    id: 'edit',
    kind: 'propose-edit',
    description: 'Propose a text replacement',
    inputSchema: object({}),
    outputSchema,
    run: () => plan,
  });
  const identity = {
    account: 'account',
    workspaceId: 'workspace',
    docId: 'doc',
    sessionId: 'session',
    clientId: 'client',
    editorStateId: 'state',
  };
  const controller = new AbortController();
  let current = true;
  const descriptor = runtime.ai.list(identity)[0];
  const invoke = async () => {
    return runtime.ai.invoke(
      {
        ...identity,
        signal: controller.signal,
        requestId: crypto.randomUUID(),
        current: () => current,
      },
      descriptor.id,
      descriptor.revision,
      {}
    );
  };
  context.after(() => {
    runtime.proposals.cancel('client', 'session');
    for (const entry of runtime.entries.values()) entry.lifetime.dispose();
    runtime.binding.set();
    detach();
    history.destroy();
    rootYDoc.destroy();
    doc.destroy();
  });
  return {
    runtime,
    text,
    doc,
    blocks,
    history,
    reviews,
    source,
    storage,
    invoke,
    registration,
    controller,
    store,
    editor,
    workspace,
    plan,
    staleSelection: () => {
      current = false;
    },
  };
}

test('proposals are inert, exact, single-use and one undoable peer-convergent transaction', async context => {
  const state = await setup(context);
  const peer = new Y.Doc();
  context.after(() => peer.destroy());
  Y.applyUpdate(peer, Y.encodeStateAsUpdate(state.doc));
  const updates = [];
  state.doc.on('update', update => {
    updates.push(update);
    Y.applyUpdate(peer, update);
  });
  const proposal = await state.invoke();
  assert.equal(state.text.toString(), 'Hello world 🌏');
  assert.equal(state.history.undoStack.length, 0);
  assert.equal(state.reviews.length, 0);
  assert.equal(proposal.status, 'pending');
  assert.deepEqual(proposal.changes, [
    { target: 'block', before: 'Hello world 🌏', after: 'Hello friend 🌏' },
  ]);
  state.plan.operations[0].replacement = 'unreviewed';
  state.runtime.proposals.review(proposal.proposalId);
  assert.equal(state.reviews.length, 1);
  assert.equal(state.text.toString(), 'Hello world 🌏');
  const review = state.reviews[0];
  assert.equal(review.state.owner.id, id);
  assert.equal(review.preview.document.id, 'doc');
  await Promise.all([review.controls.confirm(), review.controls.confirm()]);
  assert.equal(
    state.runtime.proposals.state(proposal.proposalId).status,
    'applied'
  );
  assert.equal(state.text.toString(), 'Hello friend 🌏');
  assert.equal(updates.length, 1);
  assert.equal(state.history.undoStack.length, 1);
  assert.equal(
    peer.getMap('blocks').get('block').get('prop:text').toString(),
    state.text.toString()
  );
  state.history.undo();
  assert.equal(state.text.toString(), 'Hello world 🌏');
  state.history.redo();
  assert.equal(state.text.toString(), 'Hello friend 🌏');
  await review.controls.confirm();
  assert.equal(state.history.undoStack.length, 1);
});

test('all operations validate before any text changes', async context => {
  const state = await setup(context);
  state.plan.operations.push({
    type: 'text.replace',
    blockId: 'missing',
    start: 0,
    expected: 'old',
    replacement: 'new',
  });
  await assert.rejects(state.invoke(), { code: 'invalid_request' });
  assert.equal(state.text.toString(), 'Hello world 🌏');
  assert.equal(state.history.undoStack.length, 0);
  assert.equal(state.reviews.length, 0);
});

test('oversized source blocks reject before allocating a full preview', async context => {
  const state = await setup(context);
  state.text.insert(0, 'x'.repeat(60_001));
  const length = state.text.length;
  await assert.rejects(state.invoke(), { code: 'limit_exceeded' });
  assert.equal(state.text.length, length);
  assert.equal(state.reviews.length, 0);
});

test('text batches reject overlapping ranges and split Unicode characters', async context => {
  const state = await setup(context);
  state.plan.operations.push({
    type: 'text.replace',
    blockId: 'block',
    start: 7,
    expected: 'orl',
    replacement: 'x',
  });
  await assert.rejects(state.invoke(), { code: 'invalid_request' });
  state.plan.operations = [
    {
      type: 'text.replace',
      blockId: 'block',
      start: 12,
      expected: '\ud83c',
      replacement: 'x',
    },
  ];
  await assert.rejects(state.invoke(), { code: 'invalid_request' });
  assert.equal(state.text.toString(), 'Hello world 🌏');
});

test('locked blocks, missing write permissions and shared documents cannot produce writable proposals', async context => {
  const state = await setup(context);
  state.blocks.get('block').set('prop:locked', true);
  await assert.rejects(state.invoke(), { code: 'permission_denied' });
  state.blocks.get('block').delete('prop:locked');
  state.runtime.binding.docPermission = undefined;
  await assert.rejects(state.invoke(), { code: 'permission_denied' });
  state.runtime.binding.docPermission = async () => () => true;
  state.workspace.openOptions = { isSharedMode: true };
  await assert.rejects(state.invoke(), { code: 'tool_unavailable' });
  assert.equal(state.text.toString(), 'Hello world 🌏');
});

for (const [name, happen] of [
  // The bridge calls all of these a change of the editor's state.
  ['focus, selection and viewport changes', state => state.staleSelection()],
  [
    'an unrelated edit',
    state => state.blocks.get('other').get('prop:text').insert(0, 'Mine '),
  ],
  [
    'an unrelated edit by someone else',
    state => {
      const peer = new Y.Doc();
      Y.applyUpdate(peer, Y.encodeStateAsUpdate(state.doc));
      peer.getMap('blocks').get('other').get('prop:text').insert(0, 'Mine ');
      Y.applyUpdate(state.doc, Y.encodeStateAsUpdate(peer), 'remote');
      peer.destroy();
    },
  ],
]) {
  test(`a proposal can still be applied after ${name}`, async context => {
    const state = await setup(context);
    const { proposalId } = await state.invoke();
    happen(state);
    await delay(300);
    assert.equal(state.runtime.proposals.state(proposalId).status, 'pending');
    state.runtime.proposals.review(proposalId);
    happen(state);
    await delay(300);
    assert.equal(state.runtime.proposals.state(proposalId).status, 'reviewing');
    await state.reviews[0].controls.confirm();
    assert.equal(state.runtime.proposals.state(proposalId).status, 'applied');
    assert.equal(state.text.toString(), 'Hello friend 🌏');
  });
}

test('the editor has to be as the model saw it until the proposal is made', async context => {
  const held = Promise.withResolvers();
  const state = await setup(context, { holdPreparation: held });
  const pending = state.invoke();
  await delay(0);
  state.staleSelection();
  held.resolve();
  await assert.rejects(pending, { code: 'stale_context' });
});

for (const code of ['offline', 'timeout', 'unavailable']) {
  test(`Apply can be repeated when the session check fails with ${code}`, async context => {
    const state = await setup(context);
    const { proposalId } = await state.invoke();
    state.runtime.proposals.review(proposalId);
    state.source.checkSession = async () => {
      throw new PluginError(code, 'Could not check your session.');
    };
    const { controls } = state.reviews[0];
    await controls.confirm();
    const waiting = state.runtime.proposals.state(proposalId);
    assert.equal(waiting.status, 'reviewing');
    assert.equal(waiting.notice, code === 'timeout' ? 'timeout' : 'offline');
    assert.equal(state.text.toString(), 'Hello world 🌏');
    assert.equal(state.history.undoStack.length, 0);
    state.source.checkSession = async () => {};
    await Promise.all([controls.confirm(), controls.confirm()]);
    const applied = state.runtime.proposals.state(proposalId);
    assert.equal(applied.status, 'applied');
    assert.equal(applied.notice, undefined);
    assert.equal(state.text.toString(), 'Hello friend 🌏');
    assert.equal(state.history.undoStack.length, 1);
  });
}

test('another account at Apply ends the proposal for good', async context => {
  const state = await setup(context);
  const { proposalId } = await state.invoke();
  state.runtime.proposals.review(proposalId);
  state.source.checkSession = async () => {
    throw new PluginError('stale', 'Session changed. Reload to retry.');
  };
  await state.reviews[0].controls.confirm();
  assert.equal(state.runtime.proposals.state(proposalId).status, 'stale');
  state.source.checkSession = async () => {};
  await state.reviews[0].controls.confirm();
  assert.equal(state.text.toString(), 'Hello world 🌏');
});

for (const change of [
  'target',
  'account',
  'permission',
  'approval',
  'installation',
  'editor',
  'readonly',
  'tool',
]) {
  test(`proposals become stale after ${change} changes`, async context => {
    const state = await setup(context);
    const proposal = await state.invoke();
    state.runtime.proposals.review(proposal.proposalId);
    if (change === 'target') state.text.insert(0, 'Oh, ');
    if (change === 'account') state.runtime.aiAccount = 'different';
    if (change === 'permission')
      state.runtime.binding.docPermission = async () => () => false;
    if (change === 'approval')
      state.storage.setItem(`enabled:${id}`, 'revoked');
    if (change === 'installation')
      state.storage.setItem(`installation:${id}`, 'updated');
    if (change === 'editor') state.editor.isConnected = false;
    if (change === 'readonly') state.store.readonly = true;
    if (change === 'tool') state.registration.dispose();
    const previousUndoEntries = state.history.undoStack.length;
    const before = state.text.toString();
    await state.reviews[0].controls.confirm();
    assert.equal(state.text.toString(), before);
    assert.equal(state.history.undoStack.length, previousUndoEntries);
    if (change !== 'account')
      assert.equal(
        state.runtime.proposals.state(proposal.proposalId).status,
        'stale'
      );
  });
}

test('Stop and rejection invalidate both unopened and reviewed proposals', async context => {
  const state = await setup(context);
  const first = await state.invoke();
  state.runtime.proposals.cancel('client', 'session');
  state.runtime.proposals.review(first.proposalId);
  assert.equal(state.reviews.length, 0);
  assert.equal(
    state.runtime.proposals.state(first.proposalId).status,
    'rejected'
  );
  const second = await state.invoke();
  state.runtime.proposals.review(second.proposalId);
  state.reviews[0].controls.reject();
  await state.reviews[0].controls.confirm();
  assert.equal(state.text.toString(), 'Hello world 🌏');
  assert.equal(
    state.runtime.proposals.state(second.proposalId).status,
    'rejected'
  );
});

test('nonoverlapping multi-block edits preserve unrelated formatting and group Undo', async context => {
  const state = await setup(context);
  state.text.format(0, 5, { bold: true });
  state.history.clear();
  state.plan.operations.push({
    type: 'text.replace',
    blockId: 'other',
    start: 0,
    expected: 'Unrelated',
    replacement: 'Second change',
  });
  const proposal = await state.invoke();
  state.runtime.proposals.review(proposal.proposalId);
  await state.reviews[0].controls.confirm();
  assert.deepEqual(state.text.toDelta(), [
    { insert: 'Hello', attributes: { bold: true } },
    { insert: ' friend 🌏' },
  ]);
  assert.equal(
    state.blocks.get('other').get('prop:text').toString(),
    'Second change'
  );
  assert.equal(state.history.undoStack.length, 1);
  state.history.undo();
  assert.equal(state.text.toString(), 'Hello world 🌏');
  assert.equal(
    state.blocks.get('other').get('prop:text').toString(),
    'Unrelated'
  );
});

test('permission revalidation cannot apply after a late Stop', async context => {
  const state = await setup(context);
  const proposal = await state.invoke();
  state.runtime.proposals.review(proposal.proposalId);
  const waiting = Promise.withResolvers();
  state.runtime.binding.docPermission = () => waiting.promise;
  const applying = state.reviews[0].controls.confirm();
  await delay(0);
  state.runtime.proposals.cancel('client', 'session');
  await applying;
  waiting.resolve(() => true);
  await delay(0);
  assert.equal(state.text.toString(), 'Hello world 🌏');
  assert.equal(
    state.runtime.proposals.state(proposal.proposalId).status,
    'rejected'
  );
});

test('a confirmation that times out writes nothing, even if its session check resolves later', async context => {
  const state = await setup(context);
  const proposal = await state.invoke();
  state.runtime.proposals.review(proposal.proposalId);
  const validation = Promise.withResolvers();
  state.source.checkSession = () => validation.promise;
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const applying = state.reviews[0].controls.confirm();
  context.mock.timers.tick(5001);
  await applying;
  context.mock.timers.reset();
  const waiting = state.runtime.proposals.state(proposal.proposalId);
  assert.equal(waiting.status, 'reviewing');
  assert.equal(waiting.notice, 'timeout');
  validation.resolve();
  await delay(0);
  assert.equal(state.text.toString(), 'Hello world 🌏');
  assert.equal(state.history.undoStack.length, 0);
  await state.reviews[0].controls.confirm();
  assert.equal(state.text.toString(), 'Hello friend 🌏');
  assert.equal(state.history.undoStack.length, 1);
});

test('expired proposals and capacity limits cannot be bypassed by repeated review', async context => {
  const state = await setup(context);
  const proposals = [];
  for (let index = 0; index < 8; index++) proposals.push(await state.invoke());
  await assert.rejects(state.invoke(), { code: 'busy' });
  const future = Date.now() + 300_001;
  context.mock.method(Date, 'now', () => future);
  for (const proposal of proposals) {
    state.runtime.proposals.review(proposal.proposalId);
    assert.equal(
      state.runtime.proposals.state(proposal.proposalId).status,
      'expired'
    );
  }
  assert.equal(state.reviews.length, 0);
  assert.equal(state.text.toString(), 'Hello world 🌏');
});

test('cancelled preparation disposes its document watcher and never publishes a late proposal', async context => {
  const held = Promise.withResolvers();
  const state = await setup(context, { holdPreparation: held });
  const baseline = state.doc._observers.get('update')?.size ?? 0;
  const pending = state.invoke();
  await delay(0);
  state.controller.abort();
  await assert.rejects(pending, { code: 'cancelled' });
  held.resolve();
  await delay(0);
  assert.equal(state.doc._observers.get('update')?.size ?? 0, baseline);
  assert.equal(state.reviews.length, 0);
  assert.equal(state.text.toString(), 'Hello world 🌏');
});

test('finished proposals release editor, owner and input references while retaining only bounded status history', async context => {
  const state = await setup(context);
  const baseline = state.doc._observers.get('update')?.size ?? 0;
  for (let index = 0; index < 70; index++) {
    const proposal = await state.invoke();
    state.runtime.proposals.cancel('client', 'session');
    const retained = state.runtime.proposals.records.get(proposal.proposalId);
    assert.equal(retained.pending, undefined);
    assert.equal(retained.panel, undefined);
  }
  assert(state.runtime.proposals.records.size <= 64);
  assert.equal(state.runtime.proposals.monitor, undefined);
  assert.equal(state.doc._observers.get('update')?.size ?? 0, baseline);
});

test('a chat still knows after a reload how its proposals ended', async context => {
  const state = await setup(context);
  const first = await state.invoke();
  state.runtime.proposals.review(first.proposalId);
  await state.reviews[0].controls.confirm();
  state.history.undo();
  const second = await state.invoke();
  state.runtime.proposals.review(second.proposalId);
  state.reviews[1].controls.reject();
  const open = await state.invoke();
  assert.deepEqual(
    state.runtime.proposals.ofSession('session').map(({ status }) => status),
    ['applied', 'rejected', 'pending']
  );

  const reloaded = createHost({
    storage: state.storage,
    aiEdits: () => {},
    aiReview: () => {},
  });
  reloaded.aiAccount = 'account';
  const { proposals } = reloaded;
  assert.equal(proposals.state(first.proposalId), undefined);
  assert.equal(proposals.outcome(first.proposalId), 'applied');
  assert.equal(proposals.outcome(second.proposalId), 'rejected');
  // It was open when the page closed, so nothing of it was done.
  assert.equal(proposals.outcome(open.proposalId), 'expired');
  assert.deepEqual(proposals.ofSession('session'), [
    { id: first.proposalId, status: 'applied' },
    { id: second.proposalId, status: 'rejected' },
    { id: open.proposalId, status: 'expired' },
  ]);
  assert.deepEqual(proposals.ofSession('another'), []);
  reloaded.aiAccount = 'another';
  assert.equal(proposals.outcome(first.proposalId), undefined);
  // Only how it ended is saved, and nothing of the note or the plan.
  assert(!state.storage.getItem('ai-outcomes').includes('friend'));
});

test('a page that closes while it applies a proposal leaves it uncertain', async context => {
  const state = await setup(context);
  const { proposalId } = await state.invoke();
  const { proposals } = state.runtime;
  proposals.review(proposalId);
  let during;
  const { save } = proposals.outcomes;
  proposals.outcomes.save = function (outcome) {
    save.call(this, outcome);
    if (outcome.status === 'applying') {
      during = [
        this.get(proposalId, 'account'),
        this.ofSession('session', 'account'),
      ];
    }
  };
  await state.reviews[0].controls.confirm();
  assert.deepEqual(during, [undefined, []]);
  assert.equal(proposals.outcome(proposalId), 'applied');

  state.history.undo();
  // Without room for the new status the older one must not stay.
  const { proposalId: second } = await state.invoke();
  const { setItem } = state.storage;
  state.storage.setItem = (key, value) => {
    if (value.includes('applying') || value.includes('stale')) {
      throw new Error('full');
    }
    setItem.call(state.storage, key, value);
  };
  assert.equal(proposals.outcome(second), 'expired');
  proposals.outcomes.save({
    id: second,
    account: 'account',
    sessionId: 'session',
    status: 'applying',
  });
  assert.equal(proposals.outcome(second), undefined);
});

test('leaving the chat or the note ends a proposal, opening its dialog does not', async context => {
  const state = await setup(context);
  const first = await state.invoke();
  state.runtime.proposals.review(first.proposalId);
  // A dialog takes the focus away from the editor.
  state.staleSelection();
  await delay(300);
  const { proposals } = state.runtime;
  assert.equal(proposals.state(first.proposalId).status, 'reviewing');
  proposals.cancel('another-answer', 'session');
  assert.equal(proposals.state(first.proposalId).status, 'reviewing');
  proposals.endSession('session');
  assert.equal(proposals.state(first.proposalId).status, 'stale');
  await state.reviews[0].controls.confirm();
  assert.equal(state.text.toString(), 'Hello world 🌏');
});
