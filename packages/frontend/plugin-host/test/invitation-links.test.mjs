import assert from 'node:assert/strict';
import { test } from 'node:test';

import { collaboration } from './collaboration-fixture.mjs';
import { id as plugin } from './host-fixture.mjs';

const capabilities = ['invites.read', 'invites.manage', 'invites.copy'];
const address = 'https://sharing.example.test/invite/not-a-real-address';
async function setup(t, answer = () => true) {
  const prompts = [];
  const space = await collaboration(t, {
    manifest: { capabilities },
    review: async change => {
      prompts.push(change);
      return answer(change);
    },
  });
  const { ctx, ws, engine, workspace, server } = space;
  const sync = [];
  engine.waitForSynced = async (id, signal, options) => {
    sync.push(id);
    signal.throwIfAborted();
    assert.equal(options.delivered, true);
  };
  const state = {
    expiresAt: null,
    generation: '3',
    revision: '',
    url: address,
  };
  const commits = [];
  let clock = 180;
  server.invites = (name, input, audience) => {
    const { action, days, review } = input;
    const scoped = {
      ...audience,
      workspaceId: ws.id,
      expiresAt: state.expiresAt,
    };
    if (name === 'workspace.invitation.status')
      return { ...scoped, url: address, token: 'private', ...state.result };
    if (name === 'workspace.invitation.review') {
      if (state.stale) return { review: null };
      return {
        review: {
          ...scoped,
          action,
          days,
          reviewedAt: clock++,
          revision: state.revision,
          permissionGeneration: state.generation,
          workspaceName: workspace.docCollection.meta?.name ?? null,
          connectionId: 'now',
          ...state.review,
        },
      };
    }
    if (name === 'workspace.invitation.apply') {
      commits.push(review);
      if (state.conflict) return { stale: true };
      if (review.action !== 'copy') {
        state.revision = String(commits.length);
        state.expiresAt =
          review.days === null ? null : clock + review.days * 86400000;
      }
      return {
        ...scoped,
        stale: false,
        action: review.action,
        expiresAt: state.expiresAt,
        ...(review.action === 'copy' ? { url: state.url } : {}),
        ...state.applied,
      };
    }
    throw new Error('unexpected invitation operation');
  };
  return { ...space, api: ctx.invitationLinks, prompts, sync, state, commits };
}

test('link permissions are independent, revocable and unavailable locally', async t => {
  for (const missing of capabilities) {
    const { ctx, ws, calls } = await collaboration(t, {
      manifest: {
        capabilities: capabilities.filter(value => value !== missing),
      },
    });
    const api = ctx.invitationLinks;
    assert.equal(ctx.env.supports('invitation-links'), true);
    if (missing === 'invites.read')
      await assert.rejects(api.get(ws), { code: 'missing_capability' });
    if (missing !== 'invites.copy') {
      for (const call of [
        api.requestGenerate(ws, 1),
        api.requestRenew(ws, 7),
        api.requestRevoke(ws),
      ]) {
        await assert.rejects(call, { code: 'missing_capability' });
      }
    }
    if (missing !== 'invites.manage')
      await assert.rejects(api.requestCopy(ws), { code: 'missing_capability' });
    assert.deepEqual(calls, []);
  }
  const { ctx, ws, host } = await collaboration(t, {
    manifest: { capabilities },
    cloud: false,
  });
  const granted = host.grants.list(host.entries.get(plugin));
  for (const name of capabilities)
    assert(granted.some(g => g.permission === name && g.allowed));
  const api = ctx.invitationLinks;
  for (const call of [
    api.get(ws),
    api.requestGenerate(ws, 1),
    api.requestRenew(ws, 7),
    api.requestCopy(ws),
    api.requestRevoke(ws),
  ])
    await assert.rejects(call, { code: 'unavailable' });
});
test('each reviewed change names one workspace, action and expiry, with no address in the status or prompt', async t => {
  const { ws, api, state, prompts, sync, commits } = await setup(
    t,
    () => prompts.length !== 1
  );
  assert.deepEqual(await api.get(ws), { active: false });
  for (const days of [0, -1, 2, null, '1', NaN, undefined, 31]) {
    await assert.rejects(api.requestGenerate(ws, days), { code: 'invalid' });
    await assert.rejects(api.requestRenew(ws, days), { code: 'invalid' });
  }
  assert.equal(await api.requestGenerate(ws, 1), 'cancelled');
  assert.equal(commits.length, 0);
  assert.equal(await api.requestGenerate(ws, 3), 'generated');
  assert.deepEqual(sync, [ws.id, ws.id, ws.id]);
  assert.equal(commits[0].reviewedAt, 181);
  const old = state.expiresAt;
  assert.deepEqual(await api.get(ws), { active: true, expiresAt: old });
  assert.equal(await api.requestRenew(ws, 30), 'renewed');
  assert.equal(prompts.at(-1).workspace.id, ws.id);
  assert.equal(prompts.at(-1).account.id, 'alice');
  assert.equal(prompts.at(-1).origin, 'https://sharing.example.test');
  assert.equal(prompts.at(-1).expiresAt, old);
  assert.equal(prompts.at(-1).days, 30);
  assert.equal(await api.requestRevoke(ws), 'revoked');
  assert.deepEqual(await api.get(ws), { active: false });
  assert.deepEqual(
    prompts.map(p => p.action),
    ['generate', 'generate', 'renew', 'revoke']
  );
  assert(!JSON.stringify(prompts).includes(address));
});

test('a review opened during reload uses the name loaded during preparation', async t => {
  const { ws, api, workspace, engine, prompts } = await setup(t);
  workspace.docCollection.meta.setName('');
  engine.waitForSynced = async () => {
    workspace.docCollection.meta.setName('همکاری');
    assert.equal(workspace.docCollection.meta.name, 'همکاری');
  };
  assert.equal(await api.requestGenerate(ws, 1), 'generated');
  assert.equal(prompts[0].workspace.name, 'همکاری');
});

test('a rename during confirmation still invalidates approval when the server has no name', async t => {
  const { ws, api, workspace, state, commits } = await setup(t, () => {
    workspace.docCollection.meta.setName('جدید');
    return true;
  });
  state.review = { workspaceName: null };
  await assert.rejects(api.requestGenerate(ws, 1), { code: 'stale' });
  assert.equal(commits.length, 0);
});

test('approval cannot move to another server, account, connection, permission or invitation', async t => {
  for (const [cause, code] of [
    ['account', 'closed'],
    ['revoke', 'permission_denied'],
    ['other', 'permission_denied'],
    ['origin', 'stale'],
    ['connection', 'stale'],
    ['generation', 'stale'],
    ['expiry', 'stale'],
    ['revision', 'stale'],
    ['rename', 'stale'],
    ['server', 'stale'],
    ['commit', 'stale'],
    ['offline', 'offline'],
    ['decision', 'unavailable'],
  ]) {
    const { ws, api, state, prompts, commits, host, server, engine } =
      await setup(t, () => {
        switch (cause) {
          case 'account':
            server.account$.next({ id: 'another' });
            break;
          case 'revoke':
            host.grants.set(
              host.entries.get(plugin),
              ['invites.manage'],
              false
            );
            break;
          case 'other':
            server.actor = 'another';
            break;
          case 'origin':
            server.baseUrl = 'https://different.example.test';
            break;
          case 'connection':
            state.review = { connectionId: 'different' };
            break;
          case 'generation':
            state.generation = '9';
            break;
          case 'expiry':
            state.expiresAt++;
            break;
          case 'revision':
            state.revision = 'rev2';
            break;
          case 'rename':
            state.review = { workspaceName: 'changed' };
            break;
          case 'server':
            state.stale = true;
            break;
          case 'commit':
            state.conflict = true;
            break;
          case 'offline':
            engine.waitForSynced = async () => {
              throw new Error('offline');
            };
            break;
          case 'decision':
            state.review = { action: 'revoke' };
            break;
        }
        return true;
      });
    state.expiresAt = 86400000;
    await assert.rejects(api.requestRenew(ws, 7), { code }, cause);
    assert.equal(prompts.length, 1, cause);
    assert.equal(commits.length, cause === 'commit' ? 1 : 0, cause);
  }
});
test('link reviews reject invalid statuses and stale approvals before showing a prompt', async t => {
  const { ws, api, server, state, prompts, commits } = await setup(t);
  for (const expiresAt of [
    undefined,
    0,
    -1,
    'abc',
    8640000000000001,
    NaN,
    5.3,
  ]) {
    state.result = { expiresAt };
    await assert.rejects(api.get(ws), { code: 'unavailable' });
  }
  state.result = { accountId: 'other' };
  await assert.rejects(api.get(ws), { code: 'permission_denied' });
  for (const review of [
    { expiresAt: 'invalid' },
    { permissionGeneration: '' },
    { revision: null },
    { connectionId: '' },
    { days: 7 },
    { reviewedAt: 0 },
    { workspaceName: 42 },
  ]) {
    state.review = review;
    await assert.rejects(api.requestGenerate(ws, 1), { code: 'unavailable' });
  }
  state.review = {};
  await assert.rejects(api.requestCopy(ws), { code: 'stale' });
  state.expiresAt = 1;
  await assert.rejects(api.requestRenew(ws, 3), { code: 'stale' });
  state.expiresAt = 9999;
  await assert.rejects(api.requestGenerate(ws, 1), { code: 'stale' });
  server.baseUrl = 'file:///invalid';
  await assert.rejects(api.requestRevoke(ws), { code: 'unavailable' });
  assert.equal(prompts.length + commits.length, 0);
});
test('only a current and confirmed address for this server reaches the clipboard', async t => {
  const writes = [];
  const original = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
  Object.defineProperty(navigator, 'clipboard', {
    value: { writeText: async text => writes.push(text) },
    configurable: true,
  });
  t.after(() =>
    original
      ? Object.defineProperty(navigator, 'clipboard', original)
      : delete navigator.clipboard
  );
  const { ws, api, state, prompts } = await setup(
    t,
    () => prompts.length !== 1
  );
  state.expiresAt = 9000;
  assert.equal(await api.requestCopy(ws), 'cancelled');
  for (const url of [
    null,
    '',
    'https://other.invalid/invite/example',
    address + '?extra=1',
    address + '/..',
    address + '#fragment',
  ]) {
    state.url = url;
    await assert.rejects(api.requestCopy(ws), { code: 'unavailable' });
  }
  state.url = address;
  state.applied = { expiresAt: 9001 };
  await assert.rejects(api.requestCopy(ws), { code: 'stale' });
  state.applied = { accountId: 'other' };
  await assert.rejects(api.requestCopy(ws), { code: 'permission_denied' });
  state.applied = {};
  assert.deepEqual(writes, []);
  assert.equal(await api.requestCopy(ws), 'copied');
  assert.deepEqual(writes, [address]);
  assert(!JSON.stringify(prompts).includes(address));
});
