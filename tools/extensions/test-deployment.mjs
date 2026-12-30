// node tools/extensions/test-deployment.mjs <SDK>/marketplace/catalog [--mobile] [--webkit]
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { extname, resolve, sep } from 'node:path';
import { parseArgs } from 'node:util';

import { chromium, devices, webkit } from '@playwright/test';

import { deploymentPack } from './deployment-pack.mjs';

const {
  positionals,
  values: { mobile, webkit: safari },
} = parseArgs({
  allowPositionals: true,
  options: { mobile: { type: 'boolean' }, webkit: { type: 'boolean' } },
});
assert.equal(positionals.length, 1, 'Supply the built SDK catalog directory');
const { entries } = JSON.parse(deploymentPack(resolve(positionals[0])));
assert.deepEqual(entries.map(entry => entry.id).sort(), [
  'ir.abnoos.annotations',
  'ir.abnoos.block-index',
  'ir.abnoos.excalidraw',
  'ir.abnoos.flashcards',
  'ir.abnoos.graph',
  'ir.abnoos.linked',
  'ir.abnoos.workbench',
]);
const target = mobile ? 'mobile' : 'web';
const dist = resolve(
  import.meta.dirname,
  '../../packages/frontend/apps',
  target,
  'dist'
);
const origin = 'https://app.example.test';
const old = 'https://old.invalid/plugins/';
const developer = 'http://127.0.0.1:49157/';
const forbiddenOrigins = new Set([
  new URL(old).origin,
  new URL(developer).origin,
]);
const scope = 'extensions:local:';

// Independently identify the release the host successfully activated. Its
// approval covers every file and the source, including for asset-only updates.
function approval(root, { id, files }) {
  const pairs = Object.keys(files)
    .sort()
    .map(key => [key, files[key]]);
  const bytes = JSON.stringify([root + id + '/', pairs]);
  return 'sha256:' + createHash('sha256').update(bytes).digest('hex');
}

function activations(root) {
  return Object.fromEntries(
    entries.map(entry => [
      scope + 'plugin:' + entry.id + ':activated',
      { approval: approval(root, entry), version: entry.version },
    ])
  );
}

const deployed = activations('affine-deployment://packages/');
const previous = activations(old);
const owner = entries.find(entry => entry.id === 'ir.abnoos.block-index');
const grantKey = scope + 'deployment:grants:' + owner.id;
const legacy = {
  [scope + 'affine:trusted-plugin-server']: old,
  // This manual install asked for exactly the same access. Even then the
  // deployment must start with its own grants and its own failure count.
  [scope + 'grants:' + owner.id]: JSON.stringify({
    approval: approval(old, owner),
    allowed: { 'ai.tools': false },
    requested: ['ai.tools', 'storage'],
  }),
  [scope + 'plugin:' + owner.id + ':failures']: '99',
  [scope + 'developer']: JSON.stringify({
    root: developer,
    plugins: Object.fromEntries(entries.map(({ id }) => [id, { access: [] }])),
  }),
};
for (const [index, entry] of entries.entries()) {
  const state = ['removed:', 'disabled:'][index] ?? '';
  legacy[scope + 'enabled:' + entry.id] = state + approval(old, entry);
}

async function profile(browser, stale) {
  const initial = {
    disableSharedWorker: 'true',
    app_config: '{"onBoarding":false}',
    ...(stale && legacy),
  };
  if (stale) {
    for (const [name, value] of Object.entries(previous))
      initial[name] = JSON.stringify(value);
  }
  const context = await browser.newContext({
    ...(mobile
      ? devices[safari ? 'iPhone 14' : 'Pixel 5']
      : { viewport: { width: 1366, height: 840 } }),
    locale: 'en-US',
    serviceWorkers: 'block',
    storageState: {
      cookies: [],
      origins: [
        {
          origin,
          localStorage: Object.entries(initial).map(([name, value]) => ({
            name,
            value,
          })),
        },
      ],
    },
  });
  const catalogRequests = [];
  const errors = [];
  context.on('weberror', event =>
    errors.push(event.error().message.slice(0, 200))
  );
  await context.routeWebSocket(/.*/, socket => socket.close());
  await context.route(/^https?:/, async route => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;
    if (
      forbiddenOrigins.has(url.origin) ||
      /\/(plugins|catalog|affine-plugins|bundled-plugins)(\/|$)|\/(affine-plugin|index|revision)\.json$/i.test(
        path
      )
    ) {
      catalogRequests.push(url.origin + path);
      return route.abort();
    }
    if (url.origin !== origin) return route.abort();
    if (path === '/api/auth/session') return route.fulfill({ json: {} });
    if (path.startsWith('/api/') || path === '/graphql')
      return route.fulfill({ status: 404 });
    const file = resolve(
      dist,
      request.isNavigationRequest() || !extname(path)
        ? 'index.html'
        : '.' + path
    );
    if (!file.startsWith(dist + sep)) return route.abort();
    return route
      .fulfill({ path: file })
      .catch(() => route.fulfill({ status: 404 }));
  });
  // Observe the actual bytes handed to import(). A prepared module alone
  // does not prove that activate() completed. Check both below.
  await context.addInitScript(() => {
    const create = URL.createObjectURL.bind(URL);
    window.deploymentScripts = [];
    URL.createObjectURL = blob => {
      if (blob.type === 'text/javascript') {
        window.deploymentScripts.push(
          blob
            .arrayBuffer()
            .then(data => crypto.subtle.digest('SHA-256', data))
            .then(data =>
              Array.from(new Uint8Array(data), n =>
                n.toString(16).padStart(2, '0')
              ).join('')
            )
        );
      }
      return create(blob);
    };
  });
  return { context, errors, catalogRequests, stale };
}

// Two of the seven packages start on the first document event.
async function openNote(page) {
  if (mobile) {
    const detail = page.getByTestId('detail-page-header-more-button');
    const create = page.getByRole('tab', { name: 'New Page', exact: true });
    await detail.or(create).filter({ visible: true }).first().waitFor();
    if (!(await detail.isVisible())) await create.tap();
    await detail.waitFor();
  }
  await page
    .locator('editor-host [data-block-id]')
    .first()
    .waitFor({ state: 'attached' });
}

async function settings(page) {
  let panel;
  if (mobile) {
    await page
      .getByTestId('page-header-back')
      .filter({ visible: true })
      .first()
      .tap();
    const button = page
      .getByTestId('settings-button')
      .filter({ visible: true });
    const home = page.locator(
      '#app-tabs:visible [role="tab"][aria-label="home"]'
    );
    await button.or(home).first().waitFor();
    if (!(await button.isVisible())) await home.tap();
    await button.tap();
    panel = page
      .getByRole('dialog')
      .filter({ has: page.getByText('Appearance', { exact: true }) });
    await panel.getByText('Settings', { exact: true }).first().waitFor();
  } else {
    await page.getByTestId('settings-modal-trigger').first().click();
    panel = page.getByTestId('setting-modal');
    await panel.getByTestId('appearance-panel-trigger').waitFor();
    await panel.getByTestId('experimental-features-trigger').click();
    const prompt = panel.getByTestId('experimental-prompt');
    await prompt.waitFor();
    assert.doesNotMatch(await prompt.innerText(), /plugin system/i);
    await prompt.getByText('Experimental features', { exact: true }).waitFor();
  }
  await noManager(page, panel);
}

async function noManager(page, panel) {
  assert.equal(
    await panel.getByText(/^(Plugins|Add plugin|Developer mode)$/i).count(),
    0
  );
  assert.equal(
    await page
      .locator(
        [
          '[data-testid="plugin-settings"]',
          '[data-event-arg="plugin:manage"]',
          '[data-settings-target="plugin:manage"]',
          'article[data-plugin], .ext-switch, .ext-install',
          'a[href*="plugin:manage"], a[href*="plugin%3Amanage" i]',
          '[data-server-store], [data-plugins-off], .ext-settings > .ext-head, .ext-developer',
        ].join(', ')
      )
      .count(),
    0,
    'Unexpected plugin management controls'
  );
}

async function reviewAccess(page, fresh) {
  const press = locator => (mobile ? locator.tap() : locator.click());
  if (mobile) {
    await press(page.locator('button.ext-launcher'));
    await press(
      page.locator('dialog[data-plugin-sheet] [data-review-access-trigger]')
    );
  } else {
    await page.keyboard.press('ControlOrMeta+k');
    const palette = page.getByTestId('cmdk-quick-search');
    await palette.locator('input').fill('Review access');
    await palette
      .locator(
        '[data-testid="cmdk-label"][data-value="command:affine:review-access"]'
      )
      .click();
  }
  const dialog = page.locator('dialog[data-review-access]');
  await dialog
    .getByRole('heading', { name: 'Review access', exact: true })
    .waitFor();
  await press(
    dialog
      .locator('details.ext-access-entry > summary')
      .filter({ hasText: /^Block index$/ })
  );
  const toggle = dialog.locator(
    'details.ext-access-entry[open] [data-permission="ai.tools"] .ext-grant-switch input[role="switch"]'
  );
  await toggle.waitFor();
  await noManager(page, dialog);
  assert.equal(
    await dialog.getByText(/^(Install|Uninstall|Check for updates)$/i).count(),
    0
  );
  assert.equal(
    await toggle.isChecked(),
    true,
    'Manual refusal must not follow the deployment'
  );
  assert.equal(
    await page.evaluate(key => localStorage.getItem(key), grantKey),
    null
  );
  if (fresh) {
    for (const allowed of [false, true]) {
      if (mobile) await toggle.tap();
      else await toggle.press('Space');
      await page.waitForFunction(
        ({ key, allowed }) =>
          JSON.parse(localStorage.getItem(key) ?? 'null')?.allowed?.[
            'ai.tools'
          ] === allowed,
        { key: grantKey, allowed }
      );
      assert.equal(await toggle.isChecked(), allowed);
      const saved = await page.evaluate(
        key => JSON.parse(localStorage.getItem(key)),
        grantKey
      );
      assert.equal(
        saved.approval,
        approval('affine-deployment://packages/', owner)
      );
    }
  }
  await press(
    dialog.locator('header').getByRole('button', { name: 'Close', exact: true })
  );
  await dialog.waitFor({ state: 'detached' });
}

async function check(profile, label, plugins, location = origin) {
  const { context, stale, errors, catalogRequests } = profile;
  const page = await context.newPage();
  page.setDefaultTimeout(45_000);
  const url = new URL(location);
  if (plugins) url.searchParams.set('plugins', plugins);
  const off = plugins === 'off';
  try {
    await page.goto(url.href, { waitUntil: 'domcontentloaded' });
    await openNote(page);
    const note = page.url();
    if (!off) {
      await page.waitForFunction(
        expected =>
          Object.entries(expected).every(([key, value]) => {
            const actual = JSON.parse(localStorage.getItem(key) ?? 'null');
            return (
              actual?.approval === value.approval &&
              actual.version === value.version
            );
          }),
        deployed
      );
      if (label === 'fresh' || label === 'stale')
        await reviewAccess(page, !stale);
    }
    await settings(page);
    const state = await page.evaluate(async () => {
      const active = {};
      const choices = {};
      for (const key of Object.keys(localStorage)) {
        if (/^extensions:local:plugin:.+:activated$/.test(key))
          active[key] = JSON.parse(localStorage.getItem(key));
        if (
          /^extensions:local:(enabled:|grants:|plugin:.+:failures$|developer$|affine:trusted-plugin-server$)/.test(
            key
          )
        )
          choices[key] = localStorage.getItem(key);
      }
      return {
        active,
        choices,
        host: !!window.__AFFINE_EXT__,
        scripts: await Promise.all(window.deploymentScripts),
      };
    });
    assert.equal(state.host, !off);
    assert.deepEqual(state.active, off ? previous : deployed);
    assert.deepEqual(state.choices, stale ? legacy : {});
    for (const { id, files } of entries)
      assert.equal(state.scripts.includes(files['dist/renderer.js']), !off, id);
    assert.deepEqual(catalogRequests, []);
    assert.deepEqual(errors, []);
    console.log(
      `${target} ${label}: ${off ? 0 : entries.length} packages, no manager or catalog requests`
    );
    return note;
  } catch (error) {
    console.error(
      label,
      { catalogRequests, errors },
      await page
        .evaluate(
          expected => ({
            host: !!window.__AFFINE_EXT__,
            editor: !!document.querySelector('editor-host'),
            imported: window.deploymentScripts?.length,
            missing: Object.keys(expected).filter(
              key =>
                JSON.parse(localStorage.getItem(key) ?? 'null')?.approval !==
                expected[key].approval
            ),
          }),
          off ? previous : deployed
        )
        .catch(String)
    );
    throw error;
  } finally {
    await page.close();
  }
}

const browser = await (safari ? webkit : chromium).launch();
try {
  for (const scenario of ['fresh', 'stale', 'recovery']) {
    const test = await profile(browser, scenario !== 'fresh');
    try {
      if (scenario === 'fresh') await check(test, scenario);
      if (scenario === 'stale') await check(test, scenario, 'dev');
      if (scenario === 'recovery') {
        const note = await check(test, 'safe mode', 'off');
        await check(test, 'recovered with untrusted URL', developer, note);
      }
    } finally {
      await test.context.close();
    }
  }
} finally {
  await browser.close();
}
