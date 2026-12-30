import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createHost, fixture, id, memory } from './host-fixture.mjs';
import { loadModule, Y } from './load-module.mjs';

const { accountStorage } = await loadModule('../src/startup.ts', {
  localStorage: memory(),
});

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

const texts = (...names) => ({
  type: 'object',
  properties: Object.fromEntries(
    names.map(name => [name, { type: ['string', 'number', 'boolean'] }])
  ),
});
/**
 * A member whose changes win or lose against those of others by `client`. The
 * first number of a version is the format of its settings.
 */
const memberOf = (client, version, settings, migrateSettings) =>
  open({
    doc: Object.assign(new Y.Doc(), { clientID: client }),
    manifest: { version, settingsVersion: Number(version[0]) },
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
const remove = (member, name) => {
  const { [name]: _, ...rest } = settingsOf(member);
  member.host.save(id, rest, true);
};
const noProblems = (...members) => {
  for (const { host } of members) {
    assert.deepEqual(host.entries.get(id).problems.records, []);
  }
};
/** What is saved in one format. */
const savedIn = ({ doc }, format) =>
  Object.fromEntries(
    [...doc.getMap('plugin-settings')].flatMap(([key, value]) =>
      key.startsWith(`${id}@${format}:`)
        ? [[key.slice(key.indexOf(':') + 1), value]]
        : []
    )
  );

for (const client of [1, 9])
  test(`versions with the same settingsVersion share their settings (client ${client})`, async () => {
    const names = texts('color', 'size', 'name');
    const never = () => assert.fail('Nothing to convert');
    const old = await memberOf(client, '1.0.0', names, never);
    const current = await memberOf(5, '1.4.0', names, never);
    change(old, 'name', 'Notes');
    sync(old, current);
    change(old, 'color', 'blue');
    change(current, 'size', 20);
    sync(old, current);
    for (const member of [old, current]) {
      assert.deepEqual(settingsOf(member), {
        color: 'blue',
        size: 20,
        name: 'Notes',
      });
    }
    // Removed settings too, and the next change keeps all of it.
    remove(old, 'name');
    change(current, 'size', 30);
    sync(old, current);
    change(current, 'color', 'green');
    sync(old, current);
    for (const member of [old, current]) {
      assert.deepEqual(settingsOf(member), { color: 'green', size: 30 });
    }
    noProblems(old, current);
  });

test('only what a user changes is saved, and reading saves nothing', async () => {
  const doc = new Y.Doc();
  const old = await open({ doc });
  change(old, 'size', 20);
  assert.deepEqual(savedIn(old, 1), { size: 20 });
  const current = await open({
    doc,
    manifest: { version: '2.0.0', settingsVersion: 2 },
    plugin: { migrateSettings: ({ size }) => ({ size: size + 1, name: 'n' }) },
  });
  let updates = 0;
  doc.on('update', () => updates++);
  const all = { color: 'red', size: 21, name: 'n' };
  assert.deepEqual(settingsOf(current), all);
  // As the form does, which saves all of them.
  current.host.save(id, all, true);
  assert.equal(updates, 0);
  current.host.save(id, { ...all, color: 'blue' }, true);
  assert.equal(updates, 1);
  assert.deepEqual(savedIn(current, 2), { color: 'blue' });
  assert.deepEqual(savedIn(current, 1), { size: 20 });
});

for (const client of [1, 9])
  test(`a conversion gets complete settings for a change made meanwhile (client ${client})`, async () => {
    const convert = ({ family, weight, colour, ...rest }) => ({
      ...rest,
      // Throws if one is missing.
      font: `${family.toLowerCase()} ${weight.toLowerCase()}`,
      color: colour,
    });
    const older = texts('family', 'weight', 'colour', 'mode');
    const old = await memberOf(client, '1.0.0', older);
    const newer = texts('font', 'color', 'mode');
    const current = await memberOf(5, '2.0.0', newer, convert);
    const first = { family: 'Sans', weight: 'Bold', colour: 'red', mode: 'a' };
    old.host.save(id, first, true);
    sync(old, current);
    assert.deepEqual(settingsOf(current), {
      font: 'sans bold',
      color: 'red',
      mode: 'a',
    });
    change(current, 'mode', 'b');
    change(old, 'colour', 'blue');
    change(old, 'mode', 'c');
    sync(old, current);
    const expected = { font: 'sans bold', color: 'blue', mode: 'b' };
    assert.deepEqual(settingsOf(current), expected);
    change(old, 'weight', 'Light');
    sync(old, current);
    expected.font = 'sans light';
    assert.deepEqual(settingsOf(current), expected);
    // What the newer version changed is its own from then on.
    change(current, 'color', 'green');
    change(old, 'colour', 'pink');
    sync(old, current);
    assert.deepEqual(settingsOf(current), { ...expected, color: 'green' });
    assert.deepEqual(settingsOf(old), {
      family: 'Sans',
      weight: 'Light',
      colour: 'pink',
      mode: 'c',
    });
    noProblems(old, current);
  });

for (const client of [1, 9])
  test(`two formats that take turns convert a value once (client ${client})`, async () => {
    const names = texts('size', 'k', 'm');
    const convert = ({ size, ...rest }) => ({ ...rest, size: size * 1000 });
    const old = await memberOf(client, '1.0.0', names);
    const current = await memberOf(5, '2.0.0', names, convert);
    change(old, 'size', 3);
    sync(old, current);
    for (let turn = 1; turn <= 3; turn++) {
      change(current, 'm', turn);
      sync(old, current);
      change(old, 'k', turn);
      sync(old, current);
      // The older version never sees what the newer one saves.
      assert.deepEqual(settingsOf(old), { size: 3, k: turn });
      assert.deepEqual(settingsOf(current), { size: 3000, k: turn, m: turn });
    }
    // Both can still change it.
    change(old, 'size', 4);
    sync(old, current);
    assert.equal(settingsOf(current).size, 4000);
    change(current, 'size', 5000);
    change(old, 'size', 5);
    sync(old, current);
    change(old, 'k', 'last');
    sync(old, current);
    assert.deepEqual(settingsOf(current), { size: 5000, m: 3, k: 'last' });
    assert.deepEqual(settingsOf(old), { size: 5, k: 'last' });
    noProblems(old, current);
  });

for (const client of [2, 9])
  for (const version of ['1.5.0', '2.0.0'])
    for (const migrateSettings of [undefined, v => v])
      test(`a change that a newer version has seen survives a third member (client ${client}, ${version}, ${migrateSettings ? 'with' : 'without'} migrateSettings)`, async () => {
        const names = texts('a', 'b', 'c');
        const a = await memberOf(3, '1.0.0', names);
        const b = await memberOf(5, version, names, migrateSettings);
        const c = await memberOf(client, version, names, migrateSettings);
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
        for (const member of [b, c]) {
          assert.deepEqual(settingsOf(member), expected);
        }
        assert.deepEqual(
          settingsOf(a),
          version === '2.0.0' ? { a: 'new' } : expected
        );
        change(c, 'c', 'later');
        sync(a, b, c);
        for (const member of [b, c]) {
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
      assert.deepEqual(settingsOf(old), { [name]: to });
      noProblems(old, current);
    });

test('a setting is the unit of a change, also if a conversion splits it up', async () => {
  const old = await memberOf(3, '1.0.0', texts('size', 'k'));
  const current = await memberOf(
    2,
    '2.0.0',
    texts('width', 'height', 'k'),
    ({ size, ...rest }) => {
      const [width, height] = size.split('x').map(Number);
      return { ...rest, width, height };
    }
  );
  change(old, 'size', '10x20');
  sync(old, current);
  change(current, 'width', 99);
  sync(old, current);
  for (let height = 31; height < 60; height++) {
    change(old, 'size', `5x${height}`);
    sync(old, current);
    assert.deepEqual(settingsOf(current), { width: 99, height });
  }
  change(current, 'k', 1);
  sync(old, current);
  assert.deepEqual(settingsOf(current), { width: 99, height: 59, k: 1 });
  noProblems(old, current);
});

test('an older version after a rollback goes on with its own settings', async () => {
  const names = texts('size', 'k');
  const convert = ({ size, ...rest }) => ({ ...rest, size: size * 1000 });
  const doc = new Y.Doc();
  const storage = accountStorage();
  const start = (settingsVersion, migrateSettings) =>
    open({
      doc,
      storage,
      settings: names,
      manifest: { version: `${settingsVersion}.0.0`, settingsVersion },
      plugin: { migrateSettings },
    });
  for (const scope of ['user', 'workspace']) {
    const read = ({ host }) => host.settings(id, scope === 'workspace');
    const save = ({ host }, values) =>
      host.save(id, { ...read({ host }), ...values }, scope === 'workspace');
    save(await start(1), { size: 1, k: 'old' });
    const updated = await start(2, convert);
    assert.equal(updated.host.hasNewerSettings(id), false);
    assert.deepEqual(read(updated), { size: 1000, k: 'old' });
    save(updated, { k: 'new' });
    const back = await start(1);
    assert.deepEqual(read(back), { size: 1, k: 'old' });
    assert.equal(back.host.hasNewerSettings(id), scope === 'workspace');
    save(back, { size: 2, k: 'older' });
    assert.deepEqual(read(back), { size: 2, k: 'older' });
    const again = await start(2, convert);
    assert.deepEqual(read(again), { size: 2000, k: 'new' });
    // Removed there, so the older value does not come back.
    again.host.save(id, { size: 2000 }, scope === 'workspace');
    assert.deepEqual(read(await start(2, convert)), { size: 2000 });
    assert.deepEqual(read(await start(1)), { size: 2, k: 'older' });
  }
});

for (const scope of ['user', 'workspace'])
  test(`a third format reads what was changed in both older ones (${scope})`, async () => {
    const shared = scope === 'workspace';
    const doc = new Y.Doc();
    const storage = memory();
    const names = ['a', 'b', 'c', 'd'];
    const start = async (settingsVersion, migrateSettings, numbers = []) => {
      const settings = texts(...names);
      for (const name of numbers) {
        settings.properties[name] = { type: 'number', default: 0 };
      }
      const { host } = await open({
        doc,
        storage,
        settings,
        manifest: { version: `${settingsVersion}.0.0`, settingsVersion },
        plugin: { migrateSettings },
      });
      const read = () => host.settings(id, shared);
      return {
        host,
        read,
        save: values => host.save(id, { ...read(), ...values }, shared),
        clear(name) {
          const { [name]: _, ...rest } = read();
          host.save(id, rest, shared);
        },
      };
    };
    (await start(1)).save({ a: 1, b: 1, c: 1 });
    const second = await start(2);
    second.save({ a: 2 });
    assert.deepEqual(second.read(), { a: 2, b: 1, c: 1 });
    for (const migrateSettings of [undefined, values => values]) {
      const third = await start(3, migrateSettings);
      assert.deepEqual(third.read(), { a: 2, b: 1, c: 1 });
    }

    // Each is converted from its own format, and only what is saved there.
    const calls = [];
    const third = await start(3, (values, from) => {
      calls.push([from, values]);
      return Object.fromEntries(
        Object.entries(values).map(([name, value]) => [name, value * 10 + from])
      );
    });
    assert.deepEqual(third.read(), { a: 22, b: 11, c: 11 });
    third.read();
    assert.deepEqual(
      calls.sort(([one], [two]) => one - two),
      [
        [1, { a: 1, b: 1, c: 1 }],
        [2, { a: 2 }],
      ]
    );

    // One that fails is used as it is, and does not touch the other.
    const failing = await start(3, (values, from) => {
      if (from === 2) {
        throw new Error('Cannot convert');
      }
      return { ...values, d: 'converted' };
    });
    const expected = { a: 2, b: 1, c: 1, d: 'converted' };
    assert.deepEqual(failing.read(), expected);
    failing.read();
    const { records } = failing.host.entries.get(id).problems;
    assert.equal(records.length, 1);
    assert.equal(records[0].count ?? 1, 1);

    // A value that the schema rejects does not hide an older one that it takes.
    second.save({ b: 'text' });
    const strict = await start(3, undefined, ['a', 'b']);
    assert.deepEqual(strict.read(), { a: 2, b: 1, c: 1 });

    // One that was cleared hides it, also if the setting needs a value.
    second.clear('b');
    assert.deepEqual(second.read(), { a: 2, c: 1 });
    assert.deepEqual((await start(3)).read(), { a: 2, c: 1 });
    const typed = await start(3, undefined, ['a', 'b']);
    assert.deepEqual(typed.read(), { a: 2, b: 0, c: 1 });
    typed.save({ c: 3 });
    typed.clear('a');
    assert.deepEqual(typed.read(), { a: 0, b: 0, c: 3 });
    assert.deepEqual(second.read(), { a: 2, c: 1 });
    assert.deepEqual((await start(1)).read(), { a: 1, b: 1, c: 1 });
  });

test('a conversion that fails leaves workspace settings as they are', async () => {
  const older = texts('size', 'k');
  const newer = texts('size', 'k');
  newer.properties.size = { type: 'number', default: 12 };
  const old = await memberOf(3, '1.0.0', older);
  const current = await memberOf(5, '2.0.0', newer, () => {
    throw new Error('Cannot convert');
  });
  old.host.save(id, { size: 'large', k: 1 }, true);
  sync(old, current);
  assert.deepEqual(settingsOf(current), { size: 12, k: 1 });
  settingsOf(current);
  const { records } = current.host.entries.get(id).problems;
  assert.equal(records.length, 1);
  assert.equal(records[0].count ?? 1, 1);
});

test('nothing keeps a value of a setting that has become a secret', async () => {
  const older = texts('token', 'mode');
  const schema = texts('token', 'mode');
  schema.properties.token = { type: 'string', format: 'secret' };
  for (const version of ['1.5.0', '2.0.0']) {
    const old = await memberOf(1, '1.0.0', older);
    const current = await memberOf(5, version, schema, values => values);
    old.doc.getMap('plugin-settings').set(id, { token: 'hunter1', mode: '-' });
    change(old, 'mode', 'a');
    change(old, 'token', 'hunter2');
    sync(old, current);
    assert.deepEqual(settingsOf(current), { mode: 'a' });
    change(current, 'mode', 'b');
    const saved = [...current.doc.share.keys()].map(name =>
      current.doc.getMap(name).toJSON()
    );
    assert.doesNotMatch(JSON.stringify(saved), /hunter/);
    assert.deepEqual(settingsOf(current), { mode: 'b' });
  }
});

test('three members with four versions and three formats follow a short model', async () => {
  let seed = 7;
  const random = limit => {
    seed = (seed * 48271) % 2147483647;
    return seed % limit;
  };
  const names = [
    ['size', 'hide', 'a', 'b'],
    ['size', 'show', 'a', 'b'],
    ['size', 'show', 'title', 'b'],
  ];
  const steps = [
    ({ size, hide, ...rest }) => ({
      ...rest,
      ...(size === undefined ? {} : { size: size * 1000 }),
      ...(hide === undefined ? {} : { show: !hide }),
    }),
    ({ a, ...rest }) => ({ ...rest, ...(a === undefined ? {} : { title: a }) }),
  ];
  const convertTo = format => (values, from) =>
    steps.slice(from - 1, format - 1).reduce((all, step) => step(all), values);
  const versions = ['1.0.0', '1.1.0', '2.0.0', '3.0.0'];
  const start = async (doc, version) => {
    const format = Number(version[0]);
    const settings = texts(...names[format - 1]);
    settings.properties.b.default = 'default';
    const member = await open({
      doc,
      settings,
      manifest: { version, settingsVersion: format },
      plugin: { migrateSettings: convertTo(format) },
    });
    return Object.assign(member, { format });
  };
  let changes = 0;
  let conflicts = 0;
  let last = 0;
  for (let run = 0; run < 40; run++) {
    // What each member knows: the last change of each setting, by format and
    // name, and the numbers of all changes that it has seen.
    const members = [];
    for (const [index, version] of ['1.0.0', '2.0.0', '3.0.0'].entries()) {
      const doc = new Y.Doc();
      doc.clientID = 1 + index + 10 * random(9);
      members.push(
        Object.assign(await start(doc, version), {
          known: new Map(),
          seen: new Set(),
          online: true,
        })
      );
    }
    const valuesOf = ({ known }, format) =>
      Object.fromEntries(
        [...known.values()]
          .filter(item => item.format === format)
          .map(({ name, value }) => [name, value])
      );
    const expected = member => {
      let values = {};
      for (let from = 1; from <= member.format; from++) {
        const saved = valuesOf(member, from);
        const kept = JSON.parse(JSON.stringify(saved));
        for (const name of Object.keys(saved)) {
          if (!(name in kept)) {
            values[name] = undefined;
          }
        }
        values = { ...values, ...convertTo(member.format)(kept, from) };
      }
      const present = JSON.parse(JSON.stringify(values));
      return { b: 'default', ...present };
    };
    const check = member => {
      assert.deepEqual(settingsOf(member), expected(member), `run ${run}`);
      assert.equal(
        member.host.hasNewerSettings(id),
        [...member.known.values()].some(({ format }) => format > member.format)
      );
    };
    const meet = (a, b) => {
      exchange(a.doc, b.doc);
      for (const key of new Set([...a.known.keys(), ...b.known.keys()])) {
        const [one, two] = [a.known.get(key), b.known.get(key)];
        let winner = one ?? two;
        if (one && two && one !== two) {
          if (two.seen.has(one.number)) {
            winner = two;
          } else if (!one.seen.has(two.number)) {
            // Changed at the same time: any of the two, for both members.
            conflicts++;
            const actual = savedIn(a, one.format)[one.name];
            winner = [one, two].find(({ value }) => value === actual);
            assert(winner, 'Neither of the two changes');
          }
        }
        a.known.set(key, winner);
        b.known.set(key, winner);
      }
      a.seen = new Set([...a.seen, ...b.seen]);
      b.seen = new Set(a.seen);
    };
    const meetAll = () => {
      const online = members.filter(member => member.online);
      for (let round = 0; round < 2; round++) {
        online.slice(1).forEach(member => meet(online[0], member));
      }
    };
    for (let step = 0; step < 40; step++) {
      const member = members[random(3)];
      const { format, seen } = member;
      const action = random(12);
      if (action < 2) {
        member.online = !member.online;
      } else if (action === 2) {
        // An update or a rollback.
        Object.assign(member, await start(member.doc, versions[random(4)]));
      } else {
        const name = names[format - 1][random(4)];
        const before = expected(member)[name];
        // A number of its own, so that the model can tell changes apart.
        let value = ++last;
        if (name === 'hide' || name === 'show') {
          value = !random(2);
        }
        if (!random(6) && name !== 'b') {
          value = undefined;
          remove(member, name);
        } else {
          change(member, name, value);
        }
        if (value !== before) {
          changes++;
          member.known.set(`${format}:${name}`, {
            format,
            name,
            value,
            number: ++last,
            seen: new Set(seen),
          });
          seen.add(last);
        }
      }
      meetAll();
      members.forEach(check);
    }
    members.forEach(member => (member.online = true));
    meetAll();
    members.forEach(check);
    // A new device, from the server.
    const [first] = members;
    const device = await start(
      fromServer(...members.map(({ doc }) => doc)),
      versions[random(4)]
    );
    check(Object.assign(device, { known: first.known }));
    noProblems(...members, device);
  }
  assert(changes > 500 && conflicts > 50, `${changes}, ${conflicts}`);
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

for (const scope of ['user', 'workspace'])
  for (const settingsVersion of [1, 2])
    test(`a cleared setting follows its default from then on (${scope}, format ${settingsVersion})`, async () => {
      const shared = scope === 'workspace';
      const doc = new Y.Doc();
      const storage = memory();
      const start = async (size, format = settingsVersion) => {
        const settings = structuredClone(schema);
        settings.properties.size.default = size;
        settings.properties.font = {
          type: 'object',
          properties: {
            face: { type: 'string' },
            bold: { type: 'boolean', default: size > 12 },
          },
        };
        const { host, ctx } = await open({
          doc,
          storage,
          settings,
          manifest: { version: `${format}.${size}.0`, settingsVersion: format },
        });
        const read = () => host.settings(id, shared);
        return {
          ctx,
          read,
          // What the form sends for an empty field.
          clear(name) {
            const { [name]: _, ...rest } = read();
            host.save(id, rest, shared);
          },
        };
      };
      // In format 2, the user clears a value that comes from format 1.
      const first = await start(12, 1);
      first.ctx.settings.set('size', 20, scope);
      const current = await start(12);
      assert.equal(current.read().size, 20);
      current.clear('size');
      assert.equal(current.read().size, 12);
      // Also one that was set to what is the default.
      current.ctx.settings.set('color', 'blue', scope);
      current.ctx.settings.set('color', 'red', scope);
      current.clear('color');
      // Nor is a default inside of a setting saved with the rest of it.
      current.ctx.settings.set('font', { face: 'Inter' }, scope);
      assert.deepEqual(current.read().font, { face: 'Inter', bold: false });
      const later = await start(14);
      assert.deepEqual(later.read(), {
        color: 'red',
        size: 14,
        font: { face: 'Inter', bold: true },
      });
      // Clearing what nobody has set saves nothing.
      const saved = () => [
        doc.getMap('plugin-settings').toJSON(),
        storage.getItem(`plugin:${id}:device`),
      ];
      const before = saved();
      later.clear('size');
      later.clear('color');
      assert.deepEqual(saved(), before);
      if (shared) {
        const own = savedIn({ doc }, settingsVersion);
        assert.deepEqual(own, {
          size: undefined,
          color: undefined,
          font: { face: 'Inter' },
        });
      }
    });

test('Z19 stale preference edits preserve remote keys and reset migrated values on restart', async () => {
  const a = await open();
  const b = await open();
  const edit = key => a.ctx.settings.edit(key, 'workspace');
  const first = edit('color');
  assert.equal(first.source, 'default');
  assert.equal(first.value, 'red');
  assert.equal(edit('name').source, 'unset');
  const old = edit('size');
  b.ctx.settings.set('size', 17, 'workspace');
  exchange(a.doc, b.doc);
  assert.throws(() => old.set(20), { code: 'stale' });
  assert.throws(() => old.reset(), { code: 'stale' });
  first.set('green');
  assert.equal(edit('color').source, 'workspace');
  assert.equal(edit('size').value, 17);
  assert.throws(() => first.set('blue'), { code: 'stale' });
  a.ctx.settings.edit('size').set(33);
  assert.equal(a.ctx.settings.edit('size').source, 'user');
  const next = {
    doc: a.doc,
    storage: a.storage,
    manifest: { version: '2.0.0', settingsVersion: 2 },
  };
  const migrated = await open(next);
  for (const scope of ['workspace', 'user']) {
    const draft = migrated.ctx.settings.edit('size', scope);
    assert.equal(draft.value, scope === 'workspace' ? 17 : 33);
    assert.equal(draft.source, scope);
    draft.reset();
  }
  const restart = await open({
    ...next,
    settings: {
      ...schema,
      properties: {
        ...schema.properties,
        size: { type: 'integer', default: 14 },
      },
    },
  });
  for (const scope of ['workspace', 'user']) {
    const restored = restart.ctx.settings.edit('size', scope);
    assert.equal(restored.value, 14);
    assert.equal(restored.source, 'default');
  }
  assert.equal(restart.ctx.settings.get('color', 'workspace'), 'green');
});

test('Z19 drafts enforce the current workspace and grants, schema and secret boundary', async () => {
  const settings = {
    ...schema,
    properties: {
      ...schema.properties,
      apiKey: { type: 'string', format: 'secret' },
    },
  };
  const { host, ctx, doc } = await open({ settings });
  const edit = key => ctx.settings.edit(key, 'workspace');
  for (const key of ['unknown', 'apiKey'])
    assert.throws(() => edit(key), { code: 'invalid' });
  assert.throws(() => ctx.settings.edit('size', 'workspcae'), {
    code: 'invalid',
  });
  const draft = edit('size');
  assert.throws(() => draft.set(-1), { code: 'invalid' });
  assert.throws(() => draft.set(undefined), { code: 'invalid' });
  const original = host.binding.workspace;
  host.binding.set(workspaceOf(new Y.Doc(), { id: 'other' }));
  assert.throws(() => draft.set(42), { code: 'stale' });
  const other = edit('size');
  other.set(18);
  host.binding.set(original);
  assert.equal(host.binding.workspace.rootYDoc, doc);
  assert.throws(() => draft.set(42), { code: 'stale' });
  assert.equal(edit('size').value, 12);
  const pending = edit('size');
  host.preferences.mayShare = () => false;
  assert.throws(() => pending.reset(), { code: 'missing_capability' });
  assert.throws(() => pending.set(13), { code: 'missing_capability' });
  assert.equal(edit('size').value, 12);
});

test('settings of an app that saves them as one object are the first format', async () => {
  const doc = new Y.Doc();
  const map = doc.getMap('plugin-settings');
  const { ctx, host } = await open({ doc });
  const seen = [];
  ctx.settings.onDidChange('size', v => seen.push(v), 'workspace');
  map.set(id, { size: 5, name: 'old', color: 'pink' });
  assert.deepEqual(seen, [5]);
  ctx.settings.set('color', 'blue', 'workspace');
  // Only what changes gets a key of its own. The app still finds its object.
  assert.deepEqual(savedIn({ doc }, 1), { color: 'blue' });
  assert.deepEqual(map.get(id), { size: 5, name: 'old', color: 'pink' });
  map.set(id, { size: 6, name: 'old', color: 'green' });
  assert.deepEqual(seen, [5, 6]);
  const all = { size: 6, name: 'old', color: 'blue' };
  assert.deepEqual(host.settings(id, true), all);
  const { name: _, ...rest } = all;
  host.save(id, rest, true);
  assert.deepEqual(host.settings(id, true), rest);
  const newer = await open({
    doc,
    manifest: { version: '2.0.0', settingsVersion: 2 },
    plugin: {
      migrateSettings: ({ size, ...others }, from) => ({
        ...others,
        size: size + from,
      }),
    },
  });
  assert.deepEqual(newer.host.settings(id, true), { ...rest, size: 7 });
});

test('what builds before the first release saved does no harm', async () => {
  for (const values of [
    { [id]: { a: 1 }, [`${id}@version`]: '2.0.0', [`${id}@object`]: '{"a":1}' },
    {
      [id]: { a: 1 },
      [`${id}@set:b`]: { version: '1.0.0', value: 2, was: [] },
    },
    { [id]: { a: 1 }, [`${id}@values:1.0.0`]: null, [`${id}@set:a`]: 'x' },
    { [id]: 'text', [`${id}@set:a`]: { at: 1 } },
    { [id]: ['list'], [`${id}@object`]: { seen: null, base: 1 } },
  ]) {
    const doc = new Y.Doc();
    const map = doc.getMap('plugin-settings');
    Object.entries(values).forEach(([key, value]) => map.set(key, value));
    const names = texts('a', 'b');
    const migrateSettings = saved => saved;
    for (const settingsVersion of [1, 2]) {
      const member = await open({
        doc,
        settings: names,
        manifest: { version: `${settingsVersion}.0.0`, settingsVersion },
        plugin: { migrateSettings },
      });
      const first = values[id].a ? { a: 1 } : {};
      assert.deepEqual(settingsOf(member), first);
      change(member, 'b', 7);
      assert.deepEqual(settingsOf(member), { ...first, b: 7 });
      remove(member, 'b');
      noProblems(member);
    }
  }
});

test('saving a setting takes a few milliseconds', async () => {
  const names = Array.from({ length: 30 }, (_, index) => `name${index}`);
  const convert = values => ({ ...values });
  const old = await memberOf(3, '1.0.0', texts(...names, 'text'));
  const current = await memberOf(5, '2.0.0', texts(...names, 'text'), convert);
  const words = 'Some ordinary text, with words and 123 numbers. '.repeat(400);
  const times = [];
  for (let turn = 0; turn < 60; turn++) {
    for (const member of [old, current]) {
      const name = turn % 3 ? names[turn % 30] : 'text';
      const begin = performance.now();
      change(member, name, `${turn} ${name === 'text' ? words : ''}`);
      times.push(performance.now() - begin);
    }
    sync(old, current);
  }
  times.sort((a, b) => a - b);
  const [middle, most] = [times[60], times[114]];
  console.log(`Saving: ${middle.toFixed(2)} ms, 95%: ${most.toFixed(2)} ms`);
  assert(middle < 10, `${middle} ms`);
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
