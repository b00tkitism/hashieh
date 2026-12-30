import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';

import { build } from 'esbuild';
import { chromium, webkit } from 'playwright';

// Threads, module loading and Web Locks exist only in a browser. Check the
// host against the SDK's worker helper and against several real pages.
const args = process.argv.slice(2);
const sdk = args.find(arg => !arg.startsWith('--'));
assert(sdk, 'Pass the root of the extensions repository');
const src = resolve(import.meta.dirname, '../src');

async function bundle(contents, resolveDir) {
  const { outputFiles } = await build({
    stdin: { contents, resolveDir, loader: 'ts' },
    bundle: true,
    format: 'esm',
    write: false,
  });
  return outputFiles[0].text;
}
const page = await bundle(
  `export { pluginAssets } from './assets';
   export { Lifetime } from './lifetime';
   export { schedules } from './schedule';
   export { TaskQueue } from './tasks';
   export { Timings } from './timings';
   export { WorkspaceBinding } from './workspace';
   export { Doc } from 'yjs';`,
  src
);
const api = join(sdk, 'packages/api');
/** A worker that does something before it serves calls. */
const starting = first =>
  bundle(
    `import { serveWorker } from './worker.js';
     ${first}
     serveWorker({ size: ([data]) => data.byteLength });`,
    api
  );
const load = bytes =>
  `await WebAssembly.instantiate(new Uint8Array([${bytes}]));`;
const starts = {
  slow: await starting('await new Promise(done => setTimeout(done, 200));'),
  wasm: await starting(load([0, 97, 115, 109, 1, 0, 0, 0])),
  rejected: await starting(load([1, 2, 3])),
  rejectedLater: await starting(
    `await new Promise((_, fail) => setTimeout(fail, 100, new Error('no')));`
  ),
  unrelated: await starting(
    `setTimeout(() => { throw new Error('unrelated'); });
     await new Promise(done => setTimeout(done, 200));`
  ),
};
const worker = await bundle(
  `import { serveWorker } from './worker.js';
   addEventListener('message', ({ data }) => {
     if (data === 'ping') postMessage('pong');
   });
   serveWorker({
     add: ([a, b]) => a + b,
     fail() { throw Object.assign(new TypeError('no'), { code: 'nope' }); },
     async count([total], { signal, progress, transfer }) {
       for (let i = 1; i <= total && !signal.aborted; i++) {
         progress(i);
         await new Promise(resolve => setTimeout(resolve, 5));
       }
       if (signal.aborted) postMessage('stopped');
       const buffer = new ArrayBuffer(16);
       transfer([buffer]);
       return buffer;
     },
     crash() { setTimeout(() => { throw new Error('boom'); }); return new Promise(() => {}); },
   });`,
  api
);

const server = createServer((request, response) => {
  const { url } = request;
  if (url === '/never') {
    return;
  }
  if (url === '/broken') {
    request.destroy();
    return;
  }
  const script = url === '/host.js';
  response.setHeader('content-type', script ? 'text/javascript' : 'text/html');
  const send = () =>
    response.end(script ? page : '<!doctype html><title>Host</title>');
  setTimeout(send, url === '/slow' ? 500 : 0);
});
await new Promise(ready => server.listen(0, '127.0.0.1', ready));
const engine = args.includes('--webkit') ? webkit : chromium;
const browser = await engine.launch();
const context = await browser.newContext();

async function open(path = '/') {
  const tab = await context.newPage();
  await tab.goto(`http://127.0.0.1:${server.address().port}${path}`);
  await prepare(tab);
  return tab;
}

/** Also needed after a reload. */
async function prepare(tab) {
  await tab.evaluate(
    async ([worker, starts]) => {
      const host = await import('/host.js');
      const manifest = { id: 'org.example.test' };
      const timings = new host.Timings();
      const lifetime = new host.Lifetime(timings, manifest.id);
      const type = 'text/javascript';
      const assets = new Map([
        ['dist/worker.js', new Blob([worker], { type })],
        ['assets/broken.js', new Blob(['syntax error here'], { type })],
        ['assets/silent.js', new Blob(['self.onmessage = () => {}'], { type })],
        ...Object.entries(starts).map(([name, code]) => [
          `dist/workers/${name}.js`,
          new Blob([code], { type }),
        ]),
      ]);
      const { createWorker } = host.pluginAssets(
        { manifest, lifetime, source: { assets } },
        () => lifetime.assertActive()
      );
      const binding = new host.WorkspaceBinding();
      binding.set({
        id: 'notes',
        rootYDoc: new host.Doc(),
        docCollection: {
          docs: new Map(),
          slots: {
            docListUpdated: { subscribe: () => ({ unsubscribe() {} }) },
          },
        },
      });
      const { run, runScheduled } = new host.TaskQueue(timings, {
        total: 0,
      }).context(lifetime);
      const tasks = host.schedules({
        id: manifest.id,
        account: () => 'user',
        binding,
        lifetime,
        run: runScheduled,
        storage: () => ({
          get: key => JSON.parse(localStorage.getItem(key)) ?? undefined,
          set: (key, value) => localStorage.setItem(key, JSON.stringify(value)),
        }),
      });
      const outcome = promise =>
        promise.then(
          value => ({ value }),
          ({ name, code, message }) => ({ name, code, message })
        );
      Object.assign(window, { createWorker, lifetime, run, tasks, outcome });
      window.runs = 0;
    },
    [worker, starts]
  );
}

try {
  const first = await open();
  const results = await first.evaluate(async () => {
    const worker = createWorker('dist/worker.js');
    const own = [];
    worker.onmessage = ({ data }) => own.push(data);
    const steps = [];
    const sum = await worker.call('add', [2, 3]);
    const counted = await worker.call('count', [3], {
      onProgress: value => steps.push(value),
    });
    worker.postMessage('ping');
    const stop = new AbortController();
    const cancelled = await outcome(
      worker.call('count', [1e6], {
        signal: stop.signal,
        onProgress: value => value === 2 && stop.abort(),
      })
    );
    while (!own.includes('stopped')) {
      await new Promise(done => setTimeout(done, 5));
    }
    const failed = await outcome(worker.call('fail'));
    const unknown = await outcome(worker.call('missing'));
    const crashed = await outcome(worker.call('crash'));
    const alive = await worker.call('add', [1, 1]);
    const waiting = outcome(worker.call('count', [1e6]));
    worker.terminate();
    const broken = createWorker('assets/broken.js');
    const unloaded = await outcome(broken.call('add', [1, 1]));
    broken.dispose();
    return {
      sum,
      bytes: counted.byteLength,
      steps,
      own,
      cancelled: cancelled.name,
      failed,
      unknown: unknown.code,
      crashed: crashed.code,
      alive,
      terminated: (await waiting).code,
      unloaded: unloaded.code,
      left: lifetime.resources().worker,
    };
  });
  assert.deepEqual(results, {
    sum: 5,
    bytes: 16,
    steps: [1, 2, 3],
    own: ['pong', 'stopped'],
    cancelled: 'AbortError',
    failed: { name: 'TypeError', code: 'nope', message: 'no' },
    unknown: 'not_found',
    crashed: 'unavailable',
    alive: 2,
    terminated: 'closed',
    unloaded: 'unavailable',
    left: undefined,
  });
  console.log('Workers: calls, progress, cancelling and crashes');

  const started = await first.evaluate(async names => {
    const results = {};
    for (const name of names) {
      const worker = createWorker(`dist/workers/${name}.js`);
      const size = bytes =>
        outcome(
          worker.call('size', [new ArrayBuffer(bytes)], { timeoutMs: 5000 })
        );
      const first = await size(4);
      await new Promise(done => setTimeout(done, 300));
      const second = await size(8);
      results[name] = [first, second].map(({ value, code }) => value ?? code);
      worker.terminate();
    }
    return results;
  }, Object.keys(starts));
  assert.deepEqual(started, {
    slow: [4, 8],
    wasm: [4, 8],
    rejected: ['unavailable', 'unavailable'],
    rejectedLater: ['unavailable', 'unavailable'],
    unrelated: ['unavailable', 8],
  });
  console.log('Workers: calls wait for a slow start and report a failed one');

  const stalled = await first.evaluate(async () => {
    const silent = createWorker('assets/silent.js');
    const active = createWorker('dist/worker.js');
    try {
      const stop = new AbortController();
      const pending = Array.from({ length: 64 }, () =>
        outcome(silent.call('hold', [], { signal: stop.signal }))
      );
      const data = new ArrayBuffer(16);
      const full = await outcome(
        silent.call('extra', [data], { transfer: [data], timeoutMs: 2000 })
      );
      const first = await active.call('add', [1, 2]);
      stop.abort();
      const cancelled = (await Promise.all(pending)).every(
        result => result.name === 'AbortError'
      );
      const expired = await outcome(
        silent.call('retry', [], { timeoutMs: 20 })
      );
      silent.dispose();
      const second = await active.call('add', [2, 3]);
      return [
        first,
        full.code,
        data.byteLength,
        cancelled,
        expired.code,
        second,
      ];
    } finally {
      silent.dispose();
      active.dispose();
    }
  });
  assert.deepEqual(stalled, [3, 'limit', 16, true, 'timeout', 5]);
  console.log('Z17 silent worker bounds, cancellation, retry and healthy peer');

  const longest = await first.evaluate(async () => {
    let last = performance.now();
    let gap = 0;
    const timer = setInterval(() => {
      gap = Math.max(gap, performance.now() - last);
      last = performance.now();
    }, 1);
    await run('loop', async (_, task) => {
      const end = performance.now() + 500;
      while (performance.now() < end) {
        const step = performance.now() + 1;
        while (performance.now() < step);
        if (task.shouldYield()) {
          await task.yield();
        }
      }
    });
    clearInterval(timer);
    return gap;
  });
  assert(longest < 250, `Timers waited ${longest} ms during a 500 ms loop`);
  console.log(`Tasks: timers waited at most ${Math.round(longest)} ms`);

  const second = await open();
  const start = () => {
    tasks.every('sync', { minutes: 60, runOnStart: true }, () => {
      window.runs++;
    });
  };
  const runs = tab => tab.evaluate(() => window.runs);
  await first.evaluate(start);
  await first.waitForFunction(() => window.runs === 1);
  await second.evaluate(start);
  await second.waitForTimeout(1500);
  assert.deepEqual([await runs(first), await runs(second)], [1, 0]);

  await first.evaluate(() => {
    window.held = tasks.exclusive('sync', () => new Promise(() => {}));
  });
  await second.evaluate(() => {
    window.entered = false;
    tasks.exclusive('sync', () => {
      window.entered = true;
    });
  });
  await second.waitForTimeout(300);
  assert.equal(await second.evaluate(() => window.entered), false);

  // Pretend that the last run was two hours ago, then close its window.
  await second.evaluate(() => {
    const key = 'notes:sync';
    const saved = JSON.parse(localStorage.getItem(key));
    localStorage.setItem(
      key,
      JSON.stringify({ ...saved, at: saved.at - 2 * 60 * 60_000 })
    );
  });
  await first.close();
  await second.waitForFunction(() => window.entered && window.runs === 1);
  console.log('Schedules: one window at a time, taken over when it closes');

  // The first page keeps working after its schedule was stopped.
  const third = await open();
  await second.evaluate(() => {
    const options = { minutes: 60, runOnStart: true };
    window.slow = tasks.every('slow', options, () => {
      window.started = true;
      return new Promise(resolve => {
        window.finish = resolve;
      });
    });
  });
  await second.waitForFunction(() => window.started);
  await third.evaluate(() => {
    localStorage.setItem(
      'notes:slow',
      JSON.stringify({ at: 0, failures: 0, waitMs: 0 })
    );
    tasks.every('slow', { minutes: 60 }, () => {
      window.runs++;
    });
  });
  await second.evaluate(() => slow.dispose());
  await third.waitForTimeout(500);
  assert.equal(await runs(third), 0);
  await second.evaluate(() => finish());
  await third.waitForFunction(() => window.runs === 1);
  console.log('Schedules: a stopped run keeps its lock until it ends');

  const restarted = await third.evaluate(async () => {
    let count = 0;
    for (let i = 1; i <= 20; i++) {
      const schedule = await new Promise(resolve => {
        const own = tasks.every(
          'again',
          { minutes: 60, runOnStart: true },
          () => {
            count++;
            setTimeout(resolve, 0, own);
          }
        );
        setTimeout(resolve, 3000, own);
      });
      schedule.dispose();
    }
    return count;
  });
  assert.equal(restarted, 20);
  console.log('Schedules: runOnStart after each restart in one window');

  // The browser ends the request of a page that goes away with an error.
  const request = ([name, url]) => {
    window.runs = 0;
    tasks.every(name, { minutes: 60, runOnStart: true }, async signal => {
      window.runs++;
      await fetch(url, { signal });
    });
  };
  const reloads = {
    browser: tab => tab.reload(),
    code: async tab => {
      await Promise.all([
        tab.waitForEvent('load'),
        tab.evaluate(() => void setTimeout(() => location.reload())),
      ]);
    },
  };
  for (const path of ['/', '/slow']) {
    for (const [kind, reload] of Object.entries(reloads)) {
      const tab = await open(path);
      const name = `request.${kind}.${path.slice(1)}`;
      for (let load = 0; load < 5; load++) {
        await tab.evaluate(request, [name, '/never']);
        await tab.waitForFunction(() => window.runs === 1);
        await tab.waitForTimeout(100);
        await reload(tab);
        await prepare(tab);
        const saved = await tab.evaluate(
          key => JSON.parse(localStorage.getItem(key)),
          `notes:${name}`
        );
        assert.deepEqual(
          [saved.unfinished, saved.failures, saved.crashes],
          [true, 0, 0],
          `${name}, load ${load}`
        );
      }
      await tab.close();
    }
  }
  const failing = await open();
  for (const expected of [1, 0]) {
    await failing.evaluate(request, ['broken', '/broken']);
    await failing.waitForTimeout(1500);
    assert.equal(await runs(failing), expected);
    await failing.reload();
    await prepare(failing);
  }
  console.log('Schedules: a reload during a request is no failure');

  // A page that a run froze can only be closed.
  const counted = () =>
    third.evaluate(() => Number(localStorage.getItem('freezes')));
  for (const expected of [1, 2, 2, 2]) {
    const tab = await open();
    await tab.evaluate(() => {
      tasks.every('freeze', { minutes: 60, runOnStart: true }, () => {
        const freezes = Number(localStorage.getItem('freezes'));
        localStorage.setItem('freezes', freezes + 1);
        for (;;);
      });
    });
    await third.waitForTimeout(1500);
    assert.equal(await counted(), expected);
    await tab.close();
    // WebKit takes some seconds to end it. Until then it holds the lock.
    await third.evaluate(async () => {
      const isHeld = async () =>
        (await navigator.locks.query()).held.some(({ name }) =>
          name.includes('"freeze"')
        );
      while (await isHeld()) {
        await new Promise(done => setTimeout(done, 100));
      }
    });
  }
  console.log('Schedules: a run that freezes the page is not always repeated');
} finally {
  await browser.close();
  server.close();
}
