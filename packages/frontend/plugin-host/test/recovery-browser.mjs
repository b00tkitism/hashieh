import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { resolve } from 'node:path';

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

/** Runs in every new page: one start of the app with three plugins. */
function boot({ id, healthy, phase, action }) {
  const actions = {
    loop() {
      for (;;);
    },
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
  window.boot = (async () => {
    const { Host, connectWindows } = await import(location.origin + '/host.js');
    const storage = {
      getItem: key => localStorage.getItem(`extensions:local:${key}`),
      setItem: (key, value) =>
        localStorage.setItem(`extensions:local:${key}`, value),
      removeItem: key => localStorage.removeItem(`extensions:local:${key}`),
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
    await host.load([
      source(healthy[0], { activate: ctx => ctx }),
      source(
        id,
        phase === 'load' ? {} : { [phase]: run },
        phase === 'load' ? { load: async () => run() ?? {} } : {}
      ),
      source(healthy[1], { activate: ctx => ctx }),
    ]);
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

try {
  for (const phase of ['load', 'configure', 'activate']) {
    const context = await browser.newContext();
    for (let launch = 1; launch <= 2; launch++) {
      const page = await open(context, { phase, action: 'loop' });
      await wait(1500);
      await page.close();
    }
    const page = await open(context, { phase, action: 'loop' });
    assert.deepEqual(await statuses(page), off, phase);
    console.log(`an endless loop in ${phase} is off at the third launch`);
    await context.close();
  }

  const reloads = await browser.newContext();
  const seesReloads = await (async () => {
    const page = await reloads.newPage();
    await page.goto(origin);
    return page.evaluate(() => 'navigation' in window);
  })();
  await reloads.close();
  for (const [phase, action] of [
    ['activate', 'reload'],
    ['activate', 'reload later'],
    ['activate', 'reload afterwards'],
    ['configure', 'reload afterwards'],
    ['configure', 'reload'],
  ]) {
    if (!seesReloads && action === 'reload') {
      console.log(
        `${phase}: ${action} is not covered without navigation events`
      );
      continue;
    }
    const context = await browser.newContext();
    const page = await open(context, { phase, action });
    // Playwright's own scripts count as input by a user. Do not look earlier.
    await wait(3000);
    assert.deepEqual(await statuses(page), off, `${phase}: ${action}`);
    assert.equal(
      await page.evaluate(() => sessionStorage.getItem('starts')),
      '3'
    );
    console.log(`${phase}: ${action} ends at the third launch`);
    await context.close();
  }

  // Impatient users close or reload the app while a plugin is starting.
  const patient = await browser.newContext();
  const started = page =>
    page.waitForFunction(
      id =>
        Object.keys(
          JSON.parse(
            localStorage.getItem(`extensions:local:boot:${id}`) ?? '{}'
          )
        ).length > 0,
      id
    );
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
    await page.goto('about:blank');
    await page.close();
    await second.goto('about:blank');
    await second.close();
  }
  const last = await open(patient, { phase: 'activate', action: 'none' });
  assert.equal((await statuses(last))[id], 'active');
  assert.equal(
    await last.evaluate(id => window.host.entries.get(id).crashes, id),
    0
  );
  console.log('closing windows during a start is not held against a plugin');
  await patient.close();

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
} finally {
  await browser.close();
  server.close();
}
