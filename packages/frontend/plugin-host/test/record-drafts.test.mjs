import assert from 'node:assert/strict';
import { test } from 'node:test';

import { startWith } from 'rxjs';

import {
  archiveFixture,
  capabilities,
  source,
} from './record-archives-fixture.mjs';

const grant = 'records.drafts';
const granted = [...capabilities, grant];
const id = () => crypto.randomUUID();
const denied = { code: 'permission_denied' },
  invalid = { code: 'invalid' },
  stale = { code: 'stale' },
  offline = { code: 'offline' },
  busy = { code: 'busy' };
async function fixture(
  t,
  spec = {
    ...source,
    fields: [
      ...source.fields,
      { key: 'link', kind: 'reference', targetType: 'entry' },
    ],
  }
) {
  const s = await archiveFixture(t, {
    cloud: true,
    granted,
    specs: [spec],
  });
  const draft = {
    ...s.key,
    action: 'create',
    values: { name: 'پیش‌نویس', size: 1 },
  };
  const remote = {
    calls: [],
    allowed: true,
    policyVersion: id(),
    revision: id(),
    sent: 0,
    loss: false,
  };
  const enrollmentId = id();
  const ticket = { decisionId: id(), connectionId: 'test' };
  const record = {
    ...s.key,
    schemaVersion: 1,
    version: remote.revision,
    values: { name: 'before' },
  };
  s.server.realtime.subscribe = name =>
    s.topic(name).pipe(startWith({ type: 'ready' }));
  s.server.realtime.request = async (name, input) => {
    const { task, review, ...scope } = input;
    remote.calls.push(task);
    const answer = result => ({
      ...scope,
      result,
      ...(task.action === 'get' &&
      !task.writable &&
      remote.targetTime !== undefined
        ? { reviewMs: remote.targetTime }
        : {}),
    });
    if (task.action === 'connect')
      return answer({
        status: 'connected',
        authority: {
          leaseId: id(),
          enrollmentId,
          policyVersion: remote.policyVersion,
        },
      });
    if (!remote.allowed)
      return answer({ status: 'error', code: 'permission_denied' });
    if (task.action === 'get') {
      if (
        task.writable &&
        remote.denyField &&
        task.writable.fields.includes(remote.denyField)
      )
        return answer({ status: 'error', code: 'permission_denied' });
      return answer(
        task.writable?.operation === 'create'
          ? { status: 'error', code: 'not_found' }
          : { status: 'ok', record }
      );
    }
    if (task.action === 'plan') {
      if (remote.receipt) {
        assert.deepEqual(task.transaction, remote.sentPlan);
        return answer(remote.receipt);
      }
      const [item] = task.transaction.operations;
      if (remote.rejection) return answer(remote.rejection);
      if (item.expected && item.expected !== remote.revision)
        return answer({ status: 'rejected', index: 0, code: 'stale' });
      return answer({
        status: 'review',
        before: [item.expected ? { name: 'before' } : null],
        review: ticket,
        validFor: 60000,
      });
    }
    assert.equal(name, 'workspace.records.commit.apply');
    assert.deepEqual(review, ticket);
    remote.sent++;
    remote.sentPlan = task.transaction;
    remote.receipt = {
      status: 'committed',
      operationId: id(),
      items: [{ ...s.key, version: id(), changed: true }],
    };
    if (remote.loss) throw new Error('test dropped reply');
    return answer(remote.receipt);
  };
  const { drafts } = s.api;
  const list = () => drafts.list(s.ws);
  const queue = (payload = draft, opts) => drafts.queue(s.ws, payload, opts);
  const submit = (token, opts) => drafts.submit(s.ws, token, opts);
  const recover = token => drafts.recover(s.ws, token);
  const discard = token => drafts.discard(s.ws, token);
  return { ...s, remote, draft, list, queue, submit, recover, discard };
}

test('device drafts are offline inputs only. No background or cached value reads', async t => {
  const s = await fixture(t);
  assert(s.ctx.env.supports('record-drafts'));
  const nav = Object.getOwnPropertyDescriptor(navigator, 'onLine');
  Object.defineProperty(navigator, 'onLine', {
    value: false,
    configurable: true,
  });
  t.after(() =>
    nav
      ? Object.defineProperty(navigator, 'onLine', nav)
      : Reflect.deleteProperty(navigator, 'onLine')
  );
  const queued = await s.queue();
  s.draft.values.name = 'Changed later';
  assert.equal(queued.state, 'pending');
  assert.deepEqual(Object.keys(queued).sort(), ['createdAt', 'state', 'token']);
  assert.deepEqual(await s.list(), [queued]);
  await assert.rejects(s.recover(queued.token), offline);
  await assert.rejects(s.submit(queued.token), offline);
  assert.equal(s.remote.calls.length, 0);
  assert.deepEqual(await s.list(), [queued]);
  Object.defineProperty(navigator, 'onLine', {
    value: true,
    configurable: true,
  });
  assert.equal((await s.recover(queued.token)).values.name, 'پیش‌نویس');
  s.review.decide = () => false;
  assert.equal(await s.submit(queued.token), 'cancelled');
  assert.equal(s.remote.sent, 0);
  assert.equal(s.review.log[0].rows[0].after.name, 'پیش‌نویس');
  assert.deepEqual(await s.list(), [queued]);
  s.review.decide = () => true;
  assert.equal((await s.submit(queued.token)).status, 'committed');
  assert.deepEqual(await s.list(), []);
  await assert.rejects(s.submit(queued.token), { code: 'not_found' });
  assert.equal(s.remote.sent, 1);
  const plans = s.remote.calls.filter(({ action }) => action === 'plan');
  assert.notEqual(plans[0].transaction.retryKey, plans[1].transaction.retryKey);
});

test('an already expired reference blocks returning a proposed edit', async t => {
  const s = await fixture(t);
  const values = { ...s.draft.values, link: s.key.id };
  const { token } = await s.queue({ ...s.draft, id: id(), values });
  s.remote.targetTime = 0;
  await assert.rejects(s.recover(token), stale);
  s.remote.targetTime = 30000;
  assert.deepEqual((await s.recover(token)).values, values);
});

test('two servers restored from one backup never share drafts', async t => {
  const s = await fixture(t);
  const saved = await s.queue();
  const first = s.server.baseUrl;
  s.server.baseUrl = 'https://other.example.test';
  assert.deepEqual(await s.list(), []);
  await assert.rejects(s.recover(saved.token), { code: 'not_found' });
  await s.queue({ ...s.draft, id: id() });
  s.server.baseUrl = first;
  assert.deepEqual(await s.list(), [saved]);
  assert.equal(s.remote.calls.length, 0);
});

test('one immutable draft is claimed once. A lost response retries exactly the earlier key', async t => {
  const s = await fixture(t);
  const { token } = await s.queue();
  s.remote.loss = true;
  s.review.decide = async () => {
    assert.equal((await s.list())[0].state, 'review');
    await assert.rejects(s.submit(token), busy);
    await assert.rejects(s.discard(token), busy);
    return true;
  };
  await assert.rejects(s.submit(token), { code: 'unavailable' });
  assert.equal(s.remote.sent, 1);
  assert.equal((await s.list())[0].state, 'uncertain');
  const result = await s.submit(token);
  assert.equal(result.operationId, s.remote.receipt.operationId);
  assert.equal(s.remote.sent, 1);
  assert.equal(s.review.log.length, 1);
  assert.deepEqual(await s.list(), []);
});

test('a stale revision, a revoked field and a different policy never turn into an overwrite', async t => {
  const s = await fixture(t);
  const { version } = await s.api.get(s.ws, s.key);
  const change = {
    ...s.key,
    version,
    action: 'update',
    values: { name: 'edited' },
  };
  const { token } = await s.queue(change);
  assert.deepEqual(await s.recover(token), change);
  s.remote.revision = id();
  assert.deepEqual(await s.submit(token), {
    status: 'rejected',
    index: 0,
    code: 'stale',
  });
  assert.equal((await s.list())[0].state, 'conflict');
  s.remote.denyField = 'name';
  await assert.rejects(s.recover(token), denied);
  s.remote.denyField = null;
  s.remote.policyVersion = id();
  await assert.rejects(s.recover(token), stale);
  await assert.rejects(s.submit(token), stale);
  assert.equal(s.remote.sent, 0);
  assert.equal(s.review.log.length, 0);
});

test('discard is local, scoped to one draft and always reviewed, including after server denial', async t => {
  const s = await fixture(t);
  const { token } = await s.queue();
  const other = await s.queue();
  s.remote.allowed = false;
  await assert.rejects(s.recover(token), denied);
  await assert.rejects(s.submit(token), denied);
  assert.equal((await s.list()).find(d => d.token === token).state, 'blocked');
  const before = s.remote.calls.length;
  s.review.decide = () => false;
  assert.equal(await s.discard(token), 'cancelled');
  assert.equal(s.review.log[0].kind, 'record-discard');
  assert.equal(s.review.log[0].token, token);
  assert(!JSON.stringify(s.review.log).includes(s.draft.values.name));
  s.review.decide = () => true;
  assert.equal(await s.discard(token), 'discarded');
  assert.equal(s.remote.calls.length, before);
  assert.deepEqual(await s.list(), [other]);
});

for (const permission of [grant, 'records.read', 'records.write'])
  test(
    'withdrawing ' +
      permission +
      ' isolates prior drafts, even on immediate regrant',
    async t => {
      const s = await fixture(t);
      const { token } = await s.queue();
      s.host.grants.set(s.entry, [permission], false);
      await assert.rejects(s.list(), denied);
      s.host.grants.set(s.entry, [permission], true);
      assert.deepEqual(await s.list(), []);
      await assert.rejects(s.recover(token), { code: 'not_found' });
      const current = await s.queue();
      assert.deepEqual(await s.list(), [current]);
      assert.equal(s.remote.calls.length, 0);
    }
  );
test('revoking draft consent during a confirmation aborts before dispatch', async t => {
  const s = await fixture(t);
  const { token } = await s.queue();
  s.review.decide = () => {
    s.host.grants.set(s.entry, [grant], false);
    s.host.grants.set(s.entry, [grant], true);
    return true;
  };
  await assert.rejects(s.submit(token));
  assert.equal(s.remote.sent, 0);
  assert.deepEqual(await s.list(), []);
});
test('bounded draft input, no attachments, no released-source substitution or local-workspace forwarding', async t => {
  const s = await fixture(t);
  await assert.rejects(
    s.queue({ ...s.draft, values: { name: 'test', asset: id() } }),
    invalid
  );
  await assert.rejects(s.queue({ ...s.draft, values: { size: 2 } }), invalid);
  await assert.rejects(
    s.queue({ ...s.draft, action: 'update', version: id() }),
    stale
  );
  await assert.rejects(s.queue(s.draft, { signal: AbortSignal.abort() }));
  for (let k = 0; k < 32; k++) await s.queue();
  await assert.rejects(s.queue(), { code: 'quota' });
  assert.equal((await s.list()).length, 32);
  s.entry.source.approval = 'sha256:' + '2'.repeat(64);
  await assert.rejects(s.list(), denied);
  assert.equal(s.remote.calls.length, 0);
});
test('device-only workspaces already save locally', async t => {
  const s = await archiveFixture(t, { granted });
  await assert.rejects(s.api.drafts.list(s.ws), { code: 'unavailable' });
});

// The matching PG gateway test exercises this rejection against live data.
// This layer checks the stored offline input and the host's UI-facing result.
test('record rule parity while reconnecting preserves the draft and the failed field without reviewing or committing', async t => {
  const s = await fixture(t, {
    ...source,
    fields: [
      ...source.fields,
      { key: 'phase', kind: 'choice', options: ['a', 'b'], required: true },
      { key: 'estimate', kind: 'duration' },
    ],
    checks: {
      version: 1,
      rules: [
        { kind: 'requiredIf', when: 'phase', equals: 'b', field: 'estimate' },
      ],
    },
  });
  const nav = Object.getOwnPropertyDescriptor(navigator, 'onLine');
  let online = false;
  Object.defineProperty(navigator, 'onLine', {
    get: () => online,
    configurable: true,
  });
  t.after(() =>
    nav
      ? Object.defineProperty(navigator, 'onLine', nav)
      : Reflect.deleteProperty(navigator, 'onLine')
  );
  const values = { name: 'pending', phase: 'b' };
  const { token } = await s.queue({ ...s.draft, values });
  await assert.rejects(s.submit(token), offline);
  assert.deepEqual(s.remote.calls, []);
  online = true;
  const rejected = {
    status: 'rejected',
    index: 0,
    code: 'invalid',
    issues: [{ field: 'estimate', code: 'required' }],
  };
  s.remote.rejection = structuredClone(rejected);
  assert.deepEqual(await s.submit(token), rejected);
  const plans = s.remote.calls.filter(call => call.action === 'plan');
  assert.equal(plans.length, 1);
  assert.deepEqual(plans[0].transaction.operations, [
    { ...s.key, version: 1, values },
  ]);
  assert.equal(s.remote.sent, 0);
  assert.equal(s.review.log.length, 0);
  assert.equal(
    (await s.list()).find(item => item.token === token).state,
    'blocked'
  );
  assert.deepEqual((await s.recover(token)).values, values);
  assert.equal(await s.discard(token), 'discarded');
});
