// Developer mode in Chromium, against the SDK's own command: create a plugin,
// run `dev --serve`, connect from a secure page, edit and see the new code.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout } from 'node:timers/promises';

import { build } from 'esbuild';
import { chromium } from 'playwright';

const sdk = resolve(
  process.env.AFFINE_SDK ??
    join(import.meta.dirname, '../../../../../extensions')
);
const id = 'org.example.live';
const app = 'https://app.affine.test';

const { outputFiles } = await build({
  stdin: {
    contents: `
      export { Host } from './host';
      export { accountStorage, setSourceEnabled } from './startup';
      export * from './dev-mode';
      export { DeveloperMode } from './plugin-install';
      export { getOrCreateI18n, I18nextProvider } from '@affine/i18n';
      export { createElement } from 'react';
      export { createRoot } from 'react-dom/client';`,
    resolveDir: resolve(import.meta.dirname, '../src'),
    loader: 'ts',
  },
  bundle: true,
  define: {
    BUILD_CONFIG: '{"debug":false}',
    'process.env.NODE_ENV': '"production"',
  },
  jsx: 'automatic',
  format: 'esm',
  write: false,
});

const root = await mkdtemp(join(tmpdir(), 'affine-developer-'));
const dir = join(root, 'plugin');
const created = spawnSync(
  process.execPath,
  [join(sdk, 'packages/cli/create.mjs'), id, 'plugin'],
  { cwd: root, encoding: 'utf8' }
);
assert.equal(created.status, 0, created.stderr);

const edit = async (file, change) => {
  const path = join(dir, file);
  await writeFile(path, change(await readFile(path, 'utf8')));
};
const manifest = change =>
  edit('affine-plugin.json', text => {
    const value = JSON.parse(text);
    change(value);
    return JSON.stringify(value);
  });
const source = text =>
  writeFile(
    join(dir, 'renderer.ts'),
    `export function activate(ctx: any) {
  (globalThis as any).builds = [...((globalThis as any).builds ?? []), "${text}"];
  ctx.onDispose(() => ((globalThis as any).disposed = "${text}"));
}
`
  );
await manifest(value => (value.activation = ['onStartup']));
await source('first');

const dev = spawn(
  process.execPath,
  [join(sdk, 'packages/cli/bin.mjs'), 'dev', '--serve', '--port', '0'],
  { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] }
);
let output = '';
for (const stream of [dev.stdout, dev.stderr]) {
  stream.setEncoding('utf8').on('data', text => (output += text));
}
const exit = once(dev, 'exit');
let browser;

try {
  for (let i = 0; !/address: \S+/.test(output); i++) {
    assert.ok(i < 600 && dev.exitCode === null, output);
    await setTimeout(50);
  }
  const address = output.match(/address: (\S+)/)[1];

  browser = await chromium.launch();
  const context = await browser.newContext();
  await context.route(`${app}/**`, route => {
    const script = route.request().url().endsWith('/host.js');
    return route.fulfill({
      contentType: script ? 'text/javascript' : 'text/html',
      body: script
        ? outputFiles[0].text
        : '<!doctype html><meta name="viewport" content="width=device-width"><title>app</title>',
    });
  });
  const page = await context.newPage();
  const failures = [];
  page.on('pageerror', error => failures.push(error.message));
  page.on('console', message => {
    if (message.type() === 'error') {
      failures.push(message.text());
    }
  });
  await page.goto(`${app}/`);
  assert.equal(await page.evaluate(() => isSecureContext), true);

  // What a start does, with a stand-in for the confirmed session.
  const start = () =>
    page.evaluate(async () => {
      const m = await import('/host.js');
      const storage = m.accountStorage();
      storage.setAccount('alice');
      const host = new m.Host({
        version: '0.27.5',
        platform: 'web',
        modules: {},
        storage,
        setEnabled: async (pluginId, enabled, from) =>
          m.setSourceEnabled(storage, pluginId, enabled, from),
      });
      const server = {
        checkServer() {},
        async checkInstall() {},
        async checkImport() {},
        async pruneFiles() {},
      };
      const found = await m.withDeveloper(
        { sources: [], server },
        storage,
        host.errors
      );
      host.server = server;
      await host.load(found.sources);
      await host.start();
      host.unsavedWork.reload = async () => location.reload();
      if (found.developer) {
        m.watchDeveloper(host, storage, found.developer, { interval: 100 });
      }
      Object.assign(window, { host, m });
    });

  await start();
  assert.equal(await page.evaluate(() => window.builds), undefined);
  // The same part of Settings that the app shows under Add plugin.
  await page.evaluate(() => {
    const { m, host } = window;
    const node = document.createElement('div');
    document.body.append(node);
    const section = m.createElement(m.DeveloperMode, {
      runtime: host,
      busy: false,
      reload: () => host.unsavedWork.reload(),
      perform: operation => {
        operation().catch(error => (window.refused = error.message));
      },
    });
    m.createRoot(node).render(
      m.createElement(m.I18nextProvider, { i18n: m.getOrCreateI18n() }, section)
    );
    window.sameDocument = true;
  });
  const field = page.getByRole('textbox', { name: 'Server address' });
  await field.fill(address);
  const connect = page.getByRole('button', { name: 'Connect' });
  // Chrome lets a public page reach this device only with a permission.
  await connect.click();
  await page.waitForFunction(() => window.refused !== undefined);
  assert.match(
    await page.evaluate(() => window.refused),
    /Could not reach http:\/\/127\.0\.0\.1:\d+\. .*local network/
  );
  assert.ok(failures.some(text => text.includes('loopback')));
  failures.length = 0;
  await context.grantPermissions(['local-network-access'], { origin: app });
  await connect.click();
  await page.getByRole('button', { name: 'Load', exact: true }).click();
  // It reloads by itself.
  await page.waitForFunction(() => window.sameDocument === undefined);

  await start();
  await page.waitForFunction(() => window.builds?.length === 1);
  const banner = page.locator('.ext-developer [role=status]');
  assert.match(await banner.textContent(), /org\.example\.live/);
  await page.evaluate(() => (window.sameDocument = true));

  await source('second');
  await page.waitForFunction(() => window.builds?.at(-1) === 'second');
  assert.deepEqual(
    await page.evaluate(() => [
      window.sameDocument,
      window.disposed,
      window.builds,
    ]),
    [true, 'first', ['first', 'second']]
  );

  // More access waits for the user.
  await manifest(value => (value.capabilities = ['storage']));
  await source('third');
  await page.getByRole('button', { name: 'Review', exact: true }).click();
  assert.equal(await page.evaluate(() => window.builds.at(-1)), 'second');
  await page.getByRole('button', { name: "Don't ask again" }).waitFor();
  await page.getByRole('button', { name: 'Load', exact: true }).click();
  await page.waitForFunction(() => window.builds.at(-1) === 'third');
  assert.equal(await page.evaluate(() => window.sameDocument), true);

  await page.getByRole('button', { name: 'Leave developer mode' }).click();
  await page.waitForFunction(() => window.sameDocument === undefined);
  await start();
  assert.equal(await page.evaluate(() => window.builds), undefined);
  assert.equal(await banner.count(), 0);
  assert.deepEqual(failures, []);
  console.log('Developer mode loads, replaces and leaves in Chromium');
} finally {
  await browser?.close();
  dev.kill('SIGINT');
  await exit;
  await rm(root, { force: true, recursive: true });
}
