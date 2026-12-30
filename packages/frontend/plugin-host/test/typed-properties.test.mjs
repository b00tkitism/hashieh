import assert from 'node:assert/strict';
import { test } from 'node:test';

import { collaboration } from './collaboration-fixture.mjs';
import { app, sync } from './documents-fixture.mjs';
import { id as plugin } from './host-fixture.mjs';

const choices = [
  { id: 'a', name: 'اول' },
  { id: 'b', name: 'دوم' },
];
const denied = { code: 'permission_denied' },
  invalid = { code: 'invalid' },
  stale = { code: 'stale' };
const definition = type => ({
  key: type,
  type,
  name: 'فیلد ' + type,
  ...(['select', 'multiSelect'].includes(type) ? { options: choices } : {}),
});
const rule = (field, method, value) => ({
  type: 'property',
  key: field.id,
  method,
  ...(value === undefined ? {} : { value }),
});
async function setup(
  t,
  {
    cloud = false,
    capabilities = ['notes.read', 'workspace.write', 'members.read'],
    ...options
  } = {}
) {
  const space = await collaboration(t, {
    cloud,
    personal: true,
    manifest: { capabilities },
    ...options,
  });
  const { ctx, ws, server, scope } = space;
  server.catalog = ({ only }, audience) => ({
    ...audience,
    ids: only.toSorted(),
    hasMore: false,
  });
  server.realtime.subscribe = name => {
    const topic = space.topic(name);
    queueMicrotask(() => topic.next({ type: 'ready' }));
    return topic;
  };
  server.people = ({ memberId }, audience) => ({
    ...audience,
    members: memberId === 'ali' ? [{ id: 'ali', name: 'علی' }] : [],
    hasMore: false,
  });
  const api = ctx.properties;
  const layout = () => api.layout(ws);
  return {
    ...space,
    api,
    db: scope.get(app.WorkspaceDBService).db,
    layout,
    field: async id => (await layout()).items.find(f => f.id === id),
    define: (type, patch = {}) =>
      api.defineTyped(ws, { ...definition(type), ...patch }),
    rename: (field, patch) => api.renameTyped(ws, field, patch),
    create: () => ctx.docs.create(ws, { title: 'بررسی' }),
    get: (id, field, params) => api.readTyped(ws, id, field, params),
    put: (id, field, prior, value, params) =>
      api.writeTyped(ws, id, field, {
        expected: prior.version,
        value,
        ...params,
      }),
    collection: () => ctx.collections.create(ws, { name: 'Typed' }),
    preview: async (id, ...filters) =>
      (await ctx.collections.preview(ws, id, filters)).items,
    save: async (id, ...filters) =>
      ctx.collections.updateRules(
        ws,
        await ctx.collections.rules(ws, id),
        filters
      ),
    rules: id => ctx.collections.rules(ws, id),
  };
}
test('all six types use actual native note values and native collection rules', async t => {
  const s = await setup(t, { cloud: true });
  assert(s.ctx.env.supports('typed-properties'));
  const id = await s.create(),
    unassigned = await s.create(),
    list = await s.collection();
  for (const [type, value, method, operand] of [
    ['person', { personId: 'ali' }, 'include', 'ali'],
    ['select', { optionId: 'b' }, 'is', 'b'],
    ['multiSelect', { optionIds: ['a', 'b'] }, 'include-all', 'b,a'],
    [
      'dateRange',
      { start: '2024-02-29', end: '2024-03-01' },
      'between',
      '2024-03-01,2024-03-03',
    ],
    ['duration', { milliseconds: 0 }, '≤', '0'],
    [
      'url',
      { url: 'https://example.test/سلام?foo=1,2' },
      'is',
      'https://example.test/سلام?foo=1,2',
    ],
  ]) {
    const f = await s.define(type);
    assert.equal(f.id, plugin + '/' + type);
    assert(!f.builtIn);
    assert(f.operators.includes(method), type);
    const before = await s.get(id, f);
    assert.equal(before.value, null);
    const after = await s.put(id, f, before, value);
    assert.notEqual(after.version, before.version);
    assert.deepEqual(after.value, value);
    assert.equal(after.missing, false);
    assert.deepEqual(await s.get(id, f), after);
    assert.equal(
      s.db.docProperties.get(id)['custom:' + f.id],
      JSON.stringify(value)
    );
    assert.deepEqual(
      await s.preview(list, rule(f, method, operand)),
      [id],
      type
    );
    assert.deepEqual(await s.preview(list, rule(f, 'is-not-empty')), [id]);
    const empty = await s.preview(list, rule(f, 'is-empty'));
    assert(empty.includes(unassigned) && !empty.includes(id));
    assert.deepEqual(await s.put(id, f, after, value), after);
    assert.equal((await s.put(id, f, after, null)).value, null);
    assert.deepEqual(await s.preview(list, rule(f, method, operand)), []);
  }
});

test('choice renames keep saved filters, native references, field IDs and user labels', async t => {
  const s = await setup(t, { capabilities: ['notes.read', 'workspace.write'] });
  const id = await s.create(),
    field = await s.define('select'),
    list = await s.collection();
  const prior = await s.put(id, field, await s.get(id, field), {
    optionId: 'b',
  });
  const saved = await s.save(list, rule(field, 'is', 'b'));
  const patch = { name: 'Priority', options: [{ id: 'b', name: 'مهم' }] };
  const renamed = await s.rename(field, patch);
  assert.equal(renamed.id, field.id);
  assert.notEqual(renamed.version, field.version);
  assert.deepEqual(renamed.options, [choices[0], patch.options[0]]);
  assert.deepEqual(await s.define('select'), renamed);
  assert.deepEqual(await s.rename(renamed, patch), renamed);
  assert.deepEqual(await s.rules(list), saved);
  assert.deepEqual(await s.preview(list, ...saved.filters), [id]);
  await assert.rejects(s.rename(field, patch), stale);
  await assert.rejects(s.get(id, field), stale);
  await assert.rejects(s.put(id, renamed, prior, null), stale);
  assert.deepEqual((await s.get(id, renamed)).value, { optionId: 'b' });
  await assert.rejects(
    s.rename(renamed, { options: [{ id: 'c', name: 'X' }] }),
    invalid
  );
  await assert.rejects(s.define('select', { options: choices.toReversed() }), {
    code: 'conflict',
  });
  await assert.rejects(s.define('duration', { key: 'select' }), {
    code: 'conflict',
  });
});

test('strict types, stable keys, valid dates and safe links are enforced before a change', async t => {
  const s = await setup(t);
  const id = await s.create();
  for (const patch of [
    { key: 'x/y' },
    { name: ' ' },
    { name: 'bad\u202e' },
    { options: undefined },
    { options: [] },
    { options: [choices[0], choices[0]] },
    { options: [{ id: 'a,b', name: 'N' }] },
    {
      options: choices.concat(
        Array.from({ length: 63 }, (_, i) => ({ id: String(i), name: 'X' }))
      ),
    },
  ])
    await assert.rejects(s.define('select', patch), invalid);
  await assert.rejects(s.define('duration', { options: choices }), invalid);
  for (const [type, inputs] of Object.entries({
    select: [
      { optionId: 'z' },
      { optionIds: ['a'] },
      'a',
      { optionId: 'b', other: 'a' },
    ],
    multiSelect: [
      { optionIds: ['a', 'a'] },
      { optionIds: [] },
      { optionIds: ['b', 'z'] },
    ],
    dateRange: [
      { start: '2023-02-29', end: '2024-01-01' },
      { start: '2023-03-01', end: '2023-01-01' },
    ],
    duration: [
      { milliseconds: -1 },
      { milliseconds: 0.1 },
      { milliseconds: 2 ** 53 },
      { milliseconds: '1' },
    ],
    url: [
      'javascript:run()',
      'file:///tmp',
      'https://u:p@host/',
      'https://a.t/ b',
      'bad',
      'https://a.test/\u202e',
    ].map(url => ({ url })),
  })) {
    const field = await s.define(type),
      initial = await s.get(id, field);
    for (const input of inputs)
      await assert.rejects(s.put(id, field, initial, input), invalid);
    assert.deepEqual(await s.get(id, field), initial);
  }
  const field = await s.define('multiSelect');
  const saved = await s.put(id, field, await s.get(id, field), {
    optionIds: ['b', 'a'],
  });
  assert.deepEqual(saved.value, { optionIds: ['a', 'b'] });
});

test('separate option edits survive concurrent native sync and repeat definitions', async t => {
  const a = await setup(t);
  const f = await a.define('select');
  const b = await setup(t, { from: a });
  await b.layout();
  sync(a, b);
  const second = await b.field(f.id);
  await a.rename(f, { options: [{ id: 'a', name: 'Alpha' }] });
  await b.rename(second, { options: [{ id: 'b', name: 'Beta' }] });
  sync(a, b);
  for (const s of [a, b])
    assert.deepEqual(
      (await s.define('select')).options.map(c => c.name),
      ['Alpha', 'Beta']
    );
});

test('native same-value replacements invalidate the cell, unrelated changes leave it usable', async t => {
  const s = await setup(t);
  const a = await s.create(),
    b = await s.create(),
    field = await s.define('duration'),
    other = await s.define('url');
  const before = await s.get(a, field);
  const value = { milliseconds: 90 };
  await assert.rejects(s.put(b, field, before, value), stale);
  await assert.rejects(s.put(a, other, before, null), stale);
  await s.put(a, other, await s.get(a, other), {
    url: 'https://example.test/',
  });
  const first = await s.put(a, field, before, value);
  s.db.docProperties.create({
    id: a,
    ['custom:' + field.id]: JSON.stringify(value),
  });
  await assert.rejects(s.put(a, field, first, null), stale);
  const second = await s.get(a, field);
  assert.notEqual(first.version, second.version);
  assert.deepEqual(second.value, value);
  await assert.rejects(s.get(a, { ...field, type: 'url' }), stale);
  s.db.docProperties.create({ id: a, ['custom:' + field.id]: 'unreadable' });
  await assert.rejects(s.get(a, field), { code: 'conflict' });
  await assert.rejects(s.put(a, field, second, null), { code: 'conflict' });
});

test('legacy metadata cannot bypass typed writes or expose unverified people', async t => {
  const s = await setup(t, { cloud: true });
  const id = await s.create(),
    field = await s.define('person');
  await s.put(id, field, await s.get(id, field), { personId: 'ali' });
  const [meta] = s.ctx.docs.meta(s.ws, [id]);
  assert(!Object.hasOwn(meta.properties, field.id));
  await assert.rejects(
    s.ctx.docs.updateMeta(s.ws, id, { properties: { [field.id]: 'ali' } })
  );
  assert.deepEqual((await s.get(id, field)).value, { personId: 'ali' });
});

test('unknown, disabled and removed members never appear in values or saved rules', async t => {
  const s = await setup(t, { cloud: true });
  const id = await s.create(),
    field = await s.define('person'),
    list = await s.collection();
  const match = rule(field, 'include', 'ali');
  const initial = await s.get(id, field);
  await assert.rejects(s.put(id, field, initial, { personId: 'bob' }), {
    code: 'not_found',
  });
  await assert.rejects(s.preview(list, rule(field, 'include', 'bob')), denied);
  await s.put(id, field, initial, { personId: 'ali' });
  await s.save(list, match);
  s.server.people = (_, audience) => ({
    ...audience,
    members: [],
    hasMore: false,
  });
  const hidden = await s.get(id, field);
  assert.equal(hidden.missing, true);
  assert.equal(hidden.value, null);
  await assert.rejects(s.rules(list), denied);
  await assert.rejects(s.preview(list, match), denied);
  const cleared = await s.put(id, field, hidden, null);
  assert(!cleared.missing && cleared.value === null);
});

test('member reads and typed filters require current rights and an online workspace', async t => {
  for (const [cloud, capabilities, code] of [
    [false, undefined, 'unavailable'],
    [true, ['notes.read', 'workspace.write'], 'missing_capability'],
    [true, undefined, 'permission_denied'],
  ]) {
    const s = await setup(t, { cloud, capabilities });
    const id = await s.create(),
      field = await s.define('person'),
      list = await s.collection();
    s.server.access.permissions.Workspace_Users_Read = false;
    await assert.rejects(s.get(id, field), { code });
    await assert.rejects(s.preview(list, rule(field, 'include', 'ali')), {
      code,
    });
    await assert.rejects(s.save(list, rule(field, 'is-empty')), { code });
  }
});

test('roles separate reading, editing values and managing fields, with fresh checks on both targets', async t => {
  const s = await setup(t, { cloud: true });
  const id = await s.create(),
    field = await s.define('duration');
  s.server.access.role = 'Collaborator';
  s.server.access.permissions.Workspace_Properties_Update = false;
  await assert.rejects(s.rename(field, { name: 'changed' }), denied);
  await assert.rejects(s.define('url'), denied);
  const before = await s.get(id, field);
  const saved = await s.put(id, field, before, { milliseconds: 600 });
  for (const refused of [id, s.ws.id]) {
    s.host.binding.permission = async (_, action, key, mode) => {
      assert.equal(action, 'Doc_Update');
      assert.equal(mode, 'fresh');
      return key !== refused;
    };
    await assert.rejects(s.put(id, field, saved, null), denied);
    assert.deepEqual(await s.get(id, field), saved);
  }
  s.host.binding.permission = async () => undefined;
  await assert.rejects(s.put(id, field, saved, null), { code: 'offline' });
  s.server.catalog = (_, audience) => ({
    ...audience,
    ids: [],
    hasMore: false,
  });
  await assert.rejects(s.get(id, field), denied);
  await assert.rejects(s.put(id, field, saved, null), denied);
});

test('saved conditions are rechecked when a member or the viewer loses access', async t => {
  const s = await setup(t, { cloud: true });
  const f = await s.define('person'),
    list = await s.collection();
  const match = rule(f, 'include', 'ali');
  const saved = await s.save(list, match);
  for (const name of [
    'workspace.members.changed',
    'workspace.access.changed',
  ]) {
    const trigger = () => {
      s.topic(name).next({
        changed: true,
        reason: name.includes('members') ? 'updated' : 'revoked',
      });
    };
    s.server.before = name => {
      if (name === 'workspace.people.get') trigger();
    };
    // Both notices invalidate the snapshot. A fresh request resolves actual rights.
    const expected = stale;
    await assert.rejects(s.rules(list), expected);
    await assert.rejects(s.preview(list, match), expected);
    await assert.rejects(
      s.ctx.collections.updateRules(s.ws, saved, []),
      expected
    );
    for (const key of ['workspace.members.changed', 'workspace.access.changed'])
      assert.equal(s.topic(key).observers.length, 0);
  }
  s.server.before = undefined;
  assert.deepEqual(await s.rules(list), saved);
});

test('membership lost during typed write prevents a change, and lost during read withholds the value', async t => {
  const s = await setup(t, { cloud: true });
  const id = await s.create(),
    field = await s.define('person'),
    initial = await s.get(id, field);
  const lose = name => {
    if (name === 'workspace.people.get')
      s.topic('workspace.members.changed').next({
        changed: true,
        reason: 'updated',
      });
  };
  s.server.before = lose;
  await assert.rejects(s.put(id, field, initial, { personId: 'ali' }), stale);
  s.server.before = undefined;
  assert.deepEqual(await s.get(id, field), initial);
  await s.put(id, field, initial, { personId: 'ali' });
  s.server.before = lose;
  await assert.rejects(s.get(id, field), stale);
  s.server.before = undefined;
  const controller = new AbortController();
  s.server.before = name => {
    if (name === 'workspace.people.get') controller.abort();
  };
  await assert.rejects(s.get(id, field, { signal: controller.signal }), {
    name: 'AbortError',
  });
  s.server.before = name => {
    if (name === 'workspace.people.get')
      s.host.grants.set(s.host.entries.get(plugin), ['members.read'], false);
  };
  await assert.rejects(s.get(id, field), denied);
  assert.equal(s.topic('workspace.members.changed').observers.length, 0);
});

test('account changes, even a return to the same account, invalidate expected values', async t => {
  const s = await setup(t, { cloud: true });
  const id = await s.create(),
    field = await s.define('duration'),
    initial = await s.get(id, field);
  s.server.account$.next({ id: 'bob' });
  s.server.account$.next({ id: 'alice' });
  await assert.rejects(s.put(id, field, initial, { milliseconds: 1 }), stale);
  assert.equal((await s.get(id, field)).value, null);
});
