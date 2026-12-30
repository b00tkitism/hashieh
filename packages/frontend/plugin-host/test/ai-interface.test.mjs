import assert from 'node:assert/strict';
import { test } from 'node:test';

import { app } from './documents-fixture.mjs';
import { until } from './until.mjs';
import { setupWorkbench } from './workbench-navigation-fixture.mjs';

const grant = 'ai.interface',
  denial = { code: 'permission_denied' },
  invalid = { code: 'invalid' },
  stale = { code: 'stale_context' };
const context = {
  id: 'source',
  title: 'زمینه',
  provide: () => 'Visible excerpt',
};
const action = {
  id: 'action',
  title: 'Summarize',
  prepare: async () => 'Describe any outstanding risks',
};
const sample = () => ({
  title: 'Artifact title',
  parts: [
    { kind: 'heading', text: 'Updates' },
    { kind: 'paragraph', text: 'متن روشن' },
    { kind: 'quote', text: '<b>literal</b>' },
    { kind: 'code', text: '1 + 1' },
  ],
});
const artifact = { id: 'artifact', title: 'Outline', preview: sample };

async function setup(t, cloud = false) {
  const reviews = [];
  const native = await setupWorkbench(
    t,
    cloud,
    [grant, 'notes.read', 'workspace.write'],
    {
      hostOptions: {
        aiEdits: () => assert.fail('Tools are not called'),
        aiReview: (state, preview, controls) => {
          const review = { state, preview, controls };
          reviews.push(review);
          return { dispose: () => controls.reject() };
        },
      },
    }
  );
  const { ctx, ws, workspace, binding, server, host } = native;
  server.access.permissions.Workspace_Copilot = true;
  const docId = await ctx.docs.create(ws, {
    title: 'Beside this chat',
    blocks: [{ flavour: 'affine:paragraph', text: 'Existing' }],
  });
  binding.set(workspace, docId);
  const added = [],
    shown = [];
  const state = { fresh: true, approve: true, handoffs: 0 };
  const composer = new AbortController();
  const target = {
    workspaceId: ws.id,
    docId,
    signal: composer.signal,
    isCurrent: () => state.fresh && !composer.signal.aborted,
    append: (kind, text) => {
      added.push([kind, text]);
      return true;
    },
  };
  const handlers = {
    async preview(value) {
      shown.push(value);
      return state.approve;
    },
    alert(code) {
      state.alerts ??= [];
      state.alerts.push(code);
    },
    handoff() {
      state.handoffs++;
    },
  };
  const items = () => app.aiInterfaceItems(host, ws.id);
  const select = (
    choice = items()[0],
    pending = new AbortController().signal
  ) => app.selectAIInterface(host, target, choice, handlers, pending);
  const inspect = async () => {
    const count = reviews.length;
    const pending = select();
    let done = false;
    const end = () => {
      done = true;
    };
    pending.then(end, end);
    await until(() => done || reviews.length > count);
    if (reviews.length === count) {
      await pending;
      assert.fail('Expected a separate note review');
    }
    return { pending, ...reviews.at(-1) };
  };
  const texts = async () =>
    (await ctx.docs.readBlocks(ws, docId)).flatMap(block =>
      block.text === undefined ? [] : [block.text]
    );
  return {
    ...native,
    items,
    select,
    target,
    composer,
    handlers,
    added,
    shown,
    state,
    docId,
    reviews,
    inspect,
    texts,
  };
}

test('sources and prompt actions wait for a choice and never receive a prompt, history, file or editor', async t => {
  const s = await setup(t);
  const { ai } = s.ctx;
  const args = [];
  ai.registerContextSource(s.ws, {
    ...context,
    provide(...params) {
      args.push(params);
      return context.provide();
    },
  });
  ai.registerAction(s.ws, action);
  assert.deepEqual(
    s.items().map(item => item.kind),
    ['context', 'action']
  );
  assert.deepEqual(args, []);
  s.state.approve = false;
  await s.select();
  assert.equal(args.length, 1);
  assert.equal(args[0].length, 1);
  assert(args[0][0] instanceof AbortSignal);
  assert(args[0][0].aborted);
  assert.deepEqual(s.added, []);
  s.state.approve = true;
  await s.select();
  await s.select(s.items()[1]);
  assert.deepEqual(s.added, [
    ['context', 'زمینه\n\nVisible excerpt'],
    ['action', await action.prepare()],
  ]);
  assert.deepEqual(
    s.shown.map(value => value.text),
    [s.added[0][1], s.added[0][1], s.added[1][1]]
  );
  assert.equal(s.reviews.length, 0);
  assert.equal(s.ctx.permissions.has('ai.generate'), false);
  assert.equal(s.ctx.permissions.has('ai.tools'), false);
});

test('registration validates identity, callbacks and size, scoped to an approved workspace', async t => {
  const s = await setup(t);
  const { ai } = s.ctx;
  for (const change of [
    { title: ' ' },
    { title: 'a\u202eb' },
    { id: 'invalid/' },
    { prepare: 'bad' },
    { send: true },
  ])
    assert.throws(
      () => ai.registerAction(s.ws, { ...action, ...change }),
      invalid
    );
  assert.throws(() => ai.registerAction({ id: 'other' }, action));
  const held = ai.registerAction(s.ws, action);
  assert.throws(
    () => ai.registerArtifact(s.ws, { ...artifact, id: action.id }),
    invalid
  );
  const [before] = s.items();
  held.dispose();
  held.dispose();
  ai.registerAction(s.ws, action);
  await assert.rejects(s.select(before), stale);
  for (let i = 1; i < 16; i++)
    ai.registerAction(s.ws, { ...action, id: 'n' + i });
  assert.throws(() => ai.registerContextSource(s.ws, context), {
    code: 'limit',
  });
  s.grant(grant, false);
  assert.deepEqual(s.items(), []);
  assert.throws(() => ai.registerAction(s.ws, action), denial);
  s.grant(grant, true);
  ai.registerAction(s.ws, action);
  s.binding.set(undefined);
  s.binding.set(s.workspace, s.docId);
  assert.deepEqual(s.items(), []);
});

test('invalid or oversized provider output cannot enter a draft or an artifact preview', async t => {
  const s = await setup(t);
  const { ai } = s.ctx;
  for (const bad of [
    '',
    {},
    'a'.repeat(8001),
    'forged\u202elabel',
    'bad\0input',
  ]) {
    const registration = ai.registerAction(s.ws, {
      ...action,
      prepare: () => bad,
    });
    await assert.rejects(s.select());
    registration.dispose();
  }
  for (const bad of [
    { ...sample(), raw: '<iframe>' },
    { ...sample(), parts: [{ kind: 'html', text: 'bad' }] },
    {
      ...sample(),
      parts: Array.from({ length: 65 }, () => ({
        kind: 'quote',
        text: 'too many',
      })),
    },
    {
      ...sample(),
      parts: Array.from({ length: 3 }, () => ({
        kind: 'heading',
        text: 'x'.repeat(12000),
      })),
    },
  ]) {
    const registration = ai.registerArtifact(s.ws, {
      ...artifact,
      preview: () => bad,
    });
    await assert.rejects(s.select());
    registration.dispose();
  }
  assert.deepEqual(s.shown, []);
  assert.deepEqual(s.added, []);
});

test('a provider cannot start while another selection is pending or during tool execution', async t => {
  const s = await setup(t);
  const held = Promise.withResolvers(),
    started = Promise.withResolvers();
  s.ctx.ai.registerAction(s.ws, {
    ...action,
    prepare: signal => {
      started.resolve(signal);
      return held.promise;
    },
  });
  const pending = s.select();
  const signal = await started.promise;
  await assert.rejects(s.select(), { code: 'busy' });
  const ended = assert.rejects(pending);
  s.composer.abort();
  await ended;
  assert(signal.aborted);
  held.resolve('late text');
  const current = s.items()[0];
  s.host.ai.isRunning = () => true;
  assert.deepEqual(s.items(), []);
  assert.throws(() => s.ctx.ai.registerContextSource(s.ws, context), denial);
  await assert.rejects(s.select(current));
  assert.deepEqual(s.added, []);
  assert.deepEqual(s.shown, []);
});

test('current cloud roles and Copilot policy gate selection and delivery', async t => {
  const s = await setup(t, true);
  const { access } = s.server;
  let count = 0;
  s.ctx.ai.registerAction(s.ws, {
    ...action,
    prepare: () => {
      count++;
      return 'selected';
    },
  });
  for (const role of ['Owner', 'Admin', 'Collaborator']) {
    access.role = role;
    await s.select();
  }
  for (const field of [
    'Workspace_Read',
    'Workspace_Sync',
    'Workspace_Copilot',
  ]) {
    access.permissions[field] = false;
    await assert.rejects(s.select(), denial);
    access.permissions[field] = true;
  }
  assert.equal(count, 3);
  s.handlers.preview = async () => {
    access.permissions.Workspace_Copilot = false;
    return true;
  };
  await assert.rejects(s.select(), denial);
  assert.equal(s.added.length, 3);
  assert.equal(s.topic('workspace.members.changed').observed, false);
});

test('held callbacks are cancelled on access loss, source disposal, page switches, pane navigation and dismissal', async t => {
  for (const reason of [
    'grant',
    'account',
    'membership',
    'dispose',
    'doc',
    'pane',
    'close',
  ]) {
    const s = await setup(t, true);
    const started = Promise.withResolvers(),
      held = Promise.withResolvers();
    const sub = s.ctx.ai.registerAction(s.ws, {
      ...action,
      prepare: signal => {
        started.resolve(signal);
        return held.promise;
      },
    });
    const picker = new AbortController();
    const pending = s.select(undefined, picker.signal);
    const signal = await started.promise;
    const ended = assert.rejects(pending);
    if (reason === 'grant') s.grant(grant, false);
    if (reason === 'account') s.server.account$.next({ id: 'elsewhere' });
    if (reason === 'membership')
      s.topic('workspace.members.changed').next({ changed: true });
    if (reason === 'dispose') sub.dispose();
    if (reason === 'doc') s.binding.set(s.workspace);
    if (reason === 'pane') s.ui.change({ pathname: '/all' });
    if (reason === 'close') picker.abort();
    await ended;
    assert(signal.aborted);
    held.resolve('late');
    assert.deepEqual(s.shown, []);
    assert.deepEqual(s.added, []);
    assert.equal(s.ui.listeners.size, 0);
    assert.equal(s.topic('workspace.members.changed').observed, false);
  }
});

test('a changed draft or departed pane never accepts a completed preview', async t => {
  const s = await setup(t);
  s.ctx.ai.registerAction(s.ws, action);
  s.handlers.preview = async () => {
    s.state.fresh = false;
    return true;
  };
  await assert.rejects(s.select(), stale);
  assert.deepEqual(s.added, []);
});

test('artifacts can be previewed without write access or a destination but never silently inserted', async t => {
  const s = await setup(t);
  s.ctx.ai.registerArtifact(s.ws, artifact);
  s.state.approve = false;
  s.binding.set(s.workspace, s.docId, true);
  await s.select();
  s.binding.set(s.workspace, s.docId, false);
  s.grant('workspace.write', false);
  await s.select();
  s.grant('workspace.write', true);
  s.target.docId = undefined;
  await s.select();
  assert.equal(s.shown.length, 3);
  assert(s.shown.every(value => value.insert === false));
  assert.equal(s.state.handoffs, 0);
  assert.equal(s.reviews.length, 0);
  assert.deepEqual(s.added, []);
});

test('reviewing an artifact offers only detached native blocks, preserves unrelated content and supports Undo', async t => {
  const s = await setup(t);
  const result = sample();
  s.ctx.ai.registerArtifact(s.ws, { ...artifact, preview: () => result });
  s.state.approve = false;
  await s.select();
  assert.equal(s.reviews.length, 0);
  s.state.approve = true;
  const first = await s.inspect();
  assert.equal(first.preview.document.id, s.docId);
  first.controls.reject();
  await first.pending;
  assert((await s.texts()).includes('Existing'));
  assert(!(await s.texts()).includes('Artifact title'));
  const second = await s.inspect();
  result.parts[1].text = 'late';
  assert.equal(second.preview.changes[0].after[0].text, 'Artifact title');
  assert.equal(second.preview.changes[0].after[2].text, 'متن روشن');
  await second.controls.confirm();
  await second.pending;
  assert.equal(s.state.handoffs, 2);
  const inserted = await s.texts();
  assert(inserted.includes('Existing'));
  assert(inserted.includes('Artifact title'));
  assert(inserted.includes('متن روشن'));
  assert(!inserted.includes('late'));
  assert(inserted.includes('<b>literal</b>'));
  await second.controls.undo();
  assert(!(await s.texts()).includes('Artifact title'));
  assert.equal(s.added.length, 0);
});

test('taking away write rights while the final review is open prevents any insertion', async t => {
  const s = await setup(t);
  s.ctx.ai.registerArtifact(s.ws, artifact);
  const review = await s.inspect();
  s.grant('workspace.write', false);
  await review.controls.confirm();
  await review.pending.catch(() => {});
  assert(!(await s.texts()).includes('Artifact title'));
});

test('a busy native review or a failed proposal reports failure after artifact handoff', async t => {
  const s = await setup(t);
  s.ctx.ai.registerArtifact(s.ws, artifact);
  let draft = 'Keep my draft';
  s.target.append = (_kind, text) => {
    draft += '\n' + text;
    return true;
  };
  const existing = s.ctx.ai.review({
    summary: 'Another review first',
    action: {
      details: [{ label: 'Action', value: 'Example' }],
      confirm: () => assert.fail('never accepted'),
    },
  });
  await until(() => s.reviews.length === 1);
  await assert.rejects(s.select(), { code: 'busy' });
  assert.equal(s.state.handoffs, 1);
  assert.deepEqual(s.state.alerts, ['unavailable']);
  assert.equal(draft, 'Keep my draft');
  s.reviews[0].controls.reject();
  await existing;
  for (const [status, code] of [
    ['stale', 'stale_context'],
    ['failed', 'tool_failed'],
  ]) {
    s.host.proposals.request = async () => ({ status, results: [] });
    await assert.rejects(s.select(), { code });
  }
  assert.deepEqual(s.state.alerts, ['unavailable', 'changed', 'unavailable']);
  assert.equal(draft, 'Keep my draft');
  assert(!(await s.texts()).includes('Artifact title'));
});
