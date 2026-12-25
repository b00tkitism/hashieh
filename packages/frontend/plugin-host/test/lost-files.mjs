// A connection that loses files must never leave an empty page:
//
//   node test/lost-files.mjs [--mobile] [--webkit] [--every]
//
// Needs the built web or phone app. --every loses each file that the page
// loads for a note, one after the other, and takes some minutes.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { extname, join, resolve, sep } from 'node:path';

import { chromium, devices, webkit } from 'playwright';

const mobile = process.argv.includes('--mobile');
const safari = process.argv.includes('--webkit');
const every = process.argv.includes('--every');
const root = resolve(
  import.meta.dirname,
  `../../apps/${mobile ? 'mobile' : 'web'}/dist`
);
const origin = 'https://app.example.test';
const browser = await (safari ? webkit : chromium).launch();

/** Opens the start page and calls `lose` for each file, with its count. */
async function open(lose = () => false, options = {}) {
  const context = await browser.newContext({
    ...(mobile ? devices[safari ? 'iPhone 14' : 'Pixel 5'] : {}),
    ...options,
  });
  const page = await context.newPage();
  page.setDefaultTimeout(60000);
  await page.addInitScript(() =>
    localStorage.setItem('app_config', '{"onBoarding":false}')
  );
  const asked = new Map();
  const files = [];
  const state = { lose };
  await context.route(/^https?:/, async route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    const path = url.pathname;
    if (/^\/(api|graphql|plugins|socket\.io)/.test(path)) {
      return route.fulfill(
        path === '/api/auth/session'
          ? { json: { user: null } }
          : { status: 404 }
      );
    }
    if (/\.(js|css)$/.test(path) && !path.endsWith('.worker.js')) {
      const count = (asked.get(path) ?? 0) + 1;
      asked.set(path, count);
      if (count === 1) files.push(path);
      if (state.lose(path, count)) return route.abort('connectionfailed');
    }
    const file = resolve(root, extname(path) ? '.' + path : 'index.html');
    assert(file.startsWith(root + sep));
    return route
      .fulfill({ path: file })
      .catch(() => route.fulfill({ status: 404 }));
  });
  await page.goto(origin, { waitUntil: 'commit' });
  const app = page
    .getByTestId(mobile ? 'settings-button' : 'sidebar-new-page-button')
    .or(page.getByTestId('detail-page-header-more-button'))
    .filter({ visible: true })
    .first();
  const note = page.locator('affine-page-root').first();
  const reload = page.getByRole('button', { name: /^Reload/ }).first();
  return { page, context, files, state, app, note, reload };
}

try {
  const whole = await open();
  await whole.app.waitFor();
  await whole.note.waitFor();
  await whole.page.waitForTimeout(3000);
  const start = await whole.page.evaluate(() =>
    [
      ...document.querySelectorAll(
        'body > script, head > link[rel=stylesheet]'
      ),
    ].map(element => new URL(element.src || element.href).pathname)
  );
  const later = whole.files.filter(path => !start.includes(path));
  await whole.context.close();
  const handler = '/js/global-error-handler.js';
  assert.equal(start.find(path => path.endsWith('.js')), handler);
  // A server of your own sends this page, and makes others from the manifest.
  assert.match(
    await readFile(join(root, 'selfhost.html'), 'utf8'),
    /src="\/js\/global-error-handler\.js"/
  );
  const manifest = await readFile(join(root, 'assets-manifest.json'), 'utf8');
  assert.equal('/' + JSON.parse(manifest).js[0], handler);
  console.log(`${start.length} files at the start, ${later.length} after it`);
  // The phone page had more than two hundred.
  assert(later.length < 80, `The app comes in ${later.length} small files`);

  const once = await open((path, count) => count === 1 && path !== handler);
  await once.app.waitFor();
  await once.note.waitFor();
  await once.context.close();
  console.log('Each file was lost once: the page opened');

  const last = start.at(-1);
  for (const [locale, sentence] of [
    ['en-US', /^The page did not load/],
    ['fa-IR', /^صفحه بارگذاری نشد/],
  ]) {
    const { page, context, state, app } = await open(path => path === last, {
      locale,
    });
    const failed = page.getByRole('alert').filter({ hasText: sentence });
    await failed.waitFor();
    state.lose = () => false;
    await failed.getByRole('button').click();
    await app.waitFor();
    await context.close();
  }
  console.log(
    'A file of the start was lost: a sentence and a button that helps'
  );

  const lost = every ? [...start.filter(p => p !== handler), ...later] : [];
  if (!every) {
    // The page of the note, which the router loads.
    lost.push(later.find(path => path.endsWith('.js')));
  }
  const empty = [];
  await Promise.all(
    Array.from({ length: 4 }, async () => {
      for (let path; (path = lost.shift());) {
        const { page, context, app, reload } = await open(p => p === path);
        const shown = await Promise.race([
          app.waitFor({ timeout: 40000 }).then(() => 'the app'),
          reload.waitFor({ timeout: 40000 }).then(() => 'a button to reload'),
        ]).catch(() => 'NOTHING');
        if (shown === 'NOTHING') empty.push(path);
        if (every || shown === 'NOTHING') console.log(shown, 'without', path);
        if (shown === 'NOTHING' && every) {
          await page.screenshot({ path: join(root, '../lost-file.png') });
        }
        await context.close();
      }
    })
  );
  assert.deepEqual(empty, [], 'The page stays empty without these');
  console.log('A file that is gone for good: never an empty page');
} finally {
  await browser.close();
}
