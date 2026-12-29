import assert from 'node:assert/strict';
import { test } from 'node:test';

import { startWith } from 'rxjs';

import { archiveFixture, capabilities } from './record-archives-fixture.mjs';

const granted = [...capabilities, 'records.approve', 'members.read'];
const denied = { code: 'permission_denied' },
  invalid = { code: 'invalid' },
  stale = { code: 'stale' },
  unavailable = { code: 'unavailable' };
const uuid = () => crypto.randomUUID();

async function setup(t, { cloud = true, owner = true } = {}) {
  const s = await archiveFixture(t, { cloud, granted });
  const { ws, api, server, host, entry } = s;
  const approvals = api.approvals;
  const names = new Map([
    ['alice', 'Alice'],
    ['bob', 'بهرام'],
    ['eve', 'Eve'],
  ]);
  const actors = owner
    ? { requester: 'alice', reviewers: ['bob', 'eve'] }
    : { requester: 'bob', reviewers: ['alice', 'eve'] };
  const key = { type: s.key.type, id: uuid() };
  const ref = { ...key, revision: uuid() };
  const request = {
    ...ref,
    ...actors,
    required: 2,
    state: 'pending',
    expiresAt: Date.now() + 3600_000,
  };
  const record = {
    ...s.key,
    version: uuid(),
    schemaVersion: 1,
    values: { name: 'First' },
  };
  const initial = {
    id: record.id,
    version: record.version,
    before: { name: 'First' },
    values: { name: 'Second' },
  };
  const details = { ...request, updates: [initial], decisions: [] };
  const sent = [];
  const ticket = { decisionId: uuid(), connectionId: 'test' };
  const control = {
    policyVersion: uuid(),
    enrollmentId: uuid(),
    before: () => {},
    modify: (_, response) => response,
  };
  if (cloud) {
    server.realtime.subscribe = name =>
      s.topic(name).pipe(startWith({ type: 'ready' }));
    server.people = ({ memberId }, scope) => ({
      ...scope,
      members: names.has(memberId)
        ? [{ id: memberId, name: names.get(memberId) }]
        : [],
      hasMore: false,
    });
    const original = server.realtime.request;
    server.realtime.request = async (name, input, opts) => {
      if (!name.startsWith('workspace.records'))
        return original(name, input, opts);
      const { task, review, ...identity } = input;
      await control.before(task.action);
      if (name === 'workspace.records.access') {
        assert.equal(task.action, 'connect');
        return {
          ...identity,
          result: {
            status: 'connected',
            authority: {
              enrollmentId: control.enrollmentId,
              policyVersion: control.policyVersion,
              leaseId: uuid(),
            },
          },
        };
      }
      if (name === 'workspace.records')
        return { ...identity, result: { status: 'ok', record } };
      sent.push({ name, input });
      const answer = result =>
        control.modify(task.action, { ...identity, result });
      if (task.action === 'approval-get')
        return answer({ status: 'details', request: details });
      if (task.action === 'approval-pending')
        return answer({ status: 'pending', items: [request] });
      if (task.action === 'approval-updates')
        return answer({
          status: 'updates',
          items: [{ ...ref, eventId: uuid(), at: Date.now(), kind: 'submit' }],
        });
      if (task.action === 'approval-plan')
        return answer({
          status: 'review',
          validFor: 60000,
          review: ticket,
          request: structuredClone(details),
        });
      assert.equal(name, 'workspace.records.approval.apply');
      assert.equal(task.action, 'approval-apply');
      assert.equal(task.revision, ref.revision);
      assert.deepEqual(review, ticket);
      return answer({
        status: 'saved',
        request: {
          ...request,
          state:
            { reject: 'rejected', cancel: 'cancelled' }[task.change.kind] ??
            'pending',
        },
      });
    };
  }
  const submission = async () => {
    const row = await api.get(ws, s.key);
    return {
      ...key,
      draft: {
        reviewers: [...actors.reviewers],
        required: 'all',
        expiresAt: request.expiresAt,
        updates: [
          { id: row.id, version: row.version, values: { name: 'Second' } },
        ],
      },
    };
  };
  const yes = { ...ref, decision: 'approve', reason: 'Reviewed' };
  const grant = (name, on) => host.grants.set(entry, [name], on);
  const applied = () =>
    sent.filter(item => item.input.task.action === 'approval-apply');
  return {
    ...s,
    approvals,
    yes,
    grant,
    submission,
    ref,
    request,
    details,
    record,
    key,
    control,
    names,
    sent,
    applied,
  };
}

test('approval request reviews named people, threshold and exact updated fields before a separate volatile save', async t => {
  const s = await setup(t);
  assert(s.ctx.env.supports('record-approvals'));
  const proposal = await s.submission();
  s.review.decide = change => {
    assert.equal(change.kind, 'record-approval');
    assert.equal(change.action, 'submit');
    assert.equal(change.requester.id, 'alice');
    assert.deepEqual(
      change.reviewers.map(user => user.name),
      ['بهرام', 'Eve']
    );
    assert.equal(change.required, 2);
    assert.deepEqual(change.rows[0].before, { name: 'First' });
    assert.deepEqual(change.rows[0].after, { name: 'Second' });
    change.rows[0].after.name = 'Changed in review';
    proposal.draft.updates[0].values.name = 'Changed while pending';
    return true;
  };
  const result = await s.approvals.submit(s.ws, proposal);
  assert.deepEqual(result, s.request);
  const [before, after] = s.sent;
  assert.notEqual(
    before.input.authority.leaseId,
    after.input.authority.leaseId
  );
  assert.equal(after.input.task.change.draft.updates[0].values.name, 'Second');
  assert.equal(
    after.input.task.change.draft.updates[0].version,
    s.record.version
  );
  s.review.decide = () => true;
  const updated = await s.approvals.revise(s.ws, {
    ...(await s.submission()),
    revision: uuid(),
  });
  assert.equal(updated.state, 'pending');
  assert.equal(
    (await s.approvals.cancel(s.ws, { ...s.ref, reason: 'Withdraw request' }))
      .state,
    'cancelled'
  );
  assert.deepEqual(
    s.review.log.map(item => item.action),
    ['submit', 'revise', 'cancel']
  );
});

test('approval inbox revalidates the exact request, returns row tokens and only minimal participant alerts', async t => {
  const s = await setup(t, { owner: false });
  const { approvals, ws, key } = s;
  const details = await approvals.get(ws, key);
  const row = await s.api.get(ws, s.record);
  assert.equal(details.updates[0].version, row.version);
  assert.deepEqual(details.updates[0].before, { name: 'First' });
  assert.deepEqual(
    (await approvals.pending(ws, key.type, { first: 2 })).items,
    [s.request]
  );
  const page = await approvals.updates(ws, key.type, { first: 1 });
  assert.equal(page.items[0].kind, 'submit');
  assert.equal(page.items[0].id, key.id);
  s.control.modify = (_, reply) => ({ ...reply, accountId: 'other' });
  await assert.rejects(approvals.get(ws, key), denied);
  s.control.modify = (_, reply) => reply;
  s.request.reviewers = ['unrelated', 'another'];
  await assert.rejects(approvals.pending(ws, key.type), denied);
  s.details.updates[0].before.unexpected = true;
  await assert.rejects(approvals.get(ws, key), unavailable);
  await assert.rejects(approvals.updates(ws, key.type, { first: 33 }), invalid);
});

test('approval and rejection are attributable, reviewed and require no permission to edit as the requester', async t => {
  const s = await setup(t, { owner: false });
  const { ws, approvals } = s;
  s.grant('records.write', false);
  assert.equal((await approvals.decide(ws, s.yes)).state, 'pending');
  s.details.decisions.push({
    reviewer: 'alice',
    kind: 'approve',
    at: Date.now(),
    reason: 'Reviewed',
  });
  await approvals.withdraw(ws, { ...s.ref, reason: 'Re-evaluate' });
  const no = await approvals.decide(ws, {
    ...s.yes,
    decision: 'reject',
    reason: 'Not yet',
  });
  assert.equal(no.state, 'rejected');
  assert.deepEqual(
    s.review.log.map(c => [c.action, c.reason]),
    [
      ['approve', 'Reviewed'],
      ['withdraw', 'Re-evaluate'],
      ['reject', 'Not yet'],
    ]
  );
  assert.equal(s.applied().length, 3);
  await assert.rejects(
    approvals.decide(ws, { ...s.yes, reason: 'hidden\u202eorder' }),
    invalid
  );
});

test('approval fails closed on participant, policy, account or grant changes before publication', async t => {
  const s = await setup(t, { owner: false });
  const decide = () => s.approvals.decide(s.ws, s.yes);
  s.review.decide = () => false;
  assert.equal(await decide(), 'cancelled');
  s.review.decide = () => {
    s.names.set('bob', 'Another label');
    return true;
  };
  await assert.rejects(decide(), stale);
  s.review.decide = () => {
    s.control.policyVersion = uuid();
    return true;
  };
  await assert.rejects(decide(), stale);
  s.review.decide = () => {
    s.grant('records.approve', false);
    s.grant('records.approve', true);
    return true;
  };
  await assert.rejects(decide());
  s.review.decide = () => {
    s.names.delete('eve');
    return true;
  };
  await assert.rejects(decide(), stale);
  s.names.set('eve', 'Eve');
  s.review.decide = () => {
    s.server.account$.next({ id: 'other', label: 'other' });
    return true;
  };
  await assert.rejects(decide());
  assert.equal(s.applied().length, 0);
});

test('approval rejects altered review contents and cancellation during fresh authorization', async t => {
  const s = await setup(t);
  const proposal = await s.submission();
  const submit = options => s.approvals.submit(s.ws, proposal, options);
  s.details.updates[0].values.name = 'Unexpected';
  await assert.rejects(submit(), unavailable);
  assert.equal(s.review.log.length, 0);
  s.details.updates[0].values.name = 'Second';
  const cancel = new AbortController();
  s.review.decide = () => {
    s.control.before = action => {
      if (action === 'connect') cancel.abort();
    };
    return true;
  };
  await assert.rejects(submit({ signal: cancel.signal }), {
    name: 'AbortError',
  });
  assert.equal(s.applied().length, 0);
});

test('approval methods reject local stores, revoked grants, duplicate reviewers and overbroad pages', async t => {
  const local = await setup(t, { cloud: false });
  await assert.rejects(local.approvals.get(local.ws, local.key), unavailable);
  const s = await setup(t);
  const input = await s.submission();
  for (const name of [
    'records.read',
    'members.read',
    'records.write',
    'records.approve',
  ]) {
    s.grant(name, false);
    await assert.rejects(s.approvals.submit(s.ws, input), denied);
    s.grant(name, true);
  }
  const next = await s.submission();
  next.draft.reviewers = ['bob', 'bob'];
  await assert.rejects(s.approvals.submit(s.ws, next), invalid);
  await assert.rejects(
    s.approvals.pending(s.ws, 'entry', { first: 0 }),
    invalid
  );
  assert.equal(s.review.log.length, 0);
});
