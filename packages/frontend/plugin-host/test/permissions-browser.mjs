// What people see of permissions: in Settings and in the question at the
// installation, with the style sheets of the app, in a real browser:
//   node test/permissions-browser.mjs [--webkit]
// BA_SHOTS saves a picture of each look there.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

import { build } from 'esbuild';
import { chromium, webkit } from 'playwright';

const { outputFiles } = await build({
  stdin: {
    contents: `
      import { createElement } from 'react';
      import { createRoot } from 'react-dom/client';
      import { Host } from './host';
      import { manifest as parse } from './manifest';
      import { PluginGrants } from './plugin-grants';
      import { reviewPlugins } from './review-dialog';
      import { SettingsForm } from './settings-form';
      import { settingsStyle } from './settings-style';
      const schema = {
        properties: {
          sound: { type: 'boolean', title: 'Play a sound' },
          day: { type: 'string', format: 'date', title: 'First day' },
        },
      };
      window.start = async (...manifests) => {
        const [manifest, second] = manifests.map(fields => parse.parse(fields));
        const host = new Host({
          version: '0.27.5',
          platform: 'web',
          modules: {},
          storage: localStorage,
        });
        const plugin = manifest => ({
          installed: true,
          enabled: true,
          approval: 'sha256:fixture',
          assets: new Map(),
          base: '/plugin/',
          manifest,
          load: async () => ({ activate: context => context }),
        });
        await host.load([plugin(manifest)]);
        await host.start();
        if (host.errors.length) throw new Error(host.errors.join());
        const entry = host.entries.get(manifest.id);
        window.allowed = name => host.grants.has(entry, name);
        const el = document.querySelector('main');
        el.className = 'ext-settings';
        // The texts load while React renders for the first time.
        const root = createRoot(el, { onRecoverableError() {} });
        const render = () =>
          root.render([
            createElement('style', { key: 1 }, settingsStyle),
            createElement(PluginGrants, { key: 2, runtime: host, entry }),
            createElement(SettingsForm, {
              key: 3, runtime: host, id: manifest.id, schema,
            }),
          ]);
        render();
        host.updates.subscribe(render);
        window.review = () => reviewPlugins({
          title: 'Install',
          confirmLabel: 'Install',
          items: [manifest, second].map(manifest => ({
            id: manifest.id,
            because: 'chosen',
            manifest,
            approval: 'sha256:fixture',
            base: '/plugin/',
            change: 'install',
          })),
          check: () => ({ issues: [], warnings: [] }),
        });
      };
    `,
    resolveDir: resolve(import.meta.dirname, '../src'),
    loader: 'tsx',
  },
  bundle: true,
  format: 'iife',
  write: false,
  jsx: 'automatic',
  logLevel: 'error',
  define: { 'process.env.NODE_ENV': '"production"', BUILD_CONFIG: '{}' },
});
const styles = await Promise.all(
  [
    '../../../../node_modules/@toeverything/theme/dist/style.css',
    '../../component/src/theme/global.css',
  ].map(path => readFile(resolve(import.meta.dirname, path), 'utf8'))
);
const manifest = {
  id: 'org.example.test',
  version: '1.0.0',
  sdkVersion: '1.0.0',
  name: 'Test',
  main: 'dist/renderer.js',
  tier: 'stable',
  platforms: ['web'],
  capabilities: ['workspace.write', 'net'],
  optionalCapabilities: ['storage', 'comments.read'],
  hosts: ['api.example.org'],
};

const engine = process.argv.includes('--webkit') ? webkit : chromium;
const browser = await engine.launch();
const looks = {
  light: {},
  dark: { theme: 'dark' },
  'narrow, right to left': { width: 360, dir: 'rtl', theme: 'dark' },
};
try {
  for (const [look, { theme = 'light', width = 900, dir }] of Object.entries(
    looks
  )) {
    const page = await browser.newPage({ viewport: { width, height: 900 } });
    const shot = name =>
      process.env.BA_SHOTS &&
      page.screenshot({
        path: `${process.env.BA_SHOTS}/${name}-${look.replaceAll(/\W+/g, '-')}.png`,
      });
    page.on('pageerror', error => assert.fail(error));
    await page.route('**/*', route =>
      route.fulfill({
        contentType: 'text/html',
        body: '<!doctype html><meta charset="utf-8"><main></main>',
      })
    );
    await page.goto('http://localhost/');
    for (const content of styles) await page.addStyleTag({ content });
    await page.evaluate(
      ([theme, dir]) => {
        document.documentElement.dataset.theme = theme;
        document.documentElement.dir = dir ?? 'ltr';
        document.body.style.background =
          'var(--affine-v2-layer-background-primary)';
      },
      [theme, dir]
    );
    await page.addScriptTag({ content: outputFiles[0].text });
    await page.evaluate(
      ([manifest, second]) => window.start(manifest, second),
      [manifest, { ...manifest, id: 'org.example.second', name: 'Second' }]
    );
    const box = page.getByRole('switch', { name: 'Keep its own data' });
    await box.waitFor();
    await shot('settings');

    // Everything that can be switched can be seen, and its state as well.
    const looksOf = locator =>
      locator.evaluateAll(inputs =>
        inputs.map(input => {
          const { width, height } = input.getBoundingClientRect();
          const { appearance, backgroundColor } = getComputedStyle(input);
          return { width, height, appearance, backgroundColor };
        })
      );
    const inputs = page.locator('main input');
    assert.equal(await inputs.count(), 4);
    for (const { width, height } of await looksOf(inputs)) {
      assert(width >= 16 && height >= 16, `${look}: ${width} x ${height}`);
    }
    for (const type of ['checkbox', 'date']) {
      const [{ appearance }] = await looksOf(
        page.locator(`form input[type=${type}]`).first()
      );
      assert.equal(appearance, 'auto', `${look}: ${type}`);
    }
    const [off] = await looksOf(box);
    assert.equal(await box.isChecked(), false);

    // Reading does not switch anything. The switch does, also with a key.
    const row = page.locator('[data-permission=storage]');
    await row.getByText('Keep its own data').click();
    await row.getByText(/^It saves data/).click();
    assert.equal(await page.evaluate(() => allowed('storage')), false);
    await box.focus();
    await page.keyboard.press('Space');
    assert.equal(await page.evaluate(() => allowed('storage')), true);
    assert.equal(await box.isChecked(), true);
    const [on] = await looksOf(box);
    assert.notEqual(on.backgroundColor, off.backgroundColor);
    // What the plugin cannot work without has no switch, but is there.
    const net = page.locator('[data-permission=net]');
    assert.equal(await net.getByRole('switch').count(), 0);
    // Which servers these are is for everybody, its name in the SDK is not.
    assert(await net.getByText('Servers: api.example.org.').isVisible());
    const technical = net.getByText('Technical name: net');
    assert.equal(await technical.isVisible(), false);
    await net.locator('summary').click();
    assert(await technical.isVisible());
    await shot('settings-open');
    const texts = scope =>
      scope.evaluate(node =>
        [...node.querySelectorAll('b, p')]
          .filter(item => !item.closest('details'))
          .map(item => item.textContent)
      );
    const [title, device, ...items] = await texts(page.locator('.ext-grants'));
    assert.match(device, /this device only/);
    const inSettings = [title, ...items];

    // The question at the installation has the same words, and visible boxes.
    await page.evaluate(() => void window.review());
    const dialog = page.locator('dialog');
    await dialog.waitFor();
    await shot('question');
    const boxes = await looksOf(dialog.locator('input'));
    assert.equal(boxes.length, 2);
    for (const { width, appearance } of boxes) {
      assert(width >= 16 && appearance === 'auto', `${look}: ${appearance}`);
    }
    assert.deepEqual(
      await texts(dialog.locator('.ext-review-list').first()),
      inSettings
    );
    // Nothing is cut off or makes the page wider than the screen.
    assert(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth
      )
    );
    // In a narrow Settings window the buttons of a plugin go below its name.
    const words = await page.evaluate(() => {
      document.querySelector('dialog').remove();
      const row = document.createElement('div');
      row.style.width = '190px';
      row.innerHTML = `<div class="ext-summary">
        <button><span class="ext-symbol"></span><span class="ext-info">
          <strong>Knowledge graph</strong></span></button>
        <button class="ext-more"></button><button>Update</button>
      </div>`;
      document.querySelector('main').append(row);
      return row.querySelector('.ext-info').getBoundingClientRect().width;
    });
    assert(words > 120, `${look}: the name has ${words} pixels`);
    await page.close();
  }
  console.log(`${engine.name()} permissions: passed`);
} finally {
  await browser.close();
}
