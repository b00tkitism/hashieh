import assert from 'node:assert/strict';
import { test } from 'node:test';

import { startWith } from 'rxjs';

import { archiveFixture, capabilities } from './record-archives-fixture.mjs';

const type = 'entry';
const granted = [...capabilities, 'records.connections'];
const denied = { code: 'permission_denied' },
  invalid = { code: 'invalid' },
  stale = { code: 'stale' },
  unavailable = { code: 'unavailable' };
const uuid = () => crypto.randomUUID();

async function setup(t, cloud = true) {
  const s = await archiveFixture(t, { cloud, granted });
  const { ws, api, host, entry } = s;
  const connections = api.connections;
  const calls = [];
  const id = uuid();
  const profile = {
    id,
    service: 'Calendar',
    account: 'Household',
    receive: ['name', 'size'],
    send: ['size'],
    origin: 'https://records.qa.invalid',
    expiresAt: Date.now() + 3600000,
  };
  const link = {
    id,
    action: 'link',
    receive: ['name'],
    send: ['size'],
    expiresAt: profile.expiresAt - 5000,
  };
  const source = {
    profile,
    state: null,
    enrollmentId: uuid(),
    policyVersion: uuid(),
    review: { decisionId: uuid(), connectionId: 'test' },
    modify: (_, response) => response,
    onConnect: () => {},
    events: [],
  };
  if (cloud) {
    s.server.realtime.subscribe = name =>
      s.topic(name).pipe(startWith({ type: 'ready' }));
    s.server.realtime.request = async (name, input) => {
      const { task, review, ...identity } = input;
      if (name === 'workspace.records.access') {
        assert.equal(task.action, 'connect');
        await source.onConnect();
        return {
          ...identity,
          result: {
            status: 'connected',
            authority: {
              enrollmentId: source.enrollmentId,
              policyVersion: source.policyVersion,
              leaseId: uuid(),
            },
          },
        };
      }
      calls.push({ name, input });
      const answer = result =>
        source.modify(task.action, structuredClone({ ...identity, result }));
      if (task.action === 'connection-available')
        return answer({ status: 'available', profiles: [profile] });
      if (task.action === 'connection-list')
        return answer({
          status: 'list',
          items: source.state ? [source.state] : [],
        });
      if (task.action === 'connection-receipts') {
        const items = source.events.filter(
          row => row.sequence < (task.before ?? Infinity)
        );
        return answer({
          status: 'receipts',
          id,
          items: items.slice(0, task.first),
          ...(items.length > task.first
            ? { next: items[task.first - 1].sequence }
            : {}),
        });
      }
      const { step } = task;
      const prior = source.state;
      const { service, account } = profile;
      const { send, receive, expiresAt } =
        step.action === 'revoke' ? prior : step;
      const after = {
        id,
        service,
        account,
        send,
        receive,
        expiresAt,
        ...(send.length ? { origin: profile.origin } : {}),
      };
      if (task.action === 'connection-plan')
        return answer({
          status: 'review',
          validFor: 60000,
          before: prior,
          after,
          review: source.review,
        });
      assert.equal(name, 'workspace.records.connection.apply');
      assert.equal(task.action, 'connection-apply');
      assert.deepEqual(review, source.review);
      source.state = {
        ...after,
        state: step.action === 'revoke' ? 'revoked' : 'active',
        revision: uuid(),
        next: prior?.next ?? 1,
      };
      return answer({ status: 'saved', connection: source.state });
    };
  }
  const available = opts => connections.available(ws, type, opts);
  const list = () => connections.list(ws, type);
  const receipts = opts => connections.receipts(ws, { type, id, ...opts });
  const change = (step = link, opts) =>
    connections.change(ws, { type, step }, opts);
  const grant = (name, value) => host.grants.set(entry, [name], value);
  return {
    ...s,
    link,
    source,
    id,
    profile,
    calls,
    available,
    list,
    receipts,
    change,
    grant,
    applies: () =>
      calls.filter(row => row.input.task.action === 'connection-apply'),
  };
}

test('record connections expose only public service details and review exact fields on link, renewal and revocation', async t => {
  const s = await setup(t);
  assert(s.ctx.env.supports('record-connections'));
  assert.deepEqual(await s.available(), [s.profile]);
  assert.deepEqual(await s.list(), []);
  const request = structuredClone(s.link);
  s.review.decide = proposal => {
    assert.equal(proposal.kind, 'record-connection');
    assert.equal(proposal.action, 'link');
    assert.equal(proposal.before, null);
    assert.deepEqual(proposal.after.receive, ['name']);
    assert.equal(proposal.after.origin, s.profile.origin);
    request.receive.push('size');
    proposal.after.receive.push('asset');
    return true;
  };
  const first = await s.change(request);
  assert.deepEqual(first.receive, ['name']);
  assert.deepEqual(await s.list(), [first]);
  assert.deepEqual(s.applies()[0].input.task.step, s.link);
  s.review.decide = () => true;
  const next = await s.change({
    ...s.link,
    action: 'renew',
    revision: first.revision,
    send: [],
  });
  assert.equal(next.origin, undefined);
  assert.notEqual(next.revision, first.revision);
  assert.deepEqual(s.review.log[1].before, first);
  s.grant('records.write', false);
  s.grant('records.export', false);
  const revoked = await s.change({
    action: 'revoke',
    id: s.id,
    revision: next.revision,
  });
  assert.equal(revoked.state, 'revoked');
  assert.deepEqual(s.review.log[2].before, next);
  assert.equal(
    new Set(s.calls.map(({ input }) => input.authority.leaseId)).size,
    s.calls.length
  );
});

test('record connections require a connected workspace, dedicated grants and explicit opt-in for each direction', async t => {
  const local = await setup(t, false);
  await assert.rejects(local.available(), unavailable);
  await assert.rejects(local.list(), unavailable);
  await assert.rejects(local.receipts(), unavailable);
  await assert.rejects(local.change(), unavailable);
  const s = await setup(t);
  for (const name of [
    'records.connections',
    'records.manage',
    'records.read',
  ]) {
    s.grant(name, false);
    await assert.rejects(s.available(), denied);
    await assert.rejects(s.list(), denied);
    await assert.rejects(s.receipts(), denied);
    await assert.rejects(s.change(), denied);
    s.grant(name, true);
  }
  for (const name of ['records.export', 'records.write']) {
    s.grant(name, false);
    await assert.rejects(s.change(), denied);
    s.grant(name, true);
  }
  assert.equal(s.calls.length, 0);
  s.grant('records.export', false);
  assert.equal((await s.change({ ...s.link, send: [] })).state, 'active');
});

test('record connections reject secret or unapproved data in replies, identity mismatches and synthetic review changes', async t => {
  const s = await setup(t);
  for (const altered of [
    { accountId: 'other' },
    { type: 'another' },
    { version: 2 },
  ]) {
    s.source.modify = (_, reply) => ({ ...reply, ...altered });
    await assert.rejects(s.available(), denied);
  }
  for (const changed of [
    { key: 'not-public' },
    { origin: s.profile.origin + '/route' },
    { service: 'unsafe\nname' },
    { send: ['asset'] },
    { receive: ['size'] },
  ]) {
    s.source.modify = (_, reply) => {
      Object.assign(reply.result.profiles[0], changed);
      return reply;
    };
    await assert.rejects(s.available(), unavailable);
  }
  for (const changed of [
    { id: uuid() },
    { receive: ['name', 'size'] },
    { send: ['asset'] },
    { expiresAt: s.link.expiresAt + 1 },
  ]) {
    s.source.modify = (_, reply) => {
      Object.assign(reply.result.after, changed);
      return reply;
    };
    await assert.rejects(s.change(), unavailable);
  }
  assert.equal(s.review.log.length, 0);
  s.source.modify = (action, reply) => {
    if (action === 'connection-apply')
      reply.result.connection.origin = 'https://other.invalid';
    return reply;
  };
  await assert.rejects(s.change(), unavailable);
  assert.equal(s.applies().length, 1);
});

test('record connections reject duplicate scopes, credentials, invalid receipt limits and edits without matching revisions', async t => {
  const s = await setup(t);
  for (const extra of [
    { url: s.profile.origin },
    { key: 'invalid' },
    { send: ['size', 'size'] },
    { receive: ['!'] },
    { action: 'renew' },
    { revision: uuid() },
    { action: 'revoke', revision: uuid() },
  ])
    await assert.rejects(s.change({ ...s.link, ...extra }), invalid);
  await assert.rejects(s.receipts({ first: 51 }), invalid);
  await assert.rejects(s.receipts({ before: 0 }), invalid);
  assert.equal(s.calls.length, 0);
  const linked = await s.change();
  await assert.rejects(
    s.change({ action: 'revoke', id: linked.id, revision: uuid() }),
    unavailable
  );
  assert.equal(s.review.log.length, 1);
});

test('record connections abort on lost grants, changed policy, expired reviews or cancellation during final lease', async t => {
  const s = await setup(t);
  s.review.decide = () => false;
  assert.equal(await s.change(), 'cancelled');
  s.review.decide = () => {
    s.grant('records.connections', false);
    s.grant('records.connections', true);
    return true;
  };
  await assert.rejects(s.change());
  s.review.decide = () => {
    s.source.policyVersion = uuid();
    return true;
  };
  await assert.rejects(s.change(), stale);
  s.source.modify = (_, reply) => {
    reply.result.validFor = 0;
    return reply;
  };
  await assert.rejects(s.change(), stale);
  s.source.modify = (_, reply) => reply;
  const controller = new AbortController();
  s.review.decide = () => {
    s.source.onConnect = () => controller.abort();
    return true;
  };
  await assert.rejects(s.change(s.link, { signal: controller.signal }), {
    name: 'AbortError',
  });
  assert.equal(s.applies().length, 0);
});

test('record connections check receipt identity, page boundaries and ordering without disclosing any event payload', async t => {
  const s = await setup(t);
  const events = [3, 2, 1].map(sequence => ({
    sequence,
    at: Date.now(),
    eventId: '0191fcb4-c6a2-7fbe-99b1-70ee0000000' + sequence,
  }));
  s.source.events = events;
  const page = await s.receipts({ first: 2 });
  assert.deepEqual(page, { items: events.slice(0, 2), next: 2 });
  assert.deepEqual(await s.receipts({ before: page.next }), {
    items: [events[2]],
  });
  for (const altered of [
    { id: uuid() },
    { next: 4 },
    { items: [events[2], events[1]] },
    { items: [events[1], events[1]] },
    { items: [{ ...events[0], values: { name: 'Hidden' } }] },
  ]) {
    s.source.modify = (_, reply) => {
      Object.assign(reply.result, altered);
      return reply;
    };
    await assert.rejects(s.receipts(), unavailable);
  }
});

test('record connections accept a newer sequence on a confirmed revocation without accepting a changed revision', async t => {
  const s = await setup(t);
  const { id, revision } = await s.change();
  s.review.decide = () => {
    s.source.state.next = 4;
    return true;
  };
  const stopped = await s.change({ action: 'revoke', id, revision });
  assert.equal(stopped.state, 'revoked');
  assert.equal(stopped.next, 4);
});
