import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createHost, fixture, id, memory } from './host-fixture.mjs';
import { loadModule, Y } from './load-module.mjs';

const { accountStorage } = await loadModule('../src/startup.ts', {
  localStorage: memory(),
});
const { stableText } = await loadModule('../src/json.ts');

const workspaceOf = (rootYDoc, changes = {}) => ({
  id: 'notes',
  flavour: 'local',
  rootYDoc,
  docCollection: {
    docs: new Map(),
    slots: { docListUpdated: { subscribe: () => ({ unsubscribe() {} }) } },
  },
  ...changes,
});

const schema = {
  type: 'object',
  properties: {
    color: { type: 'string', default: 'red' },
    size: { type: 'integer', default: 12, minimum: 1, maximum: 99 },
    name: { type: 'string' },
  },
};

/** One member's app with the plugin on. */
async function open({
  doc = new Y.Doc(),
  storage = accountStorage(),
  manifest = {},
  plugin = {},
  userData,
  workspace = {},
  settings = schema,
} = {}) {
  const host = createHost({ storage });
  host.binding.userData = userData;
  const source = fixture(
    id,
    {
      capabilities: ['storage', 'workspace.write'],
      contributes: { settings: { $ref: './settings.json' } },
      ...manifest,
    },
    { activate: ctx => ctx, ...plugin }
  );
  source.schema = structuredClone(settings);
  await host.load([source]);
  await host.start();
  const ctx = await host.activate(id);
  host.binding.set(workspaceOf(doc, workspace));
  return { host, ctx, doc, storage };
}

const exchange = (a, b) => {
  const [one, two] = [Y.encodeStateAsUpdate(a), Y.encodeStateAsUpdate(b)];
  Y.applyUpdate(a, two);
  Y.applyUpdate(b, one);
};

const reversed = value =>
  Array.isArray(value)
    ? value.map(reversed)
    : value && typeof value === 'object'
      ? Object.fromEntries(
          Object.entries(value)
            .reverse()
            .map(([key, item]) => [key, reversed(item)])
        )
      : value;

/**
 * What a device gets from the sync server. It merges with y-octo, which writes
 * the keys of objects back in any order.
 */
function fromServer(...docs) {
  const merged = new Y.Doc();
  docs.forEach(doc => Y.applyUpdate(merged, Y.encodeStateAsUpdate(doc)));
  for (const structs of merged.store.clients.values()) {
    for (const { content } of structs) {
      if (content instanceof Y.ContentAny) {
        content.arr = content.arr.map(reversed);
      }
    }
  }
  const doc = new Y.Doc();
  Y.applyUpdate(doc, Y.encodeStateAsUpdate(merged));
  return doc;
}

const keys = Array.from({ length: 50 }, (_, index) => `key-${index}`);

test('50 changes in one transaction are one event and one update at the peer', async () => {
  const { ctx, doc } = await open();
  const { workspace } = ctx.storage;
  const updates = [];
  const events = [];
  doc.on('update', update => updates.push(update));
  workspace.onDidChange((...event) => events.push(event));
  workspace.set('old', 1);
  assert.equal(updates.length, 1);
  workspace.transact(() => {
    keys.forEach((key, index) => workspace.set(key, index));
    workspace.delete('old');
    // Reads see what was just written.
    assert.equal(workspace.get('key-49'), 49);
    assert.equal(Object.keys(workspace.entries()).length, 50);
  });
  assert.equal(updates.length, 2);
  assert.deepEqual(events, [
    [['old'], { local: true }],
    [[...keys, 'old'], { local: true }],
  ]);
  const peer = await open();
  const seen = [];
  peer.ctx.storage.workspace.onDidChange((...event) => seen.push(event));
  Y.applyUpdate(peer.doc, updates[0]);
  Y.applyUpdate(peer.doc, updates[1]);
  assert.deepEqual(seen.at(-1), [[...keys, 'old'], { local: false }]);
  assert.equal(seen.length, 2);
  workspace.clear();
  assert.deepEqual(workspace.entries(), {});
  assert.equal(updates.length, 3);
  assert.equal(events.length, 3);
});

for (const kind of ['workspace', 'device'])
  test(`a failed, nested or asynchronous ${kind} transaction changes nothing`, async () => {
    const { ctx } = await open();
    const storage = ctx.storage[kind];
    storage.set('a', 1);
    const events = [];
    storage.onDidChange(changed => events.push(changed));
    assert.throws(
      () =>
        storage.transact(() => {
          storage.set('a', 2);
          storage.set('b', 2);
          throw new Error('Stop');
        }),
      /Stop/
    );
    assert.throws(
      () =>
        storage.transact(async () => {
          storage.set('a', 3);
        }),
      { code: 'invalid' }
    );
    assert.throws(() => storage.transact(() => storage.transact(() => {})), {
      code: 'invalid',
    });
    assert.deepEqual(storage.entries(), { a: 1 });
    assert.deepEqual(events, []);
    storage.transact(() => storage.set('b', 1));
    assert.deepEqual(events, [['b']]);
  });

test('device storage saves a transaction once and keeps what else was saved meanwhile', async () => {
  let writes = 0;
  const storage = memory();
  const { setItem } = storage;
  storage.setItem = (key, value) => {
    writes += key.endsWith(':device') ? 1 : 0;
    setItem(key, value);
  };
  const { ctx } = await open({ storage });
  const { device } = ctx.storage;
  const events = [];
  device.onDidChange((...event) => events.push(event));
  writes = 0;
  device.transact(() => keys.forEach(key => device.set(key, 1)));
  assert.equal(writes, 1);
  assert.deepEqual(events, [[keys, { local: true }]]);
  device.transact(() => {
    device.set('last', 1);
    ctx.settings.set('color', 'blue');
  });
  assert.equal(ctx.settings.get('color'), 'blue');
  assert.equal(device.get('last'), 1);
  device.clear();
  assert.deepEqual(device.entries(), {});
  assert.equal(ctx.settings.get('color'), 'blue');
});

test('canWrite follows the rights of the member', async () => {
  const { host, ctx } = await open();
  const { workspace, device } = ctx.storage;
  assert.equal(workspace.canWrite, true);
  assert.equal(device.canWrite, true);
  host.binding.canWriteWorkspace = false;
  assert.equal(workspace.canWrite, false);
  assert.equal(device.canWrite, true);
  assert.throws(() => workspace.transact(() => {}), { code: 'read_only' });
  assert.throws(() => workspace.clear(), { code: 'read_only' });
  host.binding.set();
  assert.equal(workspace.canWrite, false);
});

test('two members who change different settings while apart both keep their change', async () => {
  const a = await open();
  const b = await open();
  a.ctx.settings.set('name', 'Notes', 'workspace');
  exchange(a.doc, b.doc);
  const seen = [];
  b.ctx.settings.onDidChange('color', v => seen.push(v), 'workspace');
  b.ctx.settings.onDidChange('size', v => seen.push(v), 'workspace');
  a.ctx.settings.set('color', 'blue', 'workspace');
  // As the form does, which saves all of them.
  b.host.save(id, { ...b.host.settings(id, true), size: 20 }, true);
  exchange(a.doc, b.doc);
  for (const { ctx, host } of [a, b]) {
    assert.deepEqual(host.settings(id, true), {
      color: 'blue',
      size: 20,
      name: 'Notes',
    });
    assert.equal(ctx.settings.get('size', 'workspace'), 20);
  }
  assert.deepEqual(seen, [20, 'blue']);
});

const nested = {
  type: 'object',
  properties: {
    ...schema.properties,
    font: {
      type: 'object',
      default: { family: 'sans', style: { weight: 400, italic: false } },
    },
  },
};

test('changes made at the same time survive the merge on the server', async () => {
  const a = await open({ settings: nested });
  const b = await open({ settings: nested });
  a.ctx.settings.set('name', 'Notes', 'workspace');
  exchange(a.doc, b.doc);
  a.ctx.settings.set('color', 'blue', 'workspace');
  b.ctx.settings.set('size', 20, 'workspace');
  const doc = fromServer(a.doc, b.doc);
  const c = await open({ doc, settings: nested });
  const expected = nested.properties.font.default;
  assert.deepEqual(c.host.settings(id, true), {
    color: 'blue',
    size: 20,
    name: 'Notes',
    font: expected,
  });
  // The next change there takes nothing away from the others.
  const seen = [];
  c.ctx.settings.onDidChange('font', v => seen.push(v), 'workspace');
  c.ctx.settings.set('name', 'Mine', 'workspace');
  for (const member of [a, b]) {
    exchange(c.doc, member.doc);
  }
  for (const { host } of [a, b, c]) {
    assert.deepEqual(host.settings(id, true), {
      color: 'blue',
      size: 20,
      name: 'Mine',
      font: expected,
    });
  }
  // Nor is an equal object with other keys first a change.
  c.ctx.settings.set('font', reversed(expected), 'workspace');
  assert.deepEqual(seen, []);
});

for (const winner of ['older', 'newer'])
  test(`members with two versions of a plugin both keep their change (${winner} object wins)`, async () => {
    const member = async (version, clientID, migrateSettings) => {
      const doc = new Y.Doc();
      doc.clientID = clientID;
      return open({ doc, manifest: { version }, plugin: { migrateSettings } });
    };
    const old = await member('1.0.0', winner === 'older' ? 9 : 1, v => v);
    const current = await member('2.0.0', 5, v => v);
    old.ctx.settings.set('name', 'Notes', 'workspace');
    exchange(old.doc, current.doc);
    old.ctx.settings.set('color', 'blue', 'workspace');
    current.ctx.settings.set('size', 20, 'workspace');
    exchange(old.doc, current.doc);
    const map = current.doc.getMap('plugin-settings');
    assert.equal(
      map.get(`${id}@version`),
      winner === 'older' ? '1.0.0' : '2.0.0'
    );
    const expected = { color: 'blue', size: 20, name: 'Notes' };
    for (const { host } of [old, current]) {
      assert.deepEqual(host.settings(id, true), expected);
    }
    // Removed settings too, and the next change keeps all of it.
    const { name: _, ...rest } = expected;
    old.host.save(id, rest, true);
    current.ctx.settings.set('size', 30, 'workspace');
    exchange(old.doc, current.doc);
    current.ctx.settings.set('color', 'green', 'workspace');
    exchange(old.doc, current.doc);
    for (const { host } of [old, current]) {
      assert.deepEqual(host.settings(id, true), { color: 'green', size: 30 });
    }
    const copies = () =>
      [...map.keys()].filter(key => key.includes('@values:')).sort();
    // The older version removed the name, and a member who has not seen that yet
    // can still win.
    assert.deepEqual(copies(), [`${id}@values:1.0.0`, `${id}@values:2.0.0`]);
    current.ctx.settings.set('name', 'New', 'workspace');
    assert.deepEqual(copies(), [`${id}@values:2.0.0`]);
  });

for (const winner of ['older', 'newer'])
  test(`a conversion gets complete settings for a change made meanwhile (${winner} object wins)`, async () => {
    const properties = names =>
      Object.fromEntries(names.map(name => [name, { type: 'string' }]));
    const first = {
      type: 'object',
      properties: properties(['family', 'weight', 'colour', 'mode']),
    };
    const second = {
      type: 'object',
      properties: properties(['font', 'color', 'mode']),
    };
    const migrateSettings = ({ family, weight, colour, mode }) => {
      // Throws if a setting is missing.
      const font = `${family.toLowerCase()} ${weight.toLowerCase()}`;
      return { font, color: colour, mode };
    };
    const doc = clientID => Object.assign(new Y.Doc(), { clientID });
    const old = await open({
      doc: doc(winner === 'older' ? 9 : 1),
      manifest: { version: '1.0.0' },
      settings: first,
    });
    const current = await open({
      doc: doc(5),
      manifest: { version: '2.0.0' },
      settings: second,
      plugin: { migrateSettings },
    });
    const shared = { family: 'Sans', weight: 'Bold', colour: 'red', mode: 'a' };
    old.host.save(id, shared, true);
    exchange(old.doc, current.doc);
    const converted = { font: 'sans bold', color: 'red', mode: 'a' };
    assert.deepEqual(current.host.settings(id, true), converted);
    current.host.save(id, { ...converted, mode: 'b' }, true);
    old.ctx.settings.set('colour', 'blue', 'workspace');
    exchange(old.doc, current.doc);
    assert.deepEqual(current.host.settings(id, true), {
      font: 'sans bold',
      color: 'blue',
      mode: 'b',
    });
    assert.deepEqual(current.host.entries.get(id).problems.records, []);
  });

const texts = (...names) => ({
  type: 'object',
  properties: Object.fromEntries(
    names.map(name => [name, { type: ['string', 'number', 'boolean'] }])
  ),
});
/** A member whose changes win or lose against those of others by `client`. */
const memberOf = (client, version, settings, migrateSettings) =>
  open({
    doc: Object.assign(new Y.Doc(), { clientID: client }),
    manifest: { version },
    settings,
    plugin: { migrateSettings },
  });
const change = ({ ctx }, name, value) =>
  ctx.settings.set(name, value, 'workspace');
const sync = (...members) => {
  for (let round = 0; round < 2; round++) {
    for (const { doc } of members.slice(1)) {
      exchange(members[0].doc, doc);
    }
  }
};
const settingsOf = ({ host }) => host.settings(id, true);
const noProblems = (...members) => {
  for (const { host } of members) {
    assert.deepEqual(host.entries.get(id).problems.records, []);
  }
};

for (const client of [1, 9])
  test(`members with two versions who take turns convert a value once (client ${client})`, async () => {
    const names = texts('size', 'k', 'm');
    const convert = ({ size, ...rest }) => ({ ...rest, size: size * 1000 });
    const old = await memberOf(client, '1.0.0', names);
    const current = await memberOf(5, '2.0.0', names, convert);
    change(old, 'size', 3);
    sync(old, current);
    for (let turn = 1; turn <= 3; turn++) {
      change(current, 'm', turn);
      sync(old, current);
      // The older version keeps what it can understand.
      assert.deepEqual(
        settingsOf(old),
        turn === 1 ? { size: 3, m: 1 } : { size: 3, m: turn, k: turn - 1 }
      );
      change(old, 'k', turn);
      sync(old, current);
      assert.equal(settingsOf(current).size, 3000);
      assert.equal(settingsOf(current).k, turn);
    }
    // Both can still change it.
    change(old, 'size', 4);
    sync(old, current);
    assert.equal(settingsOf(current).size, 4000);
    change(current, 'size', 5000);
    sync(old, current);
    change(old, 'k', 'last');
    sync(old, current);
    assert.deepEqual(settingsOf(current), { size: 5000, m: 3, k: 'last' });
    noProblems(old, current);
  });

test('versions that take turns with renamed and combined settings follow the last change', async () => {
  const convert = ({ family, weight, colour, ...rest }) => ({
    ...rest,
    // Throws if one is missing.
    font: `${family.toLowerCase()} ${weight.toLowerCase()}`,
    color: colour,
  });
  const old = await memberOf(
    1,
    '1.0.0',
    texts('family', 'weight', 'colour', 'mode')
  );
  const current = await memberOf(
    5,
    '2.0.0',
    texts('font', 'color', 'mode'),
    convert
  );
  const first = { family: 'Sans', weight: 'Bold', colour: 'red', mode: 'a' };
  old.host.save(id, first, true);
  sync(old, current);
  change(current, 'color', 'green');
  sync(old, current);
  change(old, 'weight', 'Light');
  sync(old, current);
  const expected = { font: 'sans light', color: 'green', mode: 'a' };
  assert.deepEqual(settingsOf(current), expected);
  change(old, 'colour', 'blue');
  sync(old, current);
  assert.deepEqual(settingsOf(current), { ...expected, color: 'blue' });
  // Saving again does not bring back what the older version replaced.
  change(current, 'mode', 'b');
  sync(old, current);
  assert.deepEqual(settingsOf(current), {
    ...expected,
    color: 'blue',
    mode: 'b',
  });
  const { colour: _, ...rest } = settingsOf(old);
  old.host.save(id, rest, true);
  sync(old, current);
  assert.deepEqual(settingsOf(current), { font: 'sans light', mode: 'b' });
  noProblems(old, current);
});

for (const client of [2, 9])
  for (const migrateSettings of [undefined, v => v])
    test(`a change that a newer version has seen survives a third member (client ${client}, ${migrateSettings ? 'with' : 'without'} migrateSettings)`, async () => {
      const names = texts('a', 'b', 'c');
      const a = await memberOf(3, '1.0.0', names);
      const b = await memberOf(5, '2.0.0', names, migrateSettings);
      const c = await memberOf(client, '2.0.0', names, migrateSettings);
      change(a, 'a', 'old');
      sync(a, b, c);
      change(b, 'b', 'first');
      sync(a, b, c);
      change(c, 'c', 'offline');
      change(a, 'a', 'new');
      sync(a, b);
      change(b, 'b', 'x');
      sync(a, b);
      sync(b, c, a);
      const expected = { a: 'new', b: 'x', c: 'offline' };
      for (const member of [a, b, c]) {
        assert.deepEqual(settingsOf(member), expected);
      }
      change(c, 'c', 'later');
      sync(a, b, c);
      for (const member of [a, b, c]) {
        assert.deepEqual(settingsOf(member), { ...expected, c: 'later' });
      }
    });

for (const [title, name, convert, from, to, expected] of [
  ['off', 'hide', ({ hide }) => ({ show: !hide }), true, false, { show: true }],
  ['on', 'hide', ({ hide }) => ({ show: !hide }), false, true, { show: false }],
  [
    'to the fallback',
    'seconds',
    ({ seconds }) => ({ ms: (seconds ?? 5) * 1000 }),
    7,
    5,
    { ms: 5000 },
  ],
  [
    'to one of several with the same result',
    'theme',
    ({ theme }) => ({ mode: { dark: 'night' }[theme] ?? 'day' }),
    'dark',
    'light',
    { mode: 'day' },
  ],
])
  for (const client of [1, 9])
    test(`a renamed setting that an older version turns ${title} while apart is kept (client ${client})`, async () => {
      const old = await memberOf(client, '1.0.0', texts(name, 'm'));
      const current = await memberOf(
        5,
        '2.0.0',
        texts(...Object.keys(expected), 'm'),
        ({ [name]: value, ...rest }) => ({
          ...rest,
          ...convert({ [name]: value }),
        })
      );
      change(old, name, from);
      sync(old, current);
      change(old, name, to);
      change(current, 'm', 'x');
      sync(old, current);
      assert.deepEqual(settingsOf(current), { ...expected, m: 'x' });
      assert.deepEqual(settingsOf(old), { [name]: to, m: 'x' });
      noProblems(old, current);
    });

test('three versions of a plugin each keep their changes', async () => {
  const names = texts('size', 'a', 'b', 'c');
  const from = (values, version) => ({
    ...values,
    size: values.size * (version === '1.0.0' ? 1000 : 10),
  });
  const first = await memberOf(3, '1.0.0', names);
  const third = await memberOf(5, '3.0.0', names, from);
  const second = await memberOf(9, '2.0.0', names, values => ({
    ...values,
    size: values.size * 100,
  }));
  const all = [first, second, third];
  change(first, 'size', 1);
  sync(...all);
  change(third, 'c', 1);
  sync(...all);
  assert.deepEqual(all.map(settingsOf), [
    { size: 1, c: 1 },
    { size: 100, c: 1 },
    { size: 1000, c: 1 },
  ]);
  change(first, 'a', 1);
  change(second, 'size', 200);
  sync(...all);
  assert.deepEqual(settingsOf(third), { size: 2000, a: 1, c: 1 });
  change(third, 'c', 2);
  change(second, 'b', 1);
  sync(...all);
  change(first, 'a', 2);
  sync(...all);
  const others = { a: 2, b: 1, c: 2 };
  assert.deepEqual(settingsOf(third), { size: 2000, ...others });
  assert.deepEqual(settingsOf(second), { size: 200, ...others });
  noProblems(...all);
});

for (const object of ['as text', 'missing'])
  for (const migrateSettings of [undefined, v => v])
    test(`an older version can change settings of an earlier build (object ${object}, ${migrateSettings ? 'with' : 'without'} migrateSettings)`, async () => {
      const names = texts('a', 'b', 'c');
      const old = await memberOf(3, '1.0.0', names);
      const current = await memberOf(5, '2.0.0', names, migrateSettings);
      const map = old.doc.getMap('plugin-settings');
      // Such a build kept the object as text, and changes without a number.
      map.set(id, { a: 1, b: 1 });
      map.set(`${id}@version`, '2.0.0');
      if (object === 'as text') {
        map.set(`${id}@object`, stableText({ a: 1, b: 1 }));
        map.set(`${id}@set:a`, { version: '1.0.0', value: 1 });
        map.set(`${id}@values:1.0.0`, { a: 1 });
        // Made while apart, so the object does not have it.
        map.set(`${id}@set:c`, { version: '2.0.0', value: 1 });
        map.set(`${id}@values:2.0.0`, { c: 1 });
      } else {
        // The object of an app that does not know of the changes counts.
        map.set(`${id}@set:a`, { version: '2.0.0', value: 'outdated' });
      }
      const others = object === 'as text' ? { c: 1 } : {};
      sync(old, current);
      for (const member of [old, current]) {
        assert.deepEqual(settingsOf(member), { a: 1, b: 1, ...others });
      }
      change(old, 'a', 2);
      change(old, 'b', 7);
      sync(old, current);
      for (const member of [old, current]) {
        assert.deepEqual(settingsOf(member), { a: 2, b: 7, ...others });
      }
      change(current, 'c', 3);
      change(old, 'a', 4);
      sync(old, current);
      for (const member of [old, current]) {
        assert.deepEqual(settingsOf(member), { a: 4, b: 7, c: 3 });
      }
      noProblems(old, current);
    });

test('an older version can change a setting again after an app without versions saved', async () => {
  const names = texts('a', 'k');
  const old = await memberOf(3, '1.0.0', names);
  const current = await memberOf(5, '2.0.0', names);
  // Both are the first change that the member knows of.
  change(current, 'k', 1);
  change(old, 'a', 1);
  sync(old, current);
  change(current, 'k', 2);
  const map = current.doc.getMap('plugin-settings');
  map.set(id, { ...map.get(id), k: 3 });
  sync(old, current);
  assert.deepEqual(settingsOf(current), { a: 1, k: 3 });
  change(old, 'a', 2);
  sync(old, current);
  assert.deepEqual(settingsOf(current), { a: 2, k: 3 });
});

for (const client of [2, 9])
  for (const again of [false, true])
    test(`a conversion gets complete settings after a member who missed the first ones wins (client ${client}${again ? ', changed again' : ''})`, async () => {
      const older = texts('width', 'height', 'k');
      older.properties.width.default = 10;
      older.properties.height.default = 20;
      const newer = texts('size', 'k', 'm', 'width');
      const convert = ({ width, height, ...rest }) => ({
        ...rest,
        size: `${width}x${height}`,
      });
      const a = await memberOf(3, '1.0.0', older);
      const b = await memberOf(5, '2.0.0', newer, convert);
      const c = await memberOf(client, '2.0.0', newer, convert);
      change(c, 'm', 'away');
      change(a, 'width', 5);
      sync(a, b);
      assert.equal(settingsOf(b).size, '5x20');
      change(b, 'k', 1);
      sync(a, b);
      if (again) {
        // The only change of the older version is replaced by another one.
        change(b, 'width', 'other');
        sync(a, b);
        change(a, 'height', 30);
        sync(a, b);
        change(b, 'k', 2);
        sync(a, b);
      }
      sync(a, b, c);
      for (const member of [b, c]) {
        const { size, k, m } = settingsOf(member);
        assert.match(size, again ? /^(5|other)x30$/ : /^5x20$/);
        assert.deepEqual({ k, m }, { k: again ? 2 : 1, m: 'away' });
      }
      noProblems(a, b, c);
    });

test('each of three versions follows the last change of a renamed setting', async () => {
  let seed = 11;
  const random = limit => {
    seed = (seed * 48271) % 2147483647;
    return seed % limit;
  };
  const units = ['sec', 'ms', 'us'];
  const toMs = ({ sec, ...rest }) => ({ ...rest, ms: sec * 1000 });
  const toUs = ({ ms, ...rest }) => ({ ...rest, us: ms * 1000 });
  for (let run = 0; run < 30; run++) {
    const clients = [3, 5, 7].map(client => client + 10 * random(5));
    const all = [
      await memberOf(clients[0], '1.0.0', texts('sec', 'k')),
      await memberOf(clients[1], '2.0.0', texts('ms', 'k'), toMs),
      await memberOf(clients[2], '3.0.0', texts('us', 'k'), (values, version) =>
        toUs(version === '1.0.0' ? toMs(values) : values)
      ),
    ];
    // What each version shows, in its own unit.
    const expected = [1, 1000, 1000000];
    let k = 0;
    const steps = [
      // First the reported case, then any order.
      [0, 1],
      [1],
      [2],
      [0, 2],
      [2],
      ...Array.from({ length: 12 }, () =>
        random(2) ? [random(3)] : [random(3), 1 + random(3)]
      ),
    ];
    for (const [index, [by, value]] of steps.entries()) {
      if (value === undefined) {
        change(all[by], 'k', ++k);
      } else {
        const own = value * 1000 ** by;
        change(all[by], units[by], own);
        // Setting what is there already changes nothing.
        if (expected[by] !== own) {
          for (let viewer = by; viewer < 3; viewer++) {
            expected[viewer] = value * 1000 ** viewer;
          }
        }
      }
      sync(...all);
      all.forEach((member, viewer) =>
        assert.equal(
          settingsOf(member)[units[viewer]],
          index ? expected[viewer] : 1000 ** viewer,
          `run ${run}, step ${index}, version ${viewer + 1}`
        )
      );
      if (k) {
        all.forEach(member => assert.equal(settingsOf(member).k, k));
      }
    }
    noProblems(...all);
  }
});

for (const client of [2, 9])
  test(`a setting changed twice to values that convert to the same is not lost (client ${client})`, async () => {
    const newer = texts('mode', 'k', 'm');
    const convert = ({ theme, ...rest }) => ({
      ...rest,
      mode: theme === 'dark' ? 'night' : 'day',
    });
    const a = await memberOf(3, '1.0.0', texts('theme', 'k', 'm'));
    const b = await memberOf(5, '2.0.0', newer, convert);
    const c = await memberOf(client, '2.0.0', newer, convert);
    change(a, 'theme', 'dark');
    change(b, 'k', 1);
    sync(a, b, c);
    change(b, 'k', 2);
    sync(a, b, c);
    change(c, 'm', 'away');
    change(a, 'theme', 'light');
    sync(a, b);
    change(b, 'k', 3);
    sync(a, b);
    change(a, 'theme', 'grey');
    sync(a, b, c);
    for (const member of [b, c]) {
      assert.deepEqual(settingsOf(member), { mode: 'day', k: 3, m: 'away' });
    }
    noProblems(a, b, c);
  });

test('members with three versions agree however often some of them meet', async () => {
  let seed = 23;
  const random = limit => {
    seed = (seed * 48271) % 2147483647;
    return seed % limit;
  };
  // Three names for the same setting, and a theme with several dark ones.
  const names = [texts('sec', 'theme'), texts('ms', 'mode'), texts('us', 'm')];
  const second = ({ sec, theme }) => ({
    ms: sec * 1000,
    mode: theme > 1 ? 'dark' : 'light',
  });
  const third = ({ ms, mode }) => ({ us: ms * 1000, m: mode[0] });
  const convert = [
    undefined,
    second,
    (values, version) => third(version === '1.0.0' ? second(values) : values),
  ];
  for (let run = 0; run < 40; run++) {
    const members = [];
    for (let index = 0; index < 6; index++) {
      const version = index % 3;
      members.push(
        await memberOf(
          1 + index + 10 * random(9),
          `${version + 1}.0.0`,
          names[version],
          convert[version]
        )
      );
    }
    members[0].host.save(id, { sec: 1, theme: 0 }, true);
    sync(...members);
    const time = [1, 1000, 1000000];
    let theme = 0;
    for (let round = 1; round <= 6; round++) {
      const writer = random(6);
      const painter = 3 * random(2);
      for (let step = 0; step < 6; step++) {
        if (random(2)) {
          const by = writer % 3;
          const value = (1 + random(3)) * 1000 ** by;
          if (value !== time[by]) {
            change(members[writer], ['sec', 'ms', 'us'][by], value);
            for (let version = by; version < 3; version++) {
              time[version] = value * 1000 ** (version - by);
            }
          }
        }
        if (random(2)) {
          theme = random(4);
          change(members[painter], 'theme', theme);
        }
        sync(members[random(6)], members[random(6)]);
      }
      sync(...members);
      const mode = theme > 1 ? 'dark' : 'light';
      members.forEach((member, index) => {
        const values = settingsOf(member);
        const actual = [
          [values.sec, values.theme],
          [values.ms, values.mode],
          [values.us, values.m],
        ][index % 3];
        assert.deepEqual(
          actual,
          [time[index % 3], [theme, mode, mode[0]][index % 3]],
          `run ${run}, round ${round}, member ${index}`
        );
      });
    }
    noProblems(...members);
  }
});

const splitSize = ({ size, ...rest }) => {
  const [width, height] = size.split('x').map(Number);
  return { ...rest, width, height };
};

for (const client of [2, 5])
  test(`an older version that changes a part of a split setting leaves the others alone (client ${client})`, async () => {
    const old = await memberOf(3, '1.0.0', texts('size', 'k'));
    const names = texts('width', 'height', 'k');
    const current = await memberOf(client, '2.0.0', names, splitSize);
    change(old, 'size', '10x20');
    sync(old, current);
    change(old, 'size', '5x20');
    sync(old, current);
    change(current, 'width', 99);
    sync(old, current);
    change(old, 'size', '5x30');
    sync(old, current);
    assert.deepEqual(settingsOf(current), { width: 99, height: 30 });
    // Also after more changes than are kept, and for good.
    for (let height = 31; height < 60; height++) {
      change(old, 'size', `5x${height}`);
      sync(old, current);
      assert.deepEqual(settingsOf(current), { width: 99, height });
    }
    change(current, 'k', 1);
    sync(old, current);
    assert.deepEqual(settingsOf(current), { width: 99, height: 59, k: 1 });
    change(old, 'size', '6x59');
    sync(old, current);
    assert.deepEqual(settingsOf(current), { width: 6, height: 59, k: 1 });
    noProblems(old, current);
  });

test('a part of a split setting that starts with its default is not set back', async () => {
  const older = texts('k');
  const [text, background] = ['black', 'gray'];
  older.properties.colors = { type: 'object', default: { text, background } };
  const old = await memberOf(3, '1.0.0', older);
  const current = await memberOf(
    2,
    '2.0.0',
    texts('text', 'background', 'k'),
    ({ colors, ...rest }) => ({ ...rest, ...colors })
  );
  change(old, 'colors', { text, background: 'white' });
  sync(old, current);
  change(current, 'background', 'blue');
  sync(old, current);
  change(old, 'colors', { text: 'red', background: 'white' });
  sync(old, current);
  const expected = { text: 'red', background: 'blue' };
  assert.deepEqual(settingsOf(current), expected);
  change(current, 'k', 1);
  sync(old, current);
  assert.deepEqual(settingsOf(current), { ...expected, k: 1 });
  noProblems(old, current);
});

for (const client of [2, 9])
  test(`many changes of a split setting reach a member who missed them (client ${client})`, async () => {
    const names = texts('width', 'height', 'm');
    const a = await memberOf(3, '1.0.0', texts('size', 'm'));
    const b = await memberOf(5, '2.0.0', names, splitSize);
    const c = await memberOf(client, '2.0.0', names, splitSize);
    change(a, 'size', '10x20');
    sync(a, b, c);
    change(c, 'm', 'away');
    change(a, 'size', '5x20');
    for (let height = 21; height < 50; height++) {
      change(a, 'size', `5x${height}`);
    }
    sync(a, b);
    change(b, 'height', 99);
    sync(a, b, c);
    for (const member of [b, c]) {
      assert.deepEqual(settingsOf(member), {
        width: 5,
        height: 99,
        m: 'away',
      });
    }
    noProblems(a, b, c);
  });

for (const client of [2, 9])
  test(`the first settings of an older version reach a member who has its own (client ${client})`, async () => {
    const convert = ({ family, weight, ...rest }) => ({
      ...rest,
      // Throws until both are set.
      font: `${family.toLowerCase()} ${weight.toLowerCase()}`,
    });
    const old = await memberOf(3, '1.0.0', texts('family', 'weight', 'k', 'n'));
    const current = await memberOf(
      client,
      '2.0.0',
      texts('font', 'k', 'm', 'n'),
      convert
    );
    change(current, 'k', 'mine');
    change(current, 'm', 1);
    change(old, 'n', 7);
    change(old, 'family', 'Sans');
    change(old, 'weight', 'Bold');
    sync(old, current);
    const expected = { font: 'sans bold', k: 'mine', m: 1, n: 7 };
    assert.deepEqual(settingsOf(current), expected);
    change(old, 'weight', 'Light');
    sync(old, current);
    expected.font = 'sans light';
    assert.deepEqual(settingsOf(current), expected);
  });

const parts = count =>
  Object.fromEntries(
    Array.from({ length: count }, (_, index) => [`color${index}`, '#000000'])
  );
const splitColors = ({ colors, ...rest }) => ({ ...rest, ...colors });
/** 1.0.0 has one setting for all colors, 2.0.0 one for each. */
const withColors = async (client, count) => {
  const older = texts('k');
  older.properties.colors = { type: 'object' };
  const names = texts(...Object.keys(parts(count)), 'k');
  const old = await memberOf(3, '1.0.0', older);
  const current = await memberOf(client, '2.0.0', names, splitColors);
  let colors = parts(count);
  const paint = more => {
    colors = { ...colors, ...more };
    change(old, 'colors', colors);
  };
  paint({});
  sync(old, current);
  return { old, current, paint };
};

for (const count of [2, 12])
  for (const client of [2, 9])
    test(`a part changed at the same time as others stays after many turns (${count} parts, client ${client})`, async () => {
      const { old, current, paint } = await withColors(client, count);
      for (let turn = 0; turn < 20; turn++) {
        paint({ color0: `#1000${turn}` });
        sync(old, current);
        change(current, 'k', turn);
        sync(old, current);
        const color1 = `#2000${turn}`;
        paint({ color1 });
        sync(old, current);
        assert.equal(settingsOf(current).color1, color1);
        // Both go on without seeing each other.
        change(current, 'color1', '#0000ff');
        for (let index = 0; index < 4; index++) {
          paint({ color0: `#3${turn}${index}` });
        }
        sync(old, current);
        const { color0, color1: actual } = settingsOf(current);
        assert.deepEqual([color0, actual], [`#3${turn}3`, '#0000ff']);
      }
      noProblems(old, current);
    });

for (const client of [2, 9])
  test(`many changes of one part do not take back another one (client ${client})`, async () => {
    const { old, current, paint } = await withColors(client, 12);
    change(current, 'color0', '#0000ff');
    sync(old, current);
    paint({ color0: '#ff0000' });
    for (let index = 0; index < 40; index++) {
      paint({ color1: `#1000${index}` });
      sync(old, current);
      const { color0, color1 } = settingsOf(current);
      assert.deepEqual([color0, color1], ['#ff0000', `#1000${index}`]);
    }
    noProblems(old, current);
  });

const kinds = {
  object: {
    names: () => ({
      ...texts('k', 'm').properties,
      colors: { type: 'object' },
    }),
    set: (member, a, b) => change(member, 'colors', { a, b }),
    convert: splitColors,
  },
  text: {
    names: () => texts('colors', 'k', 'm').properties,
    set: (member, a, b) => change(member, 'colors', `${a}/${b}`),
    convert: ({ colors, ...rest }) => {
      const [a, b] = String(colors).split('/');
      return { ...rest, a, b };
    },
  },
};
// 2.0.0 saves a setting that both have, or one that only it has.
for (const [kind, { names, set, convert }] of Object.entries(kinds))
  for (const version of ['1.0.0', '2.0.0'])
    for (const saved of ['k', 'c'])
      for (const isBack of [false, true])
        test(`an old change from elsewhere takes nothing back (${kind}, ${version}, saves ${saved}, ${isBack ? 'first' : 'new'} value)`, async () => {
          const open = (client, version) =>
            version === '1.0.0'
              ? memberOf(client, version, {
                  type: 'object',
                  properties: names(),
                })
              : memberOf(client, version, texts(...'abckm'), convert);
          for (const length of [1, 60, 500])
            for (const [every, count] of [
              [40, 24],
              [3, 24],
              [1, 24],
              [40, 2],
              [3, 2],
            ])
              for (const client of [2, 9]) {
                const text = value => value.repeat(length);
                const old = await open(3, '1.0.0');
                const current = await open(5, '2.0.0');
                const laptop = await open(client, version);
                set(old, text('o'), text('o'));
                sync(old, current, laptop);
                change(laptop, 'm', 1);
                change(current, 'a', text('b'));
                sync(old, current);
                set(old, text('r'), text('o'));
                sync(old, current);
                const a = text(isBack ? 'o' : 'r');
                if (isBack) {
                  set(old, a, text('o'));
                }
                for (let index = 0; index < 24; index++) {
                  const b = text(String.fromCharCode(65 + (index % count)));
                  set(old, a, b);
                  sync(old, current);
                  if (index % every === 0) {
                    change(current, saved, index);
                    sync(old, current);
                  }
                  // The other member can come back at any time.
                  const last = await open(20, '2.0.0');
                  for (const { doc } of [old, current, laptop]) {
                    Y.applyUpdate(last.doc, Y.encodeStateAsUpdate(doc));
                  }
                  const values = settingsOf(last);
                  const at = `${length} characters, every ${every}, ${count} values, client ${client}, change ${index}`;
                  assert.deepEqual(
                    [values.a, values.b, values.m],
                    [a, b, 1],
                    at
                  );
                }
                sync(old, current, laptop);
                change(current, 'k', 'last');
                assert.equal(settingsOf(current).a, a);
                noProblems(old, current, laptop);
              }
        });

/**
 * Someone with only an unrelated change comes back, and may have the last word
 * on the object. Everyone must still see the same as the members who stayed.
 */
const comesBack = async (laptop, online, open, at) => {
  const last = await open(20);
  for (const { doc } of [...online, laptop]) {
    Y.applyUpdate(last.doc, Y.encodeStateAsUpdate(doc));
  }
  const { m, ...values } = settingsOf(last);
  assert.equal(m, 1, at);
  assert.deepEqual(values, settingsOf(online.at(-1)), at);
};
const split = ({ a, b }) => ({ a, b });

for (const [kind, { names, set, convert }] of Object.entries(kinds))
  for (const version of ['1.0.0', '2.0.0'])
    test(`an old change from elsewhere takes nothing back from ordinary text (${kind}, ${version})`, async () => {
      const older = { type: 'object', properties: names() };
      const open = (client, version = '2.0.0') =>
        version === '1.0.0'
          ? memberOf(client, version, older)
          : memberOf(client, version, texts(...'abckm'), convert);
      const footers = ['Draft', 'Internal use only', 'For the team'];
      for (const length of [1, 20])
        for (const every of [40, 5, 1])
          for (const client of [2, 9]) {
            const old = await open(3, '1.0.0');
            const current = await open(5);
            const laptop = await open(client, version);
            const footer = index => `${footers[index % 3]} `.repeat(length);
            set(old, 'Title', 'None');
            sync(old, current, laptop);
            change(laptop, 'm', 1);
            change(current, 'a', 'Weekly meetings');
            sync(old, current);
            set(old, 'Planning', 'None');
            sync(old, current);
            for (let index = 0; index < 40; index++) {
              set(old, 'Planning', footer(index));
              sync(old, current);
              if (index % every === 0) {
                change(current, 'c', index);
                sync(old, current);
              }
              const at = `${length} times, every ${every}, client ${client}, change ${index}`;
              assert.deepEqual(
                split(settingsOf(current)),
                { a: 'Planning', b: footer(index) },
                at
              );
              if (index % 4 === 3) {
                await comesBack(laptop, [old, current], open, at);
              }
            }
            noProblems(old, current, laptop);
          }
    });

for (const [length, counts] of [
  [1, [12, 20]],
  [60, [5, 12]],
  [500, [12]],
  [3000, [5, 20]],
])
  test(`changes of other settings in between do not bring an old value back (${length} characters)`, async () => {
    const text = value => value.repeat(length);
    for (const count of counts)
      for (const partCount of [2, 12]) {
        const others = Array.from({ length: count }, (_, at) => `k${at}`);
        const names = Object.keys(parts(partCount));
        const older = texts(...others, 'm');
        older.properties.colors = { type: 'object' };
        const open = client =>
          memberOf(
            client,
            '2.0.0',
            texts(...names, ...others, 'm'),
            splitColors
          );
        const old = await memberOf(3, '1.0.0', older);
        const [current, laptop] = [await open(5), await open(9)];
        const colors = Object.fromEntries(names.map(name => [name, text('o')]));
        const paint = (name, value) => {
          colors[name] = text(value);
          change(old, 'colors', { ...colors });
          sync(old, current);
        };
        paint('color0', 'n');
        sync(old, current, laptop);
        change(laptop, 'm', 1);
        for (const name of names.slice(0, -1)) {
          change(current, name, text('b'));
          sync(old, current);
          paint(name, 'r');
        }
        for (let index = 0; index < 30; index++) {
          paint(names.at(-1), String.fromCharCode(65 + index));
          change(current, others[index % count], index);
          sync(old, current);
          const at = `${count} settings, ${partCount} parts, change ${index}`;
          const values = settingsOf(current);
          for (const name of names) {
            assert.equal(values[name], colors[name], at);
          }
          if (index % 4 === 3) {
            await comesBack(laptop, [old, current], open, at);
          }
        }
        noProblems(old, current, laptop);
      }
  });

for (const length of [1, 60, 500])
  test(`a change of a middle version does not come back in the newest one (${length} characters)`, async () => {
    const text = value => value.repeat(length);
    const toColors = ({ theme, ...rest }) => {
      const [a, b] = theme.split('/');
      return { ...rest, colors: { a, b } };
    };
    const open = client =>
      memberOf(client, '3.0.0', texts(...'abkm'), (values, version) =>
        splitColors(version === '1.0.0' ? toColors(values) : values)
      );
    for (const client of [2, 9]) {
      const middle = texts(...'km');
      middle.properties.colors = { type: 'object' };
      const first = await memberOf(3, '1.0.0', texts('theme', 'k', 'm'));
      const second = await memberOf(5, '2.0.0', middle, toColors);
      const [third, laptop] = [await open(7), await open(client)];
      const online = [first, second, third];
      const write = (a, b) => {
        change(first, 'theme', `${text(a)}/${text(b)}`);
        sync(...online);
      };
      write('o', 'o');
      change(third, 'k', 'first');
      sync(...online, laptop);
      change(laptop, 'm', 1);
      write('r', 'o');
      change(second, 'colors', { a: text('x'), b: text('o') });
      sync(...online);
      write('g', 'o');
      change(second, 'colors', { a: text('g'), b: text('y') });
      sync(...online);
      for (let index = 0; index < 40; index++) {
        const b = String.fromCharCode(65 + index);
        write('g', b);
        if (index % 4 === 0) {
          change(third, 'k', index);
          sync(...online);
        }
        const at = `client ${client}, change ${index}`;
        const expected = { a: text('g'), b: text(b) };
        assert.deepEqual(settingsOf(second).colors, expected, at);
        assert.deepEqual(split(settingsOf(third)), expected, at);
        await comesBack(laptop, online, open, at);
      }
      noProblems(...online, laptop);
    }
  });

test('the history of a long text is short, and keeps characters whole', async () => {
  const names = texts('colors', 'k', 'm');
  const old = await memberOf(3, '1.0.0', names);
  const { convert } = kinds.text;
  const open = client => memberOf(client, '2.0.0', texts(...'abkm'), convert);
  const [current, laptop] = [await open(5), await open(9)];
  const long = 'word '.repeat(10_000);
  // Both halves of the last one differ in turn from those before.
  const faces = ['\u{1F600}', '\u{1F601}', '\u{1FA01}', '\u{1FA00}'];
  const value = index => `${long}${faces[index % 4]}`;
  change(old, 'colors', `${value(0)}/${long}`);
  sync(old, current, laptop);
  change(laptop, 'm', 1);
  for (let index = 1; index < 30; index++) {
    change(old, 'colors', `${value(index)}/${long}`);
    change(current, 'k', index);
    sync(old, current);
    assert.equal(settingsOf(current).a, value(index));
    await comesBack(laptop, [old, current], open, `change ${index}`);
  }
  const saved = old.doc.getMap('plugin-settings').get(`${id}@set:colors`);
  assert.ok(saved.was.length > 3);
  assert.ok(JSON.stringify(saved).length < 2.5 * 2 * long.length);
  noProblems(old, current, laptop);
});

test('edits that an earlier build saved with whole values are read', async () => {
  const doc = new Y.Doc();
  const map = doc.getMap('plugin-settings');
  const [first, last] = [
    { a: 'o', b: 'o' },
    { a: 'r', b: 'z' },
  ];
  map.set(id, { colors: first });
  map.set(`${id}@version`, '1.0.0');
  map.set(`${id}@object`, {
    text: stableText({ colors: first }),
    seen: {},
    base: {},
  });
  const by = { version: '1.0.0', by: 3 };
  map.set(`${id}@values:1.0.0`, { colors: last });
  map.set(`${id}@set:a`, {
    version: '2.0.0',
    value: 'b',
    at: 2,
    by: 5,
    was: [],
  });
  map.set(`${id}@set:colors`, {
    ...by,
    value: last,
    at: 5,
    was: [
      { ...by, value: { a: 'r', b: 'o' }, from: { value: first }, at: 3 },
      { ...by, value: { a: 'r', b: 'y' }, at: 4 },
    ],
  });
  const current = await memberOf(9, '2.0.0', texts('a', 'b'), splitColors);
  Y.applyUpdate(current.doc, Y.encodeStateAsUpdate(doc));
  assert.deepEqual(settingsOf(current), last);
  const older = texts();
  older.properties.colors = { type: 'object' };
  const old = await memberOf(4, '1.0.0', older);
  sync(current, old);
  change(old, 'colors', { a: 'r', b: 'x' });
  sync(current, old);
  assert.deepEqual(settingsOf(current), { a: 'r', b: 'x' });
  noProblems(current, old);
});

for (const length of [1, 500])
  test(`two versions keep each part when only some members meet (${length} characters)`, async () => {
    let seed = 7;
    const random = limit => {
      seed = (seed * 48271) % 2147483647;
      return seed % limit;
    };
    const text = value => String(value).repeat(length);
    const older = texts('k');
    older.properties.colors = { type: 'object' };
    for (let run = 0; run < 40; run++) {
      const members = [];
      for (let index = 0; index < 4; index++) {
        const client = 1 + index + 10 * random(9);
        members.push(
          await (index % 2
            ? memberOf(client, '2.0.0', texts('a', 'b', 'k'), splitColors)
            : memberOf(client, '1.0.0', older))
        );
      }
      const [first] = members;
      change(first, 'colors', { a: text(1), b: text(1) });
      sync(...members);
      const [old, current] = [
        { a: 1, b: 1 },
        { a: 1, b: 1 },
      ];
      for (let round = 1; round <= 12; round++) {
        // While apart, each part has one writer.
        const writers = { a: random(4), b: random(4) };
        if (writers.a % 2 === 0 && writers.b % 2 === 0) {
          writers.b = writers.a;
        }
        const counter = random(4);
        for (let step = 0; step < 5; step++) {
          for (const [part, index] of Object.entries(writers)) {
            const value = 1 + random(4);
            const shown = index % 2 ? current : old;
            if (random(2) && value !== shown[part]) {
              current[part] = value;
              if (index % 2) {
                change(members[index], part, text(value));
              } else {
                old[part] = value;
                const colors = { a: text(old.a), b: text(old.b) };
                change(members[index], 'colors', colors);
              }
            }
          }
          if (random(2)) {
            change(members[counter], 'k', 10 * round + step);
          }
          sync(members[random(4)], members[random(4)]);
        }
        sync(...members);
        members.forEach((member, index) => {
          const values = settingsOf(member);
          const { a, b } = index % 2 ? values : values.colors;
          const shown = index % 2 ? current : old;
          const at = `run ${run}, round ${round}, member ${index}`;
          assert.ok(a === text(shown.a) && b === text(shown.b), at);
        });
      }
      noProblems(...members);
    }
  });

test('a newer version that changes the same setting does not hide what an older one changed', async () => {
  // The theme is still there in 2.0.0, which also takes an accent from it.
  const convert = ({ theme, ...rest }) => ({ ...rest, theme, accent: theme });
  const names = texts('theme', 'accent', 'm');
  const a = await memberOf(3, '1.0.0', texts('theme', 'm'));
  const b = await memberOf(5, '2.0.0', names, convert);
  const c = await memberOf(9, '2.0.0', names, convert);
  change(a, 'theme', 'red');
  sync(a, b, c);
  change(b, 'm', 1);
  sync(a, b, c);
  change(c, 'm', 2);
  change(c, 'm', 3);
  change(a, 'theme', 'green');
  sync(a, b);
  change(b, 'theme', 'blue');
  sync(a, b, c);
  for (const member of [b, c]) {
    assert.deepEqual(settingsOf(member), {
      theme: 'blue',
      accent: 'green',
      m: 3,
    });
  }
  noProblems(a, b, c);
});

for (const length of [1, 60])
  test(`the newest of three versions follows the others without saving (${length} characters)`, async () => {
    const text = value => value.repeat(length);
    const older = { type: 'object', properties: kinds.object.names() };
    const renamed = ({ a, b, ...rest }) => ({ ...rest, d: a, e: b });
    const convert = (values, version) =>
      renamed(version === '1.0.0' ? splitColors(values) : values);
    const first = await memberOf(3, '1.0.0', older);
    const second = await memberOf(5, '2.0.0', texts(...'abk'), splitColors);
    const third = await memberOf(7, '3.0.0', texts(...'dek'), convert);
    const members = [first, second, third];
    kinds.object.set(first, text('o'), text('o'));
    sync(...members);
    change(second, 'a', text('b'));
    sync(...members);
    change(third, 'k', 1);
    sync(...members);
    kinds.object.set(first, text('r'), text('o'));
    sync(...members);
    for (let turn = 0; turn < 24; turn++) {
      change(second, 'b', text(String.fromCharCode(65 + turn)));
      sync(...members);
      const b = text(String.fromCharCode(97 + turn));
      kinds.object.set(first, text('r'), b);
      sync(...members);
      const { a, b: actual } = settingsOf(second);
      const { d, e } = settingsOf(third);
      assert.deepEqual([a, actual, d, e], [text('r'), b, text('r'), b]);
    }
    noProblems(...members);
  });

for (const apart of [false, true])
  test(`three versions keep each part of a split setting (${apart ? 'some of them meet' : 'online'})`, async () => {
    let seed = apart ? 31 : 17;
    const random = limit => {
      seed = (seed * 48271) % 2147483647;
      return seed % limit;
    };
    const names = [
      texts('size', 'k'),
      texts('width', 'height', 'k'),
      // The same names as before for one of them, and another one for both.
      texts('width', 'tall', 'k'),
    ];
    const third = ({ height, ...rest }) => ({ ...rest, tall: height * 10 });
    const convert = [
      undefined,
      splitSize,
      (values, version) =>
        third(version === '1.0.0' ? splitSize(values) : values),
    ];
    for (let run = 0; run < 40; run++) {
      const members = [];
      for (let index = 0; index < 6; index++) {
        const version = index % 3;
        members.push(
          await memberOf(
            1 + index + 10 * random(9),
            `${version + 1}.0.0`,
            names[version],
            convert[version]
          )
        );
      }
      change(members[0], 'size', '1x1');
      sync(...members);
      // What each version shows as [width, height].
      const shown = [
        [1, 1],
        [1, 1],
        [1, 1],
      ];
      let k = 0;
      for (let round = 1; round <= 12; round++) {
        // While apart, each part has one writer.
        const writers = [random(6), random(6)];
        if (writers[0] % 3 === 0 && writers[1] % 3 === 0) {
          writers[1] = writers[0];
        }
        const counter = random(6);
        for (let step = 0; step < (apart ? 5 : 1); step++) {
          for (const [part, index] of writers.entries()) {
            const version = index % 3;
            const value = 1 + random(4);
            if (random(2) && value !== shown[version][part]) {
              if (version === 0) {
                shown[0][part] = value;
                change(members[index], 'size', shown[0].join('x'));
              } else {
                const name = ['width', version === 1 ? 'height' : 'tall'][part];
                const factor = part && version === 2 ? 10 : 1;
                change(members[index], name, value * factor);
              }
              for (let viewer = version; viewer < 3; viewer++) {
                shown[viewer][part] = value;
              }
              // An older version reads a newer one's setting with the same name.
              if (version === 2 && !part) {
                shown[1][0] = value;
              }
            }
          }
          if (random(2)) {
            change(members[counter], 'k', ++k);
          }
          if (apart) {
            sync(members[random(6)], members[random(6)]);
          }
        }
        sync(...members);
        members.forEach((member, index) => {
          const values = settingsOf(member);
          const actual = [
            values.size,
            [values.width, values.height].join('x'),
            [values.width, values.tall / 10].join('x'),
          ][index % 3];
          const at = `run ${run}, round ${round}, member ${index}`;
          assert.equal(actual, shown[index % 3].join('x'), at);
          assert.equal(values.k, k || undefined, at);
        });
      }
      noProblems(...members);
    }
  });

test('a change that an earlier build saved without the values before it is converted', async () => {
  const current = await memberOf(
    5,
    '2.0.0',
    texts('ms', 'k'),
    ({ sec, ...rest }) => ({ ...rest, ms: sec * 1000 })
  );
  const map = current.doc.getMap('plugin-settings');
  const object = { k: 1, ms: 1000 };
  map.set(id, object);
  map.set(`${id}@version`, '2.0.0');
  map.set(`${id}@object`, {
    text: stableText(object),
    seen: { sec: '1.3', k: '2.5' },
    base: { '1.0.0': { sec: 1 } },
  });
  map.set(`${id}@set:k`, { version: '2.0.0', value: 1, at: 2, by: 5 });
  map.set(`${id}@set:sec`, { version: '1.0.0', value: 2, at: 3, by: 3 });
  assert.deepEqual(settingsOf(current), { k: 1, ms: 2000 });
  change(current, 'k', 2);
  assert.deepEqual(settingsOf(current), { k: 2, ms: 2000 });
});

test('a change of an earlier build that saved only values before it is about its last part', async () => {
  const names = texts('width', 'height', 'k');
  const old = await memberOf(3, '1.0.0', texts('size', 'k'));
  const current = await memberOf(5, '2.0.0', names, splitSize);
  const map = current.doc.getMap('plugin-settings');
  const object = { width: 99, height: 20 };
  map.set(id, object);
  map.set(`${id}@version`, '2.0.0');
  map.set(`${id}@object`, {
    text: stableText(object),
    seen: { size: '2.3', width: '3.5' },
    base: { '1.0.0': { size: '5x20' } },
  });
  map.set(`${id}@values:1.0.0`, { size: '5x30' });
  const width = { version: '2.0.0', value: 99, at: 3, by: 5 };
  map.set(`${id}@set:width`, { ...width, was: [{ value: 5 }] });
  map.set(`${id}@set:size`, {
    version: '1.0.0',
    value: '5x30',
    was: [{}, { value: '10x20' }, { value: '5x20' }],
    at: 4,
    by: 3,
  });
  sync(old, current);
  assert.deepEqual(settingsOf(current), { width: 99, height: 30 });
  change(old, 'size', '5x40');
  sync(old, current);
  assert.deepEqual(settingsOf(current), { width: 99, height: 40 });
  noProblems(old, current);
});

test('nothing keeps a value of a setting that has become a secret', async () => {
  const old = await memberOf(1, '1.0.0', texts('token', 'mode'));
  const schema = texts('token', 'mode');
  schema.properties.token = { type: 'string', format: 'secret' };
  const current = await memberOf(5, '2.0.0', schema, values => values);
  change(old, 'mode', 'a');
  change(old, 'token', 'hunter2');
  sync(old, current);
  change(current, 'mode', 'b');
  const map = current.doc.getMap('plugin-settings');
  assert.doesNotMatch(JSON.stringify(map.toJSON()), /hunter2/);
  assert.deepEqual(settingsOf(current), { mode: 'b' });
});

test('settings stay the same however often members with two versions meet', async () => {
  let seed = 7;
  const random = limit => {
    seed = (seed * 48271) % 2147483647;
    return seed % limit;
  };
  const names = texts('a', 'b', 'c', 'size');
  const convert = values => ({ ...values, size: values.size * 1000 });
  for (let run = 0; run < 40; run++) {
    const members = [];
    for (const [index, version] of [
      '1.0.0',
      '1.0.0',
      '2.0.0',
      '2.0.0',
    ].entries()) {
      const isNew = version === '2.0.0';
      const client = 1 + index + 10 * random(9);
      const member = await memberOf(
        client,
        version,
        names,
        isNew ? convert : undefined
      );
      members.push(Object.assign(member, { isNew }));
    }
    members[0].host.save(id, { a: 0, b: 0, c: 0, size: 1 }, true);
    sync(...members);
    const expected = { a: 0, b: 0, c: 0, size: 1000 };
    for (let round = 1; round <= 5; round++) {
      // Each setting has one writer, and only some of them meet.
      for (const name of Object.keys(expected)) {
        if (random(3)) {
          const member = members[random(4)];
          const value = 10 * round + random(9);
          change(member, name, value);
          expected[name] =
            name === 'size' && !member.isNew ? value * 1000 : value;
        }
        if (!random(4)) {
          sync(members[random(2)], members[2 + random(2)]);
        }
      }
      sync(...members);
      for (const member of members.filter(({ isNew }) => isNew)) {
        assert.deepEqual(settingsOf(member), expected, `run ${run}.${round}`);
      }
    }
    const device = await open({
      doc: fromServer(...members.map(({ doc }) => doc)),
      manifest: { version: '2.0.0' },
      settings: names,
      plugin: { migrateSettings: convert },
    });
    assert.deepEqual(settingsOf(device), expected);
    change(device, 'a', 'new');
    sync(device, ...members);
    for (const member of [device, members[2], members[3]]) {
      assert.deepEqual(settingsOf(member), { ...expected, a: 'new' });
    }
    noProblems(...members);
  }
});

test('a removed setting stays removed when another one changes elsewhere', async () => {
  const a = await open();
  const b = await open();
  a.ctx.settings.set('name', 'Notes', 'workspace');
  exchange(a.doc, b.doc);
  const { name: _, ...rest } = a.host.settings(id, true);
  a.host.save(id, rest, true);
  b.ctx.settings.set('size', 20, 'workspace');
  exchange(a.doc, b.doc);
  for (const { host } of [a, b]) {
    assert.deepEqual(host.settings(id, true), { color: 'red', size: 20 });
  }
});

test('settings of an app that saves them as one object are read and followed', async () => {
  const { ctx, host, doc } = await open();
  const map = doc.getMap('plugin-settings');
  map.set(id, { size: 5, name: 'old' });
  assert.equal(ctx.settings.get('size', 'workspace'), 5);
  ctx.settings.set('color', 'blue', 'workspace');
  // Such an app still finds everything.
  assert.deepEqual(map.get(id), { size: 5, name: 'old', color: 'blue' });
  map.set(id, { ...map.get(id), color: 'green' });
  assert.equal(ctx.settings.get('color', 'workspace'), 'green');
  ctx.settings.set('size', 6, 'workspace');
  assert.deepEqual(host.settings(id, true), {
    size: 6,
    name: 'old',
    color: 'green',
  });
});

/** The document that the app keeps for one account in this workspace. */
function accountOf(user) {
  let current = user;
  const documents = new Map();
  const listeners = new Set();
  const doc = name => {
    if (name && !documents.has(name)) {
      documents.set(name, new Y.Doc({ guid: `userdata$${name}$settings` }));
    }
    return documents.get(name);
  };
  return {
    doc,
    signIn(name) {
      current = name;
      listeners.forEach(changed => changed());
    },
    userData: () => ({
      current: () => doc(current),
      onDidChange(changed) {
        const listener = () => changed();
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    }),
  };
}

test('each account has its own values, and its devices merge them key by key', async () => {
  const laptop = accountOf('nora');
  const phone = accountOf('nora');
  const other = accountOf('omid');
  const a = await open({ userData: laptop.userData });
  const b = await open({ userData: phone.userData });
  const c = await open({ userData: other.userData });
  const events = [];
  b.ctx.storage.user.onDidChange((...event) => events.push(event));
  a.ctx.storage.user.transact(() => {
    a.ctx.storage.user.set('page', 3);
    a.ctx.storage.user.set('pins', ['x']);
  });
  b.ctx.storage.user.set('page-2', 5);
  exchange(a.doc, b.doc);
  exchange(a.doc, c.doc);
  exchange(laptop.doc('nora'), phone.doc('nora'));
  for (const { ctx } of [a, b]) {
    assert.deepEqual(ctx.storage.user.entries(), {
      page: 3,
      pins: ['x'],
      'page-2': 5,
    });
  }
  assert.deepEqual(events, [
    [['page-2'], { local: true }],
    [['page', 'pins'], { local: false }],
  ]);
  assert.deepEqual(c.ctx.storage.user.entries(), {});
  // Nothing of it is in what everyone loads.
  assert.deepEqual(c.ctx.storage.workspace.entries(), {});
});

test('a member who can only read the workspace keeps values of their own', async () => {
  const { userData } = accountOf('nora');
  const { host, ctx } = await open({
    userData,
    manifest: { capabilities: ['storage'] },
  });
  host.binding.canWriteWorkspace = false;
  assert.equal(ctx.storage.user.canWrite, true);
  ctx.storage.user.set('page', 3);
  assert.equal(ctx.storage.user.get('page'), 3);
  assert.throws(() => ctx.storage.workspace.set('page', 3));
});

test('listeners follow the account, and nobody signed in means no storage', async () => {
  const account = accountOf('nora');
  const { host, ctx } = await open({ userData: account.userData });
  const { user } = ctx.storage;
  const events = [];
  user.onDidChange(keys => events.push(keys));
  user.set('a', 1);
  account.signIn(undefined);
  assert.equal(user.canWrite, false);
  assert.throws(() => user.get('a'), { code: 'unavailable' });
  assert.throws(() => user.set('a', 2), { code: 'unavailable' });
  account.signIn('omid');
  assert.equal(user.get('a'), undefined);
  user.set('b', 1);
  account.doc('nora').getMap(`plugin:${id}`).set('data:c', 1);
  assert.deepEqual(events, [['a'], ['b']]);
  host.binding.set();
  assert.equal(user.canWrite, false);
  assert.throws(() => user.get('b'), { code: 'closed' });
});

test('a published page has no storage of the user', async () => {
  const { ctx } = await open({
    userData: () => ({ current: () => undefined, onDidChange: () => () => {} }),
    workspace: { openOptions: { isSharedMode: true } },
  });
  assert.equal(ctx.storage.user.canWrite, false);
  assert.throws(() => ctx.storage.user.entries(), {
    code: 'unavailable',
    message: /Published/,
  });
});

test('a key must be text, and a value that JSON does not have removes it', async () => {
  const { ctx } = await open();
  const { workspace } = ctx.storage;
  assert.throws(() => workspace.set(1, 1), { code: 'invalid' });
  workspace.set('a', 1);
  assert.deepEqual(workspace.entries(), { a: 1 });
  workspace.set('a', undefined);
  assert.deepEqual(workspace.entries(), {});
});

test('two windows of one account see each other change settings and device storage', async () => {
  const shared = memory();
  const windows = [new EventTarget(), new EventTarget()];
  const areas = new Map();
  const members = [];
  for (const window of windows) {
    const localStorage = {
      get length() {
        return shared.keys().length;
      },
      key: index => shared.keys()[index],
      getItem: shared.getItem,
      removeItem: shared.removeItem,
      // A browser tells every window but the one that writes.
      setItem(key, newValue) {
        const oldValue = shared.getItem(key);
        shared.setItem(key, newValue);
        const values = { key, oldValue, newValue, storageArea: localStorage };
        for (const other of windows.filter(item => item !== window)) {
          values.storageArea = areas.get(other);
          other.dispatchEvent(Object.assign(new Event('storage'), values));
        }
      },
    };
    areas.set(window, localStorage);
    const module = await loadModule(
      '../src/startup.ts',
      { localStorage, window },
      { '@affine/i18n': {} }
    );
    members.push(await open({ storage: module.accountStorage() }));
  }
  const [a, b] = members;
  const seen = [];
  b.ctx.settings.onDidChange('color', value => seen.push(value));
  b.ctx.storage.device.onDidChange((...event) => seen.push(event));
  a.ctx.settings.set('size', 20);
  a.ctx.settings.set('color', 'blue');
  a.ctx.storage.device.transact(() => {
    a.ctx.storage.device.set('x', 1);
    a.ctx.storage.device.set('y', 1);
  });
  assert.deepEqual(seen, ['blue', [['x', 'y'], { local: false }]]);
  assert.equal(b.ctx.settings.get('size'), 20);
});
