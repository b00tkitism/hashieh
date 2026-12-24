import assert from 'node:assert/strict';
import { test } from 'node:test';

import { BehaviorSubject, Observable, Subject } from 'rxjs';

import { app, openWorkspace, sync } from './documents-fixture.mjs';
import { Y } from './load-module.mjs';

const code = value => ({ code: value });
const settle = () => new Promise(setImmediate);
const later = () => new Promise(resolve => setTimeout(resolve, 50));
/** Until `test` is true, or fail after five seconds. */
async function until(test, what = 'the condition') {
  const end = Date.now() + 5000;
  while (!test()) {
    assert.ok(Date.now() < end, `Timed out waiting for ${what}`);
    await later();
  }
}

async function open(t, options = {}) {
  const space = await openWorkspace(t, {
    manifest: {
      capabilities: ['workspace.write'],
      ...options.manifest,
    },
    ...options,
  });
  space.host.binding.organisation = app.organisationServices();
  return space;
}

test('two ensure calls for one date make one journal', async t => {
  const { ctx, ws, take } = await open(t);
  assert.deepEqual(ctx.journals.get(ws, '2026-03-04'), []);
  take();
  let calls = 0;
  ctx.journals.onDidChange(ws, () => calls++);
  await settle();
  const [first, second] = await Promise.all([
    ctx.journals.ensure(ws, '2026-03-04'),
    ctx.journals.ensure(ws, '2026-03-04'),
  ]);
  assert.equal(first, second);
  assert.equal(await ctx.journals.ensure(ws, '2026-03-04'), first);
  assert.deepEqual(ctx.journals.get(ws, '2026-03-04'), [first]);
  assert.equal(ctx.journals.date(ws, first), '2026-03-04');
  assert.deepEqual(ctx.journals.list(ws), [
    { date: '2026-03-04', docIds: [first] },
  ]);
  assert.deepEqual(ctx.journals.list(ws, { from: '2026-03-05' }), []);
  const [meta] = ctx.docs.meta(ws, [first]);
  assert.equal(meta.title, '2026-03-04');
  assert.equal(meta.journal, '2026-03-04');
  assert.ok(take().every(({ source }) => source === 'plugin'));
  await until(() => calls > 0, 'the journal event');

  await ctx.docs.trash(ws, first);
  assert.deepEqual(ctx.journals.get(ws, '2026-03-04'), []);
  assert.equal(ctx.journals.date(ws, first), undefined);

  for (const date of ['2026-02-30', '2026-3-4', 20260304]) {
    assert.throws(() => ctx.journals.get(ws, date), code('invalid'));
    await assert.rejects(ctx.journals.ensure(ws, date), code('invalid'));
  }
});

test('a journal is returned only after its template is in it', async t => {
  const { ctx, ws, scope, workspace } = await open(t);
  const template = await ctx.docs.create(ws, {
    title: 'Template',
    blocks: [{ flavour: 'affine:paragraph', text: 'Plan for the day' }],
  });
  const settings = scope.get(app.TemplateDocService).setting;
  settings.journalTemplateDocId$ = new app.LiveData(template);

  // A slow copy, as of a template that is still on its way.
  const docs = scope.get(app.DocsService);
  const duplicate = docs.duplicateFromTemplate.bind(docs);
  docs.duplicateFromTemplate = async (...args) => {
    await new Promise(resolve => setTimeout(resolve, 200));
    return duplicate(...args);
  };

  const texts = id =>
    [
      ...workspace.docCollection.docs
        .get(id)
        .spaceDoc.getMap('blocks')
        .values(),
    ].flatMap(block => block.get('prop:text')?.toString() ?? []);
  const first = ctx.journals.ensure(ws, '2026-05-06');
  await until(
    () => ctx.journals.get(ws, '2026-05-06').length === 1,
    'the new journal'
  );
  // Also a call that finds the note must not hand it out half made.
  const second = await ctx.journals.ensure(ws, '2026-05-06');
  assert.deepEqual(texts(second), ['Plan for the day']);
  assert.equal(await first, second);
  assert.equal(ctx.docs.meta(ws, [second])[0].title, '2026-05-06');
});

test('a journal needs the right to write', async t => {
  const { ctx, ws, host } = await open(t, {
    manifest: { capabilities: [] },
  });
  await assert.rejects(
    ctx.journals.ensure(ws, '2026-05-06'),
    code('missing_capability')
  );
  await assert.rejects(
    ctx.folders.create(ws, { name: 'No' }),
    code('missing_capability')
  );
  await assert.rejects(
    ctx.collections.create(ws, { name: 'No' }),
    code('missing_capability')
  );
  assert.deepEqual(ctx.journals.get(ws, '2026-05-06'), []);
  assert.deepEqual(await ctx.folders.tree(ws), []);
  host.binding.permission = async () => false;
});

test('folders are made, filled, moved and removed', async t => {
  const { ctx, ws } = await open(t);
  const note = await ctx.docs.create(ws, { title: 'Note' });
  const other = await ctx.docs.create(ws, { title: 'Other' });
  let calls = 0;
  ctx.folders.onDidChange(ws, () => calls++);
  await settle();

  const work = await ctx.folders.create(ws, { name: 'Work' });
  const home = await ctx.folders.create(ws, { name: ' Home ', before: work });
  const deep = await ctx.folders.create(ws, { name: 'Deep', parentId: work });
  const link = await ctx.folders.addDoc(ws, work, note);
  assert.equal(await ctx.folders.addDoc(ws, work, note), link);
  await ctx.folders.addDoc(ws, deep, other);
  await until(() => calls > 0, 'the folder event');
  const shape = list =>
    list.map(entry =>
      entry.kind === 'folder'
        ? [entry.name, shape(entry.entries)]
        : entry.targetId
    );
  assert.deepEqual(shape(await ctx.folders.tree(ws)), [
    ['Home', []],
    ['Work', [['Deep', [other]], note]],
  ]);

  // No folder goes into itself or below.
  for (const parentId of [work, deep]) {
    await assert.rejects(
      ctx.folders.move(ws, work, { parentId }),
      code('invalid')
    );
  }
  await assert.rejects(
    ctx.folders.move(ws, link, { parentId: null }),
    code('invalid')
  );
  await ctx.folders.move(ws, deep, { parentId: null, after: work });
  await ctx.folders.move(ws, link, { parentId: home });
  await ctx.folders.rename(ws, home, 'House');
  assert.deepEqual(shape(await ctx.folders.tree(ws)), [
    ['House', [note]],
    ['Work', []],
    ['Deep', [other]],
  ]);

  // Trashed notes are hidden, and come back with their place.
  await ctx.docs.trash(ws, note);
  assert.deepEqual(shape(await ctx.folders.tree(ws))[0], ['House', []]);
  await ctx.docs.restore(ws, note);
  assert.deepEqual(shape(await ctx.folders.tree(ws))[0], ['House', [note]]);

  await assert.rejects(ctx.folders.remove(ws, deep), code('conflict'));
  await ctx.folders.removeDoc(ws, home, note);
  await ctx.folders.remove(ws, home);
  await ctx.folders.remove(ws, deep, { recursive: true });
  assert.deepEqual(shape(await ctx.folders.tree(ws)), [['Work', []]]);
  assert.ok(ctx.docs.list(ws).includes(other));

  await assert.rejects(
    ctx.folders.rename(ws, 'nowhere', 'x'),
    code('not_found')
  );
  await assert.rejects(ctx.folders.create(ws, { name: ' ' }), code('invalid'));
  await assert.rejects(
    ctx.folders.addDoc(ws, work, 'nowhere'),
    code('not_found')
  );
});

test('a folder loop from two devices does not hang the tree', async t => {
  const first = await open(t);
  const { ctx, ws } = first;
  const a = await ctx.folders.create(ws, { name: 'A' });
  const b = await ctx.folders.create(ws, { name: 'B' });
  const second = await open(t, { from: first });
  sync(first, second);
  await ctx.folders.move(ws, a, { parentId: b });
  await second.ctx.folders.move(second.ws, b, { parentId: a });
  sync(first, second);
  await settle();
  assert.deepEqual(await ctx.folders.tree(ws), []);
});

test('watching an unknown collection says so', async t => {
  const { ctx, ws } = await open(t);
  const errors = [];
  ctx.collections.watch(
    ws,
    'nowhere',
    () => assert.fail('nothing to give'),
    error => errors.push(error.code)
  );
  await until(() => errors.length > 0, 'the error');
  assert.deepEqual(errors, ['not_found']);
});

test('collections list, pick and filter notes', async t => {
  const { ctx, ws, scope, workspace } = await open(t);
  const a = await ctx.docs.create(ws, { title: 'Alpha' });
  const b = await ctx.docs.create(ws, { title: 'Beta' });
  let changes = 0;
  ctx.collections.onDidChange(ws, () => changes++);
  await settle();

  const id = await ctx.collections.create(ws, { name: 'Read', docIds: [a] });
  await until(() => changes > 0, 'the list event');
  assert.deepEqual(await ctx.collections.list(ws), [
    { id, name: 'Read', docIds: [a], filtered: false },
  ]);
  assert.deepEqual(await ctx.collections.docs(ws, id), [a]);

  const seen = [];
  ctx.collections.watch(ws, id, ids => seen.push([...ids].sort()));
  await until(() => seen.length === 1, 'the first members');
  await ctx.collections.addDoc(ws, id, b);
  await ctx.collections.addDoc(ws, id, b);
  await until(() => seen.length === 2, 'the picked note');
  assert.deepEqual(seen[1], [a, b].sort());
  await ctx.collections.removeDoc(ws, id, b);
  await ctx.collections.rename(ws, id, 'Later');
  await until(() => seen.length === 3, 'the removed note');
  assert.equal((await ctx.collections.list(ws))[0].name, 'Later');

  // A rule of the app itself changes: one call with the new members.
  const tag = await ctx.tags.create(ws, { name: 'Work' });
  await ctx.docs.updateMeta(ws, b, { tags: [tag] });
  scope.get(app.CollectionStore).updateCollectionInfo(id, {
    allowList: [],
    rules: {
      filters: [
        { type: 'system', key: 'tags', method: 'include-all', value: tag },
      ],
    },
  });
  await until(() => seen.length === 4, 'the rule');
  await later();
  await new Promise(resolve => setTimeout(resolve, 400));
  assert.deepEqual(seen.slice(3), [[b]]);
  assert.equal((await ctx.collections.list(ws))[0].filtered, true);
  assert.deepEqual(await ctx.collections.docs(ws, id), [b]);

  await ctx.collections.remove(ws, id);
  assert.deepEqual(await ctx.collections.list(ws), []);
  await assert.rejects(ctx.collections.docs(ws, id), code('not_found'));
  await assert.rejects(ctx.collections.addDoc(ws, id, a), code('not_found'));
  await assert.rejects(
    ctx.collections.create(ws, { name: 'x', docIds: ['nowhere'] }),
    code('not_found')
  );
  assert.ok(workspace);
});

const everything = [
  'workspace.write',
  'members.read',
  'comments.read',
  'comments.write',
];

/** A server behind the app's own stores: members, comments and their events. */
function fakeServer(me = { id: 'u1', label: 'Ada', avatar: '/ada.png' }) {
  const account$ = new BehaviorSubject(me);
  const changed = new Subject();
  const comments = [];
  const calls = [];
  let count = 0;
  const server = {
    account$,
    changed,
    comments,
    calls,
    members: [],
    fail: undefined,
    hang: false,
    baseUrl: 'https://example.test',
  };
  const user = () => {
    const { id, label } = account$.value;
    return { id, name: label, avatarUrl: null };
  };
  const answer = async value => {
    if (server.hang) {
      return new Promise(() => {});
    }
    if (server.fail) {
      throw server.fail;
    }
    return value();
  };
  const stamp = () => new Date(1_000 + count).toISOString();
  const comment = id => comments.find(item => item.id === id);
  const replyAt = id => {
    for (const item of comments) {
      const index = item.replies.findIndex(reply => reply.id === id);
      if (index >= 0) {
        return { item, index };
      }
    }
    return undefined;
  };
  const operations = {
    listCommentsQuery: ({ docId, pagination }) => {
      const all = comments.filter(item => item.docId === docId);
      // One a page, so that paging is covered.
      const from = Number(pagination.after ?? 0);
      return {
        workspace: {
          comments: {
            edges: all.slice(from, from + 1).map(node => ({ node })),
            pageInfo: {
              hasNextPage: from + 1 < all.length,
              endCursor: String(from + 1),
            },
          },
        },
      };
    },
    createCommentMutation: ({ input }) => {
      const node = {
        id: `c${++count}`,
        docId: input.docId,
        content: input.content,
        resolved: false,
        createdAt: stamp(),
        updatedAt: stamp(),
        user: user(),
        replies: [],
      };
      comments.push(node);
      return { createComment: node };
    },
    createReplyMutation: ({ input }) => {
      const reply = {
        id: `r${++count}`,
        commentId: input.commentId,
        content: input.content,
        createdAt: stamp(),
        updatedAt: stamp(),
        user: user(),
      };
      comment(input.commentId).replies.push(reply);
      return { createReply: reply };
    },
    resolveCommentMutation: ({ input }) => {
      comment(input.id).resolved = input.resolved;
      return { resolveComment: true };
    },
    updateCommentMutation: ({ input }) => {
      comment(input.id).content = input.content;
      return { updateComment: true };
    },
    updateReplyMutation: ({ input }) => {
      const { item, index } = replyAt(input.id);
      item.replies[index].content = input.content;
      return { updateReply: true };
    },
    deleteCommentMutation: ({ id }) => {
      comments.splice(comments.indexOf(comment(id)), 1);
      return { deleteComment: true };
    },
    deleteReplyMutation: ({ id }) => {
      const { item, index } = replyAt(id);
      item.replies.splice(index, 1);
      return { deleteReply: true };
    },
  };
  const gql = async ({ query, variables }) => {
    calls.push(query.id);
    // What happens while the server works on the request.
    server.meanwhile?.(query.id);
    return answer(() => operations[query.id](structuredClone(variables)));
  };
  server.gql = gql;
  server.realtime = {
    request: async (name, input) => {
      calls.push(name);
      assert.equal(name, 'workspace.members.get');
      assert.equal(input.query, undefined, 'the server must not search');
      return answer(() => ({
        members: server.members.slice(input.skip, input.skip + input.take),
        memberCount: server.members.length,
      }));
    },
    subscribe: () => changed,
  };
  server.scope = {
    get: service =>
      service.name === 'ServerRealtimeService' ? server.realtime : { gql },
  };
  return server;
}

/** A workspace that says it is on that server. */
async function cloud(t, server, options = {}) {
  const space = await open(t, {
    manifest: { capabilities: everything },
    configure(framework) {
      framework.override(app.DefaultServerService, { server });
      framework
        .scope(app.WorkspaceScope)
        .override(app.WorkspaceServerService, { server });
    },
    ...options,
  });
  Object.defineProperty(space.workspace, 'flavour', { value: 'affine-cloud' });
  return space;
}

const member = (id, name, status = 'Accepted') => ({
  id,
  name,
  email: `${id}@secret.example`,
  avatarUrl: null,
  status,
  role: 'Collaborator',
  permission: 'Collaborator',
  inviteId: id,
});

test('a local workspace has no user, members or comments', async t => {
  const { ctx, ws } = await open(t, {
    manifest: { capabilities: everything },
  });
  const id = await ctx.docs.create(ws, { title: 'Note' });
  assert.equal(ctx.user.current(), undefined);
  assert.deepEqual(await ctx.workspaces.members(ws), []);
  await assert.rejects(ctx.comments.list(ws, id), code('unavailable'));
  assert.throws(
    () => ctx.comments.watch(ws, id, () => {}),
    code('unavailable')
  );
});

test('members and comments need their capabilities', async t => {
  const { ctx, ws } = await cloud(t, fakeServer(), {
    manifest: { capabilities: ['workspace.write'] },
  });
  const id = await ctx.docs.create(ws, { title: 'Note' });
  await assert.rejects(ctx.workspaces.members(ws), code('missing_capability'));
  await assert.rejects(ctx.comments.list(ws, id), code('missing_capability'));
  await assert.rejects(
    ctx.comments.create(ws, id, { text: 'x' }),
    code('missing_capability')
  );
});

test('the current user is the same in every session', async t => {
  const server = fakeServer();
  const first = await cloud(t, server);
  const second = await cloud(t, fakeServer());
  const ada = { id: 'u1', name: 'Ada', avatarUrl: '/ada.png' };
  assert.deepEqual(first.ctx.user.current(), ada);
  assert.deepEqual(second.ctx.user.current(), ada);
  const seen = [];
  first.ctx.user.onDidChange(user => seen.push(user));
  server.account$.next({ ...server.account$.value });
  await settle();
  assert.deepEqual(seen, []);
  server.account$.next({ id: 'u1', label: 'ada@secret.example' });
  await settle();
  server.account$.next(null);
  await settle();
  assert.deepEqual(seen, [{ id: 'u1', name: 'ada' }, undefined]);
});

test('members are listed without addresses or invitations', async t => {
  const server = fakeServer();
  server.members = [
    member('a', 'Ada'),
    member('b', 'Bob', 'Pending'),
    member('c', 'cy@secret.example'),
    member('d', 'Dee'),
    ...Array.from({ length: 150 }, (_, i) => member(`m${i}`, `Member ${i}`)),
  ];
  const { ctx, ws, host } = await cloud(t, server);
  const all = await ctx.workspaces.members(ws, { limit: 1000 });
  assert.equal(all.length, 153);
  assert.deepEqual(all.slice(0, 3), [
    { id: 'a', name: 'Ada' },
    { id: 'c', name: 'cy' },
    { id: 'd', name: 'Dee' },
  ]);
  assert.ok(!JSON.stringify(all).includes('@'));
  assert.equal((await ctx.workspaces.members(ws)).length, 100);
  assert.deepEqual(await ctx.workspaces.members(ws, { query: ' DE ' }), [
    { id: 'd', name: 'Dee' },
  ]);
  // Matching an address would tell it.
  assert.deepEqual(
    await ctx.workspaces.members(ws, { query: 'secret.example' }),
    []
  );
  for (const limit of [0, 1001, 1.5]) {
    await assert.rejects(
      ctx.workspaces.members(ws, { limit }),
      code('invalid')
    );
  }

  server.fail = Object.assign(new Error('no'), { name: 'SPACE_ACCESS_DENIED' });
  await assert.rejects(ctx.workspaces.members(ws), code('permission_denied'));
  server.fail = undefined;
  server.hang = true;
  const stop = new AbortController();
  const aborted = ctx.workspaces.members(ws, { signal: stop.signal });
  stop.abort(new Error('enough'));
  await assert.rejects(aborted, /enough/);
  const closed = ctx.workspaces.members(ws);
  host.binding.set();
  await assert.rejects(closed, code('closed'));
});

const textDelta = (workspace, docId, block) =>
  workspace.docCollection.docs
    .get(docId)
    .spaceDoc.getMap('blocks')
    .get(block)
    .get('prop:text')
    .toDelta();

async function note(space) {
  const id = await space.ctx.docs.create(space.ws, {
    title: 'Note',
    blocks: [{ flavour: 'affine:paragraph', text: 'Hello brave world' }],
  });
  const block = (await space.ctx.docs.readBlocks(space.ws, id)).find(
    ({ flavour }) => flavour === 'affine:paragraph'
  );
  return { id, block: block.id };
}

test('comments are made, answered, resolved and removed', async t => {
  const server = fakeServer();
  const space = await cloud(t, server);
  const { ctx, ws, workspace, take } = space;
  const { id, block } = await note(space);
  const seen = [];
  ctx.comments.watch(ws, id, list => seen.push(list));
  await until(() => seen.length === 1, 'the first list');
  assert.deepEqual(seen[0], []);
  take();

  const made = await ctx.comments.create(ws, id, {
    text: 'Why brave?\nAsking',
    blockId: block,
    start: 6,
    length: 5,
  });
  assert.equal(made.text, 'Why brave?\nAsking');
  assert.equal(made.quote, 'brave');
  assert.deepEqual(made.author, { id: 'u1', name: 'Ada' });
  assert.deepEqual(made.anchors, [{ blockId: block, start: 6, length: 5 }]);
  assert.deepEqual(textDelta(workspace, id, block), [
    { insert: 'Hello ' },
    { insert: 'brave', attributes: { [`comment-${made.id}`]: true } },
    { insert: ' world' },
  ]);
  assert.ok(take().every(({ source }) => source === 'plugin'));
  await until(() => seen.at(-1).length === 1, 'the new comment');

  const plain = await ctx.comments.create(ws, id, { text: 'About it all' });
  assert.deepEqual([plain.anchors, plain.quote], [[], undefined]);
  const reply = await ctx.comments.reply(ws, id, made.id, 'Because');
  assert.equal(reply.text, 'Because');
  await assert.rejects(
    ctx.comments.reply(ws, id, reply.id, 'no'),
    code('invalid')
  );
  await assert.rejects(
    ctx.comments.reply(ws, id, 'other', 'no'),
    code('not_found')
  );
  await ctx.comments.update(ws, id, reply.id, 'Because so');
  await ctx.comments.update(ws, id, made.id, 'Why?');
  await ctx.comments.resolve(ws, id, made.id);
  let list = await ctx.comments.list(ws, id);
  assert.deepEqual(
    list.map(item => [item.text, item.resolved, item.quote]),
    [
      ['Why?', true, 'brave'],
      ['About it all', false, undefined],
    ]
  );
  assert.deepEqual(
    list[0].replies.map(item => item.text),
    ['Because so']
  );
  assert.equal(
    textDelta(workspace, id, block)[1].attributes[`comment-${made.id}`],
    false
  );
  // Typing moves the marks without asking the server again.
  const requests = server.calls.length;
  const paragraph = workspace.docCollection.docs
    .get(id)
    .spaceDoc.getMap('blocks')
    .get(block)
    .get('prop:text');
  paragraph.insert(0, '>> ');
  await until(() => seen.at(-1)[0].anchors[0].start === 9, 'the moved anchor');
  assert.equal(server.calls.length, requests);

  // Somebody else's change arrives as an event.
  server.comments[1].resolved = true;
  server.changed.next({});
  await until(() => seen.at(-1)[1]?.resolved === true, 'the event');

  // The marked text is deleted: the comment stays and marks nothing.
  const blocks = workspace.docCollection.docs.get(id).spaceDoc.getMap('blocks');
  const parent = [...blocks.values()].find(item =>
    item.get('sys:children')?.toArray().includes(block)
  );
  blocks.doc.transact(() => {
    const children = parent.get('sys:children');
    children.delete(children.toArray().indexOf(block), 1);
    blocks.delete(block);
  });
  await until(() => seen.at(-1)[0].anchors.length === 0, 'the anchor');
  await ctx.comments.resolve(ws, id, made.id, false);

  await ctx.comments.remove(ws, id, reply.id);
  await ctx.comments.remove(ws, id, made.id);
  list = await ctx.comments.list(ws, id);
  assert.deepEqual(
    list.map(item => item.id),
    [plain.id]
  );
});

test('a removed comment leaves no mark', async t => {
  const space = await cloud(t, fakeServer());
  const { ctx, ws, workspace } = space;
  const { id, block } = await note(space);
  const made = await ctx.comments.create(ws, id, {
    text: 'All of it',
    blockId: block,
  });
  assert.equal(made.quote, 'Hello brave world');
  await ctx.comments.remove(ws, id, made.id);
  assert.deepEqual(textDelta(workspace, id, block), [
    { insert: 'Hello brave world' },
  ]);
});

test('comments reject what cannot be done', async t => {
  const server = fakeServer();
  const space = await cloud(t, server);
  const { ctx, ws, host } = space;
  const { id, block } = await note(space);
  for (const input of [
    { text: ' ' },
    { text: 'x', start: 1 },
    { text: 'x', blockId: block, start: 10, length: 20 },
    { text: 'x', blockId: block, length: 0 },
  ]) {
    await assert.rejects(ctx.comments.create(ws, id, input), code('invalid'));
  }
  await assert.rejects(
    ctx.comments.create(ws, id, { text: 'x', blockId: 'gone' }),
    code('not_found')
  );
  await assert.rejects(ctx.comments.list(ws, 'nowhere'), code('not_found'));
  assert.deepEqual(server.comments, []);

  // Marking text changes the note.
  host.binding.permission = async (_, action) =>
    action === 'Doc_Update' ? undefined : true;
  await assert.rejects(
    ctx.comments.create(ws, id, { text: 'x', blockId: block }),
    code('offline')
  );
  host.binding.permission = async (_, action) => action !== 'Doc_Update';
  await assert.rejects(
    ctx.comments.create(ws, id, { text: 'x', blockId: block }),
    code('permission_denied')
  );
  assert.deepEqual(server.comments, []);
  // The server alone decides who may comment.
  await ctx.comments.create(ws, id, { text: 'x' });
  server.fail = { status: 403, name: 'DOC_ACTION_DENIED', message: 'No' };
  await assert.rejects(ctx.comments.list(ws, id), code('permission_denied'));
  await assert.rejects(
    ctx.comments.create(ws, id, { text: 'x' }),
    code('permission_denied')
  );
  const errors = [];
  ctx.comments.watch(
    ws,
    id,
    () => assert.fail('nothing to give'),
    error => errors.push(error.code)
  );
  await until(() => errors.length > 0, 'the error');
  assert.deepEqual(errors, ['permission_denied']);
  server.fail = undefined;

  server.hang = true;
  const pending = ctx.comments.list(ws, id);
  await settle();
  host.binding.set();
  await assert.rejects(pending, code('closed'));
});

/**
 * As the realtime manager: it says when a subscription is ready, and one that
 * the server refuses ends with an error and hears nothing more.
 */
function liveServer() {
  const server = fakeServer();
  const live = new Set();
  server.live = live;
  server.subscriptions = 0;
  server.refusal = undefined;
  server.realtime.subscribe = () =>
    new Observable(subscriber => {
      server.subscriptions++;
      live.add(subscriber);
      setImmediate(() => {
        if (server.refusal) {
          subscriber.error(server.refusal);
        } else {
          subscriber.next({ type: 'ready' });
        }
      });
      return () => live.delete(subscriber);
    });
  /** What someone else does, and the event if anyone still hears it. */
  server.another = () => {
    server.comments.push({
      ...server.comments[0],
      id: `other${server.comments.length}`,
      replies: [],
    });
    live.forEach(subscriber => subscriber.next({}));
  };
  return server;
}

test('a comment watch subscribes again after the server ends it', async t => {
  const server = liveServer();
  const { ctx, ws } = await cloud(t, server);
  const id = await ctx.docs.create(ws, { title: 'Note' });
  await ctx.comments.create(ws, id, { text: 'First' });
  const seen = [];
  const errors = [];
  const watch = ctx.comments.watch(
    ws,
    id,
    list => seen.push(list.length),
    error => errors.push(error.code)
  );
  await until(() => seen.at(-1) === 1, 'the first list');

  // Nothing else happens in this client, so only the watch itself can notice.
  server.live.forEach(subscriber => subscriber.error(new Error('restarting')));
  server.another();
  await until(() => seen.at(-1) === 2, 'what was missed');
  assert.equal(server.live.size, 1);
  server.another();
  await until(() => seen.at(-1) === 3, 'the next comment');
  assert.deepEqual(errors, ['unavailable']);

  // The manager completes every subscription when it is shut down.
  server.live.forEach(subscriber => subscriber.complete());
  server.another();
  await until(() => seen.at(-1) === 4, 'after completion');
  assert.deepEqual(errors, ['unavailable']);

  // A disposed watch does not come back.
  const made = server.subscriptions;
  server.live.forEach(subscriber => subscriber.error(new Error('again')));
  watch.dispose();
  await new Promise(resolve => setTimeout(resolve, 1200));
  assert.equal(server.subscriptions, made);
  assert.equal(server.live.size, 0);
});

test('a refused comment watch is reported once and tries again', async t => {
  const server = liveServer();
  server.refusal = new Error('no');
  const { ctx, ws } = await cloud(t, server);
  const id = await ctx.docs.create(ws, { title: 'Note' });
  const seen = [];
  const errors = [];
  ctx.comments.watch(
    ws,
    id,
    list => seen.push(list.length),
    error => errors.push(error.code)
  );
  await until(() => errors.length > 0 && seen.length > 0, 'the refusal');
  assert.equal(server.subscriptions, 1);

  // The next change does not wait for the delay.
  await ctx.comments.create(ws, id, { text: 'Still refused' });
  await until(() => seen.at(-1) === 1, 'the own comment');
  assert.equal(server.subscriptions, 2);
  assert.equal(server.live.size, 0);
  assert.deepEqual(errors, ['unavailable']);

  server.refusal = undefined;
  await ctx.comments.create(ws, id, { text: 'Allowed again' });
  await until(() => seen.at(-1) === 2, 'the second comment');
  server.another();
  await until(() => seen.at(-1) === 3, 'another person');
  assert.equal(server.live.size, 1);

  // A new outage is news.
  server.live.forEach(subscriber => subscriber.error(new Error('gone')));
  assert.deepEqual(errors, ['unavailable', 'unavailable']);
});

/** The models of an open editor on the note. */
function editor(space, id) {
  const store = space.workspace.docCollection.docs.get(id).getStore();
  store.load();
  const [root] = store.getModelsByFlavour('affine:note');
  const add = flavour => store.addBlock(flavour, {}, root);
  const marks = block => ({ ...store.getModelById(block).props.comments });
  /** As the app marks a block for a comment of the user. */
  const userMarks = (block, comment) => {
    const model = store.getModelById(block);
    store.updateBlock(model, {
      comments: { [comment]: true, ...model.props.comments },
    });
  };
  return { store, add, marks, userMarks };
}

const anchorsById = async ({ ctx, ws }, id) =>
  Object.fromEntries(
    (await ctx.comments.list(ws, id)).map(item => [item.id, item.anchors])
  );

for (const flavour of ['affine:image', 'affine:table']) {
  test(`an open editor sees the marks of a ${flavour} block`, async t => {
    const server = fakeServer();
    const space = await cloud(t, server);
    const { ctx, ws } = space;
    const { id } = await note(space);
    const { add, marks, userMarks } = editor(space, id);
    const block = add(flavour);

    const first = await ctx.comments.create(ws, id, {
      text: 'One',
      blockId: block,
    });
    assert.deepEqual(first.anchors, [{ blockId: block }]);
    assert.deepEqual(marks(block), { [first.id]: true });
    const second = await ctx.comments.create(ws, id, {
      text: 'Two',
      blockId: block,
    });
    assert.deepEqual(marks(block), { [first.id]: true, [second.id]: true });

    await ctx.comments.resolve(ws, id, first.id);
    assert.deepEqual(marks(block), { [first.id]: false, [second.id]: true });
    await ctx.comments.remove(ws, id, first.id);
    assert.deepEqual(marks(block), { [second.id]: true });

    // The next comment of the user keeps what the plugin did.
    server.comments.push({
      ...server.comments[0],
      id: 'user1',
    });
    userMarks(block, 'user1');
    assert.deepEqual(marks(block), { user1: true, [second.id]: true });
    assert.deepEqual(await anchorsById(space, id), {
      [second.id]: [{ blockId: block }],
      user1: [{ blockId: block }],
    });
    await ctx.comments.remove(ws, id, 'user1');
    assert.deepEqual(marks(block), { [second.id]: true });
  });
}

test('marks on canvas elements are resolved and removed', async t => {
  const server = fakeServer();
  const space = await cloud(t, server);
  const { ctx, ws, workspace } = space;
  const { id } = await note(space);
  const made = await ctx.comments.create(ws, id, { text: 'On a shape' });
  const { store } = editor(space, id);
  const [page] = store.getModelsByFlavour('affine:page');
  const canvas = store.addBlock('affine:surface', {}, page.id);
  const elements = workspace.docCollection.docs
    .get(id)
    .spaceDoc.getMap('blocks')
    .get(canvas)
    .get('prop:elements')
    .get('value');
  // The app stores the marks as a plain object.
  const element = new elements.constructor([
    ['type', 'shape'],
    ['id', 'el'],
    ['index', 'a0'],
    ['xywh', '[0,0,100,100]'],
    ['comments', { [made.id]: true, other: true }],
  ]);
  elements.set('el', element);

  assert.deepEqual((await anchorsById(space, id))[made.id], [
    { blockId: canvas, elementId: 'el' },
  ]);
  await ctx.comments.resolve(ws, id, made.id);
  assert.deepEqual(element.get('comments'), { [made.id]: false, other: true });
  await ctx.comments.remove(ws, id, made.id);
  assert.deepEqual(element.get('comments'), { other: true });
});

test('changing the words keeps the attachments', async t => {
  const server = fakeServer();
  const space = await cloud(t, server);
  const { ctx, ws } = space;
  const { id, block } = await note(space);
  const made = await ctx.comments.create(ws, id, {
    text: 'With a picture',
    blockId: block,
  });
  const reply = await ctx.comments.reply(ws, id, made.id, 'And a file');
  const attachments = [{ id: 'f', url: '/f.png' }];
  const [stored] = server.comments;
  Object.assign(stored.content, { attachments, mode: 'edgeless' });
  Object.assign(stored.replies[0].content, { attachments });

  await ctx.comments.update(ws, id, made.id, 'New words');
  await ctx.comments.update(ws, id, reply.id, 'Other words');
  assert.deepEqual(stored.content.attachments, attachments);
  assert.equal(stored.content.mode, 'edgeless');
  assert.equal(stored.content.preview, 'Hello brave world');
  assert.deepEqual(stored.replies[0].content.attachments, attachments);
  const [now] = await ctx.comments.list(ws, id);
  assert.deepEqual(
    [now.text, now.replies[0].text],
    ['New words', 'Other words']
  );
});

test('a new comment marks its words if the text changes meanwhile', async t => {
  const server = fakeServer();
  const space = await cloud(t, server);
  const { ctx, ws, workspace } = space;
  const { id, block } = await note(space);
  const text = workspace.docCollection.docs
    .get(id)
    .spaceDoc.getMap('blocks')
    .get(block)
    .get('prop:text');
  const whileCreating = change => {
    server.meanwhile = name => {
      if (name === 'createCommentMutation') {
        server.meanwhile = undefined;
        change();
      }
    };
  };
  const range = { text: 'Which?', blockId: block, start: 6, length: 5 };
  const marked = comment =>
    textDelta(workspace, id, block)
      .filter(({ attributes }) => attributes?.[`comment-${comment.id}`])
      .map(({ insert }) => insert)
      .join('');

  // Before, inside and right after the range.
  whileCreating(() => {
    text.insert(11, '!');
    text.insert(8, '--');
    text.insert(0, 'Oh! ');
  });
  const moved = await ctx.comments.create(ws, id, range);
  assert.equal(moved.quote, 'brave');
  assert.equal(marked(moved), 'br--ave');
  assert.deepEqual(moved.anchors, [{ blockId: block, start: 10, length: 7 }]);

  // The words are gone: it marks nothing else.
  whileCreating(() => text.delete(0, text.length - 3));
  const gone = await ctx.comments.create(ws, id, {
    ...range,
    start: 0,
    length: 3,
  });
  assert.deepEqual(gone.anchors, []);
  assert.equal(marked(gone), '');
});

test('a note that is not downloaded does not look unmarked', async t => {
  const server = fakeServer();
  const space = await cloud(t, server);
  const { ctx, ws, workspace } = space;
  workspace.docCollection.meta.addDocMeta({
    id: 'remote',
    title: 'Remote',
    tags: [],
    createDate: 1,
  });
  // Nothing to look for without comments, and none to mark.
  assert.deepEqual(await ctx.comments.list(ws, 'remote'), []);
  await ctx.comments.create(ws, 'remote', { text: 'About it all' });
  const [stored] = server.comments;

  const errors = [];
  const seen = [];
  ctx.comments.watch(
    ws,
    'remote',
    list => seen.push(list),
    error => errors.push(error.code)
  );
  for (const call of [
    () => ctx.comments.list(ws, 'remote'),
    () => ctx.comments.create(ws, 'remote', { text: 'x', blockId: 'line' }),
    () => ctx.comments.resolve(ws, 'remote', stored.id),
    () => ctx.comments.remove(ws, 'remote', stored.id),
  ]) {
    await assert.rejects(call(), code('not_downloaded'));
  }
  assert.equal(server.comments.length, 1);
  assert.equal(stored.resolved, false);
  await until(() => errors.length > 0, 'the error of the watch');
  assert.deepEqual([...new Set(errors)], ['not_downloaded']);
  assert.deepEqual(seen, []);

  // The content arrives.
  const blocks = workspace.docCollection.docs
    .get('remote')
    .spaceDoc.getMap('blocks');
  blocks.set(
    'line',
    new blocks.constructor([['sys:flavour', 'affine:paragraph']])
  );
  await until(() => seen.length === 1, 'the comments');
  assert.deepEqual(seen[0][0].anchors, []);
});

test('one day with two journals gives the one the app opens', async t => {
  const { ctx, ws, scope, workspace } = await open(t);
  const date = '2026-07-08';
  const first = await ctx.journals.ensure(ws, date);
  const second = await ctx.docs.create(ws, { title: date });
  await ctx.docs.updateMeta(ws, second, { journal: date });
  // Made earlier, but later in the note list, as after a merge of two devices.
  workspace.docCollection.meta.setDocMeta(second, { createDate: 0 });
  const opened = scope.get(app.JournalService).journalsByDate$(date).value;
  assert.deepEqual(
    opened.map(doc => doc.id),
    [first, second]
  );
  assert.deepEqual(ctx.journals.get(ws, date), [first, second]);
  assert.equal(await ctx.journals.ensure(ws, date), first);
});

test('a collection that two devices changed is the copy the app uses', async t => {
  const first = await open(t);
  const { ctx, ws } = first;
  const picked = await ctx.docs.create(ws, { title: 'Picked' });
  const id = await ctx.collections.create(ws, { name: 'New' });
  const second = await open(t, { from: first });
  sync(first, second);
  await ctx.collections.rename(ws, id, 'One');
  await second.ctx.collections.rename(second.ws, id, 'Two');
  sync(first, second);
  await settle();
  const stored = () =>
    first.workspace.rootYDoc.getMap('setting').get('collections').toArray();
  assert.equal(stored().length, 2);
  const used = stored()[0].name;
  assert.deepEqual(
    (await ctx.collections.list(ws)).map(row => row.name),
    [used]
  );

  await ctx.collections.rename(ws, id, 'Final');
  await ctx.collections.addDoc(ws, id, picked);
  assert.deepEqual(await ctx.collections.list(ws), [
    { id, name: 'Final', docIds: [picked], filtered: false },
  ]);
  await ctx.collections.remove(ws, id);
  assert.deepEqual(await ctx.collections.list(ws), []);
  assert.deepEqual(stored(), []);
});

/** A journal date as AFFiNE versions before the properties table stored it. */
function oldJournal(workspace, id, date) {
  const map = entries => new Y.Map(Object.entries(entries));
  const root = workspace.rootYDoc.getMap('affine:workspace-properties');
  if (!root.get('pageProperties')) {
    root.set('pageProperties', new Y.Map());
  }
  root
    .get('pageProperties')
    .set(id, map({ system: map({ journal: map({ value: date }) }) }));
}

test('a journal of an older AFFiNE version is a journal of its day', async t => {
  const { ctx, ws, scope, workspace } = await open(t);
  const date = '2024-03-04';
  const old = await ctx.docs.create(ws, { title: date });
  const days = [];
  ctx.journals.onDidChange(ws, () =>
    days.push(ctx.journals.list(ws).map(entry => entry.date))
  );
  // An event shows that the watch is running.
  await ctx.journals.ensure(ws, '2024-01-01');
  await until(() => days.length > 0, 'the first journal event');
  oldJournal(workspace, old, date);
  await until(() => days.at(-1).includes(date), 'the old journal event');
  assert.deepEqual(
    scope
      .get(app.JournalService)
      .journalsByDate$(date)
      .value.map(doc => doc.id),
    [old]
  );
  assert.deepEqual(ctx.journals.get(ws, date), [old]);
  assert.equal(ctx.journals.date(ws, old), date);
  assert.deepEqual(ctx.journals.list(ws, { from: '2024-02-01' }), [
    { date, docIds: [old] },
  ]);
  assert.equal(await ctx.journals.ensure(ws, date), old);
  assert.equal(ctx.docs.list(ws).length, 2);

  // As in the app, a later change in the new store wins.
  await ctx.docs.updateMeta(ws, old, { journal: null });
  assert.deepEqual(ctx.journals.get(ws, date), []);
  assert.equal(ctx.journals.date(ws, old), undefined);
});

test('ensure never returns the ID of a note that was not made', async t => {
  const { ctx, ws, host } = await open(t);
  const date = '2026-09-10';
  const held = await ctx.journals.ensure(ws, date);
  const services = app.organisationServices();
  // The app holds a journal that the list of journals does not show.
  host.binding.organisation = workspace => {
    const core = services(workspace);
    return { ...core, journals: { ...core.journals, all: () => [] } };
  };
  assert.equal(await ctx.journals.ensure(ws, date), held);
  assert.equal(ctx.docs.list(ws).length, 1);
});

test('folders and collections are for every member, as in the sidebar', async t => {
  const { ctx, ws, host } = await open(t);
  host.binding.permission = async (_, action, target) =>
    action === 'Doc_Update' && target === ws.id;
  const folder = await ctx.folders.create(ws, { name: 'Projects' });
  await ctx.folders.rename(ws, folder, 'Plans');
  await ctx.collections.create(ws, { name: 'All' });
  // Without the right to the workspace, the server would drop the change.
  host.binding.permission = async () => false;
  await assert.rejects(
    ctx.folders.create(ws, { name: 'Lost' }),
    code('permission_denied')
  );
});
