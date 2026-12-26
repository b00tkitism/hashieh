// Real editors in a browser, with the plugin of fixtures/command-targets.mjs.
// Scripts that use it take --webkit; BA_ONLY runs only the checks whose name
// contains it, BA_DEBUG prints the console and BA_SHOTS saves failures there.
// BA_PART=2/3 runs every third check, from the second one on. browsers.mjs
// compares what the parts print at the end.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { build } from 'esbuild';
import { chromium, webkit } from 'playwright';

export const isWebKit = process.argv.includes('--webkit');
const fixture = name => resolve(import.meta.dirname, 'fixtures', name);
const { outputFiles } = await build({
  entryPoints: [fixture('command-targets.mjs')],
  bundle: true,
  format: 'esm',
  // Browsers do not have the accessor keyword of BlockSuite's decorators.
  target: 'es2022',
  minifyWhitespace: true,
  minifySyntax: true,
  write: false,
  logLevel: 'error',
  define: { 'process.env.NODE_ENV': '"production"', BUILD_CONFIG: '{}' },
  alias: { yjs: fileURLToPath(import.meta.resolve('yjs')) },
  jsx: 'automatic',
  loader: { '.wasm': 'empty', '.png': 'empty', '.svg': 'dataurl' },
  plugins: [
    {
      name: 'runtime',
      setup: builder =>
        builder.onResolve({ filter: /^\.\/runtime$/ }, () => ({
          path: fixture('command-targets-runtime.mjs'),
        })),
    },
  ],
});
const bundle = Buffer.from(outputFiles[0].contents);
const html =
  '<!doctype html><meta charset="utf-8"><body><script type="module" src="/app.js"></script>';
const server = createServer((request, response) => {
  const { pathname } = new URL(request.url ?? '/', 'http://127.0.0.1');
  const js = pathname.endsWith('.js');
  response.writeHead(200, {
    'content-type': js ? 'text/javascript' : 'text/html; charset=utf-8',
  });
  response.end(js ? bundle : html);
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
server.unref();
export const origin = `http://127.0.0.1:${server.address().port}/`;
const browser = await (isWebKit ? webkit : chromium).launch();
const only = process.env.BA_ONLY ?? '';
const { BA_PART: part = '1/1' } = process.env;
assert.match(part, /^[1-9]\d*\/[1-9]\d*$/, 'BA_PART is not like 2/3');
const [index, parts] = part.split('/').map(Number);
assert(index <= parts, `There is no part ${part}`);
let count = 0;
let ran = 0;
const failures = [];
export async function check(name, run, { platform } = {}) {
  const isMine = count % parts === index - 1;
  count++;
  if (!isMine || !name.includes(only)) {
    return;
  }
  ran++;
  const context = await browser.newContext({
    viewport: { width: 1280, height: 720 },
  });
  const page = await context.newPage();
  page.setDefaultTimeout(isWebKit ? 20_000 : 8000);
  const errors = [];
  page.on('pageerror', error => {
    // The browser only says that it goes on in the next frame, as when AFFiNE's
    // toolbar gets its place. A loop says so in every frame, which only the
    // page itself can count.
    if (!String(error).includes('ResizeObserver loop')) {
      errors.push(String(error));
    }
  });
  await page.addInitScript(() => {
    let last = 0;
    let row = 0;
    window.resizeLoops = 0;
    window.addEventListener('error', ({ message, timeStamp }) => {
      if (String(message).includes('ResizeObserver loop')) {
        row = timeStamp - last < 250 ? row + 1 : 1;
        last = timeStamp;
        window.resizeLoops = Math.max(window.resizeLoops, row);
      }
    });
  });
  if (process.env.BA_DEBUG) {
    page.on('console', message => console.log('  >', message.text()));
  }
  if (platform) {
    await page.addInitScript(value => {
      Object.defineProperty(navigator, 'platform', { get: () => value });
    }, platform);
  }
  try {
    await page.goto(origin, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.ready);
    await run(page);
    assert.deepEqual(errors, []);
    const loops = await page.evaluate(() => window.resizeLoops);
    assert(loops < 20, `A ResizeObserver goes on in ${loops} frames in a row`);
    console.log('ok', name);
  } catch (error) {
    failures.push(name);
    console.error('not ok', name, error, errors);
    if (process.env.BA_SHOTS) {
      await page.screenshot({
        path: `${process.env.BA_SHOTS}/${name.replaceAll(/\W+/g, '-')}.png`,
      });
    }
  } finally {
    await context.close();
  }
}

export const mod = 'Control';
export const line = (page, pane, index = 0) =>
  page.locator(`[data-pane="${pane}"] affine-paragraph v-line`).nth(index);
export const calls = page => page.evaluate(() => window.calls);
export const settle = page => page.waitForTimeout(150);
/** One note in one pane, with a plugin. */
export const single = async (page, readonly = false) => {
  await page.evaluate(async readonly => {
    addNote('a');
    if (readonly) stores.a.readonly = true;
    activate('a', readonly);
    await start();
    await openEditor('a', 'left');
  }, readonly);
  await line(page, 'left').waitFor();
};
/** Put the caret at the start of a line, then select this many characters. */
export const select = async (page, pane, index, from, length) => {
  await line(page, pane, index).click();
  await page.keyboard.press('Home');
  for (let i = 0; i < from; i++) await page.keyboard.press('ArrowRight');
  for (let i = 0; i < length; i++)
    await page.keyboard.press('Shift+ArrowRight');
  await page.waitForFunction(
    ([from, length]) => {
      const at = ctx.selection.get();
      return at?.offset === from && at.length === length;
    },
    [from, length]
  );
};
export const last = async (page, name) => {
  await page.waitForFunction(name => window.calls.at(-1)?.[0] === name, name);
  return page.evaluate(() => window.calls.at(-1)[1]);
};
export const notice = (page, text) =>
  page.getByText(text, { exact: true }).first().waitFor();

/** Dispatch a key as another keyboard or system would report it. */
export const pressRaw = (page, init) =>
  page.evaluate(
    init =>
      document.activeElement.dispatchEvent(
        new KeyboardEvent('keydown', {
          bubbles: true,
          cancelable: true,
          composed: true,
          ...init,
        })
      ),
    init
  );

export async function finish() {
  try {
    await browser.close();
  } finally {
    server.closeAllConnections?.();
    server.close();
  }
  if (parts > 1) {
    console.log(`Part ${part}: ${ran} of ${count} checks`);
  }
  console.log(failures.length ? `${failures.length} failed` : 'All passed');
  process.exitCode = failures.length ? 1 : 0;
}
