import assert from 'node:assert/strict';
import { test } from 'node:test';

import { collaboration } from './collaboration-fixture.mjs';
import { id as plugin } from './host-fixture.mjs';

const capabilities = [
  'members.read',
  'membership.read',
  'membership.invite',
  'membership.manage',
];
const address = 'name@example.test';
async function setup(t, answer = () => true) {
  const prompts = [];
  const space = await collaboration(t, {
    manifest: { capabilities },
    review: async change => {
      prompts.push(change);
      return answer(change);
    },
  });
  const { ws, ctx, engine, workspace, server } = space;
  const sync = [];
  engine.waitForSynced = async (id, signal, options) => {
    sync.push(id);
    signal.throwIfAborted();
    assert.equal(options.delivered, true);
  };
  const requests = [];
  const commits = [];
  const state = {};
  let clock = 101;
  server.fetch = async (path, options) => {
    assert.equal(path, '/api/workspaces/' + ws.id + '/membership');
    assert.equal(options.redirect, 'error');
    assert.equal(options.credentials, 'include');
    assert.equal(options.cache, 'no-store');
    assert.equal(options.method, 'POST');
    assert.equal(options.headers['Content-Type'], 'application/json');
    const req = JSON.parse(options.body);
    assert.equal(req.accountId, 'alice');
    requests.push(req);
    const audience = {
      workspaceId: ws.id,
      accountId: 'alice',
      ...state.audience,
    };
    if (state.fetch) return state.fetch(req, options);
    const { change, op, review } = req;
    const respond = value => ({ json: async () => structuredClone(value) });
    if (state.error) return respond({ error: state.error });
    if (op === 'list')
      return respond({ ...audience, items: [], more: false, ...state.page });
    if (op === 'apply') {
      commits.push(review);
      return respond({
        ...audience,
        applied: review.change.action,
        ...state.result,
      });
    }
    const waiting = change.action === 'approve' || change.pending;
    return respond({
      review: {
        ...audience,
        change,
        workspaceName: workspace.docCollection.meta.name ?? null,
        reviewedAt: clock++,
        permissionGeneration: '1',
        invitationGeneration: change.action === 'invite' ? '0' : null,
        target:
          change.action === 'invite'
            ? null
            : {
                userId: change.userId,
                name: 'مینا',
                email: null,
                role: 'member',
                revision: '4:6',
                state: waiting ? 'waiting_review' : 'active',
                source: waiting ? 'link' : null,
                ...state.target,
              },
        ...state.review,
      },
    });
  };
  return {
    ...space,
    api: ctx.membership,
    prompts,
    requests,
    commits,
    sync,
    state,
  };
}

test('membership has separate read, invite and administration grants', async t => {
  for (const missing of capabilities) {
    const { ctx, ws } = await collaboration(t, {
      manifest: { capabilities: capabilities.filter(name => name !== missing) },
    });
    const api = ctx.membership;
    assert.equal(ctx.env.supports('membership-admin'), true);
    if (missing.endsWith('.read'))
      await assert.rejects(api.listPending(ws), { code: 'missing_capability' });
    if (missing !== 'membership.manage')
      await assert.rejects(api.requestInvite(ws, address), {
        code: 'missing_capability',
      });
    if (missing !== 'membership.invite') {
      for (const call of [
        () => api.requestApprove(ws, 'bob'),
        () => api.requestDismiss(ws, 'bob'),
        () => api.requestRemove(ws, 'bob'),
        () => api.requestChangeRole(ws, 'bob', 'admin'),
      ])
        await assert.rejects(call(), { code: 'missing_capability' });
    }
  }
  const { ctx, ws } = await collaboration(t, {
    manifest: { capabilities },
    cloud: false,
  });
  await assert.rejects(ctx.membership.listPending(ws), { code: 'unavailable' });
  await assert.rejects(ctx.membership.requestInvite(ws, address), {
    code: 'unavailable',
  });
});

test('pending pages limit results, validate the audience and remove sensitive fields', async t => {
  const { ws, api, state, requests } = await setup(t);
  const item = {
    userId: 'bob',
    name: 'Bob ' + address,
    email: address,
    token: 'secret',
    status: 'internal',
    inviteId: 'private',
    role: 'member',
    state: 'pending',
    source: 'email',
    createdAt: 1001,
  };
  state.page = { items: [item], more: true, total: 1500 };
  assert.deepEqual(await api.listPending(ws, { limit: 1 }), {
    items: [
      {
        id: 'bob',
        name: 'Bob name',
        role: 'collaborator',
        source: 'email',
        status: 'invited',
        createdAt: 1001,
      },
    ],
    next: 'bob',
  });
  state.page = { items: [], more: false };
  assert.deepEqual(await api.listPending(ws, { after: 'bob' }), { items: [] });
  assert.deepEqual(requests.at(-1), {
    accountId: 'alice',
    op: 'list',
    after: 'bob',
    limit: 25,
  });
  for (const options of [
    { limit: 51 },
    { limit: 0 },
    { limit: 0.1 },
    { after: '..' },
  ])
    await assert.rejects(api.listPending(ws, options), { code: 'invalid' });
  for (const page of [
    { items: [item, item] },
    { items: [{ ...item, state: 'active', source: null }] },
    { items: [{ ...item, source: 'unknown' }] },
    { items: [{ ...item, role: 'owner' }] },
    { items: [{ ...item, createdAt: NaN }] },
    { items: [null] },
    { more: true },
    { items: [{ ...item, state: ['pending'] }] },
    { items: [{ ...item, state: 'toString' }] },
  ]) {
    state.page = page;
    await assert.rejects(api.listPending(ws), { code: 'unavailable' });
  }
  state.page = { items: [item] };
  await assert.rejects(api.listPending(ws, { after: 'bob' }), {
    code: 'unavailable',
  });
  state.audience = { accountId: 'other' };
  await assert.rejects(api.listPending(ws), { code: 'permission_denied' });
  state.audience = { workspaceId: 'other' };
  await assert.rejects(api.listPending(ws), { code: 'permission_denied' });
  state.fetch = async () => {
    throw Object.assign(new Error('no route'), { status: 404 });
  };
  await assert.rejects(api.listPending(ws), { code: 'unavailable' });
});

test('the prompt shows one exact recipient and both roles, and each call needs fresh consent', async t => {
  const { api, ws, commits, requests, prompts, sync, state } = await setup(
    t,
    () => prompts.length !== 1
  );
  assert.equal(
    await api.requestInvite(ws, '  NAME@EXAMPLE.TEST '),
    'cancelled'
  );
  assert.equal(prompts[0].email, address);
  assert.equal(prompts[0].origin, 'https://sharing.example.test');
  assert.equal(commits.length, 0);
  assert.equal(await api.requestInvite(ws, address), 'invited');
  assert.deepEqual(
    requests.map(r => r.op),
    ['review', 'review', 'review', 'apply']
  );
  assert.deepEqual(sync, [ws.id, ws.id, ws.id]);
  assert.equal(commits[0].reviewedAt, 102);
  assert.equal(await api.requestApprove(ws, 'bob'), 'approved');
  assert.equal(prompts.at(-1).state, 'waiting_review');
  assert.equal(await api.requestChangeRole(ws, 'bob', 'admin'), 'changed');
  assert.equal(prompts.at(-1).current, 'collaborator');
  assert.equal(prompts.at(-1).proposed, 'admin');
  assert.deepEqual(prompts.at(-1).recipient, { id: 'bob', name: 'مینا' });
  assert.equal(await api.requestRemove(ws, 'bob'), 'removed');
  assert.equal(prompts.at(-1).state, 'active');
  assert.equal(commits.at(-1).change.pending, false);
  state.target = {
    state: 'pending',
    source: 'email',
    name: '',
    email: address,
  };
  assert.equal(await api.requestDismiss(ws, 'bob'), 'dismissed');
  assert.equal(prompts.at(-1).email, address);
  assert.equal(commits.at(-1).change.pending, true);
  assert.equal(prompts.length, 6);
  assert.equal(commits.length, 5);
});

test('a change in recipient, role, access or server invalidates the decision', async t => {
  for (const [cause, code] of [
    ['account', 'closed'],
    ['revoke', 'permission_denied'],
    ['other', 'permission_denied'],
    ['origin', 'stale'],
    ['workspace', 'stale'],
    ['id', 'stale'],
    ['rename', 'stale'],
    ['generation', 'stale'],
    ['role', 'stale'],
    ['revision', 'stale'],
    ['joined', 'stale'],
    ['server', 'stale'],
    ['limit', 'limit'],
    ['unknown', 'unavailable'],
  ]) {
    const { ws, api, commits, host, state, server } = await setup(t, () => {
      switch (cause) {
        case 'account':
          server.account$.next({ id: 'another' });
          break;
        case 'revoke':
          host.grants.set(
            host.entries.get(plugin),
            ['membership.manage'],
            false
          );
          break;
        case 'other':
          state.audience = { accountId: 'other' };
          break;
        case 'origin':
          server.baseUrl = 'https://other.example.test';
          break;
        case 'workspace':
          state.review = { workspaceName: 'changed' };
          break;
        case 'id':
          state.target = { userId: 'other' };
          break;
        case 'rename':
          state.target = { name: 'changed' };
          break;
        case 'generation':
          state.review = { permissionGeneration: '5' };
          break;
        case 'role':
          state.target = { role: 'admin' };
          break;
        case 'revision':
          state.target = { revision: '4:11' };
          break;
        case 'joined':
          state.target = { state: 'active', source: null };
          break;
        case 'server':
          state.error = 'stale';
          break;
        case 'limit':
          state.error = 'limit';
          break;
        case 'unknown':
          state.error = 'arbitrary server details';
          break;
      }
      return true;
    });
    await assert.rejects(api.requestDismiss(ws, 'bob'), { code }, cause);
    assert.equal(commits.length, 0);
  }
});

test('invalid input, mismatched previews and unknown roles cannot trigger a prompt', async t => {
  const { ws, api, requests, prompts, state } = await setup(t);
  for (const bad of [
    '',
    null,
    'not an address',
    'a@b.test,c@d.test',
    'a@b.test\nBcc: other@example.test',
  ])
    await assert.rejects(api.requestInvite(ws, bad), { code: 'invalid' });
  await assert.rejects(api.requestRemove(ws, '../bob'), { code: 'invalid' });
  await assert.rejects(api.requestRemove(ws, 'alice'), {
    code: 'permission_denied',
  });
  await assert.rejects(api.requestChangeRole(ws, 'bob', 'owner'), {
    code: 'invalid',
  });
  assert.equal(requests.length, 0);
  state.review = { change: { action: 'invite', email: 'other@example.test' } };
  await assert.rejects(api.requestInvite(ws, address), { code: 'stale' });
  state.review = {};
  for (const target of [
    { state: 'pending', source: 'email' },
    { role: 'admin' },
    { state: 'active', source: null },
  ]) {
    state.target = target;
    await assert.rejects(api.requestApprove(ws, 'bob'), { code: 'stale' });
  }
  for (const target of [
    { email: address },
    { role: 'owner' },
    { revision: 'invalid' },
  ]) {
    state.target = target;
    await assert.rejects(api.requestRemove(ws, 'bob'), { code: 'unavailable' });
  }
  assert.equal(prompts.length, 0);
});

test('a cancelled request aborts the HTTP operation and is never retried', async t => {
  const { api, ws, state, requests, prompts } = await setup(t);
  const external = new AbortController();
  const { promise, resolve } = Promise.withResolvers();
  state.fetch = (_req, { signal }) => {
    resolve(signal);
    return new Promise(() => {});
  };
  const result = api.requestInvite(ws, address, { signal: external.signal });
  const sent = await promise;
  external.abort();
  await assert.rejects(result, { name: 'AbortError' });
  assert(sent.aborted);
  assert.equal(prompts.length, 0);
  assert.equal(requests.length, 1);
});

test('completed, declined and interrupted reviews release the offline listener', async t => {
  const { getEventListeners } = await import('node:events');
  const events = new EventTarget();
  const original = globalThis.addEventListener;
  globalThis.addEventListener = events.addEventListener.bind(events);
  t.after(() => {
    if (original) globalThis.addEventListener = original;
    else delete globalThis.addEventListener;
  });
  let mode = 'cancel';
  const { ws, api, commits } = await setup(t, () => {
    if (mode === 'drop') events.dispatchEvent(new Event('offline'));
    return mode !== 'cancel';
  });
  for (mode of ['cancel', 'confirm', 'drop']) {
    const result = api.requestInvite(ws, address);
    if (mode === 'drop') await assert.rejects(result, { code: 'offline' });
    else
      assert.equal(await result, mode === 'cancel' ? 'cancelled' : 'invited');
    assert.equal(getEventListeners(events, 'offline').length, 0);
  }
  assert.equal(commits.length, 1);
});

test('another send and cancellation cannot reuse a prompt even if the address is free again', async t => {
  const { ws, api, commits, state } = await setup(t, () => {
    state.review = { invitationGeneration: '2' };
    return true;
  });
  await assert.rejects(api.requestInvite(ws, address), { code: 'stale' });
  assert.equal(commits.length, 0);
  assert.equal(await api.requestInvite(ws, address), 'invited');
  assert.equal(commits.length, 1);
});
