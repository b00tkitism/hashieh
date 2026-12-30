// A sign-in in a real browser: the pop-up, a provider that cuts off its opener,
// the static callback page and the browser's own storage. No network is used.
// Add --webkit for the other engine.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

import { build } from 'esbuild';
import { chromium, webkit } from 'playwright';

const app = 'http://localhost:33178';
// Not a secure context, like a server on a local network without HTTPS.
const insecure = 'http://notes.example.org';
const provider = 'http://127.0.0.1:33179';
const { outputFiles } = await build({
  stdin: {
    contents: `
      import { Host } from './host';
      import { authPlatform } from './oauth';
      (async () => {
        const host = new Host({
          version: '0.27.5',
          platform: 'web',
          modules: {},
          storage: localStorage,
          auth: authPlatform('web'),
        });
        const id = 'org.example.test';
        await host.load([{
          installed: true,
          enabled: true,
          approval: 'sha256:fixture',
          assets: new Map(),
          base: '/plugin/',
          manifest: {
            id,
            version: '1.0.0',
            name: 'Test',
            main: 'dist/renderer.js',
            tier: 'stable',
            platforms: ['web'],
            capabilities: ['net', 'storage'],
            sdkVersion: '1.0.0',
          },
          load: async () => ({ activate: context => context }),
        }]);
        await host.start();
        window.host = host;
        window.context = await host.activate(id);
        window.resumed = [];
        document.querySelector('button').onclick = () => {
          window.result = context.auth
            .authorize({
              url: '${provider}/authorize?client_id=test',
              pkce: isSecureContext,
            })
            .catch(error => error.name);
        };
        window.ready = true;
      })();
    `,
    resolveDir: resolve(import.meta.dirname, '../src'),
    loader: 'ts',
  },
  bundle: true,
  banner: { js: "environment = { subPath: '' }; BUILD_CONFIG = {};" },
  format: 'iife',
  write: false,
});
const callback = await readFile(
  new URL('../../core/public/plugin-callback.html', import.meta.url)
);
const engine = process.argv.includes('--webkit') ? webkit : chromium;
const browser = await engine.launch();
try {
  const context = await browser.newContext();
  const html = (body, headers) => ({
    contentType: 'text/html',
    headers,
    body: `<!doctype html><title>Test</title>${body}`,
  });
  await context.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin === provider) {
      return route.fulfill(
        html('<a>Allow</a>', { 'cross-origin-opener-policy': 'same-origin' })
      );
    }
    if (url.pathname === '/plugin-callback.html') {
      return route.fulfill({ contentType: 'text/html', body: callback });
    }
    return url.pathname === '/'
      ? route.fulfill(html('<button>Connect</button>'))
      : route.fulfill({ status: 404 });
  });
  const start = async (origin = app) => {
    const page = await context.newPage();
    page.on('pageerror', error => assert.fail(error));
    await page.goto(origin);
    await page.addScriptTag({ content: outputFiles[0].text });
    await page.waitForFunction(() => window.ready);
    return page;
  };
  const page = await start();
  const signIn = async (tab = page) => {
    const opened = context.waitForEvent('page');
    await tab.click('button');
    const popup = await opened;
    await popup.waitForURL(`${provider}/**`);
    assert.equal(await popup.evaluate(() => window.opener), null);
    const query = new URL(popup.url()).searchParams;
    return { popup, query };
  };
  const answer = ({ popup, query }) =>
    popup.goto(
      `${query.get('redirect_uri')}?code=not-a-real-code&state=${query.get('state')}`
    );

  const first = await signIn();
  await page.waitForSelector('dialog .ext-accept');
  const closed = first.popup.waitForEvent('close');
  await answer(first);
  const { params, codeVerifier } = await page.evaluate(() => window.result);
  assert.deepEqual(params, { code: 'not-a-real-code' });
  assert(codeVerifier.length >= 43);
  await closed;
  assert.equal(await page.locator('dialog').count(), 0);

  // The app reloads while the person is at the provider.
  const second = await signIn();
  await page.reload();
  await page.addScriptTag({ content: outputFiles[0].text });
  await page.waitForFunction(() => window.ready);
  await answer(second);
  assert(!second.popup.isClosed() && !second.popup.url().includes('code='));
  await page.evaluate(() => {
    window.stopped = 0;
    context.auth.onDidResume(() => window.stopped++).dispose();
    window.resumed = new Promise(resolve => {
      window.handler = context.auth.onDidResume(resolve);
    });
  });
  const resumed = await page.evaluate(() => window.resumed);
  assert.deepEqual(resumed.params, { code: 'not-a-real-code' });
  assert.equal(await page.evaluate(() => window.stopped), 0);
  await page.evaluate(() => handler.dispose());

  // Two tabs: only one gets each answer, and an open one takes over from one
  // that closed.
  for (const origin of [app, insecure]) {
    const waiting = await start(origin);
    assert.equal(
      await waiting.evaluate(() => !!navigator.locks),
      origin === app
    );
    await waiting.evaluate(() => {
      window.codes = [];
      context.auth.onDidResume(({ params }) => codes.push(params.code));
    });
    const running = await start(origin);
    const whole = await signIn(running);
    const done = whole.popup.waitForEvent('close');
    await answer(whole);
    const { params } = await running.evaluate(() => window.result);
    assert.deepEqual(params, { code: 'not-a-real-code' });
    await done;
    await waiting.waitForTimeout(1000);
    assert.deepEqual(await waiting.evaluate(() => codes), []);

    const left = await signIn(running);
    await running.close();
    const finished = left.popup.waitForEvent('close');
    await answer(left);
    await finished;
    assert.deepEqual(await waiting.evaluate(() => codes), ['not-a-real-code']);
    await waiting.close();
  }

  await page.evaluate(async () => {
    window.seen = new Promise(resolve => {
      context.secrets.onDidChange(resolve);
    });
  });
  const other = await start();
  await other.evaluate(() => context.secrets.set('token', 'not-a-real-token'));
  assert.deepEqual(await page.evaluate(() => window.seen), ['token']);
  assert.equal(
    await page.evaluate(() => context.secrets.get('token')),
    'not-a-real-token'
  );
  assert.deepEqual(await page.evaluate(() => context.secrets.keys()), [
    'token',
  ]);
  await page.evaluate(() => host.removeCatalogPlugin(context.plugin.id));
  const left = await page.evaluate(async () => {
    const open = indexedDB.open('affine-plugin-secrets');
    await new Promise(resolve => (open.onsuccess = resolve));
    const all = open.result.transaction('local').objectStore('local').count();
    await new Promise(resolve => (all.onsuccess = resolve));
    return all.result;
  });
  assert.equal(left, 0);
} finally {
  await browser.close();
}
console.log(`Sign-in and secrets work in ${engine.name()}`);
