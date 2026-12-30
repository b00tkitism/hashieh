import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';

import { collaboration } from './collaboration-fixture.mjs';
import { id as plugin } from './host-fixture.mjs';

const capabilities = [
  'members.read',
  'workspace.write',
  'comments.read',
  'comments.write',
  'mentions.notify',
];
const title = 'پیام';
const original = 'متن 🌱 here';
async function setup(t, permissions = capabilities) {
  const prompts = [];
  const state = {
    answer: () => true,
    recipient: { id: 'bob', name: 'باب' },
    thread: null,
    others: [],
    generation: '5',
    connectionId: 'first',
    published: false,
    now: Date.now(),
    calls: 0,
  };
  const space = await collaboration(t, {
    manifest: { capabilities: permissions },
    review: async change => {
      prompts.push(change);
      return state.answer(change);
    },
  });
  const { ctx, ws, engine, workspace, server } = space;
  server.realtime.subscribe = name => {
    const topic = space.topic(name);
    queueMicrotask(() => topic.next({ type: 'ready' }));
    return topic;
  };
  const id = await ctx.docs.create(ws, {
    title,
    blocks: [{ flavour: 'affine:paragraph', text: original }],
  });
  const block = (await ctx.docs.readBlocks(ws, id)).find(
    b => b.flavour === 'affine:paragraph'
  );
  const input = {
    memberId: 'bob',
    blockId: block.id,
    expectedText: original,
    offset: 7,
  };
  const post = { memberId: 'bob', text: 'Hi  👋\nNext', offset: 3 };
  space.take();
  workspace.engine.usesWorkspaceState = true;
  engine.waitForSynced = async (target, signal, options) => {
    signal.throwIfAborted();
    assert.equal(target, id);
    assert.equal(options.delivered, true);
  };
  server.mention = (name, { docId, review, request }, audience) => {
    if (name === 'mention.review') {
      state.calls++;
      return structuredClone({
        sharedTitle: null,
        review: {
          docId,
          ...audience,
          request,
          connectionId: state.connectionId,
          revision: {
            updatedAt: state.now - 10,
            rootUpdatedAt: null,
            lifecycleUpdatedAt: null,
            trashedAt: null,
          },
          reviewedAt: state.now,
          permissionGeneration: state.generation,
          recipient: state.recipient,
          thread: state.thread,
          others: state.others,
          published: state.published,
          ...state.patch,
        },
      });
    }
    assert.equal(name, 'mention.apply');
    if (state.error) return { error: state.error };
    const scope = { accountId: 'alice', workspaceId: ws.id, docId: id };
    const { draft, requestId } = review.request;
    state.written = review;
    return draft.kind === 'note'
      ? {
          ...scope,
          status: draft.replace ? 'updated' : 'inserted',
          updatedAt: state.now,
        }
      : {
          ...scope,
          status: 'posted',
          id: requestId,
          threadId: draft.threadId ?? requestId,
        };
  };
  return {
    ...space,
    state,
    prompts,
    input,
    post,
    id,
    insert: (data = input, options) =>
      ctx.mentions.requestInsert(ws, id, data, options),
    comment: (data = post, options) =>
      ctx.mentions.requestComment(ws, id, data, options),
  };
}
test('mention permissions, member and offsets are checked before any request', async t => {
  for (const name of capabilities) {
    const { ctx, ws, calls } = await collaboration(t, {
      manifest: { capabilities: capabilities.filter(key => key !== name) },
    });
    const insert = () =>
      ctx.mentions.requestInsert(ws, 'id', {
        memberId: 'bob',
        blockId: 'block',
        expectedText: original,
        offset: 0,
      });
    const comment = () =>
      ctx.mentions.requestComment(ws, 'id', {
        memberId: 'bob',
        text: 'Hi',
        offset: 0,
      });
    if (!name.startsWith('comments.'))
      await assert.rejects(insert(), { code: 'missing_capability' });
    if (name !== 'workspace.write')
      await assert.rejects(comment(), { code: 'missing_capability' });
    assert.deepEqual(calls, []);
  }
  const { insert, comment, input, post, calls, prompts } = await setup(t);
  await assert.rejects(insert({ ...input, memberId: 'alice' }), {
    code: 'permission_denied',
  });
  for (const patch of [
    { memberId: '' },
    { extra: 1 },
    { offset: -1 },
    { offset: 5 },
    { offset: 42 },
    { expectedText: 42 },
    { blockId: '' },
    { mode: 'other' },
  ])
    await assert.rejects(insert({ ...input, ...patch }), { code: 'invalid' });
  for (const patch of [
    { threadId: '' },
    { text: '\r' },
    { text: 'reply \u202eabc' },
    { text: 'reply \u2066abc' },
    { text: 'reply \ud800' },
    { text: '\n'.repeat(64) },
    { text: 'a'.repeat(4001) },
    { offset: 5 },
  ])
    await assert.rejects(comment({ ...post, ...patch }), { code: 'invalid' });
  await assert.rejects(insert({ ...input, expectedText: 'other text' }), {
    code: 'stale',
  });
  assert.deepEqual(calls, []);
  assert.deepEqual(prompts, []);
});

test('native mention confirmation shows the selected person and note, then sends one copy of the exact reviewed request', async t => {
  const { state, insert, input, prompts, calls, id } = await setup(t);
  state.answer = () => false;
  assert.deepEqual(await insert(), { status: 'cancelled' });
  assert.equal(state.written, undefined);
  assert.equal(state.calls, 1);
  assert.equal(prompts[0].kind, 'mention');
  assert.equal(prompts[0].doc.id, id);
  assert.equal(prompts[0].recipient.id, input.memberId);
  assert.equal(prompts[0].blockId, input.blockId);
  assert.deepEqual(prompts[0].excerpt, {
    before: original.slice(0, 7),
    after: original.slice(7),
  });
  state.answer = () => true;
  const edited = { ...input };
  const pending = insert(edited);
  edited.memberId = 'other';
  assert.deepEqual(await pending, { status: 'inserted', updatedAt: state.now });
  assert.equal(state.written.request.memberId, 'bob');
  assert.notEqual(
    calls[0].input.request.requestId,
    state.written.request.requestId
  );
  assert.deepEqual(
    calls.map(c => c.name),
    ['mention.review', 'mention.review', 'mention.review', 'mention.apply']
  );
  assert.equal(prompts.length, 2);
  assert.equal(prompts[0].signal.aborted, true);
  state.answer = () => false;
  assert.deepEqual(await insert(), { status: 'cancelled' });
  assert.equal(prompts.length, 3);
  assert.equal(calls.filter(c => c.name === 'mention.apply').length, 1);
});

test('reply review includes thread and other notified people, content carries one native mention', async t => {
  const { state, prompts, comment, post } = await setup(t);
  state.thread = {
    id: 'parent',
    mode: 'edgeless',
    updatedAt: Date.now(),
    author: { id: 'max', name: 'Max' },
  };
  state.others = [
    { id: 'max', name: 'Max' },
    { id: 'lee', name: 'Lee@private.example' },
  ];
  const result = await comment({ ...post, threadId: 'parent' });
  assert.equal(result.status, 'posted');
  assert.equal(result.threadId, 'parent');
  assert.deepEqual(prompts[0].thread, {
    id: 'parent',
    author: { id: 'max', name: 'Max' },
  });
  assert.deepEqual(prompts[0].others, [
    { id: 'max', name: 'Max' },
    { id: 'lee', name: 'Lee' },
  ]);
  const { snapshot } = state.written.request.draft;
  const [first, second] = snapshot.blocks.children[0].children;
  assert.deepEqual(first.props.text.delta, [
    { insert: 'Hi ' },
    { insert: ' ', attributes: { mention: { member: 'bob' } } },
    { insert: ' 👋' },
  ]);
  assert.deepEqual(second.props.text.delta, [{ insert: 'Next' }]);
  assert.equal(result.id, state.written.request.requestId);
});

test('rename, scope, connection, permission or audience changes stop dispatch', async t => {
  for (const [cause, expected] of [
    ['name', 'stale'],
    ['account', 'closed'],
    ['grant', 'permission_denied'],
    ['doc', 'stale'],
    ['connection', 'stale'],
    ['audience', 'stale'],
    ['different', 'permission_denied'],
    ['target', 'unavailable'],
    ['permission', 'stale'],
    ['public', 'stale'],
  ]) {
    const { state, comment, host, server, ctx, ws, id, calls } = await setup(t);
    state.answer = async () => {
      switch (cause) {
        case 'name':
          state.recipient.name = 'Renamed';
          break;
        case 'account':
          server.account$.next({ id: 'other', label: 'Bob' });
          server.account$.next({ id: 'alice', label: 'Alice' });
          break;
        case 'grant':
          host.grants.set(host.entries.get(plugin), ['mentions.notify'], false);
          break;
        case 'doc':
          await ctx.docs.updateMeta(ws, id, { title: 'Changed' });
          break;
        case 'connection':
          state.connectionId = 'second';
          break;
        case 'audience':
          state.others = [{ id: 'third', name: 'Third' }];
          break;
        case 'different':
          server.actor = 'other';
          break;
        case 'target':
          state.recipient.id = 'other';
          break;
        case 'permission':
          state.generation = '6';
          break;
        case 'public':
          state.published = true;
          break;
      }
      return true;
    };
    await assert.rejects(comment(), { code: expected }, cause);
    assert.equal(
      calls.some(c => c.name === 'mention.apply'),
      false,
      cause
    );
  }
});

test('memberships and disconnects invalidate the open prompt before resending a draft', async t => {
  for (const cause of ['disconnect', 'membership']) {
    const { state, comment, topic, prompts } = await setup(t);
    const members = topic('workspace.members.changed');
    state.answer = () => {
      if (cause === 'disconnect') topic('workspace.access.changed').complete();
      else members.next({ type: 'changed' });
      return true;
    };
    await assert.rejects(comment(), {
      code: cause === 'disconnect' ? 'offline' : 'stale',
    });
    assert.equal(prompts[0].signal.aborted, true);
    assert.equal(state.calls, 1);
    assert.equal(state.written, undefined);
    assert.equal(members.observed, false);
    assert.equal(topic('workspace.access.changed').observed, false);
  }
});

test('a pending mention blocks overlap and ends on abort, and server conflicts are not retried', async t => {
  const { state, insert, comment, prompts, calls } = await setup(t);
  const end = new AbortController();
  state.answer = () => new Promise(() => {});
  const pending = comment(undefined, { signal: end.signal });
  for (let i = 0; i < 100 && !prompts.length; i++) await setImmediate();
  assert.equal(prompts.length, 1);
  await assert.rejects(insert(), { code: 'busy' });
  end.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(prompts[0].signal.aborted, true);
  state.answer = () => true;
  state.error = 'stale';
  await assert.rejects(insert(), { code: 'stale' });
  assert.equal(calls.filter(c => c.name === 'mention.apply').length, 1);
});

async function existingMention(
  t,
  permissions = [...capabilities, 'notes.read']
) {
  const env = await setup(t, permissions);
  const { ctx, ws, id, input, state, workspace } = env;
  const expectedMention = { member: 'max', notification: 'notice-1' };
  const text = workspace.docCollection.docs
    .get(id)
    .spaceDoc.getMap('blocks')
    .get(input.blockId)
    .get('prop:text');
  text.insert(input.offset, ' ', { mention: expectedMention, bold: true });
  state.patch = { replaced: { id: 'max', name: 'Max' } };
  const data = { ...input, expectedText: text.toString(), expectedMention };
  return {
    ...env,
    data,
    text,
    update: (patch = {}, opts) =>
      ctx.mentions.requestUpdate(ws, id, { ...data, ...patch }, opts),
  };
}
test('updating a user mention shows both people, uses one native operation and never doubles the space', async t => {
  const { update, ctx, prompts, state, data } = await existingMention(t);
  assert(ctx.env.supports('mention-update'));
  state.answer = () => false;
  assert.deepEqual(await update(), { status: 'cancelled' });
  assert.equal(state.written, undefined);
  assert.deepEqual(prompts[0].replaced, { id: 'max', name: 'Max' });
  assert.deepEqual(prompts[0].recipient, state.recipient);
  assert.deepEqual(prompts[0].excerpt, { before: 'متن 🌱 ', after: 'here' });
  state.answer = () => true;
  assert.deepEqual(await update(), { status: 'updated', updatedAt: state.now });
  assert.deepEqual(state.written.request.draft.replace, data.expectedMention);
  assert.equal(state.written.request.draft.offset, data.offset);
  assert.equal(state.written.request.draft.text, data.expectedText);
});
test('a mention update needs read access and only replaces the exact previous native mention', async t => {
  const unprivileged = await existingMention(t, capabilities);
  await assert.rejects(unprivileged.update(), { code: 'missing_capability' });
  const { update, state, data, text, prompts, insert } =
    await existingMention(t);
  await assert.rejects(insert(data), { code: 'invalid' });
  await assert.rejects(update({ memberId: 'max' }), { code: 'invalid' });
  await assert.rejects(update({ offset: 6 }), { code: 'stale' });
  await assert.rejects(update({ expectedMention: { member: 'max' } }), {
    code: 'stale',
  });
  await assert.rejects(
    update({ expectedMention: { member: 'max', notification: 'other' } }),
    { code: 'stale' }
  );
  assert.equal(prompts.length, 0);
  state.answer = () => {
    text.format(data.offset, 1, {
      mention: { member: 'max', notification: 'concurrent' },
    });
    return true;
  };
  await assert.rejects(update(), { code: 'stale' });
  assert.equal(state.written, undefined);
});
test('an incorrect or renamed original person stops a mention replacement', async t => {
  const { update, prompts, state } = await existingMention(t);
  state.patch = {};
  await assert.rejects(update(), { code: 'unavailable' });
  state.patch = { replaced: { id: 'other', name: 'Max' } };
  await assert.rejects(update(), { code: 'unavailable' });
  assert.equal(prompts.length, 0);
  state.patch = { replaced: { id: 'max', name: 'Max' } };
  state.answer = () => {
    state.patch.replaced.name = 'Changed';
    return true;
  };
  await assert.rejects(update(), { code: 'stale' });
  assert.equal(state.written, undefined);
});
