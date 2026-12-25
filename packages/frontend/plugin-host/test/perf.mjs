// What enabled plugins cost a built web app: start, idle load and memory.
//
//   yarn affine @affine/web build && node packages/frontend/plugin-host/test/perf.mjs
//
// 0, 1 and 7 generated plugins, cold and warm, on a desktop page and on a
// throttled phone-sized one. Every other repetition runs the counts in reverse
// order. Limits compare with the run without plugins, so that they hold on a
// slower machine; the script fails when one is exceeded.
//
// AFFINE_PERF_WEB     directory of the build (default apps/web/dist)
// AFFINE_PERF_REPS    boots per combination (default 5)
// AFFINE_PERF_IDLE_MS idle window (default 60000)
// AFFINE_PERF_REPORT  also write the results to this JSON file
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { extname, join, resolve, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { chromium } from 'playwright';

import { catalogEntry, savedApproval } from './catalog-fixture.mjs';

const root = resolve(import.meta.dirname, '../../../..');
const dist = resolve(
  process.env.AFFINE_PERF_WEB ?? join(root, 'packages/frontend/apps/web/dist')
);
const origin = 'https://localhost:33217';
const reps = Number(process.env.AFFINE_PERF_REPS ?? 5);
const idleMs = Number(process.env.AFFINE_PERF_IDLE_MS ?? 60_000);
const counts = [0, 1, 7];
const switches = 20;

/**
 * What 7 plugins may add to the median of the run without any. A cold phone
 * has to download every file first.
 */
const limits = {
  desktop: {
    cold: { fcp: 800, ready: 800 },
    warm: { fcp: 400, ready: 600 },
  },
  phone: {
    cold: { fcp: 6000, ready: 6000 },
    warm: { fcp: 1500, ready: 1500 },
  },
  idleTaskMs: 1500,
  heapMB: 25,
  switchGrowthMB: 8,
};

const profiles = {
  desktop: { viewport: { width: 1280, height: 800 }, cpu: 1 },
  // Delays come from the route, which also serves the app, so that the
  // browser's network emulation cannot be used.
  phone: {
    viewport: { width: 412, height: 915 },
    cpu: 4,
    latencyMs: 150,
    bytesPerMs: 200,
  },
};

const bytes = (length, seed) =>
  Uint8Array.from(
    { length },
    (_, index) => (index * 31 + seed * 17 + (index >> 8)) % 256
  );

/** A renderer of about `size` bytes that says when it was imported. */
function renderer(id, size, { configure, command }) {
  const table = Array.from(
    { length: Math.ceil(size / 40) },
    (_, index) => `['${id}-${index}', ${index}]`
  ).join(',\n');
  return `
(window.__perf ??= {})[${JSON.stringify(id)}] = { imported: performance.now() };
const table = new Map([${table}]);
${configure ? 'export function configure() {}' : ''}
export function activate(ctx) {
  const seen = window.__perf[${JSON.stringify(id)}];
  seen.activated = performance.now();
  seen.size = table.size;
  ${command ? `ctx.commands.register(${JSON.stringify(command)}, () => {});` : ''}
  setTimeout(() => (seen.timings = ctx.diagnostics.snapshot().timings), 200);
}
`;
}

/** The mix of the real plugins: each activation event, and large files. */
const kinds = [
  { activation: ['onWorkspace'], asset: 500_000 },
  { activation: ['onStartup'] },
  { activation: ['onDoc'] },
  { command: true },
  { command: true, lazy: 2_000_000 },
  { activation: ['onStartup'], configure: true },
  { activation: ['onWorkspace'], asset: 300_000 },
];

function buildPlugins(count) {
  return kinds.slice(0, count).map((kind, index) => {
    const id = `org.example.perf${index}`;
    const command = kind.command ? `perf${index}.run` : undefined;
    const manifest = JSON.stringify({
      id,
      name: `Perf ${index}`,
      version: '1.0.0',
      sdkVersion: '1.0.0',
      tier: 'stable',
      platforms: ['web'],
      main: 'dist/renderer.js',
      activation: kind.activation ?? [],
      ...(kind.lazy && { lazyAssets: ['assets/model.bin'] }),
      contributes: {
        commands: command ? [{ id: command, title: command }] : [],
      },
    });
    const files = {
      'affine-plugin.json': manifest,
      'dist/renderer.js': renderer(id, 100_000, { ...kind, command }),
      ...(kind.asset && { 'assets/data.bin': bytes(kind.asset, index) }),
      ...(kind.lazy && { 'assets/model.bin': bytes(kind.lazy, index) }),
    };
    return { id, kind, files, entry: catalogEntry(id, files) };
  });
}

const types = {
  '.js': 'text/javascript',
  '.json': 'application/json',
};

async function open(browser, profile, plugins) {
  const { viewport, cpu, latencyMs = 0, bytesPerMs } = profiles[profile];
  const context = await browser.newContext({
    viewport,
    ignoreHTTPSErrors: true,
    serviceWorkers: 'block',
  });
  const requests = [];
  const errors = [];
  await context.addInitScript(
    ({ approvals, origin }) => {
      localStorage.setItem('disableSharedWorker', 'true');
      localStorage.setItem('app_config', '{"onBoarding":false}');
      localStorage.setItem(
        'extensions:local:affine:trusted-plugin-server',
        origin
      );
      for (const [id, approval] of approvals) {
        localStorage.setItem(`extensions:local:enabled:${id}`, approval);
      }
      const marks = (window.__marks = { writes: 0 });
      const { transaction } = IDBDatabase.prototype;
      IDBDatabase.prototype.transaction = function (stores, mode, ...rest) {
        if (mode === 'readwrite') {
          marks.writes++;
        }
        return transaction.call(this, stores, mode, ...rest);
      };
      const ready = new MutationObserver(() => {
        if (
          document.querySelector(
            '[data-testid="app-sidebar"], affine-page-root, affine-edgeless-root'
          )
        ) {
          marks.ready = performance.now();
          ready.disconnect();
        }
      });
      ready.observe(document, { childList: true, subtree: true });
    },
    {
      origin,
      approvals: plugins.map(({ id, entry }) => [
        id,
        savedApproval(origin, entry),
      ]),
    }
  );
  await context.route(/^https?:/, async route => {
    const url = new URL(route.request().url());
    const { pathname } = url;
    if (url.origin !== origin) {
      return route.abort();
    }
    requests.push(pathname);
    let response;
    if (pathname === '/api/auth/session') {
      response = { json: {} };
    } else if (pathname.startsWith('/api/') || pathname === '/graphql') {
      response = { status: 404 };
    } else if (pathname === '/plugins/index.json') {
      response = { json: plugins.map(({ entry }) => entry) };
    } else if (pathname.startsWith('/plugins/')) {
      const [, , id, ...file] = pathname.split('/');
      const name = file.join('/');
      const body = plugins.find(plugin => plugin.id === id)?.files[name];
      response = body
        ? {
            body: Buffer.from(body),
            contentType: types[extname(name)] ?? 'application/octet-stream',
          }
        : { status: 404 };
    } else {
      const file = resolve(
        dist,
        '.' + (extname(pathname) ? pathname : '/index.html')
      );
      if (!file.startsWith(dist + sep)) {
        return route.abort();
      }
      response = { path: file };
    }
    if (latencyMs) {
      // The app's own files are cached by a phone; its plugins' are not.
      const size = pathname.startsWith('/plugins/')
        ? (response.body?.length ?? 0)
        : 0;
      await delay(latencyMs + size / bytesPerMs);
    }
    await route.fulfill(response).catch(() => {});
  });
  const page = await context.newPage();
  page.on('pageerror', error => errors.push(error.message.slice(0, 300)));
  const session = await context.newCDPSession(page);
  await session.send('Emulation.setCPUThrottlingRate', { rate: cpu });
  await session.send('Performance.enable');
  return { context, page, session, requests, errors };
}

/** Plugins that start by themselves, and those that have to be imported. */
const started = plugins =>
  plugins.filter(({ kind }) => kind.activation).map(({ id }) => id);

async function boot(run, plugins, load) {
  const { page, errors } = run;
  run.requests.length = 0;
  await load();
  try {
    await page.waitForFunction(() => window.__marks?.ready, null, {
      timeout: 90_000,
    });
  } catch (error) {
    console.error(
      errors,
      await page
        .evaluate(() => document.body.innerText.slice(0, 300))
        .catch(String)
    );
    throw error;
  }
  // A start that ran out of time leaves plugins for the next one.
  await page
    .waitForFunction(
      ids => ids.every(id => window.__perf?.[id]?.timings),
      started(plugins),
      { timeout: 30_000 }
    )
    .catch(() => {});
  await page.waitForFunction(
    () => performance.getEntriesByName('first-contentful-paint').length
  );
  return page.evaluate(() => {
    const [paint] = performance.getEntriesByName('first-contentful-paint');
    const seen = window.__perf ?? {};
    return {
      fcp: paint.startTime,
      ready: window.__marks.ready,
      imported: Object.keys(seen),
      activated: Object.keys(seen).filter(id => seen[id].activated),
      plugins: Object.fromEntries(
        Object.entries(seen).map(([id, { timings = [] }]) => [
          id,
          Object.fromEntries(timings.map(t => [t.name, t.totalMs])),
        ])
      ),
    };
  });
}

/** Wait until nothing is downloaded any more, as before a later visit. */
async function settle({ requests }) {
  let seen;
  do {
    seen = requests.filter(path => path.startsWith('/plugins/')).length;
    await delay(2000);
  } while (seen !== requests.filter(p => p.startsWith('/plugins/')).length);
}

async function heap({ session }) {
  await session.send('HeapProfiler.collectGarbage');
  await session.send('HeapProfiler.collectGarbage');
  const { usedSize } = await session.send('Runtime.getHeapUsage');
  return usedSize / 1e6;
}

async function metric({ session }, name) {
  const { metrics } = await session.send('Performance.getMetrics');
  return metrics.find(item => item.name === name)?.value ?? 0;
}

async function idle(run) {
  const { page, requests } = run;
  // What the start queued is not idle load.
  await delay(Math.min(5000, idleMs));
  const writes = await page.evaluate(() => window.__marks.writes);
  const task = await metric(run, 'TaskDuration');
  requests.length = 0;
  await delay(idleMs);
  return {
    taskMs: ((await metric(run, 'TaskDuration')) - task) * 1000,
    requests: requests.length,
    pluginRequests: requests.filter(path => path.startsWith('/plugins/'))
      .length,
    writes: (await page.evaluate(() => window.__marks.writes)) - writes,
  };
}

async function currentWorkspace(page, not, timeout = 60_000) {
  const handle = await page.waitForFunction(
    not => {
      const id = location.pathname.match(/^\/workspace\/([^/]+)/)?.[1];
      return id && id !== not && window.currentWorkspace?.id === id && id;
    },
    not,
    { timeout }
  );
  return handle.jsonValue();
}

async function memory(run) {
  const { page } = run;
  const first = await currentWorkspace(page);
  await page.getByTestId('app-sidebar').getByTestId('workspace-name').click();
  await page.getByTestId('new-workspace').click();
  await page.getByTestId('create-workspace-input').fill('Second');
  await page.getByTestId('server-selector-trigger').click();
  await page
    .getByTestId('server-selector-list')
    .getByTestId('local')
    .click({ delay: 50 });
  await page
    .getByTestId('create-workspace-create-button')
    .click({ delay: 500 });
  const second = await currentWorkspace(page, first);
  // AFFiNE's own view history and browser history follow each other (see
  // workbench/view/browser-adapter.ts in core), so that now and then it takes
  // the address back to the workspace before. Then the switch is asked again.
  const show = async id => {
    const before = id === first ? second : first;
    for (let again = 0; ; again++) {
      await page.evaluate(id => {
        history.pushState(null, '', `/workspace/${id}/all`);
        dispatchEvent(new PopStateEvent('popstate'));
      }, id);
      try {
        await currentWorkspace(page, before, 10_000);
        break;
      } catch (error) {
        if (error.name !== 'TimeoutError') {
          throw error;
        }
        if (again === 3) {
          throw new Error(
            `Workspace ${id} did not show, also not after asking 3 more times`,
            { cause: error }
          );
        }
        console.log(
          `Workspace ${id} did not show in 10 s, asking again (${again + 1}/3)`
        );
      }
    }
    await delay(300);
  };
  // One round fills the caches that stay.
  await show(first);
  await show(second);
  const sizes = [await heap(run)];
  for (let round = 0; round < 2; round++) {
    for (let index = 0; index < switches; index++) {
      await show(index % 2 ? second : first);
    }
    sizes.push(await heap(run));
  }
  const growth = [sizes[1] - sizes[0], sizes[2] - sizes[1]];
  return {
    heapMB: sizes[1],
    // What the browser keeps for a while comes and goes, by 10 MB in either
    // direction. A leak grows in both rounds.
    switchGrowthMB: Math.min(...growth),
    laterGrowthMB: growth[1],
    nodes: await metric(run, 'Nodes'),
    listeners: await metric(run, 'JSEventListeners'),
  };
}

function summary(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const at = q => Math.round(sorted[Math.ceil(sorted.length * q) - 1]);
  return { median: at(0.5), p95: at(0.95) };
}

const browser = await chromium.launch({
  args: ['--ignore-certificate-errors'],
});
/** GitHub shows its log only to who is signed in, but this to everyone. */
function annotate(text) {
  if (process.env.GITHUB_ACTIONS) {
    const line = text.slice(0, 3000).replaceAll('%', '%25');
    console.log(`::error title=perf::${line.replaceAll('\n', '%0A')}`);
  }
}
process.on('uncaughtExceptionMonitor', error =>
  annotate(String(error?.stack ?? error))
);

const report = { starts: {}, idle: {}, memory: {} };
const samples = new Map();
const failures = [];
try {
  for (let rep = 0; rep < reps; rep++) {
    for (const count of rep % 2 ? counts.toReversed() : counts) {
      const plugins = buildPlugins(count);
      for (const profile of Object.keys(profiles)) {
        const run = await open(browser, profile, plugins);
        try {
          for (const cache of ['cold', 'warm']) {
            if (cache === 'warm') {
              await settle(run);
            }
            const result = await boot(run, plugins, () =>
              cache === 'cold'
                ? run.page.goto(origin + '/', { waitUntil: 'commit' })
                : run.page.reload({ waitUntil: 'commit' })
            );
            const key = `${profile} ${cache} ${count}`;
            samples.set(key, [...(samples.get(key) ?? []), result]);
            const late = started(plugins).filter(
              id => !result.activated.includes(id)
            );
            if (late.length) {
              console.log(`${key}: not started: ${late}`);
              // Only a phone that downloads everything may run out of time.
              if (profile !== 'phone' || cache !== 'cold') {
                failures.push(`${key}: did not start ${late}`);
              }
            }
            // A plugin that only has a command waits until it runs.
            const unused = plugins.filter(
              ({ kind, id }) => kind.command && result.imported.includes(id)
            );
            if (cache === 'warm' && unused.length) {
              failures.push(
                `${key}: imported ${unused.map(({ id }) => id)} unasked`
              );
            }
          }
          if (rep === 0 && profile === 'desktop') {
            report.idle[count] = await idle(run);
            report.memory[count] = await memory(run);
          }
          assert.deepEqual(run.errors, [], `${profile} with ${count} plugins`);
        } finally {
          await run.context.close();
        }
      }
    }
    console.log(`repetition ${rep + 1}/${reps} done`);
  }
} finally {
  await browser.close();
}

for (const [key, results] of samples) {
  const plugins = {};
  for (const id of Object.keys(results[0].plugins)) {
    plugins[id] = {};
    for (const name of Object.keys(results[0].plugins[id])) {
      plugins[id][name] = summary(
        results.map(({ plugins }) => plugins[id]?.[name] ?? 0)
      );
    }
  }
  report.starts[key] = {
    fcp: summary(results.map(({ fcp }) => fcp)),
    ready: summary(results.map(({ ready }) => ready)),
    plugins,
  };
}

const check = (label, added, limit) => {
  if (added > limit) {
    failures.push(
      `${label}: 7 plugins add ${Math.round(added)}, over ${limit}`
    );
  }
};
for (const profile of Object.keys(profiles)) {
  for (const cache of ['cold', 'warm']) {
    for (const name of ['fcp', 'ready']) {
      const median = count =>
        report.starts[`${profile} ${cache} ${count}`][name].median;
      check(
        `${profile} ${cache} ${name} ms`,
        median(7) - median(0),
        limits[profile][cache][name]
      );
    }
  }
}
check(
  'idle task ms',
  report.idle[7].taskMs - report.idle[0].taskMs,
  limits.idleTaskMs
);
check('idle plugin requests', report.idle[7].pluginRequests, 0);
check(
  'heap MB',
  report.memory[7].heapMB - report.memory[0].heapMB,
  limits.heapMB
);
check(
  `heap growth over ${switches} workspace switches, MB`,
  // An app that got smaller without plugins says nothing about them.
  report.memory[7].switchGrowthMB -
    Math.max(0, report.memory[0].switchGrowthMB),
  limits.switchGrowthMB
);

console.table(
  Object.fromEntries(
    Object.entries(report.starts).map(([key, { fcp, ready }]) => [
      key,
      {
        'fcp median': fcp.median,
        'fcp p95': fcp.p95,
        'ready median': ready.median,
        'ready p95': ready.p95,
      },
    ])
  )
);
console.log('Per plugin, 7 enabled, milliseconds (median/p95):');
for (const [key, { plugins }] of Object.entries(report.starts)) {
  if (key.endsWith(' 7')) {
    console.log(
      key,
      Object.entries(plugins)
        .map(
          ([id, timings]) =>
            `${id.split('.').at(-1)}: ` +
            Object.entries(timings)
              .map(([name, { median, p95 }]) => `${name} ${median}/${p95}`)
              .join(', ')
        )
        .join('; ')
    );
  }
}
console.log(`Idle for ${idleMs / 1000} s:`);
console.table(report.idle);
console.log(`Memory after ${switches} workspace switches:`);
console.table(report.memory);
if (process.env.AFFINE_PERF_REPORT) {
  await writeFile(
    process.env.AFFINE_PERF_REPORT,
    JSON.stringify({ reps, idleMs, ...report }, null, 2)
  );
}
if (failures.length) {
  console.error(failures.join('\n'));
  annotate(failures.join('\n'));
  process.exitCode = 1;
}
