import assert from 'node:assert/strict';
import { test } from 'node:test';

import { startWith } from 'rxjs';

import { collaboration } from './collaboration-fixture.mjs';
import { id as pluginId } from './host-fixture.mjs';
import { loadModule } from './load-module.mjs';

const read = 'records.read';
const authorize = 'records.authorize';
const schema = {
  type: 'observation',
  version: 1,
  scope: { field: 'site' },
  fields: [
    { key: 'site', kind: 'text', required: true },
    { key: 'state', kind: 'choice', runtimeChoices: true, options: ['ready'] },
    { key: 'fixed', kind: 'choice', options: ['ready'] },
  ],
};
const selection = { scope: 'north', type: schema.type, field: 'state' };
const options = [
  { id: 'later', label: 'بعد' },
  { id: 'ready', label: 'Ready', retired: true },
];
const review = { connectionId: 'socket', decisionId: crypto.randomUUID() };
const invalid = { code: 'invalid' };
const missing = { code: 'missing_capability' };
const stale = { code: 'stale' };
const unavailable = { code: 'unavailable' };
const denied = { code: 'permission_denied' };

async function setup(t, capabilities = [read, authorize], cloud = true) {
  const state = {
    policyVersion: crypto.randomUUID(),
    calls: [],
    accept: () => false,
    answer: result => result,
  };
  const s = await collaboration(t, {
    cloud,
    personal: true,
    manifest: { capabilities },
    review: change => state.accept(change),
    plugin: {
      configure(host) {
        host.registerRecordType(schema);
      },
      activate(ctx) {
        return ctx;
      },
    },
  });
  const { source } = s.host.entries.get(pluginId);
  const approval = 'sha256:' + '3'.repeat(64);
  Object.assign(source, {
    approval,
    savedApproval: approval,
    hashes: new Set([approval]),
  });
  s.server.realtime.subscribe = name =>
    s.topic(name).pipe(startWith({ type: 'ready' }));
  const change = {
    kind: 'add',
    accountId: 'member',
    role: 'reader',
    expiresAt: Date.now() + 10000,
  };
  const update = { scope: 'north', expected: state.policyVersion, change };
  s.server.realtime.request = async (name, input) => {
    const { task, ...identity } = input.request ?? input;
    state.calls.push(task);
    const respond = result => ({ ...identity, result: state.answer(result) });
    const header = { scope: 'north', policyVersion: state.policyVersion };
    if (name === 'workspace.records.apply') {
      assert.deepEqual(input.review, review);
      assert.deepEqual(task, { action: 'scope-update', ...update });
      state.policyVersion = crypto.randomUUID();
      return respond({
        status: 'scope-saved',
        receipt: { ...header, policyVersion: state.policyVersion },
      });
    }
    assert.equal(name, 'workspace.records.access');
    if (task.action === 'scope-members')
      return respond({
        status: 'scope-members',
        page: {
          ...header,
          actions: ['membership'],
          roles: ['reader'],
          items: [],
        },
      });
    if (task.action === 'choice-values')
      return respond({
        status: 'choice-values',
        page: { ...header, ...selection, options },
      });
    assert.equal(task.action, 'scope-update');
    return respond({
      status: 'scope-review',
      review,
      preview: { ...header, grant: 'lead', previous: { bindings: [] } },
    });
  };
  return { ...s, api: s.ctx.records, update, source, state };
}

test('Y01 Y02 Y06 Y08 host feature detection, exact permission split and scoped choices', async t => {
  const s = await setup(t, [read]);
  for (const name of [
    'record-delegates',
    'record-choices',
    'record-scope-limits',
    'record-counter-visibility',
  ])
    assert(s.ctx.env.supports(name));
  const { api, ws, state } = s;
  await assert.rejects(api.scopeMembers(ws, { scope: 'north' }), missing);
  await assert.rejects(api.updateScope(ws, s.update), missing);
  await assert.rejects(
    api.choiceValues(ws, { ...selection, field: 'fixed' }),
    invalid
  );
  assert.equal(state.calls.length, 0);
  assert.deepEqual(await api.choiceValues(ws, selection), {
    ...selection,
    options,
    policyVersion: state.policyVersion,
  });
  assert.deepEqual(
    api.validate(schema.type, { site: 'north', state: 'later' }),
    []
  );
  assert.deepEqual(
    api.validate(schema.type, { site: 'north', fixed: 'later' }),
    [{ field: 'fixed', code: 'choice' }]
  );
  assert.deepEqual(
    api.validate(schema.type, { site: 'north', state: 'bad id' }),
    [{ field: 'state', code: 'choice' }]
  );
  for (const override of [
    { scope: 'south' },
    { type: 'hidden' },
    { field: 'other' },
    { options: [options[0]] },
  ]) {
    state.answer = result => ({
      ...result,
      page: { ...result.page, ...override },
    });
    await assert.rejects(api.choiceValues(ws, selection), unavailable);
  }
  s.source.development = true;
  await assert.rejects(api.choiceValues(ws, selection), denied);
});

test('Y01 scope update uses a narrow immutable review, rechecks revision and applies only after consent', async t => {
  const { api, ws, state, source, update } = await setup(t);
  const { recordPolicyFields } = await loadModule('../src/record-review.ts');
  state.accept = change => {
    assert.equal(change.kind, 'record-access');
    assert.equal(change.preview.grant, 'lead');
    assert.equal(change.scopeUpdate.scope, 'north');
    assert.equal('policy' in change, false);
    const fields = recordPolicyFields(change);
    assert(fields.some(f => f.value.includes('north')));
    assert(fields.some(f => f.value.includes('member')));
    return false;
  };
  assert.equal(await api.updateScope(ws, update), 'cancelled');
  assert.equal(state.calls.length, 1);
  state.accept = () => {
    state.policyVersion = crypto.randomUUID();
    return true;
  };
  await assert.rejects(api.updateScope(ws, update), stale);
  state.policyVersion = update.expected;
  state.accept = () => {
    source.revoked = true;
    return true;
  };
  await assert.rejects(api.updateScope(ws, update), denied);
  source.revoked = false;
  state.accept = change => {
    change.scopeUpdate.change.role = 'owner';
    return true;
  };
  const result = await api.updateScope(ws, update);
  assert.deepEqual(result, {
    scope: 'north',
    policyVersion: state.policyVersion,
  });
  assert.notEqual(result.policyVersion, update.expected);
  assert.equal(state.calls.at(-1).change.role, 'reader');
  await assert.rejects(api.updateScope(ws, update), stale);
});

test('Y01 Y06 page cursors and scope changes are bounded and checked before transport', async t => {
  const { api, ws, state, update } = await setup(t);
  for (const first of [0, 101, -1, 1.5])
    await assert.rejects(
      api.scopeMembers(ws, { scope: 'north', first }),
      invalid
    );
  for (const change of [
    { ...update.change, native: 'editor' },
    { ...update.change, scope: 'south' },
    { kind: 'delegate', accountId: 'anyone' },
    {
      kind: 'choices',
      type: schema.type,
      field: 'state',
      options: [...options, options[0]],
    },
    {
      kind: 'choices',
      type: schema.type,
      field: 'state',
      options: [{ id: 'later', label: ' ' }],
    },
  ])
    await assert.rejects(api.updateScope(ws, { ...update, change }), invalid);
  assert.equal(state.calls.length, 0);
  const first = await api.scopeMembers(ws, { scope: 'north' });
  assert.equal(first.policyVersion, update.expected);
  const cursor = {
    scope: 'north',
    policyVersion: state.policyVersion,
    offset: 1,
  };
  state.answer = result => ({
    ...result,
    page: { ...result.page, next: cursor },
  });
  await assert.rejects(api.scopeMembers(ws, { scope: 'north' }), unavailable);
  state.answer = result => ({
    ...result,
    page: { ...result.page, scope: 'south' },
  });
  await assert.rejects(api.scopeMembers(ws, { scope: 'north' }), stale);
  state.answer = result => result;
  state.policyVersion = crypto.randomUUID();
  await assert.rejects(
    api.scopeMembers(ws, { scope: 'north', after: cursor }),
    stale
  );
});

test('Y01 Y02 local workspaces cannot authorize or retrieve server-only scope metadata', async t => {
  const { api, ws, state, update } = await setup(t, [read, authorize], false);
  await assert.rejects(api.scopeMembers(ws, { scope: 'north' }), unavailable);
  await assert.rejects(api.updateScope(ws, update), unavailable);
  await assert.rejects(api.choiceValues(ws, selection), unavailable);
  assert.equal(state.calls.length, 0);
});
