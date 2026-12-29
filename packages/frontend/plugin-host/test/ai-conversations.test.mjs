import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';

import { app } from './documents-fixture.mjs';
import { setupWorkbench } from './workbench-navigation-fixture.mjs';

const grant = 'ai.conversations',
  read = 'notes.read';
const denied = { code: 'permission_denied' },
  stale = { code: 'stale' },
  invalid = { code: 'invalid' },
  unavailable = { code: 'unavailable' };
const question = { role: 'user', text: 'Question · پرسش' },
  answer = { role: 'assistant', text: 'Answer · پاسخ' };
const sent = () => [
  {
    id: 'ask',
    role: 'user',
    content: question.text,
    attachments: ['Private attachment'],
  },
  { id: 'secret', role: 'tool', content: 'Tool output' },
  {
    id: 'reply',
    role: 'assistant',
    content: 'Private fallback',
    streamObjects: [
      { type: 'reasoning', textDelta: 'Hidden details' },
      { type: 'text-delta', textDelta: 'Answer' },
      { type: 'tool-call', input: 'Private tool call' },
      { type: 'text-delta', textDelta: ' · پاسخ' },
    ],
  },
];

async function setup(t, cloud = false) {
  const reviews = [],
    views = new Set(),
    access = new Set(),
    reopened = [],
    copies = [];
  const state = {
    choice: 'all',
    approved: true,
    visible: true,
    history: 0,
    picked: 0,
    messages: sent(),
  };
  const update = () => views.forEach(fn => fn());
  const native = {
    current() {
      if (!state.visible) return;
      const { target, messages, pending } = state;
      return {
        target,
        messages,
        pending,
        current: () =>
          state.visible &&
          state.target === target &&
          state.messages === messages,
      };
    },
    watchView(changed) {
      views.add(changed);
      changed();
      return () => views.delete(changed);
    },
    watchAccess(close) {
      access.add(close);
      return () => access.delete(close);
    },
    validate() {
      if (state.invalid) throw new Error('Private provider error');
    },
    async history() {
      state.history++;
      await state.beforeHistory?.();
      return {
        ...state.target,
        messages: state.saved ?? state.messages,
        ...state.patch,
      };
    },
    async choose() {
      state.picked++;
      await state.beforeChoice?.();
      return state.choice;
    },
    async reveal(target, messageId, signal, authorize) {
      await state.beforeReveal?.();
      await authorize();
      signal.throwIfAborted();
      reopened.push({ target, messageId });
      state.visible = true;
      update();
    },
  };
  const s = await setupWorkbench(t, cloud, [grant, read, 'workspace.write'], {
    hostOptions: {
      aiConversations: async account => {
        assert.equal(account, 'alice');
        return native;
      },
      confirmChange: async review => {
        reviews.push(review);
        await state.beforeConfirm?.();
        return state.approved;
      },
    },
  });
  s.host.aiAccount = 'alice';
  s.server.access.permissions.Workspace_Copilot = true;
  s.server.policy.enableAi = true;
  const id = await s.ctx.docs.create(s.ws, { title: 'Private note' });
  state.target = {
    workspaceId: s.ws.id,
    docId: id,
    panelDocId: id,
    sessionId: 'private-id',
  };
  s.binding.permission = async (workspace, action, key, fresh) => {
    assert.equal(workspace, s.workspace);
    if (action === 'Workspace_CreateDoc') return true;
    assert.equal(action, 'Doc_Copy');
    assert.equal(fresh, 'fresh');
    copies.push(key);
    return key !== state.denied;
  };
  const choose = options => s.ctx.conversations.choose(s.ws, options);
  const clean = () => {
    assert.equal(access.size, 0);
    assert.equal(views.size, 0);
  };
  return {
    ...s,
    choose,
    state,
    update,
    clean,
    reopened,
    copies,
    access,
    views,
    reviews,
    id,
  };
}

test('the approved conversation contains bounded visible text alone, with no raw history or mutable fields', async t => {
  const s = await setup(t);
  assert(s.ctx.env.supports('ai-conversations'));
  const handle = await s.choose();
  assert.equal(handle.kind, 'conversation');
  assert.deepEqual(handle.messages, [question, answer]);
  assert.deepEqual(Object.keys(handle).sort(), [
    'dispose',
    'kind',
    'messages',
    'onDidChange',
    'reopen',
    'signal',
  ]);
  assert(
    Object.isFrozen(handle) &&
      Object.isFrozen(handle.messages) &&
      Object.isFrozen(handle.messages[0])
  );
  assert.equal(s.reviews[0].kind, 'ai-conversation');
  assert.deepEqual(s.reviews[0].messages, [question, answer]);
  assert.equal(s.state.history, 2);
  handle.dispose();
  assert(handle.signal.aborted);
  s.clean();
});

test('one approved message is the exact review and reopen target', async t => {
  const s = await setup(t, true);
  s.state.choice = 1;
  const handle = await s.choose();
  assert.equal(handle.kind, 'message');
  assert.deepEqual(handle.messages, [answer]);
  assert.deepEqual(s.reviews[0].messages, [answer]);
  assert.deepEqual(s.copies, [s.id, s.id]);
  await handle.reopen();
  assert.deepEqual(s.reopened, [
    { target: s.state.target, messageId: 'reply' },
  ]);
  assert.equal(s.state.history, 4);
  handle.dispose();
  await assert.rejects(handle.reopen());
  s.clean();
});

test('unsigned, no mounted chat, invalid options and denied grants never reach the picker', async t => {
  const s = await setup(t);
  s.host.aiAccount = undefined;
  await assert.rejects(s.choose(), unavailable);
  s.host.aiAccount = 'alice';
  s.state.visible = false;
  await assert.rejects(s.choose(), unavailable);
  for (const request of [null, { sessionId: 'private-id' }, { signal: {} }])
    await assert.rejects(s.choose(request), invalid);
  for (const name of [grant, read]) {
    s.grant(name, false);
    await assert.rejects(s.choose(), denied);
    s.grant(name, true);
  }
  assert.equal(s.state.picked, 0);
  s.clean();
});

test('declining either stage and aborting during the picker release both observers and block duplicate review', async t => {
  const s = await setup(t);
  s.state.choice = null;
  assert.equal(await s.choose(), null);
  assert.equal(s.reviews.length, 0);
  s.clean();
  s.state.choice = 0;
  s.state.approved = false;
  assert.equal(await s.choose(), null);
  assert.deepEqual(s.reviews[0].messages, [question]);
  s.clean();
  const controller = new AbortController();
  const started = Promise.withResolvers(),
    wait = Promise.withResolvers();
  s.state.beforeChoice = () => {
    started.resolve();
    return wait.promise;
  };
  const call = s.choose({ signal: controller.signal });
  await started.promise;
  await assert.rejects(s.choose(), { code: 'busy' });
  controller.abort();
  await assert.rejects(call, { name: 'AbortError' });
  wait.resolve();
  s.clean();
});

test('switches during review and a changed exact server snapshot never deliver text', async t => {
  const s = await setup(t);
  s.state.beforeConfirm = () => {
    s.state.target = { ...s.state.target };
    s.update();
  };
  await assert.rejects(s.choose(), stale);
  s.clean();
  s.state.beforeConfirm = () => {
    s.state.saved = sent();
    s.state.saved[0].content = 'changed';
  };
  await assert.rejects(s.choose(), stale);
  s.clean();
  s.state.patch = { workspaceId: 'other' };
  await assert.rejects(s.choose(), stale);
  s.clean();
});

test('pending, oversized and ambiguous rows are never offered', async t => {
  const s = await setup(t);
  s.state.pending = true;
  await assert.rejects(s.choose(), unavailable);
  s.state.pending = false;
  s.state.messages = [
    { id: 'large', role: 'user', content: 'x'.repeat(65537) },
  ];
  await assert.rejects(s.choose(), { code: 'limit' });
  s.state.messages = [...sent(), ...sent()];
  await assert.rejects(s.choose(), stale);
  s.state.messages = [
    {
      id: 'one',
      role: 'assistant',
      content: 'secret',
      streamObjects: [{ type: 'reasoning', textDelta: 'hidden' }],
    },
  ];
  await assert.rejects(s.choose(), unavailable);
  assert.equal(s.state.picked, 0);
  s.clean();
});

test('cloud access checks require fresh workspace, document read and copy before review', async t => {
  const s = await setup(t, true);
  s.server.access.permissions.Workspace_Copilot = false;
  await assert.rejects(s.choose(), denied);
  s.server.access.permissions.Workspace_Copilot = true;
  const catalog = s.server.catalog;
  s.server.catalog = (_, audience) => ({
    ...audience,
    ids: [],
    hasMore: false,
  });
  await assert.rejects(s.choose(), denied);
  s.server.catalog = catalog;
  s.state.denied = s.id;
  await assert.rejects(s.choose(), denied);
  assert.equal(s.state.picked, 0);
  s.clean();
});

test('a just-sent user row with no ID is matched in order and reauthorized with server-only source receipts', async t => {
  const s = await setup(t, true);
  const extra = await s.ctx.docs.create(s.ws, { title: 'Selected source' });
  s.state.messages[0].id = '';
  s.state.saved = sent();
  s.state.saved[0].scopeSnapshot = {
    requiredDocIds: [extra],
    requiredArtifactIds: [],
  };
  s.state.choice = 0;
  s.state.denied = extra;
  await assert.rejects(s.choose(), denied);
  assert(s.copies.includes(extra));
  assert.equal(s.state.picked, 0);
  s.state.denied = undefined;
  const handle = await s.choose();
  assert.deepEqual(handle.messages, [question]);
  await handle.reopen();
  assert.equal(s.reopened[0].messageId, 'ask');
  s.topic('doc.grants.changed').next({ changed: true });
  assert(handle.signal.aborted);
  s.clean();
});

test('reconciliation rejects differing order, known IDs, hidden artifacts and unknown saved identities', async t => {
  const s = await setup(t);
  s.state.messages[0].id = '';
  s.state.saved = sent().reverse();
  await assert.rejects(s.choose(), stale);
  s.state.saved = sent();
  s.state.saved[2].id = 'other';
  await assert.rejects(s.choose(), stale);
  s.state.saved = sent();
  s.state.saved[0].id = '';
  await assert.rejects(s.choose(), stale);
  s.state.saved = sent();
  s.state.saved[0].scopeSnapshot = {
    requiredDocIds: [],
    requiredArtifactIds: ['private'],
  };
  await assert.rejects(s.choose(), denied);
  assert.equal(s.state.picked, 0);
  s.clean();
});

test('only approved lifecycle events are sent, with no new text or streaming noise', async t => {
  const s = await setup(t);
  const handle = await s.choose();
  const events = [];
  const sub = handle.onDidChange(event => events.push(event));
  s.state.pending = true;
  s.update();
  await setImmediate();
  assert.deepEqual(events, []);
  s.state.pending = false;
  s.state.saved = [
    ...sent(),
    { role: 'user', id: 'later', content: 'unreviewed' },
  ];
  s.state.messages = structuredClone(s.state.saved);
  s.state.messages.at(-1).id = '';
  s.update();
  await setImmediate();
  assert.deepEqual(events, [{ type: 'changed' }]);
  assert.deepEqual(handle.messages, [question, answer]);
  s.state.visible = false;
  s.update();
  await setImmediate();
  await handle.reopen();
  await setImmediate();
  assert.deepEqual(events, [
    { type: 'changed' },
    { type: 'closed' },
    { type: 'opened' },
  ]);
  sub.dispose();
  s.state.visible = false;
  s.update();
  await setImmediate();
  assert.equal(events.length, 3);
  handle.dispose();
  s.clean();
});

test('a single message subscription does not disclose changes to another row', async t => {
  const s = await setup(t);
  s.state.choice = 1;
  const handle = await s.choose();
  const events = [];
  handle.onDidChange(event => events.push(event));
  s.state.messages = sent();
  s.state.messages[0].content = 'unrelated';
  s.update();
  await setImmediate();
  assert.deepEqual(events, []);
  s.state.messages[2].streamObjects[1].textDelta = 'new';
  s.update();
  await setImmediate();
  assert.deepEqual(events, [{ type: 'changed' }]);
  assert.deepEqual(handle.messages, [answer]);
  handle.dispose();
  s.clean();
});

test('aborts, membership changes and grant revocation fence all pending approvals or reopen requests', async t => {
  const s = await setup(t, true);
  const controller = new AbortController();
  const handle = await s.choose({ signal: controller.signal });
  s.state.beforeReveal = () => controller.abort();
  await assert.rejects(handle.reopen());
  assert(handle.signal.aborted);
  assert.equal(s.reopened.length, 0);
  s.clean();
  const next = await s.choose();
  s.grant(read, false);
  assert(next.signal.aborted);
  s.clean();
  s.grant(read, true);
  s.state.beforeConfirm = () =>
    s.topic('workspace.members.changed').next({ changed: true });
  await assert.rejects(s.choose(), stale);
  s.clean();
});

test('caller cancellation and an actor change during history retrieval discard late results and native failures remain private', async t => {
  const s = await setup(t, true);
  const handle = await s.choose();
  const stop = new AbortController();
  s.state.beforeHistory = () => stop.abort();
  await assert.rejects(handle.reopen({ signal: stop.signal }), {
    name: 'AbortError',
  });
  assert(!handle.signal.aborted);
  assert.equal(s.reopened.length, 0);
  s.state.beforeHistory = () => {
    s.host.aiAccount = 'other';
    s.host.updates.emit();
  };
  await assert.rejects(handle.reopen());
  assert(handle.signal.aborted);
  s.clean();
  s.host.aiAccount = 'alice';
  s.state.invalid = true;
  await assert.rejects(s.choose(), unavailable);
  s.clean();
});

test('read-only members can review without note writes, and every open still requires current copy permission', async t => {
  const s = await setup(t, true);
  s.server.access.role = 'Collaborator';
  s.binding.set(s.workspace, undefined, true);
  const handle = await s.choose();
  assert.deepEqual(handle.messages, [question, answer]);
  s.state.denied = s.id;
  await assert.rejects(handle.reopen(), denied);
  assert.equal(s.reopened.length, 0);
  handle.dispose();
  s.clean();
});

test('a document notice during a held history reply invalidates the response before presenting private text', async t => {
  const s = await setup(t, true);
  const ready = Promise.withResolvers(),
    pending = Promise.withResolvers();
  s.state.beforeHistory = () => {
    ready.resolve();
    return pending.promise;
  };
  const call = s.choose();
  await ready.promise;
  s.topic('doc.grants.changed').next({ changed: true });
  pending.resolve();
  await assert.rejects(call, stale);
  assert.equal(s.state.picked, 0);
  assert.equal(s.reviews.length, 0);
  s.clean();
});

test('a later unapproved source ends observation without publishing its contents or a change event', async t => {
  const s = await setup(t, true);
  const handle = await s.choose();
  const events = [];
  handle.onDidChange(event => events.push(event));
  s.state.messages = [
    ...sent(),
    {
      id: 'later',
      role: 'user',
      content: 'private message',
      scopeSnapshot: {
        requiredDocIds: ['unreviewed-note'],
        requiredArtifactIds: [],
      },
    },
  ];
  s.update();
  await setImmediate();
  assert.deepEqual(events, []);
  assert(handle.signal.aborted);
  s.clean();
});

test('handle and callback limits are released on disposal and the final installation stop removes all watchers', async t => {
  const s = await setup(t);
  const handles = [];
  for (let index = 0; index < 4; index++) handles.push(await s.choose());
  await assert.rejects(s.choose(), { code: 'limit' });
  handles[0].dispose();
  const next = await s.choose();
  const listeners = Array.from({ length: 32 }, () =>
    next.onDidChange(() => {})
  );
  assert.throws(() => next.onDidChange(() => {}), { code: 'limit' });
  listeners[0].dispose();
  next.onDidChange(() => {});
  s.entry.lifetime.dispose();
  assert(handles.every(handle => handle.signal.aborted));
  assert(next.signal.aborted);
  s.clean();
});

test('a just-sent prompt remains reachable among preceding and following blank or tool-only responses', () => {
  const target = { workspaceId: 'workspace', sessionId: 'session' };
  const tool = {
    role: 'assistant',
    id: 'prior',
    content: 'private',
    streamObjects: [{ type: 'tool-result' }],
  };
  const prompt = { role: 'user', id: '', content: 'Review this question' };
  const rows = [tool, prompt, { ...tool, id: 'next' }];
  const history = {
    ...target,
    messages: [tool, { ...prompt, id: 'prompt' }, rows[2]],
  };
  assert.equal(app.displayedChatRow(target, rows, history, 'prompt'), 1);
  assert.throws(
    () => app.displayedChatRow(target, rows, history, 'prior'),
    stale
  );
  rows[1] = { ...prompt, id: 'another' };
  assert.throws(
    () => app.displayedChatRow(target, rows, history, 'prompt'),
    stale
  );
});
