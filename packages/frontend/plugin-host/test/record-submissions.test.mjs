import assert from 'node:assert/strict';
import { test } from 'node:test';

import { startWith } from 'rxjs';

import { loadModule } from './load-module.mjs';
import {
  archiveFixture,
  capabilities,
  source,
} from './record-archives-fixture.mjs';

const grant = 'records.submissions';
const denied = { code: 'permission_denied' },
  invalid = { code: 'invalid' },
  stale = { code: 'stale' },
  unavailable = { code: 'unavailable' };
const spec = {
  ...source,
  fields: [
    ...source.fields,
    { key: 'text', kind: 'text', required: true },
    { key: 'protected', kind: 'boolean', read: 'admin', write: 'admin' },
    { key: 'parent', kind: 'reference', targetType: 'entry' },
  ],
};
const draft = () => ({
  type: 'entry',
  fields: ['text', 'size'],
  fixed: { protected: false },
  audience: 'signed-in',
  expiresAt: Date.now() + 600000,
  limit: 10,
});
async function fixture(t, cloud = true, schema = spec) {
  const s = await archiveFixture(t, {
    cloud,
    granted: [...capabilities, grant],
    specs: [schema],
  });
  const { ws } = s;
  const api = s.api.submissions;
  const enable = (input = draft(), options) => api.enable(ws, input, options);
  const list = () => api.list(ws, spec.type);
  const revoke = (item, options) => api.revoke(ws, item, options);
  const authority = {
    enrollmentId: crypto.randomUUID(),
    policyVersion: crypto.randomUUID(),
  };
  const token = { decisionId: crypto.randomUUID(), connectionId: 'test' };
  const state = {
    authority,
    plans: [],
    writes: [],
    connections: [],
    items: [],
    validFor: 60000,
  };
  s.server.realtime.subscribe = name =>
    s.topic(name).pipe(startWith({ type: 'ready' }));
  s.server.realtime.request = async (name, input) => {
    const { task, review, ...scope } = input;
    if (name === 'workspace.records.access') {
      const leaseId = crypto.randomUUID();
      state.connections.push(leaseId);
      return {
        ...scope,
        result: { status: 'connected', authority: { ...authority, leaseId } },
      };
    }
    if (name === 'workspace.records.submissions.apply') {
      assert.equal(task.action, 'submission-apply');
      assert.deepEqual(review, token);
      assert.deepEqual(task.change, state.plans.at(-1));
      state.writes.push(task.change);
      if (task.change.action === 'enable') {
        const { type, fields, audience, expiresAt, limit } = task.change.draft;
        const item = {
          type,
          fields,
          audience,
          expiresAt,
          limit,
          accepted: 0,
          active: true,
          endpoint: crypto.randomUUID(),
          version: crypto.randomUUID(),
        };
        state.items.push(item);
        return {
          ...scope,
          result: { status: 'enabled', item: { ...item, ...state.alter } },
        };
      }
      if (task.change.action === 'suspend') {
        const item = {
          ...state.items[0],
          active: false,
          suspended: true,
          version: crypto.randomUUID(),
        };
        state.items = [item];
        return { ...scope, result: { status: 'updated', item } };
      }
      state.items = [];
      return {
        ...scope,
        result: { status: 'revoked', endpoint: task.change.endpoint },
      };
    }
    assert.equal(name, 'workspace.records.submissions');
    if (task.action === 'submission-audit') {
      const [item] = state.items;
      return {
        ...scope,
        result: {
          status: 'audit',
          items: [
            {
              action: 'suspend',
              endpoint: item.endpoint,
              at: Date.now(),
              byYou: true,
              accepted: 0,
              ...(state.leak ? { fixed: {} } : {}),
            },
          ],
        },
      };
    }
    if (task.action === 'submission-list')
      return {
        ...scope,
        ...state.override,
        result: { status: 'list', items: state.items },
      };
    assert.equal(task.action, 'submission-plan');
    state.plans.push(structuredClone(task.change));
    return {
      ...scope,
      ...state.override,
      result: {
        status: 'review',
        validFor: state.validFor,
        review: token,
        before: task.change.action === 'enable' ? null : state.items[0],
      },
    };
  };
  return { ...s, state, enable, list, revoke };
}

test('online submissions require explicit access and never enable in a local workspace', async t => {
  const s = await fixture(t, false);
  assert(s.ctx.env.supports('record-submissions'));
  await assert.rejects(s.enable(), unavailable);
  await assert.rejects(s.list(), unavailable);
  assert.deepEqual(s.state.connections, []);
  assert.deepEqual(s.review.log, []);
});

test('fields, protected constants, quota, expiration and explicit audience are checked before requesting review', async t => {
  const s = await fixture(t);
  for (const edit of [
    { audience: undefined },
    { audience: 'invited' },
    { inviteEmail: 'visitor@example.invalid' },
    { audience: 'invited', inviteEmail: 'invalid' },
    { fields: [] },
    { fields: ['text', 'text'] },
    { fields: ['size'] },
    { fields: ['name', 'text'] },
    { fields: ['text', 'protected'], fixed: {} },
    { fields: ['text', 'other'] },
    { fields: ['text', 'parent'] },
    { fields: ['text', 'asset'] },
    { fixed: { size: 0 } },
    { fixed: { protected: 1 } },
    { fixed: { name: 'same' } },
    { fixed: { asset: crypto.randomUUID() } },
    { limit: 0 },
    { limit: 1001 },
    { expiresAt: Date.now() - 1 },
    { expiresAt: Date.now() + 31 * 86400000 },
    { owner: 'other' },
    { workspaceId: 'other' },
  ])
    await assert.rejects(s.enable({ ...draft(), ...edit }), invalid);
  assert.equal(s.state.connections.length, 0);
  assert.equal(s.review.log.length, 0);
});

test('an invited endpoint only persists the exact approval and never returns its invitation, fixed values or raw revision', async t => {
  const s = await fixture(t);
  const requested = {
    ...draft(),
    audience: 'invited',
    inviteEmail: 'visitor@example.invalid',
  };
  const initial = structuredClone(requested);
  s.review.decide = proposal => {
    assert.equal(proposal.kind, 'record-submission');
    assert.equal(proposal.action, 'enable');
    assert.equal(proposal.owner, 'alice');
    assert.equal(proposal.origin, 'https://sharing.example.test');
    assert.deepEqual(proposal.generated, ['name']);
    assert.deepEqual(proposal.draft, initial);
    requested.fixed.protected = true;
    requested.fields.push('asset');
    return true;
  };
  const saved = await s.enable(requested);
  assert.deepEqual(s.state.writes, [{ action: 'enable', draft: initial }]);
  assert.equal(s.state.connections.length, 2);
  assert.notEqual(saved.version, s.state.items[0].version);
  assert.deepEqual(await s.list(), [saved]);
  assert(!Object.hasOwn(saved, 'fixed'));
  assert(!Object.hasOwn(saved, 'inviteEmail'));
  s.review.decide = () => false;
  assert.equal(await s.revoke(saved), 'cancelled');
  assert.deepEqual(await s.list(), [saved]);
  s.review.decide = proposal => {
    assert.equal(proposal.action, 'revoke');
    assert.equal(proposal.before.endpoint, saved.endpoint);
    return true;
  };
  assert.equal(await s.revoke(saved), 'revoked');
  assert.deepEqual(await s.list(), []);
});

test('cancellation, stopped operations and a changed enrollment cannot dispatch a write', async t => {
  const s = await fixture(t);
  s.review.decide = () => false;
  assert.equal(await s.enable(), 'cancelled');
  const stop = new AbortController();
  s.review.decide = () => {
    stop.abort();
    return true;
  };
  await assert.rejects(s.enable(draft(), { signal: stop.signal }));
  s.review.decide = () => {
    s.state.authority.policyVersion = crypto.randomUUID();
    return true;
  };
  await assert.rejects(s.enable(), stale);
  s.state.validFor = 0;
  await assert.rejects(s.enable(), stale);
  assert.deepEqual(s.state.writes, []);
});

test('permission loss is terminal even when restored during confirmation, and stale endpoint references require a refresh', async t => {
  const s = await fixture(t);
  const old = await s.enable();
  s.review.decide = () => {
    s.host.grants.set(s.entry, [grant], false);
    s.host.grants.set(s.entry, [grant], true);
    return true;
  };
  await assert.rejects(s.enable());
  s.host.grants.set(s.entry, [grant], false);
  await assert.rejects(s.list(), denied);
  s.host.grants.set(s.entry, [grant], true);
  s.state.authority.policyVersion = crypto.randomUUID();
  await assert.rejects(s.revoke(old), stale);
  assert.equal(s.state.writes.length, 1);
});

test('wrong accounts and altered fields in a response cannot claim a different audience or expose another workspace', async t => {
  const s = await fixture(t);
  s.state.override = { accountId: 'other' };
  await assert.rejects(s.list());
  s.state.override = { workspaceId: 'other' };
  await assert.rejects(s.enable());
  assert.deepEqual(s.review.log, []);
  s.state.override = {};
  s.state.alter = { audience: 'anonymous' };
  await assert.rejects(s.enable(), unavailable);
  assert.equal(s.state.writes.length, 1);
  s.state.items.push(s.state.items[0]);
  await assert.rejects(s.list(), unavailable);
});

test('a different server origin during review does not inherit endpoint approval', async t => {
  const s = await fixture(t);
  s.review.decide = () => {
    s.server.baseUrl = 'https://other.example.test';
    return true;
  };
  await assert.rejects(s.enable());
  assert.deepEqual(s.state.writes, []);
});

test('review escapes direction controls in fixed fields without changing Persian text', async () => {
  const { submissionFields } = await loadModule(
    '../src/record-submission-review.ts',
    {},
    {
      '@affine/i18n': {
        I18n: new Proxy({}, { get: (_target, key) => () => String(key) }),
      },
    }
  );
  const fields = submissionFields({
    kind: 'record-submission',
    owner: 'alice',
    origin: 'https://sharing.example.test',
    action: 'enable',
    draft: { ...draft(), fixed: { status: 'مبلغ \u202e123' } },
    generated: ['name'],
  });
  assert.equal(fields.at(-1).value, '"مبلغ \\u202e123"');
});
test('X22 the sample type with generated code and private fixed fields reaches review', async t => {
  const s = await fixture(t, true, {
    type: 'sample',
    version: 1,
    sequence: true,
    fields: [
      { key: 'title', kind: 'text', required: true },
      { key: 'code', kind: 'text', unique: true, required: true },
      { key: 'color', kind: 'choice', options: ['green', 'blue'] },
      { key: 'amount', kind: 'number' },
      { key: 'asset', kind: 'attachment' },
      { key: 'parentRef', kind: 'reference', targetType: 'sample' },
      { key: 'reviewed', kind: 'boolean', read: 'admin', write: 'admin' },
    ],
  });
  s.review.decide = () => false;
  assert.equal(
    await s.enable({
      type: 'sample',
      persistent: true,
      audience: 'signed-in',
      fields: ['title', 'amount'],
      fixed: { reviewed: false, color: 'green' },
      expiresAt: Date.now() + 900000,
      limit: 8,
    }),
    'cancelled'
  );
  assert.equal(s.review.log.length, 1);
});

test('X22 the host only gives management a verifier and a custom approval cannot bypass private review', async t => {
  const s = await fixture(t);
  const proposed = { ...draft(), persistent: true };
  assert.ok(s.ctx.env.supports('persistent-submissions'));
  await assert.rejects(s.enable({ ...proposed, verifier: 'caller' }), invalid);
  s.review.decide = () => false;
  assert.equal(await s.enable(proposed), 'cancelled');
  s.review.decide = () => true;
  await assert.rejects(s.enable(proposed), unavailable);
  assert.equal(s.state.plans.length, 2);
  assert.equal(s.state.writes.length, 0);
  assert.notEqual(
    s.state.plans[0].verifier === s.state.plans[1].verifier,
    true
  );
  for (const plan of s.state.plans) {
    assert.ok(/^[a-f0-9]{64}$/.test(plan.verifier));
    assert.deepEqual(Object.keys(plan).sort(), ['action', 'draft', 'verifier']);
    assert.deepEqual(plan.draft, proposed);
  }
  for (const change of s.review.log) {
    assert.ok(!Object.hasOwn(change, 'privateValue'));
    assert.ok(!Object.hasOwn(change, 'verifier'));
    assert.ok(!/[a-f0-9]{64}/.test(JSON.stringify(change)));
  }
});

test('X22 a private value is single-use, never enumerable, and unrevealed bytes expire on cancellation', async () => {
  const { submissionCredential } = await loadModule(
    '../src/record-submission-credential.ts',
    {},
    {
      './access-session': { unavailable: () => new Error('unavailable') },
    }
  );
  const revoked = await submissionCredential();
  revoked.clear();
  assert.ok(revoked.take() === undefined);
  assert.equal(revoked.shown(), false);
  const next = await submissionCredential();
  const shown = next.take();
  assert.ok(typeof shown === 'string' && shown.length === 64);
  assert.ok(shown !== next.verifier);
  assert.ok(next.take() === undefined);
  assert.equal(next.shown(), true);
  assert.ok(!JSON.stringify(next).includes(shown));
});

test('X22 persistent controls use the selected endpoint revision and reject leaked fields from audit responses', async t => {
  const s = await fixture(t);
  const api = s.api.submissions;
  const item = await s.enable();
  const [{ version }] = s.state.items;
  assert.notEqual(item.version, version);
  await assert.rejects(api.rotate(s.ws, item), stale);
  s.state.items[0] = {
    ...s.state.items[0],
    persistent: true,
    suspended: false,
  };
  const [listed] = await s.list();
  assert.equal(listed.persistent, true);
  const config = { ...draft(), persistent: true };
  s.review.decide = () => false;
  assert.equal(await api.rotate(s.ws, listed), 'cancelled');
  assert.equal(await api.renew(s.ws, listed, config), 'cancelled');
  await assert.rejects(
    api.renew(s.ws, listed, { ...config, type: 'other' }),
    invalid
  );
  s.review.decide = () => true;
  const suspended = await api.suspend(s.ws, listed);
  assert.equal(suspended.suspended, true);
  assert.equal(suspended.active, false);
  assert.notEqual(suspended.version, listed.version);
  assert.deepEqual(s.state.writes.at(-1), {
    action: 'suspend',
    endpoint: listed.endpoint,
    version,
  });
  const audit = await api.audit(s.ws, 'entry');
  assert.equal(audit[0].action, 'suspend');
  s.state.leak = true;
  await assert.rejects(api.audit(s.ws, 'entry'), unavailable);
});
