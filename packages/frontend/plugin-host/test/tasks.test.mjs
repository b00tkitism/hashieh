import assert from 'node:assert/strict';
import { after, test } from 'node:test';

import { createHost, dependencyId, fixture, id } from './host-fixture.mjs';

// A job that never runs must fail its own test, not end the process.
const alive = setInterval(() => {}, 1000);
after(() => clearInterval(alive));

const later = (ms = 0) => new Promise(resolve => setTimeout(resolve, ms));
const never = () => new Promise(() => {});
const code = expected => error => {
  assert.equal(error.name, 'PluginError');
  assert.equal(error.code, expected);
  return true;
};
const block = ms => {
  const end = performance.now() + ms;
  while (performance.now() < end);
};

async function setup(plugin = {}, changes = {}, more = []) {
  const runtime = createHost();
  await runtime.load([
    fixture(id, changes, { activate: ctx => ctx, ...plugin }),
    ...more,
  ]);
  await runtime.start();
  const activate = () => runtime.activate(id);
  return { runtime, activate, ctx: await activate() };
}

async function running(ctx, count) {
  while (ctx.diagnostics.snapshot().running < count) {
    await later(5);
  }
}

test(
  'jobs that never stop do not block the plugin after it is enabled again',
  { timeout: 60_000 },
  async () => {
    const { runtime, activate, ctx } = await setup();
    const stuck = Promise.allSettled([
      ctx.tasks.run('one', never),
      ctx.tasks.run('two', never),
    ]);
    await running(ctx, 2);
    await runtime.enable(id, false);
    await stuck;
    await runtime.enable(id, true);
    const next = await activate();
    assert.equal(await next.tasks.run('fresh', () => 7), 7);
    const { running: active, stalled, tasks } = next.diagnostics.snapshot();
    assert.equal(active, 0);
    assert.equal(stalled, 2);
    assert.deepEqual(
      tasks.map(({ name, state }) => [name, state]),
      [
        ['one', 'stalled'],
        ['two', 'stalled'],
      ]
    );
  }
);

test(
  'a cancelled job keeps its slot until it stops, and is reported as stalled',
  { timeout: 60_000 },
  async () => {
    const { ctx } = await setup();
    const gate = Promise.withResolvers();
    const stop = new AbortController();
    const jobs = ['one', 'two'].map(name =>
      ctx.tasks.run(name, () => gate.promise, { signal: stop.signal })
    );
    const settled = Promise.allSettled(jobs);
    await running(ctx, 2);
    stop.abort();
    await settled;
    let ran = false;
    const waiting = ctx.tasks.run('three', () => {
      ran = true;
    });
    await later(30);
    assert.equal(ran, false);
    const busy = ctx.diagnostics.snapshot();
    assert.deepEqual([busy.running, busy.stalled, busy.queued], [0, 2, 1]);
    gate.resolve();
    await waiting;
    assert.equal(ctx.diagnostics.snapshot().stalled, 0);
  }
);

test(
  'abandoned jobs are limited across the app, and only for plugins that have some',
  { timeout: 60_000 },
  async () => {
    const { runtime, activate, ctx } = await setup({}, {}, [
      fixture(dependencyId, {}, { activate: ctx => ctx }),
    ]);
    let current = ctx;
    for (let i = 0; i < 4; i++) {
      const stuck = Promise.allSettled([
        current.tasks.run('one', never),
        current.tasks.run('two', never),
      ]);
      await running(current, 2);
      await runtime.enable(id, false);
      await stuck;
      await runtime.enable(id, true);
      current = await activate();
    }
    assert.equal(current.diagnostics.snapshot().stalled, 8);
    await assert.rejects(
      current.tasks.run('more', () => {}),
      code('busy')
    );
    const other = await runtime.activate(dependencyId);
    assert.equal(await other.tasks.run('fine', () => 1), 1);
  }
);

test(
  'names and options are checked before anything is queued',
  { timeout: 60_000 },
  async () => {
    const { ctx } = await setup();
    for (const name of ['Rebuild index', '', 'x'.repeat(161), 5]) {
      const job = ctx.tasks.run(name, assert.fail);
      assert.equal(ctx.diagnostics.snapshot().queued, 0);
      await assert.rejects(job, code('invalid'));
      await assert.rejects(
        ctx.diagnostics.measure(name, assert.fail),
        code('invalid')
      );
    }
    for (const options of [
      { timeoutMs: 0 },
      { timeoutMs: Infinity },
      { timeoutMs: '5' },
      { priority: 'high' },
    ]) {
      await assert.rejects(
        ctx.tasks.run('ok', assert.fail, options),
        code('invalid')
      );
    }
    assert.equal(await ctx.tasks.run('x'.repeat(160), () => 1), 1);
  }
);

test(
  'yield lets timers run, and cancelling ends a loop at its next yield',
  { timeout: 60_000 },
  async () => {
    const { ctx } = await setup();
    const stop = new AbortController();
    let fired;
    let steps = 0;
    const job = ctx.tasks.run(
      'loop',
      async (_, task) => {
        setTimeout(() => (fired = steps), 20);
        // Neither timer could end this loop if it never let them run.
        while (steps < 20_000) {
          block(1);
          steps++;
          if (steps === fired + 10) {
            setTimeout(() => stop.abort());
          }
          if (task.shouldYield()) {
            await task.yield();
          }
        }
      },
      { signal: stop.signal }
    );
    await assert.rejects(job, { name: 'AbortError' });
    await later();
    assert(fired > 0 && steps >= fired + 10 && steps < 20_000);
    assert.equal(ctx.diagnostics.snapshot().stalled, 0);
  }
);

test(
  'a job past its time limit is told to stop and rejects',
  { timeout: 60_000 },
  async () => {
    const { ctx } = await setup();
    let reason;
    await assert.rejects(
      ctx.tasks.run(
        'slow',
        signal =>
          new Promise((_, reject) => {
            signal.onabort = () => {
              reason = signal.reason;
              reject(reason);
            };
          }),
        { timeoutMs: 20 }
      ),
      code('timeout')
    );
    assert.equal(reason.code, 'timeout');
    assert.equal(await ctx.tasks.run('quick', () => 3, { timeoutMs: 20 }), 3);
  }
);

test(
  'work a user waits for starts before background jobs, even when both slots are taken',
  { timeout: 60_000 },
  async () => {
    const { ctx } = await setup();
    const gate = Promise.withResolvers();
    const order = [];
    const jobs = ['one', 'two'].map(name =>
      ctx.tasks.run(name, () => gate.promise)
    );
    await running(ctx, 2);
    jobs.push(ctx.tasks.run('background', () => order.push('background')));
    jobs.push(
      ctx.tasks.run('user', () => order.push('user'), { priority: 'user' })
    );
    await later(30);
    assert.deepEqual(order, ['user']);
    gate.resolve();
    await Promise.all(jobs);
    assert.deepEqual(order, ['user', 'background']);
  }
);

test('progress is visible while a job runs', { timeout: 60_000 }, async () => {
  const { ctx } = await setup();
  const gate = Promise.withResolvers();
  const job = ctx.tasks.run('index', (_, task) => {
    task.progress(3, 10);
    assert.throws(() => task.progress(-1), code('invalid'));
    return gate.promise;
  });
  await running(ctx, 1);
  const [status] = ctx.diagnostics.snapshot().tasks;
  assert.equal(status.name, 'index');
  assert.equal(status.state, 'running');
  assert.deepEqual([status.done, status.total], [3, 10]);
  gate.resolve();
  await job;
  assert.deepEqual(ctx.diagnostics.snapshot().tasks, []);
});

test(
  'synchronous work can be measured without losing its result or its error',
  { timeout: 60_000 },
  async () => {
    const { ctx } = await setup();
    const { measureSync, start, snapshot } = ctx.diagnostics;
    assert.equal(
      measureSync('sum', () => {
        block(5);
        return 42;
      }),
      42
    );
    const failure = new Error('stop');
    assert.throws(
      () =>
        measureSync('sum', () => {
          throw failure;
        }),
      error => error === failure
    );
    const stop = start('step');
    block(5);
    stop();
    stop();
    const { timings } = snapshot();
    const sum = timings.find(item => item.name === 'custom:sum');
    assert.deepEqual([sum.count, sum.errors], [2, 1]);
    assert(
      sum.maxMs >= 5 && sum.totalMs >= sum.maxMs && sum.lastMs < sum.maxMs
    );
    const step = timings.find(item => item.name === 'custom:step');
    assert.equal(step.count, 1);
    assert(step.lastMs >= 5);
  }
);

test(
  'time that blocks the page is separate from time spent waiting',
  { timeout: 60_000 },
  async () => {
    const { ctx } = await setup();
    await ctx.diagnostics.measure('fetch', async () => {
      block(5);
      await later(60);
    });
    const item = ctx.diagnostics
      .snapshot()
      .timings.find(({ name }) => name === 'custom:fetch');
    assert(item.maxBlockedMs >= 5);
    assert(item.lastMs - item.maxBlockedMs >= 55, JSON.stringify(item));
  }
);

test(
  'slow slots, listeners, services and startup steps have their own series',
  { timeout: 60_000 },
  async () => {
    const slots = [{ id: `${id}.words`, slot: 'doc.sidebar', title: 'Words' }];
    const { runtime, ctx } = await setup(
      {
        configure() {},
        activate(ctx) {
          ctx.ui.slots.register(`${id}.words`, () => {
            block(5);
            return { dispose() {} };
          });
          ctx.search.registerContentProvider(() => 'text');
          return Object.assign(ctx, { add: value => value + 1 });
        },
      },
      { contributes: { slots } },
      [
        fixture(
          dependencyId,
          { optionalDependencies: { [id]: '*' } },
          { activate: ctx => ctx }
        ),
      ]
    );
    const series = name =>
      ctx.diagnostics.snapshot().timings.find(item => item.name === name);
    [...runtime.slots.values()][0].fn({}, {});
    assert(series(`slot:${id}.words`).maxBlockedMs >= 5);
    ctx.docs.onDidChangeActive(() => block(5));
    runtime.binding.activeChanged.emit();
    assert(series('event:docs.active').maxBlockedMs >= 5);
    const other = await runtime.activate(dependencyId);
    assert.equal(await other.plugins.call(id, 'add', 1), 2);
    assert.equal(series('service:add').count, 1);
    assert.equal([...runtime.providers][0].fn({}), 'text');
    assert.equal(series('search:content').count, 1);
    assert.equal(series('configure').count, 1);
  }
);

test(
  'the snapshot names what a plugin did not release',
  { timeout: 60_000 },
  async () => {
    const { ctx } = await setup();
    const { resources } = ctx.diagnostics.snapshot();
    for (let i = 0; i < 3; i++) {
      const kept = ctx.docs.onDidChangeActive(() => {});
      const released = ctx.workspaces.onDidOpen(() => {});
      released.dispose();
      assert(kept);
    }
    ctx.onDispose(() => {}, 'timer');
    ctx.subscriptions.push({ dispose() {} });
    const after = ctx.diagnostics.snapshot();
    assert.deepEqual(after.resources, {
      ...resources,
      'event:docs.active': 3,
      'onDispose:timer': 1,
      subscriptions: 1,
    });
    assert.equal(
      after.subscriptions,
      Object.values(after.resources).reduce((a, b) => a + b, 0)
    );
  }
);

test(
  'what the host registers for a plugin is counted apart from its own',
  { timeout: 60_000 },
  async () => {
    const command = `${id}.go`;
    const { ctx } = await setup(
      {},
      { contributes: { commands: [{ id: command, title: 'Go' }] } }
    );
    ctx.commands.register(command, () => {});
    const { resources } = ctx.diagnostics.snapshot();
    assert.deepEqual(Object.keys(resources).sort(), [
      'command',
      'host:command',
    ]);
  }
);

test(
  'a growing number of registrations is reported once per level',
  { timeout: 60_000 },
  async t => {
    const { ctx } = await setup();
    const warn = t.mock.method(console, 'warn', () => {});
    for (let i = 0; i < 600; i++) {
      ctx.docs.onDidChangeActive(() => {});
    }
    assert.equal(warn.mock.callCount(), 1);
    assert.equal(warn.mock.calls[0].arguments[1]['event:docs.active'], 500);
  }
);
