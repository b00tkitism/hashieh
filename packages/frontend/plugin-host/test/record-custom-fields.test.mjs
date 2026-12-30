import assert from 'node:assert/strict';
import { test } from 'node:test';

import { startWith } from 'rxjs';

import { collaboration } from './collaboration-fixture.mjs';
import { id as plugin } from './host-fixture.mjs';
import { loadModule } from './load-module.mjs';

const read = 'records.read';
const manage = 'records.manage';
const authorize = 'records.authorize';
const schema = {
  type: 'sample',
  version: 1,
  customizable: true,
  fields: [{ key: 'name', kind: 'text', required: true }],
};
const other = {
  type: 'parcel',
  version: 1,
  fields: [{ key: 'size', kind: 'number' }],
};
const custom = [
  { key: 'score', kind: 'number', custom: { label: 'امتیاز' } },
  {
    key: 'source',
    kind: 'reference',
    targetType: other.type,
    custom: { label: 'Parcel' },
  },
];
const change = { type: 'sample', version: 2, fields: custom };
const expanded = {
  ...schema,
  version: 2,
  fields: [...schema.fields, ...custom],
};
const policy = {
  enabled: true,
  roles: [
    { key: 'owner', actions: ['view', 'create', 'change', 'administer'] },
  ],
  bindings: [{ native: 'admin', role: 'owner' }],
  restrictions: [],
};

async function setup(
  t,
  capabilities = [read, manage, authorize],
  cloud = true
) {
  const state = {
    requests: [],
    accept: true,
    active: null,
    response: expanded,
    proposal: undefined,
  };
  const s = await collaboration(t, {
    cloud,
    personal: true,
    manifest: { capabilities },
    review(change) {
      state.proposal = change;
      return state.accept;
    },
    plugin: {
      configure(host) {
        host.registerRecordType(schema);
        host.registerRecordType(other);
      },
      activate: ctx => ctx,
    },
  });
  const entry = s.host.entries.get(plugin);
  const approval = 'sha256:' + '3'.repeat(64);
  Object.assign(entry.source, {
    approval,
    savedApproval: approval,
    hashes: new Set([approval]),
  });
  s.server.realtime.subscribe = name =>
    s.topic(name).pipe(startWith({ type: 'ready' }));
  s.server.realtime.request = async (name, input) => {
    const { task, ...identity } = input.request ?? input;
    state.requests.push(task);
    const respond = result => ({ ...identity, result });
    if (task.action === 'inspect')
      return respond({ status: 'policy', current: state.active });
    if (task.action === 'fields') {
      assert.deepEqual(task.schema, schema);
      return respond({ status: 'fields', definition: state.response });
    }
    assert.equal(task.action, 'authorize');
    if (name === 'workspace.records.apply') {
      state.active = {
        enrollmentId: crypto.randomUUID(),
        policyVersion: crypto.randomUUID(),
        packageVersion: identity.packageVersion,
        packageDigest: identity.packageDigest,
        definitions: task.definitions,
        policy: task.policy,
        approvedBy: 'alice',
        approvedAt: Date.now(),
      };
      return respond({ status: 'policy', current: state.active });
    }
    return respond({
      status: 'review',
      current: state.active,
      review: { connectionId: 'socket', decisionId: crypto.randomUUID() },
    });
  };
  const api = s.ctx.records;
  return {
    ...s,
    api,
    state,
    entry,
    validate: () => api.validate('sample', { name: 'row', score: 2 }),
  };
}

test('Z04 reviewed additions are scoped data and never change static registration', async t => {
  const { api, state, validate, ws, host, entry } = await setup(t);
  const proposed = { policy, expected: null, customFields: [change] };
  assert.deepEqual(validate(), [{ field: 'score', code: 'unknown' }]);
  state.accept = false;
  assert.equal(await api.authorize(ws, proposed), 'cancelled');
  assert.equal(validate()[0].code, 'unknown');
  state.accept = true;
  const accepted = await api.authorize(ws, proposed);
  assert.deepEqual(accepted.definitions, [expanded, other]);
  assert.deepEqual(validate(), []);
  const fields = await api.loadFields(ws, 'sample');
  assert.deepEqual(fields, change);
  fields.fields[0].kind = 'boolean';
  accepted.definitions[0].fields.pop();
  assert.deepEqual(validate(), []);
  assert.equal(
    api.validate('sample', { name: 'row', score: 'bad' })[0].code,
    'type'
  );
  // A routine repack must retain all optional fields, even after reloading.
  state.active.packageDigest = 'sha256:' + '5'.repeat(64);
  state.active.packageVersion = '0.1.1';
  const next = await api.authorize(ws, {
    policy,
    expected: accepted.policyVersion,
  });
  assert.deepEqual(next.definitions, [expanded, other]);
  host.grants.set(entry, [read], false);
  assert.throws(validate, { code: 'permission_denied' });
  host.grants.set(entry, [read], true);
  assert.equal(validate()[0].code, 'unknown');
});

test('Z04 refuses undeclared types, overwrites of static fields and stale schema responses', async t => {
  const { api, ws, state, validate, server } = await setup(t);
  const invalid = { code: 'invalid' };
  const propose = fields =>
    api.authorize(ws, { policy, expected: null, customFields: fields });
  await assert.rejects(api.loadFields(ws, other.type), invalid);
  for (const fields of [
    [change, change],
    [{ ...change, type: 'missing' }],
    [{ ...change, type: other.type }],
    [{ ...change, fields: [{ ...custom[0], key: 'name' }] }],
    [{ ...change, fields: [{ ...custom[0], required: true }] }],
    [{ ...change, fields: [{ ...custom[0], custom: { label: ' ' } }] }],
    [{ ...change, fields: [{ ...custom[1], targetType: 'missing' }] }],
    [{ ...change, fields: [{ ...custom[0], custom: undefined }] }],
  ])
    await assert.rejects(propose(fields), invalid);
  state.response = { ...expanded, sequence: true };
  await assert.rejects(api.loadFields(ws, 'sample'), { code: 'version' });
  assert.equal(validate()[0].code, 'unknown');
  state.response = expanded;
  await api.loadFields(ws, 'sample');
  assert.deepEqual(validate(), []);
  server.account$.next({ id: 'later', label: 'Later' });
  assert.equal(validate()[0].code, 'unknown');
});

test('Z04 only connected readers can load configured fields and changes require management', async t => {
  const reader = await setup(t, [read, authorize]);
  await assert.rejects(
    reader.api.authorize(reader.ws, {
      policy,
      expected: null,
      customFields: [change],
    }),
    { code: 'missing_capability' }
  );
  assert.deepEqual(await reader.api.loadFields(reader.ws, 'sample'), change);
  const local = await setup(t, [read], false);
  await assert.rejects(local.api.loadFields(local.ws, 'sample'), {
    code: 'unavailable',
  });
});

test('Z04 portable archives flag populated retired values before the save prompt', async () => {
  const { newArchive } = await loadModule('../src/record-archives-format.ts');
  const spec = {
    ...schema,
    version: 3,
    fields: [
      ...schema.fields,
      { ...custom[0], custom: { label: 'Retired', retired: true } },
    ],
  };
  for (const [extra, expected] of [
    [{}, []],
    [{ score: 0 }, ['retired']],
  ]) {
    const archive = newArchive(
      plugin,
      '1.0.0',
      [spec],
      new AbortController().signal
    );
    await archive.rows(spec, [
      { id: crypto.randomUUID(), values: { name: 'row', ...extra } },
    ]);
    assert.deepEqual((await archive.finish()).warnings, expected);
  }
});
