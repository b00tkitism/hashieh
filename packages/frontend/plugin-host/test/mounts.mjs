// Views keep their DOM, focus, caret, scroll position and typed text while
// their props change. Runs the real host, page editor and slots in a browser,
// with a plugin built by the SDK:
//   node test/mounts.mjs <extensions repository> [--webkit]
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { build } from 'esbuild';
import { chromium, webkit } from 'playwright';

const sdk = process.argv[2];
assert(sdk, 'Pass the root of the extensions repository');
const engine = process.argv.includes('--webkit') ? webkit : chromium;
const { rewrite } = await import(
  pathToFileURL(resolve(sdk, 'packages/cli/build.mjs'))
);
const fixture = name => resolve(import.meta.dirname, 'fixtures', name);
const bundle = async (entry, options) => {
  const { outputFiles } = await build({
    entryPoints: [fixture(entry)],
    bundle: true,
    format: 'esm',
    // Browsers do not have the accessor keyword of BlockSuite's decorators.
    target: 'es2022',
    write: false,
    logLevel: 'error',
    define: { 'process.env.NODE_ENV': '"production"', BUILD_CONFIG: '{}' },
    ...options,
  });
  return outputFiles[0].text;
};
const [app, blocks, panels] = await Promise.all([
  bundle('mounts.mjs', {
    alias: { yjs: fileURLToPath(import.meta.resolve('yjs')) },
    jsx: 'automatic',
    loader: { '.wasm': 'empty', '.png': 'empty', '.svg': 'dataurl' },
    plugins: [
      {
        name: 'runtime',
        setup: builder =>
          builder.onResolve({ filter: /^\.\/runtime$/ }, () => ({
            path: fixture('mounts-runtime.mjs'),
          })),
      },
    ],
  }),
  ...['mounts-blocks.mjs', 'mounts-panels.mjs'].map(entry =>
    bundle(entry, {
      alias: { '@affine-ext/api': resolve(sdk, 'packages/api/index.js') },
      plugins: [rewrite('stable')],
    })
  ),
]);

const browser = await engine.launch();
// Run only the checks whose name contains this text.
const only = process.env.BA_ONLY ?? '';
const failures = [];
async function check(name, run) {
  if (!name.includes(only)) {
    return;
  }
  const page = await browser.newPage();
  page.setDefaultTimeout(20000);
  const errors = [];
  page.on('pageerror', error => errors.push(String(error)));
  try {
    // Leave the plugin's own blob: URL alone.
    await page.route('http://localhost/**', route =>
      route.fulfill({
        contentType: route.request().url().endsWith('.js')
          ? 'text/javascript'
          : 'text/html',
        body: route.request().url().endsWith('.js')
          ? app
          : '<!doctype html><script type="module" src="/app.js"></script>',
      })
    );
    await page.goto('http://localhost/');
    await page.waitForFunction(() => window.ready);
    await run(page);
    assert.deepEqual(errors, []);
    console.log('ok', name);
  } catch (error) {
    failures.push(name);
    console.error('not ok', name, error, errors);
  } finally {
    await page.close();
  }
}
const log = (page, name) =>
  page.evaluate(
    name => ({
      mount: log[`${name}:mount`] ?? 0,
      update: log[`${name}:update`] ?? 0,
      dispose: log[`${name}:dispose`] ?? 0,
    }),
    name
  );
const until = async (page, name, want) => {
  const expression = ([name, want]) =>
    Object.entries(want).every(
      ([key, n]) => (log[`${name}:${key}`] ?? 0) === n
    );
  await page.waitForFunction(expression, [name, want]).catch(async error => {
    assert.deepEqual(await log(page, name), want, error.message);
  });
};

for (const name of ['react', 'lit']) {
  await check(
    `${name}: typing in a custom block survives every change`,
    async page => {
      await page.evaluate(code => openEditor(code), blocks);
      const input = page.locator(`.${name}-card input`);
      const list = page.locator(`.${name}-card .list`);
      const shown = page.locator(`.${name}-card output`);
      await input.waitFor();
      if (name === 'react') {
        await page.locator('.react-card button').click();
      }
      const element = await input.elementHandle();
      // The card saves on each key, so each key changes its own props.
      await input.click();
      await page.keyboard.press('End');
      await page.keyboard.type(' there');
      await list.evaluate(el => (el.scrollTop = 120));
      await input.evaluate(el => el.setSelectionRange(2, 4));
      const state = () =>
        element.evaluate(el => ({
          connected: el.isConnected,
          focused: el.getRootNode().activeElement === el,
          value: el.value,
          selection: [el.selectionStart, el.selectionEnd],
          scroll: el.parentElement.querySelector('.list').scrollTop,
        }));
      const kept = {
        connected: true,
        focused: true,
        value: 'hello there',
        selection: [2, 4],
        scroll: 120,
      };
      const visible = text => shown.filter({ hasText: text }).waitFor();
      // Locally, from another client, by Undo and by a read-only switch.
      await page.evaluate(name => save(blocks[name], { count: 5 }), name);
      await visible('5');
      assert.deepEqual(await state(), kept);
      await page.evaluate(
        name => remote(all => all.get(blocks[name]).set('prop:count', 6)),
        name
      );
      await visible('6');
      assert.deepEqual(await state(), kept);
      await page.evaluate(name => {
        store.captureSync();
        save(blocks[name], { count: 7 });
      }, name);
      await visible('7');
      await page.evaluate(() => store.undo());
      await visible('6');
      assert.deepEqual(await state(), kept);
      await page.evaluate(() => (store.readonly = true));
      await page.locator(`.${name}-card input[readonly]`).waitFor();
      await page.evaluate(() => (store.readonly = false));
      await page.locator(`.${name}-card input:not([readonly])`).waitFor();
      assert.deepEqual(await state(), kept);
      // The caret still works: typing replaces the selected text.
      await page.keyboard.type('y');
      assert.equal(await input.inputValue(), 'heyo there');
      await page.waitForFunction(
        name => store.getModelById(blocks[name]).props.title === 'heyo there',
        name
      );
      if (name === 'react') {
        await page.getByText('opened').waitFor();
        assert.deepEqual(await log(page, 'react-effect'), {
          mount: 1,
          update: 0,
          dispose: 0,
        });
      }
      const { mount, dispose } = await log(page, name);
      assert.deepEqual({ mount, dispose }, { mount: 1, dispose: 0 });
      await page.evaluate(() => host.enable(entry.manifest.id, false));
      await until(page, name, { mount: 1, dispose: 1 });
      await page.evaluate(() => editor.remove());
      await until(page, name, { mount: 1, dispose: 1 });
    }
  );
}

if (engine === chromium) {
  await check('a peer edit leaves an open input method alone', async page => {
    await page.evaluate(code => openEditor(code), blocks);
    const input = page.locator('.react-card input');
    await input.click();
    await page.keyboard.press('End');
    const client = await page.context().newCDPSession(page);
    const compose = (text, at) =>
      client.send('Input.imeSetComposition', {
        text,
        selectionStart: at,
        selectionEnd: at,
      });
    await compose('に', 1);
    await page.evaluate(() =>
      remote(all => all.get(blocks.react).set('prop:count', 9))
    );
    await page.locator('.react-card output', { hasText: '9' }).waitFor();
    await compose('にほ', 2);
    await client.send('Input.insertText', { text: '日本' });
    assert.equal(await input.inputValue(), 'hello日本');
    await until(page, 'react', { mount: 1, dispose: 0 });
  });
}

await check('views without a working update mount again', async page => {
  await page.evaluate(code => openEditor(code), blocks);
  const card = page.locator('.plain-card');
  await card.waitFor();
  assert.equal(await card.inputValue(), 'hello:0');
  await page.evaluate(() => save(blocks.plain, { count: 1 }));
  await until(page, 'plain', { mount: 2, update: 0, dispose: 1 });
  assert.equal(await card.inputValue(), 'hello:1');
  const fragile = page.locator('.fragile-card');
  const set = count =>
    page.evaluate(count => save(blocks.fragile, { count }), count);
  await set(-1);
  await until(page, 'fragile', { mount: 1, update: 1, dispose: 0 });
  assert.equal(await fragile.inputValue(), '-1');
  await set(1);
  await until(page, 'fragile', { mount: 2, update: 2, dispose: 1 });
  assert.equal(await fragile.inputValue(), '1');
  await set(2);
  await until(page, 'fragile', { mount: 3, update: 3, dispose: 2 });
  assert.equal(await fragile.inputValue(), '2');
  await set(3);
  await until(page, 'fragile', { mount: 4, update: 4, dispose: 3 });
  assert.equal(await fragile.count(), 0);
  await page
    .locator('affine-ext-mount', { hasText: 'fragile fallback' })
    .waitFor();
  await set(0);
  await until(page, 'fragile', { mount: 5, update: 4, dispose: 3 });
  assert.equal(await fragile.inputValue(), '0');
});

await check('a React view that failed to render starts over', async page => {
  await page.evaluate(code => openEditor(code), blocks);
  await page.locator('.react-card input').waitFor();
  await page.evaluate(() => save(blocks.react, { count: -1 }));
  await page.getByRole('alert').filter({ hasText: 'Negative count' }).waitFor();
  await page.evaluate(() => save(blocks.react, { count: 1 }));
  await page.locator('.react-card output', { hasText: '1' }).waitFor();
  await until(page, 'react', { mount: 2, dispose: 1 });
});

await check('an inline view follows its attributes in place', async page => {
  await page.evaluate(code => openEditor(code), blocks);
  const input = page.locator('.chip');
  const element = await input.elementHandle();
  await element.evaluate(el => (el.value = 'draft'));
  await page.evaluate(() => {
    remote(all =>
      all
        .get(blocks.text)
        .get('prop:text')
        .format(4, 5, { 'org.example.mounts.note': 'second' })
    );
  });
  await page.locator('.chip[title=second]').waitFor();
  await page.evaluate(() =>
    remote(all => all.get(blocks.text).get('prop:text').insert(0, 'I '))
  );
  await page.locator('affine-paragraph', { hasText: 'I see' }).waitFor();
  assert.deepEqual(await element.evaluate(el => [el.isConnected, el.value]), [
    true,
    'draft',
  ]);
  await until(page, 'chip', { mount: 1, update: 1, dispose: 0 });
});

await check('slots keep their views when props change', async page => {
  await page.evaluate(code => openSlots(code), panels);
  for (const [name, input] of [
    ['react-panel', page.locator('.react-panel input')],
    ['lit-panel', page.locator('label + * input, p + input')],
  ]) {
    await input.fill('a filter');
    await input.focus();
    const element = await input.elementHandle();
    const next = name === 'react-panel' ? 'two' : 'three';
    await page.evaluate(docId => show({ docId }), next);
    await page.getByText(next).first().waitFor();
    await until(page, name, { mount: 1, dispose: 0 });
    assert.deepEqual(
      await element.evaluate(el => [
        el.isConnected,
        el.getRootNode().activeElement === el,
        el.value,
      ]),
      [true, true, 'a filter']
    );
  }
  await until(page, 'react-panel', { mount: 1, update: 2, dispose: 0 });
  await until(page, 'plain-panel', { mount: 3, update: 0, dispose: 2 });
  // A prop the host no longer passes must not stay behind.
  await page.evaluate(() => show({}));
  await page.getByText('1:none').waitFor();
  await page.evaluate(() => hide());
  for (const name of ['react-panel', 'lit-panel']) {
    await until(page, name, { mount: 1, update: 3, dispose: 1 });
  }
});

await check(
  'a Lit plugin works after disabling and enabling it',
  async page => {
    await page.evaluate(code => openSlots(code), panels);
    await page.getByText('1:one').waitFor();
    for (const instance of [2, 3]) {
      await page.evaluate(() => host.enable(entry.manifest.id, false));
      await until(page, 'lit-panel', {
        mount: instance - 1,
        dispose: instance - 1,
      });
      await page.evaluate(() => host.enable(entry.manifest.id, true));
      await page.getByText(`${instance}:one`).waitFor();
      assert.deepEqual(
        await page.evaluate(() => [
          entry.status,
          entry.failures,
          entry.reason ?? null,
        ]),
        ['active', 0, null]
      );
    }
  }
);

await browser.close();
console.log(failures.length ? `${failures.length} failed` : 'All passed');
process.exitCode = failures.length ? 1 : 0;
