import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';

import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';

import { catalogEntry, savedApproval } from './catalog-fixture.mjs';
import { createDevice } from './device-fixture.mjs';
import { createHost, fixture, id, memory } from './host-fixture.mjs';
import { loadModule } from './load-module.mjs';

const origin = 'https://isolated.test';
const command = id + '.count';
const main = 'dist/program.json';
const manifest = {
  ...fixture(id).manifest,
  sdkVersion: '1.1.0',
  tier: 'isolated',
  main,
  requiredFeatures: ['isolated-execution'],
  capabilities: ['storage'],
  contributes: { commands: [{ id: command, title: 'Count' }] },
};
const count = {
  id: command,
  steps: [
    { op: 'platform', as: 'host' },
    { op: 'feature', as: 'available', name: 'rich-tables' },
    { op: 'read', as: 'prior', key: 'counter', fallback: 0 },
    { op: 'add', as: 'next', left: { from: 'prior' }, right: 1 },
    {
      op: 'choose',
      as: 'prefix',
      when: { from: 'available' },
      yes: { from: 'host' },
      no: 'none',
    },
    {
      op: 'text',
      as: 'label',
      parts: [{ from: 'prefix' }, ' · ', { from: 'next' }],
    },
  ],
  result: { from: 'label' },
  save: { key: 'counter', value: { from: 'next' } },
};
const program = { version: 1, commands: [count] };
const contents = (definition = manifest, body = program) => ({
  'affine-plugin.json': JSON.stringify(definition),
  [main]: JSON.stringify(body),
});
const digestOf = files => {
  const descriptor = catalogEntry(id, files);
  const bytes = JSON.stringify([
    'isolated-program',
    1,
    id,
    manifest.version,
    Object.entries(descriptor.files).sort(),
  ]);
  return 'sha256:' + createHash('sha256').update(bytes).digest('hex');
};

function runtime() {
  const state = {
    reviews: [],
    messages: [],
    imports: 0,
    workers: 0,
    closed: 0,
    respond: () => false,
  };
  state.adapter = {
    worker() {
      if (state.create) return state.create();
      state.workers++;
      let closed = false;
      const worker = {
        terminate() {
          if (!closed) state.closed++;
          closed = true;
        },
        postMessage(input) {
          const data = structuredClone(input);
          state.messages.push(data);
          ready
            .then(() => {
              if (!closed) scope.onmessage({ data });
            })
            .catch(() => worker.onmessageerror());
        },
      };
      const scope = {
        postMessage(input) {
          const data = structuredClone(input);
          queueMicrotask(() => {
            if (!closed) worker.onmessage({ data, ports: [] });
          });
        },
      };
      const ready = loadModule('../src/isolated-program.worker.ts', {
        self: scope,
      });
      return worker;
    },
    async review(proposal) {
      state.reviews.push(proposal);
      return state.respond(proposal);
    },
  };
  return state;
}

function bind(host) {
  const listeners = new Set();
  const workspace = { id: 'private-workspace' };
  const core = {
    local: true,
    people: { me: () => undefined },
    access: {
      watchAccount(cancel) {
        listeners.add(cancel);
        return () => listeners.delete(cancel);
      },
    },
  };
  host.binding.require = () => workspace;
  host.binding.organisation = () => core;
  return {
    workspace,
    core,
    listeners,
    changeAccount() {
      for (const notify of listeners) notify();
    },
  };
}

async function setup(t, overrides = {}) {
  const {
    storage = memory(),
    db = new IDBFactory(),
    state = runtime(),
    files = contents(),
    approved = files,
    definition = manifest,
    options = {},
    sourceChanges = {},
  } = overrides;
  const { Host } = await loadModule('../src/host.ts', {
    indexedDB: db,
    IDBKeyRange,
  });
  const approval = savedApproval(origin, catalogEntry(id, approved));
  const source = {
    ...fixture(id, definition),
    base: origin + '/plugins/' + id + '/',
    approval,
    savedApproval: approval,
    async isolatedBytes() {
      return {
        manifest: new Blob([files['affine-plugin.json']]),
        program: new Blob([files[main]]),
      };
    },
    async load() {
      state.imports++;
      throw new Error('in-page loader called');
    },
    ...sourceChanges,
  };
  storage.setItem('enabled:' + id, approval);
  const host = createHost(
    { storage, isolatedRuntime: state.adapter, ...options },
    Host
  );
  t.after(() => host.guard.leave());
  const binding = bind(host);
  await host.load([source]);
  await host.start();
  return {
    host,
    entry: host.entries.get(id),
    storage,
    db,
    source,
    state,
    ...binding,
  };
}

test('a command uses the application interpreter, withholds results from its caller and commits only after consent', async t => {
  const { host, state, entry, listeners } = await setup(t);
  assert.equal(await host.activate(id), undefined);
  assert.throws(() => host.context(entry), { code: 'permission_denied' });
  await assert.rejects(host.execute(command, 'argument'), { code: 'invalid' });
  assert.equal(state.workers, 0);
  assert.equal(await host.execute(command), undefined);
  const first = state.reviews.at(-1);
  assert.equal(first.owner.packageDigest, digestOf(contents()));
  assert.equal(first.owner.extensionId, id);
  assert(Object.isFrozen(first.owner));
  assert.equal(first.output, 'web · 1');
  assert.deepEqual(first.write, { key: 'counter', previous: null, value: 1 });
  assert.deepEqual(state.messages, [
    { kind: 'evaluate', command: count },
    {
      kind: 'values',
      values: { platform: 'web', features: [true], values: [null] },
    },
  ]);
  assert(first.signal.aborted);
  state.respond = () => true;
  assert.equal(await host.execute(command), undefined);
  assert.deepEqual(state.reviews.at(-1).write, first.write);
  state.respond = () => false;
  await host.execute(command);
  assert.deepEqual(state.reviews.at(-1).write, {
    key: 'counter',
    previous: 1,
    value: 2,
  });
  assert.equal(state.workers, 3);
  assert.equal(state.closed, 3);
  assert.equal(state.imports, 0);
  assert.equal(listeners.size, 0);
});

test('same id and version with different approved bytes have separate storage, returning to the earlier bytes restores their data', async t => {
  const { host, state, db, storage } = await setup(t);
  state.respond = () => true;
  await host.execute(command);
  const replacement = structuredClone(program);
  replacement.commands[0].steps[3].right = 3;
  const next = await setup(t, {
    db,
    storage,
    files: contents(manifest, replacement),
  });
  await next.host.execute(command);
  assert.notEqual(
    next.state.reviews[0].owner.packageDigest,
    state.reviews[0].owner.packageDigest
  );
  assert.deepEqual(next.state.reviews[0].write, {
    key: 'counter',
    previous: null,
    value: 3,
  });
  await assert.rejects(host.execute(command), { code: 'permission_denied' });
  const prior = await setup(t, { db, storage });
  await prior.host.execute(command);
  assert.deepEqual(prior.state.reviews[0].write, {
    key: 'counter',
    previous: 1,
    value: 2,
  });
});

test('two windows cannot both commit a review of the same previous value', async t => {
  const left = await setup(t);
  const right = await setup(t, { db: left.db, storage: left.storage });
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  left.state.respond = () => {
    entered.resolve();
    return release.promise;
  };
  right.state.respond = () => true;
  const pending = left.host.execute(command);
  await entered.promise;
  await assert.rejects(left.host.execute(command), { code: 'busy' });
  await right.host.execute(command);
  release.resolve(true);
  await assert.rejects(pending, { code: 'stale' });
  left.state.respond = () => false;
  await left.host.execute(command);
  assert.equal(left.state.reviews.at(-1).write.previous, 1);
});

for (const [reason, cancel] of [
  ['account change', ({ changeAccount }) => changeAccount()],
  [
    'grant revocation',
    ({ host, entry }) => host.grants.set(entry, ['storage'], false),
  ],
  [
    'uninstall',
    ({ host, entry }) => {
      entry.installation = crypto.randomUUID();
      host.storage.setItem('installation:' + id, entry.installation);
    },
  ],
  [
    'withdrawn approval',
    ({ host }) => host.storage.removeItem('enabled:' + id),
  ],
  [
    'public share',
    ({ workspace }) => {
      workspace.openOptions = { isSharedMode: true };
    },
  ],
]) {
  test('a pending review cannot save after ' + reason, async t => {
    const current = await setup(t);
    const { host, state, db } = current;
    state.respond = () => {
      cancel(current);
      return true;
    };
    await assert.rejects(host.execute(command), error =>
      ['closed', 'permission_denied'].includes(error.code)
    );
    assert.equal(state.reviews.length, 1);
    assert(state.reviews[0].signal.aborted);
    const after = await setup(t, { db });
    await after.host.execute(command);
    assert.equal(after.state.reviews[0].write.previous, null);
  });
}

test('an outstanding interpreter is stopped immediately when its workspace identity changes', async t => {
  const { host, state, changeAccount, listeners } = await setup(t);
  const started = Promise.withResolvers();
  let stopped = false;
  state.create = () => ({
    postMessage: () => started.resolve(),
    terminate: () => {
      stopped = true;
    },
  });
  const result = host.execute(command);
  await started.promise;
  changeAccount();
  await assert.rejects(result, { code: 'closed' });
  assert(stopped);
  assert.equal(state.reviews.length, 0);
  assert.equal(listeners.size, 0);
});

test('missing worker or local database blocks startup without importing a renderer', async t => {
  const unsupported = await setup(t, {
    options: { isolatedRuntime: undefined },
  });
  assert.equal(
    unsupported.host.featureCompatibility(['isolated-execution']).recovery,
    'check-runtime'
  );
  await assert.rejects(unsupported.host.activate(id), { code: 'unavailable' });
  const database = await setup(t, { db: null });
  await assert.rejects(database.host.activate(id), { code: 'unavailable' });
  assert.equal(database.state.imports + unsupported.state.imports, 0);
});

test('worker startup failures or unexpected bridge requests never trigger consent or expose extra values', async t => {
  const { host, state } = await setup(t);
  state.create = () => {
    throw new Error('device worker creation refused');
  };
  await assert.rejects(host.execute(command), { code: 'unavailable' });
  for (const answer of [
    {
      kind: 'read',
      request: { features: ['rich-tables'], keys: ['other'], platform: true },
    },
    {
      kind: 'read',
      request: { features: ['rich-tables'], keys: ['counter'], platform: true },
      id,
    },
    { kind: 'review', result: { output: 'text', save: 'value' } },
    { kind: 'other' },
  ]) {
    const sent = [];
    state.create = () => ({
      postMessage(data) {
        sent.push(data.kind);
        this.onmessage({ data: answer });
      },
      terminate() {
        state.closed++;
      },
    });
    await assert.rejects(host.execute(command), { code: 'invalid' });
    assert.deepEqual(sent, ['evaluate']);
  }
  assert.equal(state.closed, 4);
  assert.equal(state.imports + state.reviews.length, 0);
});

test('a different file, manifest, owner or development package cannot use a prior approval', async t => {
  const approved = contents();
  for (const settings of [
    {
      files: contents(manifest, {
        ...program,
        commands: [{ ...count, result: 'changed' }],
      }),
    },
    { definition: { ...manifest, name: 'different name' } },
    { files: contents({ ...manifest, id: 'org.example.other' }) },
    { sourceChanges: { development: true } },
    { sourceChanges: { isolatedBytes: undefined } },
  ]) {
    const { state, host } = await setup(t, { approved, ...settings });
    await assert.rejects(host.activate(id), { code: 'unavailable' });
    assert.equal(state.workers + state.imports, 0);
  }
});

test('declared commands, bounded inputs, references and storage rights are validated before activation', async () => {
  const { validateIsolatedProgram, readIsolatedProgram } = await loadModule(
    '../src/isolated-contract.ts'
  );
  assert.deepEqual(validateIsolatedProgram(manifest, program), program);
  const invalid = { code: 'invalid' };
  for (const item of [
    { ...count, id: 'another' },
    { ...count, steps: Array.from({ length: 17 }, () => count.steps[0]) },
    { ...count, result: { from: 'future' } },
    { ...count, save: { key: 'other', value: true } },
    { ...count, steps: [...count.steps, count.steps[0]] },
    { ...count, steps: [{ op: 'unknown', as: 'result' }] },
    { ...count, result: 'x'.repeat(513) },
    { ...count, result: 'x\u202e' },
    { ...count, result: Number.MAX_SAFE_INTEGER + 1 },
  ]) {
    assert.throws(
      () => validateIsolatedProgram(manifest, { version: 1, commands: [item] }),
      invalid
    );
  }
  assert.throws(
    () => validateIsolatedProgram({ ...manifest, capabilities: [] }, program),
    invalid
  );
  await assert.rejects(
    readIsolatedProgram(manifest, new Blob([' '.repeat(32769)])),
    { code: 'limit' }
  );
  await assert.rejects(
    readIsolatedProgram(manifest, new Blob([new Uint8Array([0xff])])),
    invalid
  );
});

test('a catalog installs the two verified files and can restart from its retained copy while offline', async () => {
  const state = runtime();
  const device = createDevice(
    origin + '/plugins/',
    { Worker: class {} },
    { isolatedRuntime: state.adapter }
  );
  const files = contents();
  const entry = catalogEntry(id, files);
  device.respond = url => {
    if (url.endsWith('/index.json')) return Response.json([entry]);
    const file = new URL(url).pathname.split('/' + id + '/')[1];
    return Object.hasOwn(files, file) ? new Response(files[file]) : null;
  };
  const page = await device.start();
  assert.deepEqual(page.errors, []);
  await page.host.applyChanges([id]);
  assert.equal(device.approved(id), savedApproval(origin, entry));
  device.respond = () => {
    throw new Error('offline');
  };
  const { host } = await device.start();
  bind(host);
  await host.execute(command);
  assert.equal(state.reviews[0].owner.packageDigest, digestOf(files));
  assert.equal(state.reviews[0].output, 'web · 1');
  assert(device.requests.every(url => !url.includes('renderer.js')));
});
