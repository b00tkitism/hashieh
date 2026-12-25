// The plugin settings in a browser, with the real catalog, approvals and cache
// behind them. Takes --webkit. BA_SHOTS saves pictures there.
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { build } from 'esbuild';
import { chromium, devices, webkit } from 'playwright';

import { catalogEntry } from './catalog-fixture.mjs';
import { product, productFa } from './product.mjs';

const app = 'https://app.example.test/';
const root = 'https://catalog.example.test/plugins/';
const fixture = name => resolve(import.meta.dirname, 'fixtures', name);
const { outputFiles } = await build({
  entryPoints: [fixture('updates-page.mjs')],
  bundle: true,
  format: 'esm',
  target: 'es2022',
  write: false,
  logLevel: 'error',
  define: { 'process.env.NODE_ENV': '"production"', BUILD_CONFIG: '{}' },
  alias: { yjs: fileURLToPath(import.meta.resolve('yjs')) },
  jsx: 'automatic',
  loader: { '.wasm': 'empty', '.png': 'empty', '.svg': 'dataurl' },
  plugins: [
    {
      name: 'stand-ins',
      setup(builder) {
        builder.onResolve({ filter: /^\.\/runtime$/ }, () => ({
          path: fixture('updates-runtime.mjs'),
        }));
        builder.onResolve({ filter: /^@affine\/i18n$/ }, () => ({
          path: fixture('updates-i18n.mjs'),
        }));
      },
    },
  ],
});

// The same words also stand in a region for screen readers for a while.
const message = (page, hasText) =>
  page.locator('.ext-toast-text').filter({ hasText });
const reader = 'org.example.reader';
const base = 'org.example.base';
const releases = new Map();
const revoked = new Map();
let requests = [];
let offline = false;
function publish(id, name, version, changes = {}) {
  releases.set(id, {
    'affine-plugin.json': JSON.stringify({
      id,
      name,
      version,
      tier: 'stable',
      platforms: ['web', 'mobile'],
      sdkVersion: '1.0.0',
      main: 'dist/renderer.js',
      activation: ['onStartup'],
      ...changes,
    }),
    'dist/renderer.js': `export const activate = ctx => {
      (window.started ??= []).push([
        ctx.plugin.id, ctx.plugin.version,
        ctx.plugin.activationReason, ctx.plugin.previousVersion,
      ]);
    };`,
  });
}

const browser = await (
  process.argv.includes('--webkit') ? webkit : chromium
).launch();
try {
  for (const mobile of [false, true]) {
    await run(mobile);
  }
} finally {
  await browser.close();
}

async function run(mobile) {
  releases.clear();
  revoked.clear();
  const context = await browser.newContext(
    mobile
      ? devices[process.argv.includes('--webkit') ? 'iPhone 14' : 'Pixel 5']
      : { viewport: { width: 1100, height: 900 } }
  );
  const page = await context.newPage();
  page.setDefaultTimeout(15_000);
  const errors = [];
  page.on('pageerror', error => errors.push(String(error)));
  await page.addInitScript(root => {
    if (location.protocol === 'https:') {
      const key = 'extensions:local:affine:trusted-plugin-server';
      localStorage.setItem(key, root);
    }
  }, root);
  await page.route('**/*', route => {
    const url = route.request().url();
    const { pathname } = new URL(url);
    if (url.startsWith(app)) {
      if (pathname === '/app.js') {
        return route.fulfill({
          contentType: 'text/javascript',
          body: outputFiles[0].text,
        });
      }
      if (pathname === '/api/auth/session') {
        return route.fulfill({ json: { user: null } });
      }
      return route.fulfill({
        contentType: 'text/html; charset=utf-8',
        body: '<!doctype html><meta name="viewport" content="width=device-width"><title>Settings</title><button id="editor">Editor</button><main></main><script type="module" src="/app.js"></script>',
      });
    }
    // WebKit also asks here for blob: addresses, such as those of renderers.
    if (!url.startsWith(root)) {
      return route.continue();
    }
    if (offline) {
      return route.abort();
    }
    const path = url.slice(root.length).split('?')[0];
    requests.push(path);
    const headers = { 'Access-Control-Allow-Origin': '*' };
    if (path === 'index.json') {
      return route.fulfill({
        headers,
        json: Array.from(releases, ([id, files]) => ({
          ...catalogEntry(id, files),
          revoked: revoked.get(id),
        })),
      });
    }
    const [id, ...file] = path.split('/');
    return route.fulfill({
      headers,
      body: releases.get(id)[file.join('/')],
    });
  });
  const open = async (hash = '#settings', query = '') => {
    await page.goto('about:blank');
    await page.goto(app + query + hash);
    await page.waitForFunction(() => window.ready);
  };
  const reloaded = async action => {
    await Promise.all([page.waitForEvent('domcontentloaded'), action()]);
    await page.waitForFunction(() => window.ready);
  };
  const started = () => page.evaluate(() => window.started ?? []);
  const row = id => page.locator(`article[data-plugin="${id}"]`);
  const dialog = page.locator('dialog');
  const shot = async name => {
    if (process.env.BA_SHOTS) {
      // Dialogs and notices fade in.
      await page.waitForTimeout(500);
      await page.screenshot({
        path: `${process.env.BA_SHOTS}/updates-${mobile ? 'mobile-' : ''}${name}.png`,
      });
    }
  };
  const inside = async () => {
    const wide = await page.evaluate(() => {
      const panel = document.querySelector('dialog') ?? document.body;
      return [...panel.querySelectorAll('*'), panel].some(
        node => node.getBoundingClientRect().right > innerWidth + 1
      );
    });
    assert.equal(wide, false, 'Something is wider than the screen');
  };

  const focused = name =>
    page.waitForFunction(
      name => document.activeElement.getAttribute('aria-label') === name,
      name
    );
  /** As if a start of the app had written this down. */
  const remember = state =>
    page.evaluate(async state => {
      const text = JSON.stringify(state);
      if (!navigator.storage?.getDirectory) {
        // The page writes it again when it ends.
        const none = { accused: {}, held: [], told: false };
        Object.assign(window.runtime.guard.state, none, state);
        localStorage.setItem('extensions:local:starts', text);
        return;
      }
      const root = await navigator.storage.getDirectory();
      const directory = await root.getDirectoryHandle('plugin-starts');
      const file = await directory.getFileHandle('state.json');
      const stream = await file.createWritable();
      await stream.write(text);
      await stream.close();
    }, state);

  /** What the user sees of plugins that the host kept off, and can do. */
  async function keptOff() {
    // Going on by key needs the place where the user was.
    for (const checked of ['false', 'true']) {
      await toggle(reader).press('Space');
      if (checked === 'true') {
        await dialog.locator('.ext-accept').press('Enter');
      }
      await page.waitForFunction(
        checked =>
          document.activeElement.getAttribute('aria-checked') === checked,
        checked
      );
      await focused('Reader');
    }

    // Nobody knows why the app did not get through its starts.
    await remember({ held: [base, reader] });
    await open('');
    const notice = page.locator('.ext-toast', { hasText: 'several times' });
    await notice.waitFor();
    assert.doesNotMatch(await notice.innerText(), /Base|Reader/);
    assert.deepEqual(await started(), []);
    await shot('held-notice');
    if (mobile) {
      // The buttons at the top of the page stay free.
      assert((await notice.boundingBox()).y >= 56);
    }
    await page.evaluate(() => window.speak('fa'));
    const persian = page.locator('.ext-toast', {
      hasText: `${productFa} چند بار`,
    });
    await persian.waitFor();
    assert.equal(await page.locator('.ext-toast').count(), 1);
    await page.evaluate(() => window.speak('en'));
    // The settings say it in one line, and accuse no plugin.
    await open();
    const line = page.locator('[data-kept-off]');
    await line.waitFor();
    assert.equal(await notice.count(), 0);
    assert.equal(await page.locator('article [role="alert"]').count(), 0);
    await shot('held');
    await inside();
    const [text, button, whole] = await Promise.all(
      [line.locator('p'), line.locator('button'), line].map(part =>
        part.boundingBox()
      )
    );
    assert(text.width > whole.width / 2, `text of ${text.width} pixels`);
    assert(button.height < 50, `button of ${button.height} pixels`);
    assert.equal(button.y >= text.y + text.height, mobile);
    // One that is left off is simply off.
    await row(reader).getByRole('button', { name: 'Leave off' }).click();
    await page.waitForFunction(
      id => !window.runtime.entries.get(id).source.enabled,
      reader
    );
    assert.equal(
      await row(reader).getByRole('button', { name: 'Leave off' }).count(),
      0
    );
    assert.equal(await toggle(reader).getAttribute('aria-checked'), 'false');
    await focused('Reader');
    await reloaded(() => line.locator('button').click());
    await page.waitForFunction(() => window.started?.length === 1);
    assert.equal(await line.count(), 0);
    await open('');
    await page.waitForFunction(() => window.started?.length === 1);
    assert.equal(await page.locator('.ext-toast').count(), 0);

    // One that did break two starts is named, also in its settings.
    const { approval } = await page.evaluate(id => {
      const { approval } = window.runtime.entries.get(id).source;
      return { approval };
    }, base);
    await remember({ accused: { [base]: approval } });
    await open('');
    await page.locator('.ext-toast', { hasText: 'Base' }).waitFor();
    await open();
    await row(base).getByRole('alert').getByText('twice').waitFor();
    assert.equal(await page.locator('.ext-toast').count(), 0);
    await shot('accused');
    for (const [index, id] of [base, reader].entries()) {
      await toggle(id).click();
      await dialog.locator('.ext-accept').click();
      await page.waitForFunction(
        count => window.started?.length === count,
        index + 1
      );
      // Also after a question.
      await focused(id === base ? 'Base' : 'Reader');
    }
    await open();
    await page.waitForFunction(() => window.started?.length === 2);

    // After a freeze they start one after the other. The settings say why some
    // are still missing.
    const suspects = await page.evaluate(
      ids =>
        Object.fromEntries(
          ids.map(id => {
            const { approval } = window.runtime.entries.get(id).source;
            return [id, { phase: 'activate', approval }];
          })
        ),
      [base, reader]
    );
    await remember({ suspects });
    await open();
    const turns = page.locator('[data-in-turn]');
    await turns.filter({ hasText: 'Reader' }).waitFor();
    assert.equal(await page.locator('.ext-toast').count(), 0);
    await shot('in-turn');
    await inside();
    await turns.waitFor({ state: 'detached', timeout: 60_000 });
    await page.waitForFunction(() => window.started?.length === 2);
    await remember({});
    await open();
    await page.waitForFunction(() => window.started?.length === 2);

    // The settings of one plugin are the business of no other.
    await page.evaluate(() => {
      const { runtime } = window;
      const fire = runtime.fire.bind(runtime);
      window.fired = [];
      runtime.fire = (...event) => {
        window.fired.push(event);
        return fire(...event);
      };
    });
    await row(reader).locator('button[aria-expanded]').first().click();
    await page.waitForFunction(() => window.fired.length);
    assert.deepEqual(await page.evaluate(() => window.fired[0]), [
      'onSlot:settings',
      reader,
    ]);
    await open();
    await page.waitForFunction(() => window.started?.length === 2);
  }

  // Install one plugin together with the one it requires.
  publish(base, 'Base', '1.0.0');
  publish(reader, 'Reader', '1.0.0', {
    dependencies: { [base]: '^1.0.0' },
    capabilities: ['workspace.write'],
  });
  await open();
  await page.getByRole('button', { name: 'Add plugin' }).click();
  await row(reader).getByRole('button', { name: 'Install' }).click();
  await dialog.getByText('Needed by another plugin in this list.').waitFor();
  await shot('install');
  await inside();
  const boxes = dialog.getByRole('checkbox');
  assert.equal(await boxes.count(), 2);
  await dialog.getByRole('checkbox', { name: 'Base' }).uncheck();
  assert(await dialog.locator('.ext-accept').isDisabled());
  await dialog.getByRole('checkbox', { name: 'Base' }).check();
  await dialog.locator('.ext-accept').click();
  await dialog.waitFor({ state: 'detached' });
  await page.waitForFunction(() => window.started?.length === 2);
  const toggle = id =>
    row(id).getByRole('switch', {
      name: id === reader ? 'Reader' : 'Base',
      exact: true,
    });
  assert.equal(await toggle(reader).getAttribute('aria-checked'), 'true');

  await keptOff();

  // The window finds the new versions, and the next start tells about them.
  publish(base, 'Base', '1.1.0');
  publish(reader, 'Reader', '1.1.0', {
    dependencies: { [base]: '^1.1.0' },
    capabilities: ['workspace.write', 'net'],
    changelog: 'Faster.\n\nAFFiNE has checked this version.',
  });
  await page.getByRole('button', { name: 'Check for updates' }).click();
  await page.getByText('New versions: 2. Reload to review them.').waitFor();
  assert.deepEqual((await started()).length, 2);
  await open('');
  const notice = message(page, /Paused until you decide: /);
  await notice.waitFor();
  await shot('notice');
  // Nothing takes the focus from the editor.
  assert.equal(
    await page.evaluate(() => document.activeElement.tagName),
    'BODY'
  );
  assert.deepEqual(await started(), []);
  await page.getByRole('button', { name: 'Review', exact: true }).click();
  await page.getByText('Updates available (2)').waitFor();
  await shot('waiting');
  await inside();

  // One review, one reload.
  await page.getByRole('button', { name: 'Review all updates' }).click();
  await dialog.waitFor();
  await shot('review');
  await inside();
  // It opens at the top, where the first plugin is.
  await dialog.getByRole('checkbox', { name: 'Base' }).waitFor();
  const top = await dialog
    .getByRole('checkbox', { name: 'Base' })
    .boundingBox();
  const heading = await dialog.getByRole('heading').first().boundingBox();
  // Nothing shows through below the buttons, which stay in view.
  // Both at one moment, as the dialog moves while it opens.
  const below = await dialog.evaluate(
    el =>
      el.getBoundingClientRect().bottom -
      el.querySelector('.ext-footer').getBoundingClientRect().bottom
  );
  assert(Math.abs(below) <= 2, `${below} pixels below the buttons`);
  assert(
    top.y > heading.y + heading.height,
    'The first plugin is scrolled away'
  );
  assert.equal(
    await page.evaluate(() => document.activeElement.textContent),
    'Cancel'
  );
  const publisher = dialog
    .locator('details')
    .filter({ hasText: 'Written by the publisher' });
  assert.equal(await publisher.getByText('has checked').isVisible(), false);
  await publisher.locator('summary').click();
  await publisher.getByText('has checked').waitFor();
  await dialog
    .locator('.ext-review-item')
    .filter({ hasText: 'New permissions:' })
    .getByText('Use the internet')
    .first()
    .waitFor();
  requests = [];
  await reloaded(() => dialog.locator('.ext-accept').click());
  await page.waitForFunction(() => window.started?.length === 2);
  assert.deepEqual((await started()).sort(), [
    [base, '1.1.0', 'update', '1.0.0'],
    [reader, '1.1.0', 'update', '1.0.0'],
  ]);
  assert.equal(requests.filter(path => path === 'index.json').length, 1);
  await open();
  await page.waitForFunction(() => window.started?.length === 2);
  assert.equal((await started())[0][2], 'startup');
  assert.equal(await notice.count(), 0);

  // Keep the old version, and go on with it offline.
  publish(base, 'Base', '1.2.0');
  await open();
  await row(reader)
    .getByText(/Waits for your decision about Base/)
    .waitFor();
  await shot('provider-waits');
  await reloaded(() =>
    row(base).getByRole('button', { name: 'Keep version 1.1.0' }).click()
  );
  offline = true;
  await open();
  await page.waitForFunction(() => window.started?.length === 2);
  offline = false;

  // A version that cannot run here does not replace the old one.
  publish(base, 'Base', '2.0.0', { engines: { affine: '>=99' } });
  await open();
  await row(base).getByText(`Requires ${product} >=99`).waitFor();
  assert.equal(await toggle(base).getAttribute('aria-checked'), 'true');

  // The server revokes the version that runs, and withdraws the other plugin.
  revoked.set(base, [
    catalogEntry(base, {
      'dist/renderer.js': releases.get(base)['dist/renderer.js'],
    }).files['dist/renderer.js'],
  ]);
  releases.delete(reader);
  await open('');
  await message(
    page,
    /No longer offered by your plugin server: Reader/
  ).waitFor();
  await message(
    page,
    /unsafe by your plugin server and stopped: Base/
  ).waitFor();
  assert.deepEqual(await started(), []);
  await page.getByRole('button', { name: 'Review', exact: true }).click();
  const gone = page.locator('article[data-withdrawn]');
  await gone.getByText('1.1.0').waitFor();
  await shot('withdrawn');
  await inside();
  page.once('dialog', question => question.accept());
  await gone.getByRole('button', { name: /Remove.* Reader/ }).click();
  await gone.waitFor({ state: 'detached' });

  // A plugin whose update waits can be removed without running the new code.
  const extra = 'org.example.extra';
  publish(extra, 'Extra', '1.0.0');
  await open();
  await page.getByRole('button', { name: 'Add plugin' }).click();
  await row(extra).getByRole('button', { name: 'Install' }).click();
  await dialog.locator('.ext-accept').click();
  await page.waitForFunction(() => window.started?.length === 1);
  publish(extra, 'Extra', '1.1.0');
  await open();
  await row(extra).getByRole('button', { name: 'Extra details' }).click();
  requests = [];
  page.once('dialog', question => question.accept());
  await reloaded(() =>
    row(extra).getByRole('button', { name: 'Remove', exact: true }).click()
  );
  await page.getByText('Base').first().waitFor();
  assert.equal(await row(extra).count(), 0);
  assert.deepEqual(await started(), []);
  assert.equal(requests.includes(`${extra}/dist/renderer.js`), false);

  // What it kept in the workspace can be deleted afterwards. So can the data of
  // a plugin that the catalog does not have.
  await page.evaluate(() => {
    const { rootYDoc } = window.runtime.binding.workspace;
    for (const id of ['org.example.extra', 'org.example.unlisted']) {
      rootYDoc.getMap(`plugin:${id}`).set('deck', { cards: 3 });
    }
  });
  await page.getByRole('button', { name: 'Add plugin' }).click();
  await row(extra).getByRole('button', { name: 'Extra details' }).click();
  const unlisted = page.getByRole('button', {
    name: 'Workspace data of org.example.unlisted',
  });
  await unlisted.waitFor();
  await row(extra)
    .getByRole('button', { name: 'Workspace data of Extra' })
    .click();
  await dialog.getByText('Values shared by all members').waitFor();
  await shot('data');
  await inside();
  const remove = dialog.getByRole('button', { name: 'Delete data' });
  assert.equal(await remove.isDisabled(), true);
  await dialog.getByLabel('To delete it, type Extra').fill('extra');
  await remove.click();
  await dialog.getByText('The workspace data of Extra was deleted.').waitFor();
  await dialog.getByRole('button', { name: 'Close' }).last().click();
  await dialog.waitFor({ state: 'detached' });
  await unlisted.click();
  await dialog.getByLabel(/type org\.example\.unlisted/).waitFor();
  assert.deepEqual(
    await page.evaluate(() => {
      const { rootYDoc } = window.runtime.binding.workspace;
      return ['extra', 'unlisted'].map(
        name => rootYDoc.getMap(`plugin:org.example.${name}`).size
      );
    }),
    [0, 1]
  );

  // Safe mode uses the same names and shows no switch without a version.
  await open('', '?safe');
  await page.getByText('Base').first().waitFor();
  await shot('safe-mode');
  assert.deepEqual(errors, []);
  await context.close();
  console.log(
    mobile ? 'mobile' : 'desktop',
    'install, kept off, notice, review, keep, revoke, remove and data passed'
  );
}
