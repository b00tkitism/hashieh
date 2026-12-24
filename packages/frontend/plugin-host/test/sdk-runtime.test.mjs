import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  createHost,
  dependencyId,
  fixture,
  id,
  memory,
} from './host-fixture.mjs';
import { loadModule } from './load-module.mjs';

const consumer = (range = '^1') =>
  fixture(
    id,
    { optionalDependencies: { [dependencyId]: range } },
    { activate: ctx => ctx }
  );

test('a stale settings tab cannot reinstall, disable or remove a newer local decision', async () => {
  for (const installed of [false, true]) {
    const storage = memory();
    const runtime = createHost({ storage, setEnabled: assert.fail });
    const source = fixture(id);
    const key = `enabled:${id}`;
    Object.assign(source, {
      installed,
      enabled: installed,
      savedApproval: installed ? source.approval : null,
    });
    if (installed) {
      storage.setItem(key, source.approval);
    }
    await runtime.load([source]);
    await runtime.start();
    storage.setItem(key, 'sha256:newer');
    await assert.rejects(runtime.enable(id, !installed), /approval changed/);
    if (installed) {
      await assert.rejects(runtime.removeCatalogPlugin(id), /approval changed/);
    }
    assert.equal(storage.getItem(key), 'sha256:newer');
  }
});

test('optional services are passive, detached and revoked across reactivation', async () => {
  const runtime = createHost();
  const held = Promise.withResolvers();
  let calls = 0;
  const provider = fixture(
    dependencyId,
    {},
    {
      activate() {
        calls++;
        return {
          update(value) {
            value.data++;
            return value;
          },
          wait: () => held.promise,
        };
      },
    }
  );
  await runtime.load([consumer(), provider]);
  await runtime.start();
  const { plugins, signal } = await runtime.activate(id);
  assert.equal(plugins.status(dependencyId).status, 'inactive');
  assert.equal(calls, 0);
  assert.throws(() => plugins.exports(dependencyId), /Undeclared/);
  assert.throws(() => plugins.status('unknown.plugin'), /Undeclared/);
  const events = [];
  const observer = plugins.onDidChange(dependencyId, value =>
    events.push(value.reason ?? value.status)
  );
  await runtime.activate(dependencyId);
  const input = { data: 2 };
  assert.deepEqual(await plugins.call(dependencyId, 'update', input), {
    data: 3,
  });
  assert.equal(input.data, 2);
  await assert.rejects(
    plugins.call(dependencyId, 'toString'),
    /Missing service/
  );
  const pending = plugins.call(dependencyId, 'wait');
  await runtime.enable(dependencyId, false);
  assert.equal(signal.aborted, false);
  await runtime.enable(dependencyId, true);
  await runtime.activate(dependencyId);
  await assert.rejects(pending, /disposed/);
  held.resolve(5);
  observer.dispose();
  await runtime.removeCatalogPlugin(dependencyId);
  assert.equal(plugins.status(dependencyId).status, 'missing');
  assert.deepEqual(events, [
    'available',
    'disabled',
    'not-started',
    'available',
  ]);
  assert.equal(signal.aborted, false);
});

test('missing and wrong-version optional dependencies do not block activation', async () => {
  for (const installed of [true, false]) {
    const runtime = createHost();
    await runtime.load([
      consumer('^2'),
      ...(installed ? [fixture(dependencyId)] : []),
    ]);
    await runtime.start();
    const { plugins } = await runtime.activate(id);
    assert.equal(
      plugins.status(dependencyId).status,
      installed ? 'incompatible' : 'missing'
    );
    await assert.rejects(plugins.call(dependencyId, 'lookup'), /Unavailable/);
  }
});

test('reject self, duplicate and malformed optional ranges at discovery', async () => {
  const { manifest } = await loadModule('../src/manifest.ts');
  const input = consumer().manifest;
  for (const changes of [
    { optionalDependencies: { [id]: '*' } },
    { dependencies: input.optionalDependencies },
    { optionalDependencies: { [dependencyId]: 'no' } },
  ]) {
    assert.equal(manifest.safeParse({ ...input, ...changes }).success, false);
  }
});

test('approval diff includes tier, grants, mandatory and optional service changes', async () => {
  const { changes } = await loadModule('../src/permissions.ts');
  const runtime = createHost();
  await runtime.load([consumer()]);
  const before = runtime.entries.get(id).manifest;
  const after = {
    ...before,
    tier: 'internals',
    optionalDependencies: {},
    dependencies: { [dependencyId]: '^2' },
    capabilities: ['workspace.write'],
  };
  assert.deepEqual(changes(before, after), [
    '+ workspace.write',
    `+ ${dependencyId}@^2`,
    '+ internals',
    `− ${dependencyId}@^1 (optional)`,
    '− stable',
  ]);
  assert.deepEqual(changes(before, before), []);
});

test('corrupt first download or changed approval leaves installation untouched and retryable', async () => {
  const storage = memory();
  const enabled = [];
  const runtime = createHost({
    storage,
    setEnabled: async key => enabled.push(key),
  });
  const source = {
    ...fixture(id),
    installed: false,
    enabled: false,
    verifyFiles: async () => {
      throw new Error('integrity failure');
    },
  };
  await runtime.load([source]);
  await runtime.start();
  await runtime.enable(id, true);
  assert.equal(source.installed, false);
  assert.match(runtime.entries.get(id).reason, /integrity/);
  assert.equal(runtime.entries.get(id).failures, 0);
  source.verifyFiles = async () => storage.setItem(`enabled:${id}`, 'other');
  await assert.rejects(runtime.enable(id, true), /approval changed/);
  assert.deepEqual(enabled, []);
  storage.removeItem(`enabled:${id}`);
  source.verifyFiles = async () => ({ offlineReady: true });
  await runtime.enable(id, true);
  assert.deepEqual(enabled, [id]);
});

test('queued rollback and remove cannot both consume a single approval', async () => {
  for (const removeFirst of [true, false]) {
    const runtime = createHost();
    await runtime.load([fixture(id)]);
    const { source, manifest } = runtime.entries.get(id);
    let changes = 0;
    source.alternate = {
      manifest,
      apply: async () => {
        changes++;
      },
    };
    const remove = () => runtime.removeCatalogPlugin(id);
    const rollback = () => runtime.changeRevision(id);
    const first = removeFirst ? remove() : rollback();
    const second = removeFirst ? rollback() : remove();
    await first;
    await assert.rejects(second, /changed/);
    assert.equal(changes, removeFirst ? 0 : 1);
    assert.equal(source.installed, !removeFirst);
  }
});

test('an install cannot use a dependency revoked while its assets are being verified', async () => {
  const storage = memory();
  const runtime = createHost({ storage, setEnabled: assert.fail });
  const dependency = fixture(dependencyId);
  dependency.savedApproval = dependency.approval;
  const key = `enabled:${dependencyId}`;
  storage.setItem(key, dependency.approval);
  const source = {
    ...fixture(id, { dependencies: { [dependencyId]: '^1' } }),
    installed: false,
    enabled: false,
    savedApproval: null,
    verifyFiles: async () =>
      storage.setItem(key, 'disabled:' + dependency.approval),
  };
  await runtime.load([dependency, source]);
  await assert.rejects(runtime.enable(id, true), /approval changed/);
  assert(!source.installed);
  assert.equal(storage.getItem(`enabled:${id}`), null);
});

test('a stale indirect dependent stops teardown before any changes are made', async () => {
  const storage = memory();
  const runtime = createHost({ storage, setEnabled: assert.fail });
  const leaf = 'org.example.leaf';
  await runtime.load([
    fixture(dependencyId),
    fixture(id, { dependencies: { [dependencyId]: '^1' } }),
    {
      ...fixture(leaf, { dependencies: { [id]: '^1' } }),
      enabled: false,
      savedApproval: null,
    },
  ]);
  storage.setItem(`enabled:${leaf}`, 'sha256:another-window');
  await assert.rejects(
    runtime.removeCatalogPlugin(dependencyId),
    /approval changed/
  );
  assert.equal(runtime.entries.get(id).status, 'configured');
});

test('two settings windows share a transition lock and only the first matching approval commits', async () => {
  const storage = memory();
  const saved = [];
  let queue = Promise.resolve();
  const locks = {
    request(name, operation) {
      assert.equal(name, 'affine:plugin-catalog');
      const task = queue.then(operation);
      queue = task.catch(() => {});
      return task;
    },
  };
  const { Host } = await loadModule('../src/host.ts', {
    globalThis: { navigator: { locks } },
  });
  const views = await Promise.all(
    ['one', 'two'].map(async name => {
      const runtime = new Host({
        storage,
        version: '0.27.5',
        platform: 'web',
        modules: {},
        async setEnabled(key, enabled, source) {
          await new Promise(setImmediate);
          storage.setItem(`enabled:${key}`, source.approval);
          saved.push(name);
        },
      });
      await runtime.load([
        {
          ...fixture(id),
          installed: false,
          enabled: false,
          savedApproval: null,
          approval: `sha256:${name}`,
        },
      ]);
      return runtime;
    })
  );
  const [first, second] = await Promise.allSettled(
    views.map(view => view.enable(id, true))
  );
  assert.equal(first.status, 'fulfilled');
  assert.equal(second.status, 'rejected');
  assert.match(second.reason.message, /approval changed/);
  assert.deepEqual(saved, ['one']);
});

test('idle work limits concurrency, cancels waiting and active jobs and reports failures', async () => {
  const runtime = createHost();
  await runtime.load([consumer()]);
  await runtime.start();
  const { tasks, diagnostics } = await runtime.activate(id);
  const gate = Promise.withResolvers();
  const running = Promise.withResolvers();
  const signals = [];
  const work = signal => {
    signals.push(signal);
    if (signals.length === 2) {
      running.resolve();
    }
    return gate.promise;
  };
  const one = tasks.run('one', work);
  const two = tasks.run('two', work);
  const stop = new AbortController();
  const third = tasks.run('three', assert.fail, { signal: stop.signal });
  await running.promise;
  assert.equal(diagnostics.snapshot().running, 2);
  assert.equal(diagnostics.snapshot().queued, 1);
  stop.abort();
  await assert.rejects(third, { name: 'AbortError' });
  assert.equal(diagnostics.snapshot().queued, 0);
  const fourth = tasks.run('four', assert.fail);
  const results = Promise.allSettled([one, two, fourth]);
  await runtime.enable(id, false);
  assert((await results).every(r => r.reason.name === 'AbortError'));
  assert(signals.every(signal => signal.aborted));
  assert.throws(() => diagnostics.snapshot(), /disposed/);
  gate.resolve();
  await runtime.enable(id, true);
  const next = await runtime.activate(id);
  await assert.rejects(
    next.tasks.run('error', () => {
      throw new Error('test');
    }),
    /test/
  );
  assert.equal(await next.tasks.run('ok', () => 42), 42);
  const { timings } = next.diagnostics.snapshot();
  assert.equal(timings.find(item => item.name === 'task:error').errors, 1);
  assert.equal(timings.find(item => item.name === 'activate').count, 2);
  assert(timings.every(item => item.p95Ms >= item.medianMs));
});

test('performance samples and series are bounded and snapshots are detached', async () => {
  const runtime = createHost();
  await runtime.load([consumer()]);
  await runtime.start();
  const { diagnostics } = await runtime.activate(id);
  for (let i = 0; i < 250; i++) {
    await diagnostics.measure('render', () => i);
    await diagnostics.measure(`work-${i}`, () => i);
  }
  const { timings } = diagnostics.snapshot();
  assert(timings.length <= 65);
  assert.equal(timings.find(item => item.name === 'custom:render').count, 250);
  timings.length = 0;
  assert(diagnostics.snapshot().timings.length);
});
