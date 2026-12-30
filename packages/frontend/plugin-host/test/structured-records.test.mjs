import assert from 'node:assert/strict';
import { test } from 'node:test';

import { startWith } from 'rxjs';

import { collaboration } from './collaboration-fixture.mjs';
import { id as pluginId, memory } from './host-fixture.mjs';
import { loadModule } from './load-module.mjs';

const read = 'records.read',
  write = 'records.write',
  manage = 'records.manage';
const schema = {
  type: 'item',
  version: 1,
  sequence: true,
  fields: [
    { key: 'name', kind: 'text', required: true, unique: true },
    { key: 'rating', kind: 'number' },
    { key: 'enabled', kind: 'boolean' },
    { key: 'date', kind: 'date' },
    { key: 'elapsed', kind: 'duration' },
    { key: 'link', kind: 'url' },
    { key: 'tag', kind: 'choice', options: ['a', 'b'] },
    { key: 'tags', kind: 'choices', options: ['a', 'b'] },
  ],
};
const invalid = { code: 'invalid' },
  stale = { code: 'stale' },
  missing = { code: 'missing_capability' };
async function setup(
  t,
  {
    capabilities = [read, write, manage],
    types = [schema],
    cloud = false,
    ...extra
  } = {}
) {
  let configure;
  const plugin = {
    configure(host) {
      configure = host;
      for (const type of types) host.registerRecordType(type);
    },
    activate(ctx) {
      return ctx;
    },
  };
  const s = await collaboration(t, {
    personal: true,
    manifest: { capabilities },
    plugin,
    cloud,
    ...extra,
  });
  if (cloud) {
    // Use the signed-in test catalog's synthetic approval for this exact build.
    const { source } = s.host.entries.get(pluginId);
    const approval = 'sha256:' + '1'.repeat(64);
    Object.assign(source, {
      approval,
      savedApproval: approval,
      hashes: new Set([approval]),
    });
  }
  const { ctx, ws } = s;
  const api = ctx.records;
  return {
    ...s,
    api,
    configure,
    prepare: (type = 'item') => api.prepare(ws, type),
    create: (values, id = api.allocateId(), type = 'item') =>
      api.create(ws, { type, id, values }),
    read: ref => api.get(ws, ref),
    update: (ref, fields, options) => api.update(ws, ref, fields, options),
  };
}

test('type registration is synchronous, local validation works offline, disabled hosts do not write', async t => {
  const s = await setup(t);
  assert(s.ctx.env.supports('structured-records'));
  assert.throws(
    () => s.configure.registerRecordType({ ...schema, type: 'late' }),
    invalid
  );
  assert.throws(() => s.api.validate('absent', {}), invalid);
  const a = s.api.allocateId(),
    b = s.api.allocateId();
  assert.notEqual(a, b);
  assert.match(a, /^[a-f0-9]{8}-[a-f0-9-]{27}$/);
  assert.deepEqual(
    s.api.validate('item', {
      tag: 'z',
      enabled: 1,
      name: ' ',
      date: '2023-02-29',
      elapsed: -1,
      unknown: 'x',
    }),
    [
      { field: 'tag', code: 'choice' },
      { field: 'enabled', code: 'type' },
      { field: 'date', code: 'type' },
      { field: 'elapsed', code: 'type' },
      { field: 'unknown', code: 'unknown' },
      { field: 'name', code: 'required' },
    ]
  );
  assert.deepEqual(
    s.api.validate('item', {
      name: 'کار',
      rating: 0,
      enabled: false,
      date: '2024-02-29',
      elapsed: 0,
      tag: 'a',
      tags: ['a', 'b'],
      link: 'https://example.test/سلام',
    }),
    []
  );
  await assert.rejects(s.create({ name: 'one' }, a), { code: 'not_found' });
  s.host.binding.set();
  assert(s.api.allocateId());
  assert.deepEqual(s.api.validate('item', { name: 'one' }), []);
  await assert.rejects(s.prepare());
});

test('definitions cannot be changed in place or bypassed with coercions and malformed inputs', async t => {
  const s = await setup(t);
  assert.deepEqual(await s.prepare(), {
    status: 'ready',
    scope: 'local',
    sequence: false,
  });
  assert.deepEqual(await s.prepare(), {
    status: 'ready',
    scope: 'local',
    sequence: false,
  });
  for (const values of [
    null,
    [],
    'bad',
    new Map([['name', 'a']]),
    { constructor: 'a' },
    JSON.parse('{"__proto__":"bad"}'),
    { rating: Infinity },
    { name: 'x'.repeat(4097) },
    { tags: Array.from({ length: 65 }, () => 'a') },
    { name: { value: 'oops' } },
  ]) {
    assert.throws(() => s.api.validate('item', values), invalid);
    await assert.rejects(s.create(values), invalid);
  }
  for (const [key, value] of [
    ['name', 'x'.repeat(257)],
    ['tag', 'not-declared'],
    ['tags', ['a', 'a']],
    ['date', '2025-02-29'],
    ['elapsed', 2.2],
    ['link', 'https://user:pass@example.org/'],
    ['link', 'javascript:alert()'],
    ['enabled', 'true'],
  ]) {
    const outcome = await s.create({ name: 'x', [key]: value });
    assert.equal(outcome.status, 'invalid');
    assert.equal(outcome.issues[0].field, key);
  }
  const changed = await setup(t, {
    name: s.ws.id,
    types: [{ ...schema, fields: schema.fields.slice(1) }],
  });
  await assert.rejects(changed.prepare(), { code: 'version' });
  await assert.rejects(changed.create({ enabled: true }), { code: 'version' });
});

test('uniqueness survives retries and a rejected edit cannot reserve or release either key', async t => {
  const s = await setup(t);
  await s.prepare();
  const values = { name: 'Red', tags: ['a'], rating: 5 };
  const id = s.api.allocateId();
  const pending = s.create(values, id);
  values.tags[0] = 'b';
  values.name = 'changed';
  const { record: a } = await pending;
  assert.equal(a.id, id);
  assert.deepEqual(a.values, { name: 'Red', tags: ['a'], rating: 5 });
  assert(!('sequence' in a));
  const { record: b } = await s.create({ name: 'Blue' });
  const duplicate = {
    status: 'invalid',
    issues: [{ field: 'name', code: 'duplicate' }],
  };
  assert.deepEqual(await s.update(a, { name: 'Blue' }), duplicate);
  assert.deepEqual(await s.create({ name: 'Red' }), duplicate);
  assert.deepEqual(await s.read(a), a);
  await assert.rejects(s.create({ name: 'Amber' }, a.id), { code: 'conflict' });
  const { record: c } = await s.update(a, { name: 'Amber', rating: null });
  assert.deepEqual(c.values, { name: 'Amber', tags: ['a'] });
  assert.equal((await s.create({ name: 'Red' })).status, 'ok');
  assert.deepEqual(await s.update(c, { name: 'Amber' }), {
    status: 'ok',
    record: c,
  });
  assert.deepEqual(await s.read(b), b);
  assert.equal((await s.update(c, { name: null })).status, 'invalid');
  assert.deepEqual(await s.read(c), c);
  await assert.rejects(s.update(a, { rating: 123 }), stale);
  await assert.rejects(s.update({ ...c, id: b.id }, { rating: 1 }), stale);
  c.values.tags.push('b');
  assert.deepEqual((await s.read(c)).values.tags, ['a']);
});

test('concurrent local writers cannot both take a key or reuse a revision', async t => {
  const s = await setup(t);
  await s.prepare();
  const outcomes = await Promise.all(
    Array.from({ length: 8 }, () => s.create({ name: 'Once' }))
  );
  assert.equal(outcomes.filter(o => o.status === 'ok').length, 1);
  assert(
    outcomes
      .filter(o => o.status === 'invalid')
      .every(o => o.issues[0].code === 'duplicate')
  );
  const { record } = outcomes.find(o => o.status === 'ok');
  const results = await Promise.allSettled([
    s.update(record, { rating: 1 }),
    s.update(record, { rating: 2 }),
  ]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(results.find(r => r.status === 'rejected').reason.code, 'stale');
  const restored = await setup(t, { name: s.ws.id });
  assert.equal(
    (await restored.read(record)).values.rating,
    (await s.read(record)).values.rating
  );
  assert.equal((await restored.create({ name: 'Once' })).status, 'invalid');
  await assert.rejects(restored.update(record, { rating: 3 }), stale);
});

test('management, reading and editing have separate grants and revoking a read expires its revisions', async t => {
  const s = await setup(t);
  await s.prepare();
  const { record } = await s.create({ name: 'Existing' });
  const reader = await setup(t, { name: s.ws.id, capabilities: [read] });
  assert.equal((await reader.read(record)).values.name, 'Existing');
  await assert.rejects(reader.prepare(), missing);
  await assert.rejects(reader.update(record, { name: 'denied' }), missing);
  assert.throws(() => reader.api.allocateId(), missing);
  const writer = await setup(t, {
    name: s.ws.id,
    capabilities: [write, manage],
  });
  await assert.rejects(writer.prepare(), missing);
  await assert.rejects(writer.read(record), missing);
  await assert.rejects(writer.create({ name: 'not disclosed' }), missing);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    s.update(record, { name: 'skipped' }, { signal: controller.signal }),
    { name: 'AbortError' }
  );
  const entry = s.host.entries.get(pluginId);
  s.host.grants.set(entry, [read], false);
  await assert.rejects(s.read(record), { code: 'permission_denied' });
  s.host.grants.set(entry, [read], true);
  await assert.rejects(s.update(record, { name: 'replay' }), stale);
  assert.equal((await s.read(record)).values.name, 'Existing');
});

async function connected(t, channel = 'workspace.records') {
  const s = await setup(t, { cloud: true });
  s.server.realtime.subscribe = name =>
    s.topic(name).pipe(startWith({ type: 'ready' }));
  const queue = [];
  let answer;
  const account = {
    enrollmentId: crypto.randomUUID(),
    policyVersion: crypto.randomUUID(),
  };
  s.server.realtime.request = async (name, input, { signal }) => {
    if (name === 'workspace.records.access') {
      const { task, ...identity } = input;
      assert.equal(task.action, 'connect');
      return {
        ...identity,
        result: {
          status: 'connected',
          authority: { ...account, leaseId: crypto.randomUUID() },
        },
      };
    }
    assert.equal(name, channel);
    queue.push({ input, signal });
    const { task, ...scope } = input;
    return answer(task, scope);
  };
  const id = s.api.allocateId();
  const row = {
    id,
    type: 'item',
    sequence: 1,
    version: crypto.randomUUID(),
    schemaVersion: 1,
    values: { name: 'Visible' },
  };
  const data = { status: 'ok', record: row };
  return {
    ...s,
    row,
    data,
    queue,
    account,
    reply: fn => {
      answer = fn;
    },
  };
}
test('cloud responses bind the exact account, extension, workspace, type, schema version and row', async t => {
  const s = await connected(t);
  for (const extra of [
    { extensionId: 'other.plugin' },
    { workspaceId: 'other' },
    { accountId: 'bob' },
    { packageDigest: 'sha256:' + 'a'.repeat(64) },
    { packageVersion: '2.0.0' },
  ]) {
    s.reply((_, scope) => ({ ...scope, ...extra, result: s.data }));
    await assert.rejects(s.read(s.row), { code: 'permission_denied' });
  }
  for (const patch of [
    { type: 'another' },
    { id: crypto.randomUUID() },
    { schemaVersion: 2 },
    { sequence: 1.5 },
  ]) {
    s.reply((_, scope) => ({
      ...scope,
      result: { status: 'ok', record: { ...s.row, ...patch } },
    }));
    await assert.rejects(s.read(s.row), { code: 'unavailable' });
  }
  s.reply((_, scope) => ({ ...scope, result: s.data }));
  const loaded = await s.read(s.row);
  assert.equal(loaded.sequence, 1);
  assert.notEqual(loaded.version, s.row.version);
  const old = s.account.policyVersion;
  s.account.policyVersion = crypto.randomUUID();
  await assert.rejects(s.update(loaded, { name: 'stale policy' }), stale);
  s.account.policyVersion = old;
  s.reply(() => {
    throw new Error('network offline');
  });
  await assert.rejects(s.update(loaded, { name: 'offline' }), {
    code: 'offline',
  });
  assert.equal(
    s.workspace.rootYDoc.share.has('structured:' + pluginId + ':item'),
    false
  );
});
test('account or grant loss during a cloud operation discards the reply and aborts the request', async t => {
  for (const account of [true, false]) {
    const s = await connected(t);
    s.reply((_, scope) => {
      if (account) {
        s.server.account$.next({ id: 'bob' });
        s.server.account$.next({ id: 'alice' });
      } else s.host.grants.set(s.host.entries.get(pluginId), [read], false);
      return { ...scope, result: s.data };
    });
    await assert.rejects(s.read(s.row), {
      code: account ? 'closed' : 'permission_denied',
    });
    assert(s.queue[0].signal.aborted);
  }
});

test('Z09 three independent renderers serialize unique and revision checks without syncing the workspace document', async t => {
  const first = await setup(t);
  const second = await setup(t, { name: first.ws.id });
  const third = await setup(t, { name: first.ws.id });
  const renderers = [first, second, third];
  assert.equal(new Set(renderers.map(s => s.workspace.rootYDoc)).size, 3);
  await Promise.all(renderers.map(s => s.prepare()));
  const created = await Promise.all([
    first.create({ name: 'reserved' }),
    second.create({ name: 'reserved' }),
  ]);
  assert.deepEqual(created.map(o => o.status).sort(), ['invalid', 'ok']);
  const { record } = created.find(o => o.status === 'ok');
  const [a, b, earlier] = await Promise.all(renderers.map(s => s.read(record)));
  const raced = await Promise.allSettled([
    first.update(a, { rating: 1 }),
    second.update(b, { rating: 2 }),
  ]);
  assert.equal(raced.filter(o => o.status === 'fulfilled').length, 1);
  assert.equal(raced.find(o => o.status === 'rejected').reason.code, 'stale');
  // A stale edit on an independent field still needs an explicit retry.
  await assert.rejects(third.update(earlier, { enabled: true }), stale);
  const current = await third.read(record);
  const rating = raced[0].status === 'fulfilled' ? 1 : 2;
  assert.equal(current.values.rating, rating);
  const saved = await third.update(current, { enabled: true });
  assert.equal(saved.status, 'ok');
  for (const [client, previous] of [
    [first, a],
    [second, b],
    [third, current],
  ]) {
    const row = await client.read(record);
    assert.deepEqual(row.values, { name: 'reserved', rating, enabled: true });
    // Revision handles are intentionally scoped to the reading renderer.
    assert.notEqual(row.version, previous.version);
  }
  const copy = await setup(t, { from: first });
  await assert.rejects(copy.read(record), { code: 'not_found' });
  assert.equal(
    [...first.workspace.rootYDoc.share.keys()].some(k =>
      k.startsWith('structured:')
    ),
    false
  );
  await copy.prepare();
  assert.equal((await copy.create({ name: 'reserved' })).status, 'ok');
});

test('local data survives disable and is removed only by explicit workspace cleanup', async t => {
  const s = await setup(t);
  await s.prepare();
  const { record } = await s.create({ name: 'saved' });
  await s.host.enable(pluginId, false);
  // A schema registration stays pending until the next boot. Simulate
  // reopening with the extension off and no registration code loaded.
  const { host } = await collaboration(t, { name: s.ws.id, cloud: false });
  await host.enable(pluginId, false);
  const options = { signal: new AbortController().signal };
  assert.equal((await host.pluginData(pluginId, options)).shared, 1);
  const reopened = await setup(t, { name: s.ws.id });
  assert.equal((await reopened.read(record)).values.name, 'saved');
  await reopened.host.enable(pluginId, false);
  await host.pluginData(pluginId, { ...options, remove: true });
  assert.equal((await host.pluginData(pluginId, options)).shared, 0);
  const after = await setup(t, { name: s.ws.id });
  await assert.rejects(after.read(record), { code: 'not_found' });
});

test('a suspended local window cannot reuse a revision after a fast revoke and regrant elsewhere', async t => {
  const hostOptions = { storage: memory() };
  const a = await setup(t, { hostOptions });
  await a.prepare();
  const { record } = await a.create({ name: 'before' });
  const b = await setup(t, { hostOptions, name: a.ws.id });
  const old = await b.read(record);
  const grant = a.host.entries.get(pluginId);
  a.host.grants.set(grant, [read], false);
  a.host.grants.set(grant, [read], true);
  await assert.rejects(b.update(old, { name: 'after' }), stale);
  assert.equal((await b.read(old)).values.name, 'before');
  assert.equal(
    (await b.update(await b.read(old), { name: 'fresh' })).status,
    'ok'
  );
});

test('moving to cloud keeps private records local. Explicit local deletion fences a stale renderer', async t => {
  const { copyWorkspaceData } = await loadModule('../src/local-scope.ts');
  const { deletePluginData } = await loadModule(
    '../src/workspace-data.ts',
    {},
    { '@affine/i18n': { I18n: {} } }
  );
  const a = await setup(t);
  await a.prepare();
  const { record } = await a.create({ name: 'local only' });
  const b = await setup(t);
  await assert.rejects(copyWorkspaceData(a.ws.id, b.ws.id, 'alice'), {
    code: 'conflict',
  });
  await assert.rejects(b.read(record), { code: 'not_found' });
  await deletePluginData(a.ws.id, false);
  assert.equal((await a.read(record)).values.name, 'local only');
  await deletePluginData(a.ws.id, true);
  await assert.rejects(a.read(record), { code: 'closed' });
  await assert.rejects(a.prepare(), { code: 'closed' });
  const { localRecordOwners } = await loadModule(
    '../src/structured-records-local.ts'
  );
  assert.deepEqual(await localRecordOwners(a.ws.id), []);
  await copyWorkspaceData(b.ws.id, crypto.randomUUID(), 'alice');
  await assert.rejects(b.prepare(), { code: 'closed' });
});

test('scoped records require the server and an explicit containment contract', async t => {
  const tenant = {
    type: 'sample',
    version: 1,
    scope: { field: 'zone' },
    fields: [{ key: 'zone', kind: 'text', required: true }],
  };
  const s = await setup(t, { types: [tenant] });
  assert(s.ctx.env.supports('record-scopes'));
  assert(s.ctx.env.supports('record-inheritance'));
  await assert.rejects(s.prepare(tenant.type), { code: 'unavailable' });
  await assert.rejects(
    s.create({ zone: 'north' }, s.api.allocateId(), tenant.type),
    { code: 'unavailable' }
  );
  const { recordType, recordPolicy } = await loadModule(
    '../../../common/realtime/src/records.ts'
  );
  assert(recordType.safeParse(tenant).success);
  assert(s.ctx.env.supports('record-counters'));
  const counted = counters => ({
    ...tenant,
    scope: { field: 'zone', counters },
  });
  assert(
    recordType.safeParse(counted([{ key: 'ticket', maximum: 2 }])).success
  );
  for (const counters of [
    [],
    [{ key: 'prototype' }],
    [{ key: 'a', maximum: 0 }],
    [{ key: 'a', maximum: 2.5 }],
    [{ key: 'a', maximum: 1_000_001 }],
    [{ key: 'a' }, { key: 'a' }],
    Array.from({ length: 5 }, (_, i) => ({ key: 'n' + i })),
  ])
    assert(!recordType.safeParse(counted(counters)).success);
  for (const bad of [
    { ...tenant, scope: { field: 'other' } },
    { ...tenant, scope: { field: 'zone', inherit: true } },
    { ...tenant, fields: [{ key: 'zone', kind: 'text' }] },
    { ...tenant, fields: [{ key: 'zone', kind: 'number', required: true }] },
    {
      ...tenant,
      fields: [{ key: 'zone', kind: 'text', required: true, unique: true }],
    },
  ])
    assert(!recordType.safeParse(bad).success);
  const binding = { native: 'editor', role: 'entry' };
  const scope = { key: 'north', bindings: [binding] };
  const grant = {
    enabled: true,
    roles: [{ key: 'entry', actions: ['view'] }],
    bindings: [binding],
    restrictions: [],
    scopes: [scope],
  };
  assert(recordPolicy.safeParse(grant).success);
  for (const scopes of [
    [scope, scope],
    [{ ...scope, key: '__proto__' }],
    [{ ...scope, bindings: [{ ...binding, role: 'other' }] }],
    [{ ...scope, bindings: [{ ...binding, accountId: 'alice' }] }],
    // Wire maxima allow the server to enforce independent effective quotas.
    Array.from({ length: 513 }, (_, i) => ({ ...scope, key: 'k' + i })),
    [{ ...scope, bindings: Array.from({ length: 1025 }, () => binding) }],
    Array.from({ length: 5 }, (_, i) => ({
      ...scope,
      key: 'k' + i,
      bindings: Array.from({ length: 820 }, () => binding),
    })),
  ])
    assert(!recordPolicy.safeParse({ ...grant, scopes }).success);
});

test('only an approved release may request server access. The host checks build and current policy on both sides of review', async t => {
  const policy = {
    enabled: true,
    roles: [{ key: 'team', actions: ['view', 'change'] }],
    bindings: [{ role: 'team', native: 'editor' }],
    scopes: [{ key: 'north', bindings: [{ role: 'team', native: 'editor' }] }],
    restrictions: [],
  };
  const action = { expected: null, policy };
  const member = await setup(t, { cloud: true });
  await assert.rejects(member.api.authorize(member.ws, action), missing);
  let current = null,
    sends = 0,
    commits = 0,
    decide;
  const s = await setup(t, {
    cloud: true,
    capabilities: [read, 'records.authorize'],
    review: change => decide(change),
  });
  s.server.realtime.subscribe = name =>
    s.topic(name).pipe(startWith({ type: 'ready' }));
  const entry = s.host.entries.get(pluginId);
  const approved = {
    packageVersion: entry.manifest.version,
    packageDigest: entry.source.approval,
    enrollmentId: crypto.randomUUID(),
    policyVersion: crypto.randomUUID(),
    approvedBy: 'alice',
    approvedAt: Date.now(),
    definitions: [schema],
    policy,
  };
  const proof = { connectionId: 'socket1', decisionId: crypto.randomUUID() };
  s.server.realtime.request = async (name, input) => {
    const { task, ...scope } = input.request ?? input;
    sends++;
    if (name === 'workspace.records.access' && task.action === 'authorize')
      return { ...scope, result: { status: 'review', current, review: proof } };
    if (name === 'workspace.records.apply') {
      assert.deepEqual(input.review, proof);
      commits++;
      assert.deepEqual(task.policy, policy);
      current = structuredClone(approved);
    }
    return { ...scope, result: { status: 'policy', current } };
  };
  entry.source.development = true;
  await assert.rejects(s.api.policy(s.ws), { code: 'permission_denied' });
  entry.source.development = false;
  await assert.rejects(
    s.api.authorize(s.ws, {
      ...action,
      policy: { ...policy, bindings: [{ role: 'other', native: 'editor' }] },
    }),
    invalid
  );
  assert.equal(sends, 0);
  decide = change => {
    assert.equal(change.kind, 'record-access');
    assert.equal(change.proposed.packageDigest, approved.packageDigest);
    assert.deepEqual(change.proposed.definitions, [schema]);
    assert.deepEqual(change.proposed.policy, policy);
    return false;
  };
  assert.equal(await s.api.authorize(s.ws, action), 'cancelled');
  decide = () => {
    current = approved;
    return true;
  };
  await assert.rejects(s.api.authorize(s.ws, action), stale);
  current = null;
  decide = () => {
    entry.source.revoked = true;
    return true;
  };
  await assert.rejects(s.api.authorize(s.ws, action), {
    code: 'permission_denied',
  });
  entry.source.revoked = false;
  assert.equal(commits, 0);
  decide = change => {
    change.proposed.policy.enabled = false;
    return true;
  };
  assert.deepEqual(await s.api.authorize(s.ws, action), approved);
  assert.deepEqual(await s.api.policy(s.ws), approved);
  await assert.rejects(s.api.authorize(s.ws, action), stale);
  assert.equal(commits, 1);
});

test('local record pages are bounded, ordered and invalidated by edits and grant changes', async t => {
  const s = await setup(t);
  const query = (q, opts) => s.api.query(s.ws, 'item', q, opts);
  assert(s.ctx.env.supports('record-query'));
  await assert.rejects(query(), { code: 'not_found' });
  await s.prepare();
  const empty = await query();
  assert.equal(empty.total, 0);
  assert.deepEqual(empty.items, []);
  const rows = await Promise.all(
    ['One', 'Two', 'Three', 'Four', 'Five'].map(name => s.create({ name }))
  );
  await assert.rejects(query({ snapshot: empty.snapshot }), stale);
  const a = await query({ first: 2 });
  const b = await query({ first: 2, after: a.next });
  const c = await query({ first: 2, after: b.next, snapshot: a.snapshot });
  assert.equal(a.total, 5);
  assert.equal(a.snapshot, b.snapshot);
  assert.equal(c.next, undefined);
  assert.deepEqual(
    [...a.items, ...b.items, ...c.items].map(r => r.id),
    rows.map(r => r.record.id).sort()
  );
  assert.equal(c.items.length, 1);
  await s.update(b.items[0], { rating: 9 });
  await assert.rejects(query({ after: a.next }), stale);
  const control = new AbortController();
  control.abort();
  await assert.rejects(query({}, { signal: control.signal }), {
    name: 'AbortError',
  });
  const fresh = await query({ first: 1 });
  const entry = s.host.entries.get(pluginId);
  s.host.grants.set(entry, [read], false);
  await assert.rejects(query({ after: fresh.next }), {
    code: 'permission_denied',
  });
  s.host.grants.set(entry, [read], true);
  await assert.rejects(query({ after: fresh.next }), stale);
});
test('typed queries reject oversized input, unknown fields and unsupported local filters', async t => {
  const s = await setup(t);
  await s.prepare();
  for (const q of [
    { first: 0 },
    { first: 51 },
    { first: 1.5 },
    { after: '1' },
    { extra: true },
    { sort: { by: 'unknown', dir: 'asc' } },
    { measure: 'tag' },
    { groupBy: 'name' },
    { filters: [{ field: 'tags', op: 'contains', value: 'c' }] },
    { search: { fields: ['date'], text: 'test' } },
    { search: { fields: ['name'], text: '\0' } },
    { filters: [{ field: 'date', op: 'lt', value: '2025-02-29' }] },
    {
      filters: Array.from({ length: 13 }, () => ({
        field: 'tag',
        op: 'empty',
      })),
    },
    { filters: [{ field: 'name', op: 'sql', value: 'word' }] },
  ])
    await assert.rejects(s.api.query(s.ws, 'item', q), invalid);
  for (const q of [
    { measure: 'elapsed' },
    { groupBy: 'enabled' },
    {
      filters: [
        { field: 'date', op: 'gte', value: '2024-02-29' },
        { field: 'tags', op: 'contains', value: 'a' },
      ],
    },
    { sort: { by: 'rating', dir: 'desc' } },
  ])
    await assert.rejects(s.api.query(s.ws, 'item', q), { code: 'unavailable' });
});
test('record query responses must match the request, item identity and counts before release', async t => {
  const s = await connected(t, 'workspace.records.query');
  const page = {
    status: 'page',
    items: [s.row],
    total: 1,
    snapshot: 'e'.repeat(64),
  };
  const list = () => s.api.query(s.ws, 'item');
  s.reply((task, scope) => ({ ...scope, result: page }));
  const first = await list();
  assert.equal(first.total, 1);
  assert(!('status' in first));
  assert(first.items[0].version.endsWith(s.row.version));
  for (const wrong of [
    { total: 2 },
    { total: 0 },
    { next: 'a'.repeat(64) + '.1' },
    { items: [s.row, s.row], total: 2 },
    { items: [{ ...s.row, type: 'another' }] },
    { items: [{ ...s.row, values: { unknown: 1 } }] },
    { items: [{ ...s.row, schemaVersion: 9 }] },
    { measures: { present: 1, missing: 0, sum: 10, average: 10 } },
  ]) {
    s.reply((_, scope) => ({ ...scope, result: { ...page, ...wrong } }));
    await assert.rejects(list(), { code: 'unavailable' });
  }
  for (const replacement of [
    { accountId: 'other' },
    { type: 'wrong' },
    { extensionId: 'other.plugin' },
  ]) {
    s.reply((_, scope) => ({ ...scope, ...replacement, result: page }));
    await assert.rejects(list(), { code: 'permission_denied' });
  }
  s.reply((_, scope) => ({
    ...scope,
    result: { status: 'error', code: 'stale' },
  }));
  await assert.rejects(list(), stale);
  s.reply((_, scope) => {
    s.host.grants.set(s.host.entries.get(pluginId), [read], false);
    return { ...scope, result: page };
  });
  await assert.rejects(list(), e =>
    ['closed', 'permission_denied'].includes(e.code)
  );
});

const linkedType = {
  type: 'item',
  version: 1,
  fields: [
    { key: 'state', kind: 'choice', options: ['a', 'b'], required: true },
    { key: 'link', kind: 'reference', targetType: 'item' },
    { key: 'size', kind: 'number' },
  ],
  checks: {
    version: 1,
    rules: [
      {
        kind: 'transition',
        field: 'state',
        initial: ['a'],
        edges: [{ from: 'a', to: 'b' }],
      },
      { kind: 'related', field: 'link', targetField: 'state', oneOf: ['a'] },
      { kind: 'requiredIf', field: 'size', when: 'state', equals: 'b' },
    ],
  },
};
test('local rules reject invalid transitions, self links and changes after another renderer updates a target', async t => {
  const types = [linkedType];
  const a = await setup(t, { types }),
    b = await setup(t, { name: a.ws.id, types });
  const issue = (field, code) => ({
    status: 'invalid',
    issues: [{ field, code }],
  });
  await a.prepare();
  assert.deepEqual(
    await a.create({ state: 'b', size: 4 }),
    issue('state', 'transition')
  );
  assert.deepEqual(
    await a.create({ state: 'a', link: a.api.allocateId() }),
    issue('link', 'reference')
  );
  const { record: parent } = await a.create({ state: 'a' });
  const fresh = await b.read(parent);
  const { record: child } = await a.create({ state: 'a', link: parent.id });
  assert.deepEqual(
    await a.update(parent, { link: parent.id, state: 'b', size: 1 }),
    issue('link', 'reference')
  );
  assert.deepEqual(
    await a.update(parent, { state: 'b' }),
    issue('size', 'required')
  );
  const page = await a.api.query(a.ws, 'item', { first: 1 });
  assert.equal((await b.update(fresh, { state: 'b', size: 0 })).status, 'ok');
  await assert.rejects(a.api.query(a.ws, 'item', { after: page.next }), stale);
  assert.deepEqual(
    await a.update(child, { state: 'a' }),
    issue('link', 'condition')
  );
  const invalidPreview = await a.api.previewBulk(a.ws, [
    {
      action: 'update',
      type: child.type,
      id: child.id,
      version: child.version,
      values: { size: 3 },
    },
  ]);
  assert.equal(invalidPreview.items[0].status, 'invalid');
  assert.equal(invalidPreview.items[0].issues[0].code, 'condition');
  invalidPreview.dispose();
  assert.deepEqual(
    await a.update(child, { size: 3 }),
    issue('link', 'condition')
  );
  assert.equal((await a.update(child, { link: null, size: 4 })).status, 'ok');
});
test('registration rejects unsupported rules, undeclared targets and unknown option IDs before access', async t => {
  const { recordType, validDefinitions } = await loadModule(
    '../../../common/realtime/src/records.ts'
  );
  assert.equal(validDefinitions([recordType.parse(linkedType)]), true);
  const { rules } = linkedType.checks;
  for (const checks of [
    { version: 2, rules },
    { version: 1, rules: [...rules, rules[1]] },
    { version: 1, rules: [{ ...rules[0], initial: ['x'] }] },
    { version: 1, rules: [{ ...rules[0], edges: [{ from: 'a', to: 'x' }] }] },
    { version: 1, rules: [{ ...rules[2], when: 'link' }] },
    { version: 1, rules: [{ kind: 'unsupported' }] },
    { version: 1, rules: [{ ...rules[0], extra: 'data' }] },
    { version: 1, rules: Array.from({ length: 33 }, () => rules[0]) },
  ])
    assert(!recordType.safeParse({ ...linkedType, checks }).success);
  const wrongTarget = { ...linkedType, type: 'missing' };
  assert(!validDefinitions([recordType.parse(wrongTarget)]));
  const unknown = structuredClone(linkedType);
  unknown.checks.rules[1].oneOf = ['missing'];
  assert(!validDefinitions([recordType.parse(unknown)]));
  await assert.rejects(setup(t, { types: [wrongTarget] }), {
    code: 'unavailable',
  });
});
test('byte-bounded local pages resume without skipping the first row that did not fit', async t => {
  const fields = Array.from({ length: 7 }, (_, i) => ({
    key: 'note' + i,
    kind: 'text',
  }));
  const values = Object.fromEntries(fields.map(f => [f.key, 'a'.repeat(4096)]));
  const s = await setup(t, { types: [{ type: 'item', version: 1, fields }] });
  await s.prepare();
  const created = await Promise.all(
    Array.from({ length: 24 }, () => s.create(values))
  );
  const first = await s.api.query(s.ws, 'item', { first: 50 });
  assert(first.next && first.items.length > 0 && first.items.length < 24);
  const next = await s.api.query(s.ws, 'item', {
    after: first.next,
    first: 50,
  });
  assert.deepEqual(
    [...first.items, ...next.items].map(r => r.id),
    created.map(o => o.record.id).sort()
  );
  assert.equal(next.next, undefined);
});
