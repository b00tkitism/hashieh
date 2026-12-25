import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { build } from 'esbuild';
import { chromium, webkit } from 'playwright';

// A page that hangs, reloads itself or has a second window needs a browser.
// Each case runs the real host with real storage, locks and navigation.
const src = resolve(import.meta.dirname, '../src');
const { outputFiles } = await build({
  stdin: {
    contents: `export { Host } from './host';
      export { connectWindows } from './cross-window';`,
    resolveDir: src,
    loader: 'ts',
  },
  bundle: true,
  format: 'esm',
  write: false,
  define: {
    'process.env.NODE_ENV': '"production"',
    BUILD_CONFIG: '{}',
  },
});
const server = createServer((request, response) => {
  const script = request.url === '/host.js';
  response.setHeader('content-type', script ? 'text/javascript' : 'text/html');
  response.end(
    script ? outputFiles[0].text : '<!doctype html><title>Host</title><body>'
  );
});
await new Promise(ready => server.listen(0, '127.0.0.1', ready));
const origin = `http://127.0.0.1:${server.address().port}/`;
const engine = process.argv.includes('--webkit') ? webkit : chromium;
const browser = await engine.launch();

const id = 'org.example.broken';
const healthy = ['org.example.one', 'org.example.two'];
const crowd = Array.from({ length: 7 }, (_, index) => `org.example.p${index}`);

/** Runs in every new page: one start of the app with three plugins or more. */
function boot({
  id,
  healthy,
  more = [],
  phase,
  action,
  plainEvents = true,
  hidden,
}) {
  if (location.pathname === '/elsewhere') {
    return;
  }
  if (hidden) {
    // Like a tab that was opened in the background.
    Object.defineProperty(document, 'visibilityState', { get: () => 'hidden' });
  }
  if (!plainEvents) {
    // Like browsers that do not announce navigations.
    delete window.navigation;
  }
  const loop = () => {
    for (;;);
  };
  const actions = {
    loop,
    'loop afterwards': () => void setTimeout(loop),
    'loop after a second': () => void setTimeout(loop, 1000),
    async 'loop after waiting'() {
      await new Promise(resolve => setTimeout(resolve, 30));
      loop();
    },
    'reload after a second': () =>
      void setTimeout(() => location.reload(), 1000),
    async 'open itself later'() {
      await new Promise(resolve => setTimeout(resolve, 30));
      location.href = String(location);
      await new Promise(resolve => setTimeout(resolve, 60_000));
    },
    'replace itself after a second': () =>
      void setTimeout(() => location.replace(location.href), 1000),
    short: () => new Promise(resolve => setTimeout(resolve, 3)),
    reload: () => location.reload(),
    'reload afterwards': () => void setTimeout(() => location.reload()),
    async 'reload later'() {
      await new Promise(resolve => setTimeout(resolve, 30));
      location.reload();
      await new Promise(resolve => setTimeout(resolve, 60_000));
    },
    wait: () => new Promise(() => {}),
    none() {},
  };
  const seen = JSON.parse(sessionStorage.getItem('starts') ?? '0') + 1;
  sessionStorage.setItem('starts', String(seen));
  setInterval(() => {
    const entries = [...(window.host?.entries ?? [])];
    const statuses = Object.fromEntries(
      entries.map(([id, { status }]) => [id, status])
    );
    const { loadedAfter } = window;
    console.log(JSON.stringify({ starts: seen, loadedAfter, statuses }));
  }, 200);
  window.boot = (async () => {
    const { Host, connectWindows } = await import(location.origin + '/host.js');
    const storage = {
      getItem: key => localStorage.getItem(`extensions:local:${key}`),
      setItem: (key, value) =>
        localStorage.setItem(`extensions:local:${key}`, value),
      removeItem: key => localStorage.removeItem(`extensions:local:${key}`),
      keys: () =>
        Object.keys(localStorage)
          .filter(key => key.startsWith('extensions:local:'))
          .map(key => key.slice('extensions:local:'.length)),
    };
    const approval = 'sha256:fixture';
    const source = (id, plugin, changes = {}) => {
      if (storage.getItem(`enabled:${id}`) === null) {
        storage.setItem(`enabled:${id}`, approval);
      }
      const savedApproval = storage.getItem(`enabled:${id}`);
      return {
        installed: true,
        enabled: savedApproval === approval,
        savedApproval,
        approval,
        assets: new Map(),
        base: `https://example.test/plugins/${id}/`,
        manifest: {
          id,
          version: '1.0.0',
          name: id,
          main: 'dist/renderer.js',
          tier: 'internals',
          engines: { affine: '^0.27' },
          platforms: ['web'],
          sdkVersion: '1.0.0',
          activation: ['onStartup'],
        },
        load: async () => plugin,
        ...changes,
      };
    };
    const host = new Host({
      version: '0.27.5',
      platform: 'web',
      modules: {},
      storage,
      setEnabled: async (id, enabled) =>
        storage.setItem(
          `enabled:${id}`,
          (enabled ? '' : 'disabled:') + approval
        ),
    });
    window.host = host;
    const run = actions[action];
    const begin = performance.now();
    await host.load([
      source(healthy[0], { activate: ctx => ctx }),
      ...more.map(id => {
        const { manifest } = source(id);
        const plugin = { configure() {} };
        return source(id, plugin, {
          manifest: { ...manifest, activation: [] },
        });
      }),
      source(
        id,
        phase === 'load' ? {} : { [phase]: run },
        phase === 'load' ? { load: async () => run() ?? {} } : {}
      ),
      source(healthy[1], { activate: ctx => ctx }),
    ]);
    window.loadedAfter = performance.now() - begin;
    connectWindows(host);
    await host.start();
  })();
}

const open = async (context, config) => {
  const page = await context.newPage();
  page.setDefaultTimeout(20_000);
  await page.addInitScript(boot, { id, healthy, ...config });
  // A page that hangs never finishes loading.
  page.goto(origin).catch(() => {});
  return page;
};
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const statuses = async page => {
  await page.waitForURL(origin);
  return page.evaluate(async () => {
    await window.boot;
    return Object.fromEntries(
      [...window.host.entries].map(([id, { status }]) => [id, status])
    );
  });
};
const off = {
  [healthy[0]]: 'active',
  [id]: 'disabled',
  [healthy[1]]: 'active',
};

/**
 * Follow a page until it freezes, or until every plugin has settled. The page
 * reports by itself, because scripts from here count as input by a user.
 */
async function follow(page, expected = off) {
  let last;
  let heard = Date.now();
  page.on('console', message => {
    if (message.text().startsWith('{"starts"')) {
      last = JSON.parse(message.text());
      heard = Date.now();
    }
  });
  for (const end = Date.now() + 150_000; Date.now() < end; await wait(100)) {
    if (Date.now() - heard > 5000) {
      return { ...last, frozen: true };
    }
    if (isDeepStrictEqual(last?.statuses, expected)) {
      break;
    }
  }
  return last;
}

// Nobody sees there whether a page froze: it has no files for a witness.
const hasWitness = await (async () => {
  const page = await browser.newPage();
  await page.goto(origin);
  const has = await page.evaluate(() => !!navigator.storage?.getDirectory);
  await page.close();
  return has;
})();
console.log(`witness beside the page: ${hasWitness}`);
/** The plugins that wait for a decision, and the way to turn them on again. */
const keptOff = page =>
  page.locator('.ext-toast', { hasText: 'starting' }).last();

/** The app hangs, so the user closes it and starts it again. */
async function hang(phase, action, { limit = 3, ...config } = {}) {
  const context = await browser.newContext();
  let launch = 0;
  let found;
  do {
    const page = await open(context, { phase, action, ...config });
    found = await follow(page);
    if (!found.frozen) {
      assert.match(await keptOff(page).innerText(), new RegExp(id));
    }
    await page.close();
  } while (++launch < limit && found.frozen);
  await context.close();
  const name = `${phase}: ${action} ${JSON.stringify(config)}`;
  assert.deepEqual(found.statuses, off, `${name}: ${launch}`);
  assert.equal(launch, limit, name);
  console.log(`${name} is off at launch ${launch}`);
}

/** The user goes back while the plugins settle, which only looks like code. */
async function goBack(from, config = {}) {
  const context = await browser.newContext();
  const page = await context.newPage();
  const seen = [];
  page.on('console', message => {
    if (message.text().startsWith('{"starts"')) {
      seen.push(JSON.parse(message.text()));
    }
  });
  await page.addInitScript(boot, {
    id,
    healthy,
    phase: 'activate',
    action: 'none',
    ...config,
  });
  const active = Object.fromEntries(
    [healthy[0], id, healthy[1]].map(key => [key, 'active'])
  );
  const name = `going back to ${from} ${JSON.stringify(config)}`;
  // Without the Navigation API, another address so soon looks like a reload.
  const settle = () => config.plainEvents === false && wait(11_000);
  await page.goto(origin + from);
  await settle();
  for (let launch = 1; launch <= 3; launch++) {
    seen.length = 0;
    await page.goto(`${origin}workspace/a/b`);
    // Do not look into the page, because that counts as input by the user.
    await wait(1500);
    assert.deepEqual(seen.at(-1)?.statuses, active, `${name}: ${launch}`);
    await page.goBack();
    await wait(1000);
    const crashes = await page.evaluate(() =>
      Object.keys(localStorage).filter(key => key.includes(':crashes:'))
    );
    assert.deepEqual(crashes, [], `${name}: ${launch}`);
    await settle();
  }
  await context.close();
  console.log(`${name} is not held against a plugin`);
}

const checking = page =>
  page.locator('.ext-toast', { hasText: 'Checking which plugin caused this' });

/** One of ten plugins freezes the app when it has been there for a moment. */
async function hangInCrowd() {
  const context = await browser.newContext();
  const config = {
    phase: 'configure',
    action: 'loop after a second',
    more: crowd,
  };
  const expected = { ...off };
  crowd.forEach(key => (expected[key] = 'configured'));
  let launch = 0;
  let found;
  do {
    const page = await open(context, config);
    launch++;
    if (launch === 3) {
      await checking(page).waitFor();
    }
    found = await follow(page, expected);
    // Pauses of 10 seconds, and some time for a busy machine.
    // It has none if the app froze during a pause.
    const { loadedAfter = 0 } = found;
    assert(loadedAfter < 13_000, `launch ${launch}: ${loadedAfter} ms`);
    console.log(`launch ${launch} with ten plugins: loaded ${loadedAfter} ms`);
    if (!found.frozen) {
      assert.equal(await checking(page).count(), 0);
    }
    await page.close();
  } while (launch < 6 && found.frozen);
  await context.close();
  assert.deepEqual(found.statuses, expected, `launch ${launch}`);
  console.log(`only the broken one of ten plugins is off at launch ${launch}`);
}

/** The browser does not say that it was the user who reloads all the time. */
async function reloadByHand() {
  const context = await browser.newContext();
  const page = await open(context, {
    phase: 'activate',
    action: 'none',
    plainEvents: false,
  });
  for (let start = 1; start <= 7; start++) {
    await page.waitForFunction(() => !!window.loadedAfter);
    const entries = await page.evaluate(() =>
      [...window.host.entries.values()].map(({ status, crashes }) => [
        status === 'disabled',
        crashes,
      ])
    );
    assert.deepEqual(
      entries,
      entries.map(() => [false, 0]),
      `start ${start}`
    );
    await wait(3000);
    await page.reload();
  }
  await context.close();
  console.log('reloading the app by hand is not held against a plugin');
}

async function leave(phase, action, { limit = 3, ...config } = {}) {
  const context = await browser.newContext();
  const page = await open(context, { phase, action, ...config });
  const name = `${phase}: ${action} ${JSON.stringify(config)}`;
  const { starts, statuses } = await follow(page);
  assert.deepEqual(statuses, off, `${name}: ${starts} starts`);
  assert(starts <= limit, `${name}: ${starts} starts`);
  // It has to stay that way.
  await wait(2000);
  assert.equal(
    await page.evaluate(() => sessionStorage.getItem('starts')),
    String(starts)
  );
  console.log(`${name} ends at launch ${starts}`);
  await context.close();
}

/** One button turns on again what the host turned off. */
async function turnOnAgain() {
  const context = await browser.newContext();
  const config = { phase: 'activate', action: 'loop' };
  for (let launch = 1; launch <= 2; launch++) {
    const page = await open(context, config);
    assert((await follow(page)).frozen);
    await page.close();
  }
  // The plugin was not at fault after all, or its author has repaired it.
  const page = await open(context, { ...config, action: 'none' });
  assert.deepEqual((await follow(page)).statuses, off);
  await keptOff(page).getByRole('button', { name: 'Turn on' }).click();
  const active = Object.fromEntries(
    Object.keys(off).map(key => [key, 'active'])
  );
  assert.deepEqual((await follow(page, active)).statuses, active);
  assert.equal(await keptOff(page).count(), 0);
  await context.close();
  console.log('one button turns the plugin on again');
}

/**
 * After a freeze that no code was seen causing, the user decides instead. One
 * launch more, because a slow computer can take a closed tab for an open one.
 */
const unseen = { limit: hasWitness ? 3 : 6 };
const failures = [];
const all = cases =>
  Promise.all(
    cases.map(run =>
      run().catch(error => {
        failures.push(error);
        console.error(String(error.message ?? error));
      })
    )
  );

try {
  await all([
    () => hang('load', 'loop'),
    () => hang('configure', 'loop'),
    () => hang('activate', 'loop'),
  ]);
  await all([
    () => hang('activate', 'loop afterwards', unseen),
    () => hang('activate', 'loop after waiting', unseen),
    () => hang('activate', 'loop after a second', unseen),
    turnOnAgain,
  ]);
  await all([
    () => hang('configure', 'loop', { hidden: true }),
    () => goBack('elsewhere'),
    () => goBack('workspace/a/c'),
    () => goBack('workspace/a/c', { plainEvents: false }),
  ]);
  await all([hangInCrowd, reloadByHand]);

  const seesReloads = await (async () => {
    const page = await browser.newPage();
    await page.goto(origin);
    const sees = await page.evaluate(() => 'navigation' in window);
    await page.close();
    return sees;
  })();
  console.log(`navigation events: ${seesReloads}`);
  await all([
    () => leave('activate', 'reload'),
    () => leave('activate', 'reload later'),
    () => leave('activate', 'reload afterwards'),
    () => leave('activate', 'reload after a second'),
    () => leave('activate', 'open itself later'),
    () => leave('activate', 'replace itself after a second'),
  ]);
  await all([
    () => leave('configure', 'reload afterwards'),
    () => leave('configure', 'reload'),
    () => leave('activate', 'reload later', { plainEvents: false }),
    () => leave('activate', 'open itself later', { plainEvents: false }),
    () =>
      leave('activate', 'reload after a second', {
        plainEvents: false,
        limit: 5,
      }),
    () =>
      leave('configure', 'reload after a second', {
        plainEvents: false,
        limit: 5,
      }),
    // Such a plugin breaks the rules, and takes longer to find.
    () => leave('configure', 'reload after a second', { limit: 5 }),
  ]);

  // Impatient users close or reload the app while a plugin is starting.
  const patient = await browser.newContext();
  const started = page =>
    page.waitForFunction(id => !!window.host?.entries.get(id)?.pending, id);
  for (let launch = 0; launch < 4; launch++) {
    const page = await open(patient, { phase: 'activate', action: 'wait' });
    await started(page);
    // Several windows can start at the same time.
    const second = await open(patient, { phase: 'activate', action: 'wait' });
    await started(second);
    await wait(100);
    assert.equal(
      await second.evaluate(id => window.host.entries.get(id).crashes, id),
      0
    );
    // As a user does, or by going elsewhere first. Playwright's WebKit never
    // reports the end of the former.
    for (const window of [page, second]) {
      if (launch % 2 || engine === webkit) {
        await window.goto('about:blank');
        await window.close();
      } else {
        const closed = window.waitForEvent('close');
        await window.close({ runBeforeUnload: true });
        await closed;
      }
    }
  }
  const last = await open(patient, { phase: 'activate', action: 'none' });
  assert.equal((await statuses(last))[id], 'active');
  assert.equal(
    await last.evaluate(id => window.host.entries.get(id).crashes, id),
    0
  );
  console.log('closing windows during a start is not held against a plugin');
  await patient.close();

  // Each tab is its own process and sees the storage of the others late.
  const crowd = await browser.newContext();
  for (let round = 1; round <= 12; round++) {
    const pages = await Promise.all(
      Array.from({ length: [2, 4, 8][round % 3] }, () =>
        open(crowd, { phase: 'activate', action: 'short' })
      )
    );
    for (const page of pages) {
      assert.deepEqual(await statuses(page), {
        [healthy[0]]: 'active',
        [id]: 'active',
        [healthy[1]]: 'active',
      });
    }
    // Once with the last markers still there, once after they are gone.
    await wait(round % 4 ? 0 : 12_000);
    for (const page of pages) {
      await page.goto('about:blank');
      await page.close();
    }
    const page = await crowd.newPage();
    await page.goto(origin + 'host.js');
    const left = await page.evaluate(() =>
      Object.keys(localStorage).filter(key =>
        /:(?:boot|starting|crashes):/.test(key)
      )
    );
    await page.close();
    assert.deepEqual(left, [], `round ${round}`);
  }
  await crowd.close();
  console.log('tabs that start together are not held against a plugin');

  const tabs = await browser.newContext();
  const config = { phase: 'activate', action: 'none' };
  const first = await open(tabs, config);
  await statuses(first);
  const second = await open(tabs, config);
  await statuses(second);
  await second.evaluate(async id => {
    window.ctx = await window.host.activate(id);
  }, healthy[0]);
  await first.evaluate(id => window.host.enable(id, false), healthy[0]);
  await second.waitForFunction(() => window.ctx.signal.aborted);
  assert.deepEqual(await statuses(second), {
    [healthy[0]]: 'disabled',
    [id]: 'active',
    [healthy[1]]: 'active',
  });
  const notice = second.locator('.ext-toast', { hasText: healthy[0] });
  await notice.waitFor();
  await notice.getByRole('button', { name: 'Reload' }).waitFor();
  console.log('disabling a plugin in one tab stops it in the other');
  // A second change must not take the first name out of the message.
  await first.evaluate(id => window.host.enable(id, false), id);
  await second
    .locator('.ext-toast', { hasText: `${healthy[0]}, ${id}` })
    .waitFor();
  assert.equal(await second.locator('.ext-toast').count(), 1);
  // Without a broadcast, the storage event alone has to be enough.
  await first.evaluate(
    id =>
      localStorage.setItem(`extensions:local:enabled:${id}`, 'sha256:newer'),
    healthy[1]
  );
  await second.waitForFunction(
    id => window.host.entries.get(id).status === 'pending reload',
    healthy[1]
  );
  console.log('an update in one tab stops the old revision in the other');
  await tabs.close();
  assert.equal(failures.length, 0, 'Some cases failed');
} finally {
  await browser.close();
  server.close();
}
