import assert from 'node:assert/strict';
import { test } from 'node:test';

import { collaboration } from './collaboration-fixture.mjs';
import { id as plugin } from './host-fixture.mjs';

const capabilities = [
  'members.read',
  'grants.read',
  'grants.manage',
  'workspace.write',
];
const title = 'پیش‌نویس / Draft';
const user = 'bob';
const rights = role => ({
  role,
  allowed: {
    none: [],
    reader: ['Doc.Read', 'Doc.Users.Read'],
    editor: ['Doc.Read', 'Doc.Update'],
    manager: ['Doc.Read', 'Doc.Update', 'Doc.Users.Manage', 'Doc.Delete'],
  }[role],
});

async function setup(t, review = () => true) {
  const prompts = [];
  const space = await collaboration(t, {
    manifest: { capabilities },
    review: async change => {
      prompts.push(change);
      return review(change);
    },
  });
  const { ctx, ws, engine, workspace, server } = space;
  const id = await ctx.docs.create(ws, { title });
  space.take();
  workspace.engine.usesWorkspaceState = false;
  engine.waitForSynced = async (_, signal, options) => {
    signal.throwIfAborted();
    assert.equal(options.delivered, true);
  };
  const state = {
    generation: '4',
    target: {
      id: user,
      name: 'Bob person@example.test',
      member: true,
      available: true,
      direct: null,
      effective: rights('manager'),
      email: 'secret@example.test',
    },
    defaults: {
      workspace: 'manager',
      note: null,
      member: rights('manager'),
      public: rights('none'),
    },
  };
  const commits = [];
  let clock = 180;
  server.grants = (name, input, audience) => {
    const { change, review } = input;
    const scoped = { ...audience, docId: id };
    switch (name) {
      case 'doc.access.list':
        return {
          ...scoped,
          defaults: state.defaults,
          items: [state.target],
          nextAfter: null,
          totalCount: 45,
          ...state.page,
        };
      case 'doc.grant.review':
        return {
          sharedTitle: title,
          review: {
            ...scoped,
            action: change.action,
            role: change.role,
            revision: {
              updatedAt: 144,
              rootUpdatedAt: 140,
              trashedAt: state.trash ?? null,
              lifecycleUpdatedAt: null,
            },
            connectionId: 'now',
            permissionGeneration: state.generation,
            reviewedAt: clock++,
            target: state.target,
            proposed: rights(
              state.target.available ? (change.role ?? 'manager') : 'none'
            ),
            ifReactivated: state.target.available ? null : rights('manager'),
            ...state.review,
          },
        };
      case 'doc.grant.apply': {
        commits.push(review);
        if (state.commitConflict) return { stale: true };
        const previousRole = state.target.direct;
        state.target.direct = review.role;
        state.target.effective = review.proposed;
        return {
          stale: false,
          workspaceId: ws.id,
          docId: id,
          accountId: 'alice',
          targetUserId: user,
          previousRole,
          role: review.role,
        };
      }
    }
    throw new Error('Unknown grant operation');
  };
  const api = ctx.documentAccess;
  return {
    ...space,
    api,
    id,
    state,
    prompts,
    commits,
    ask: opts => api.requestGrant(ws, id, user, 'reader', opts),
  };
}

test('document grants need separate people, note access and administration permissions', async t => {
  for (const missing of capabilities.slice(0, 3)) {
    const { ctx, ws, calls } = await collaboration(t, {
      manifest: { capabilities: capabilities.filter(c => c !== missing) },
    });
    const api = ctx.documentAccess;
    if (missing !== 'grants.manage') {
      await assert.rejects(api.list(ws, 'note'), {
        code: 'missing_capability',
      });
      assert.throws(() => api.onDidChange(ws, 'note', () => {}), {
        code: 'missing_capability',
      });
    }
    for (const promise of [
      api.requestGrant(ws, 'note', user, 'reader'),
      api.requestChangeRole(ws, 'note', user, 'editor'),
      api.requestRevoke(ws, 'note', user),
    ]) {
      await assert.rejects(promise, { code: 'missing_capability' });
    }
    assert.equal(calls.length, 0);
  }
  const { ctx, ws, host } = await collaboration(t, {
    cloud: false,
    manifest: { capabilities },
  });
  assert.equal(ctx.env.supports('document-grants'), true);
  const permissions = host.grants.list(host.entries.get(plugin));
  for (const name of ['grants.read', 'grants.manage'])
    assert(permissions.some(item => item.permission === name && item.allowed));
  assert.throws(() => ctx.documentAccess.onDidChange(ws, 'note', () => {}), {
    code: 'unavailable',
  });
  await assert.rejects(ctx.documentAccess.list(ws, 'note'), {
    code: 'unavailable',
  });
});

test('one bounded page exposes precisely scoped rights without addressing data or counts', async t => {
  const { api, ws, id, state, server, calls } = await setup(t);
  state.page = { nextAfter: user };
  const page = await api.list(ws, id, { limit: 1 });
  assert.equal(page.nextAfter, user);
  assert.deepEqual(
    Object.keys(page).sort((a, b) => a.localeCompare(b)),
    ['defaults', 'items', 'nextAfter']
  );
  assert.deepEqual(page.items, [
    {
      id: user,
      name: 'Bob person',
      member: true,
      available: true,
      direct: null,
      effective: {
        role: 'manager',
        allowed: ['read', 'edit', 'delete', 'manageGrants'],
      },
    },
  ]);
  assert.deepEqual(page.defaults.member, page.items[0].effective);
  assert.equal(page.defaults.note, null);
  assert(!JSON.stringify(page).includes('@'));
  state.page = { nextAfter: null, items: [] };
  const last = await api.list(ws, id, { after: page.nextAfter });
  assert(!('nextAfter' in last));
  assert.deepEqual(calls.at(-1).input, {
    workspaceId: ws.id,
    docId: id,
    limit: 25,
    after: user,
  });
  for (const opts of [
    { limit: 0 },
    { limit: 51 },
    { limit: true },
    { after: 1 },
    { after: '..' },
  ])
    await assert.rejects(api.list(ws, id, opts), { code: 'invalid' });
  for (const invalid of [
    { nextAfter: 'other' },
    { items: [state.target, state.target] },
    { docId: 'other' },
    { defaults: null },
    {
      items: [{ ...state.target, effective: { role: 'manager', allowed: [] } }],
    },
  ]) {
    state.page = invalid;
    await assert.rejects(api.list(ws, id), { code: 'unavailable' });
  }
  server.actor = 'other';
  await assert.rejects(api.list(ws, id), { code: 'permission_denied' });
});

test('confirmation binds the note, named person, direct role and remaining effective access', async t => {
  const { api, ws, id, prompts, commits, ask, state } = await setup(
    t,
    () => prompts.length !== 1
  );
  assert.equal(await ask(), 'cancelled');
  assert.equal(commits.length, 0);
  assert.equal(await ask(), 'granted');
  const prompt = prompts[1];
  assert.equal(prompt.recipient.id, user);
  assert.equal(prompt.recipient.name, 'Bob person');
  assert.equal(prompt.doc.title, title);
  assert.equal(prompt.account.id, 'alice');
  assert.equal(prompt.recipient.effective.role, 'manager');
  assert.equal(prompt.proposed.role, 'reader');
  assert.equal(commits[0].reviewedAt, 181);
  assert.equal(await api.requestChangeRole(ws, id, user, 'editor'), 'changed');
  assert.equal(state.target.direct, 'editor');
  assert.equal(await api.requestRevoke(ws, id, user), 'revoked');
  assert.equal(state.target.direct, null);
  assert.equal(prompts.at(-1).role, null);
  assert.equal(prompts.at(-1).proposed.role, 'manager');
  assert.equal(prompts.at(-1).proposed.allowed.includes('manageGrants'), true);
  assert.equal(commits.length, 3);
});

test('a change during review or disposal cannot be silently applied to a different person or note', async t => {
  for (const [cause, code] of [
    ['account', 'closed'],
    ['person', 'unavailable'],
    ['direct', 'stale'],
    ['revision', 'stale'],
    ['rename', 'stale'],
    ['next', 'stale'],
    ['connection', 'stale'],
    ['membership', 'stale'],
    ['access', 'permission_denied'],
    ['approval', 'permission_denied'],
    ['commit', 'stale'],
  ]) {
    const { state, host, server, ask, commits } = await setup(t, () => {
      switch (cause) {
        case 'account':
          server.account$.next({ id: 'new' });
          break;
        case 'person':
          state.target.id = 'different';
          break;
        case 'direct':
          state.target.direct = 'editor';
          break;
        case 'revision':
          state.generation = '5';
          break;
        case 'rename':
          state.target.name = 'Bob changed';
          break;
        case 'next':
          state.review = { proposed: rights('editor') };
          break;
        case 'connection':
          state.review = { connectionId: 'new' };
          break;
        case 'membership':
          state.target.effective = rights('none');
          break;
        case 'access':
          server.before = () => {
            throw Object.assign(new Error('private data'), { status: 403 });
          };
          break;
        case 'approval':
          host.grants.set(host.entries.get(plugin), ['grants.manage'], false);
          break;
        case 'commit':
          state.commitConflict = true;
          break;
      }
      return true;
    });
    await assert.rejects(ask(), { code }, cause);
    assert.equal(commits.length, cause === 'commit' ? 1 : 0, cause);
  }
});

test('inputs and server identities must be unambiguous before a proposal is shown', async t => {
  const { api, ws, id, state, ask, prompts } = await setup(t);
  for (const role of ['owner', 'none', 'external', 'Editor', null, 7]) {
    await assert.rejects(api.requestGrant(ws, id, user, role), {
      code: 'invalid',
    });
  }
  for (const key of ['', 4, 'bad\nname', 'a@b.test'])
    await assert.rejects(api.requestRevoke(ws, id, key), { code: 'invalid' });
  for (const review of [
    { role: 'owner' },
    { target: null },
    { proposed: null },
    { connectionId: null },
    { action: 'change' },
  ]) {
    state.review = review;
    await assert.rejects(ask(), { code: 'unavailable' });
  }
  state.review = {};
  state.target.direct = 'owner';
  await assert.rejects(api.requestRevoke(ws, id, user), { code: 'stale' });
  assert.equal(prompts.length, 0);
});

test('watchers only invalidate and stop on authority loss, grant removal or disposal', async t => {
  for (const end of ['access', 'permission', 'dispose']) {
    const { host, api, id, ws, topic, server } = await setup(t);
    const received = [];
    const watch = api.onDidChange(ws, id, (...args) => received.push(args));
    await new Promise(setImmediate);
    assert.deepEqual(received, [[]]);
    const changes = topic('doc.grants.changed');
    assert.equal(changes.observers.length, 1);
    changes.next({ secret: 'private' });
    await new Promise(setImmediate);
    assert.deepEqual(received, [[], []]);
    if (end === 'access') {
      server.before = () => {
        throw Object.assign(new Error('secret'), { status: 403 });
      };
      changes.next({});
      await new Promise(setImmediate);
      assert.deepEqual(received, [[], [], []]);
    } else if (end === 'permission')
      host.grants.set(host.entries.get(plugin), ['grants.read'], false);
    else watch.dispose();
    for (const name of [
      'doc.grants.changed',
      'doc.share-state.changed',
      'workspace.members.changed',
      'workspace.config.changed',
      'workspace.access.changed',
    ]) {
      assert.equal(topic(name).observers.length, 0, name);
    }
    watch.dispose();
  }
});

test('deletion or loss of note access invalidates once and cancels an outstanding permission read', async t => {
  for (const kind of ['deleted', 'access', 'dispose']) {
    const { host, api, id, ws, topic, server, calls } = await setup(t);
    const received = [];
    const watch = api.onDidChange(ws, id, (...args) => received.push(args));
    await new Promise(setImmediate);
    assert.deepEqual(received, [[]]);
    const changes = topic('doc.grants.changed');
    let release;
    server.before = () =>
      new Promise(resolve => {
        release = resolve;
      });
    changes.next({});
    await new Promise(setImmediate);
    const pending = calls.at(-1).signal;
    assert.equal(pending.aborted, false);
    const emit = (docId, kind) =>
      host.binding.changes.emit({
        docId,
        kind,
        source: 'user',
        added: [],
        changed: [],
        removed: [],
      });
    emit('another', 'deleted');
    emit(id, 'metadata');
    await new Promise(setImmediate);
    assert.deepEqual(received, [[]]);
    if (kind === 'dispose') watch.dispose();
    else {
      emit(id, kind);
      emit(id, 'deleted');
    }
    await new Promise(setImmediate);
    release();
    await new Promise(setImmediate);
    assert.deepEqual(received, kind === 'dispose' ? [[]] : [[], []], kind);
    assert.equal(pending.aborted, true, kind);
    assert.equal(changes.observers.length, 0, kind);
    watch.dispose();
  }
});

test('review distinguishes nonmembers and explains what a dormant account would regain', async t => {
  const { ws, api, id, state, prompts, commits } = await setup(t, () => false);
  state.target.direct = 'reader';
  state.target.effective = rights('reader');
  state.target.member = false;
  assert.equal(
    await api.requestChangeRole(ws, id, user, 'editor'),
    'cancelled'
  );
  assert.equal(prompts.at(-1).recipient.member, false);
  assert.equal(prompts.at(-1).ifReactivated, null);
  state.target.available = false;
  state.target.member = true;
  state.target.effective = rights('none');
  await assert.rejects(api.requestChangeRole(ws, id, user, 'editor'), {
    code: 'permission_denied',
  });
  assert.equal(await api.requestRevoke(ws, id, user), 'cancelled');
  assert.equal(prompts.at(-1).recipient.available, false);
  assert.equal(prompts.at(-1).ifReactivated.role, 'manager');
  assert.equal(prompts.at(-1).proposed.role, 'none');
  state.review = { ifReactivated: null };
  await assert.rejects(api.requestRevoke(ws, id, user), {
    code: 'unavailable',
  });
  assert.equal(prompts.length, 2);
  assert.equal(commits.length, 0);
});
