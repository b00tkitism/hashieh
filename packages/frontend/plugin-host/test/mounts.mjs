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
      alias: { '@hashieh-ext/api': resolve(sdk, 'packages/api/index.js') },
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

// What the user selected in the note before turning to a card.
const selections = {
  caret: async (page, line) => {
    await line('alpha beta').click();
    await page.keyboard.press('Home');
    await page.keyboard.press('ArrowRight');
  },
  word: async (page, line) => {
    await line('alpha beta').click();
    await page.keyboard.press('Home');
    for (let i = 0; i < 5; i++) {
      await page.keyboard.press('Shift+ArrowRight');
    }
  },
  'two lines': async (page, line) => {
    const [from, to] = await Promise.all(
      ['alpha beta', 'gamma delta'].map(text => line(text).boundingBox())
    );
    await page.mouse.move(from.x + 20, from.y + from.height / 2);
    await page.mouse.down();
    await page.mouse.move(to.x + 30, to.y + to.height / 2, { steps: 5 });
    await page.mouse.up();
  },
  blocks: page =>
    page.evaluate(() => {
      const { selection } = editor.std;
      const { BlockSelection } =
        __AFFINE_EXT__.modules['@blocksuite/affine/std'];
      selection.setGroup(
        'note',
        [blocks.first, blocks.second].map(blockId =>
          selection.create(BlockSelection, { blockId })
        )
      );
    }),
};
const noteState = page =>
  page.evaluate(() => ({
    order: store.getModelById(blocks.first).parent.children.map(b => b.id),
    texts: Object.values(blocks).map(
      id => store.getModelById(id)?.props.text.toString() ?? null
    ),
  }));
const selected = (page, count) =>
  page.waitForFunction(
    count => editor.std.selection.getGroup('note').length === count,
    count
  );
const focusedField = page =>
  page.evaluate(() => {
    let el = document.activeElement;
    while (el?.shadowRoot?.activeElement) {
      el = el.shadowRoot.activeElement;
    }
    return el && 'value' in el ? el.value : `focus on ${el?.tagName}`;
  });

for (const [selection, select] of Object.entries(selections)) {
  await check(
    `keys in a card's field spare a selected ${selection}`,
    async page => {
      await page.evaluate(code => openEditor(code), blocks);
      await page.locator('.react-card input').waitFor();
      // A field in a shadow root, reached from a button beside it.
      await page.evaluate(() => {
        const shadow = document.createElement('div');
        shadow.className = 'shadow-card';
        document.querySelector('.react-card').parentElement.append(shadow);
        shadow.attachShadow({ mode: 'open' }).innerHTML =
          '<button>Edit</button><input value="hello">';
      });
      const line = text => page.locator('v-line', { hasText: text });
      for (const [name, field] of [
        ['block', page.locator('.react-card input')],
        ['inline', page.locator('.chip')],
        ['shadow', page.locator('.shadow-card input')],
        ['focus()', page.locator('.lit-card input')],
      ]) {
        await field.evaluate(el => (el.value = 'hello'));
        await select(page, line);
        await selected(page, selection === 'blocks' ? 2 : 1);
        const before = await noteState(page);
        if (name === 'focus()') {
          await field.evaluate(el => el.focus());
        } else {
          // The toolbar for the selected text can lie over the field.
          await page.evaluate(() =>
            document.querySelector('affine-toolbar-widget')?.remove()
          );
          if (name === 'shadow') {
            await page.locator('.shadow-card button').click();
          }
          await field.click();
        }
        const keys = async (want, ...presses) => {
          for (const key of presses) {
            await page.keyboard.press(key);
          }
          assert.equal(await focusedField(page), want, `${name} ${presses}`);
          assert.deepEqual(await noteState(page), before, `${name} ${presses}`);
        };
        await keys('hello', 'End', 'Enter');
        await keys('helloz', 'z');
        await keys('hello', 'Backspace');
        await keys('hello', 'Control+a', 'Control+c');
        await keys('hellohello', 'End', 'Control+v');
        await keys('', 'Control+a', 'Control+x');
        await keys('hellohello', 'Control+v');
        await keys('', 'Control+a', 'Delete');
        // Long after the editor has dealt with the native selection.
        await page.waitForTimeout(100);
        await keys('a', 'a');
        await selected(page, 0);
      }
    }
  );
}

await check("keys in a card's field stay there on a canvas", async page => {
  await page.evaluate(code => openEditor(code, 'edgeless'), blocks);
  const line = page.locator('v-line', { hasText: 'alpha beta' });
  await line.waitFor();
  await page.addStyleTag({
    content: 'edgeless-toolbar-widget { display: none }',
  });
  // A mask covers the note until it is opened for editing.
  await line.dblclick({ force: true });
  await line.click();
  await selected(page, 1);
  const editing = () =>
    page.evaluate(() =>
      editor.std.selection.value.some(({ editing }) => editing)
    );
  assert.equal(await editing(), true);
  const before = await noteState(page);
  const input = page.locator('.react-card input');
  await input.click();
  await page.keyboard.press('End');
  for (const key of ['Enter', 't', 'v', 'Backspace', 'Control+a']) {
    await page.keyboard.press(key);
  }
  for (const key of ['Control+c', 'End', 'Control+v']) {
    await page.keyboard.press(key);
  }
  await page.waitForTimeout(100);
  assert.equal(await focusedField(page), 'hellothellot');
  assert.deepEqual(await noteState(page), before);
  await selected(page, 0);
  assert.equal(await editing(), true);
});

await check('Undo in a card returns to the note as a whole', async page => {
  await page.evaluate(code => openEditor(code), blocks);
  const line = page.locator('v-line', { hasText: 'alpha beta' });
  await line.click();
  await page.keyboard.press('Home');
  await page.keyboard.type('x');
  const input = page.locator('.react-card input');
  await input.click();
  await page.keyboard.press('Control+z');
  await page.waitForTimeout(100);
  // Wherever Undo leaves the caret, what is typed next goes there alone.
  const before = await noteState(page);
  const inField = await input.evaluate(el => document.activeElement === el);
  await page.keyboard.type('y');
  await page.waitForTimeout(100);
  const after = await noteState(page);
  assert.equal(await input.inputValue(), inField ? 'helloy' : 'hello');
  assert.equal(
    before.texts.filter((text, i) => text !== after.texts[i]).length,
    inField ? 0 : 1
  );
});

await check(
  'selecting text in a card ends the selection in the note',
  async page => {
    await page.evaluate(code => openEditor(code), blocks);
    const line = text => page.locator('v-line', { hasText: text });
    await page.locator('.react-card input').waitFor();
    await page.evaluate(() => {
      const label = document.createElement('p');
      label.className = 'label';
      label.textContent = 'label';
      label.style.userSelect = 'text';
      document.querySelector('.react-card').after(label);
    });
    await selections['two lines'](page, line);
    await selected(page, 1);
    const before = await noteState(page);
    await page.locator('p.label').dblclick({ position: { x: 8, y: 8 } });
    await selected(page, 0);
    assert.equal(
      await page.evaluate(() => String(getSelection()).trim()),
      'label'
    );
    await page.keyboard.press('Control+c');
    await page.waitForTimeout(100);
    for (const key of ['Backspace', 'Enter', 'z', 'Control+x', 'Control+v']) {
      await page.keyboard.press(key);
    }
    await page.waitForTimeout(100);
    assert.deepEqual(await noteState(page), before);
    // The same place in the note can be selected again.
    await selections.caret(page, line);
    await selected(page, 1);
    await page.keyboard.type('z');
    await line('azlpha beta').waitFor();
    const input = page.locator('.react-card input');
    await input.click();
    await page.keyboard.press('End');
    await page.keyboard.press('Control+v');
    // WebKit on Linux has no copy shortcut for text that cannot be edited.
    if (engine === chromium) {
      assert.equal((await input.inputValue()).trim(), 'hellolabel');
    }
  }
);

// Adds elements to the React card, as its plugin could.
const addToCard = (page, html) =>
  page.evaluate(html => {
    const el = document.createElement('div');
    document.querySelector('.react-card').append(el);
    el.innerHTML = html;
  }, html);

// Drags over two blocks from beside them, which selects them as blocks.
async function dragOverBlocks(page, line) {
  const [from, to] = await Promise.all(
    ['alpha beta', 'gamma delta'].map(text => line(text).boundingBox())
  );
  await page.mouse.move(from.x - 16, from.y + 2);
  await page.mouse.down();
  await page.mouse.move(to.x + 40, to.y + to.height / 2, { steps: 8 });
  // The editor follows the pointer one frame later.
  await selected(page, 2);
  await page.mouse.up();
  assert.deepEqual(
    await page.evaluate(() => editor.std.selection.value.map(s => s.type)),
    ['block', 'block']
  );
}

const cardSelections = {
  text: page => page.locator('p.label').dblclick({ position: { x: 8, y: 8 } }),
  'text in a field': async page => {
    await page.locator('.react-card input').click();
    await page.keyboard.press('Control+a');
  },
  'text in an editable element': async page => {
    await page.locator('.editable').click();
    await page.keyboard.press('Control+a');
    assert.equal(await page.evaluate(() => String(getSelection())), 'draft');
  },
};
for (const [name, select] of Object.entries(cardSelections)) {
  for (const how of ['by dragging', 'by a script']) {
    await check(
      `blocks selected ${how} after ${name} in a card are what is copied`,
      async page => {
        await page.evaluate(code => openEditor(code), blocks);
        const line = text => page.locator('v-line', { hasText: text });
        await page.locator('.react-card input').waitFor();
        await addToCard(
          page,
          `<p class="label" style="-webkit-user-select:text;user-select:text">label</p>
          <p class="editable" contenteditable="true">draft</p>`
        );
        const selectBlocks = () =>
          how === 'by dragging'
            ? dragOverBlocks(page, line)
            : selections.blocks(page);
        const texts = async () => (await noteState(page)).texts;
        const start = await texts();
        const inCard = () =>
          page.evaluate(() => [
            document.querySelector('.react-card input').value,
            document.querySelector('.editable').textContent,
          ]);
        const settle = () => page.waitForTimeout(150);

        await select(page);
        await selectBlocks();
        await settle();
        await selected(page, 2);
        // Only one of the two is shown as selected.
        assert.equal(await page.evaluate(() => String(getSelection())), '');
        // WebKit on Linux has no clipboard shortcuts for selected blocks.
        const removals =
          engine === chromium ? ['Backspace', 'Control+x'] : ['Backspace'];
        for (const key of removals) {
          await selected(page, 2);
          await page.keyboard.press(key);
          await page.waitForFunction(
            () =>
              !store.getModelById(blocks.first) &&
              !store.getModelById(blocks.second)
          );
          await page.evaluate(() => store.undo());
          await line('alpha beta').waitFor();
          assert.deepEqual(await texts(), start);
          assert.deepEqual(await inCard(), ['hello', 'draft']);
          await select(page);
          await selectBlocks();
          await settle();
        }
        if (engine !== chromium) {
          return;
        }
        await page.keyboard.press('Control+c');
        await settle();

        // Paste replaces the blocks, with the blocks and not the card's text.
        await page.keyboard.press('Control+v');
        await settle();
        const all = await page.evaluate(() =>
          store
            .getModelsByFlavour('affine:paragraph')
            .map(model => model.text.toString())
            .slice(-3)
        );
        assert.deepEqual(all.slice(-2), ['alpha beta', 'gamma delta']);
        assert.deepEqual(await inCard(), ['hello', 'draft']);
        assert.equal(await line('alpha beta').count(), 1);
      }
    );
  }
}

await check(
  'text selected in a card after blocks is what keys act on',
  async page => {
    await page.evaluate(code => openEditor(code), blocks);
    const line = text => page.locator('v-line', { hasText: text });
    await page.locator('.react-card input').waitFor();
    await addToCard(
      page,
      '<p class="label" style="-webkit-user-select:text;user-select:text">label</p>'
    );
    const before = await noteState(page);
    for (const selectBlocks of [
      () => dragOverBlocks(page, line),
      () => selections.blocks(page),
    ]) {
      await selectBlocks();
      await cardSelections.text(page);
      await selected(page, 0);
      assert.equal(
        await page.evaluate(() => String(getSelection()).trim()),
        'label'
      );
      for (const key of ['Backspace', 'Delete', 'Enter', 'Control+x', 'z']) {
        await page.keyboard.press(key);
      }
      await page.waitForTimeout(100);
      assert.deepEqual(await noteState(page), before);
    }
  }
);

for (const name of ['text', 'text in a field']) {
  await check(
    `an object selected on the canvas after ${name} in a card is what keys act on`,
    async page => {
      await page.evaluate(code => openEditor(code, 'edgeless'), blocks);
      const line = page.locator('v-line', { hasText: 'alpha beta' });
      await line.waitFor();
      await page.addStyleTag({
        content: 'edgeless-toolbar-widget { display: none }',
      });
      await addToCard(
        page,
        '<p class="label" style="-webkit-user-select:text;user-select:text">label</p>'
      );
      await line.dblclick({ force: true });
      await line.click();
      await selected(page, 1);
      await cardSelections[name](page);
      await selected(page, 0);
      await page.waitForTimeout(100);
      // The note is still open for editing, which must not end this selection.
      const chosen = () =>
        page.evaluate(() => {
          const card = document.querySelector('.react-card');
          const field = card.querySelector('input');
          return document.activeElement === field
            ? field.value.slice(field.selectionStart, field.selectionEnd)
            : String(getSelection()).trim();
        });
      assert.equal(await chosen(), name === 'text' ? 'label' : 'hello');
      await page.evaluate(() => {
        const [note] = store.getModelsByFlavour('affine:note');
        const [surface] = store.getModelsByFlavour('affine:surface');
        const { SurfaceSelection } =
          __AFFINE_EXT__.modules['@blocksuite/affine/std'];
        const { selection } = editor.std;
        selection.setGroup('gfx', [
          selection.create(SurfaceSelection, surface.id, [note.id], false),
        ]);
      });
      await page.waitForTimeout(100);
      assert.equal(await chosen(), '');
      assert.equal(
        await page.evaluate(
          () => !!document.activeElement?.closest('.react-card')
        ),
        false
      );
      // Delete removes the note itself, as for any selected object.
      await page.keyboard.press('Delete');
      await page.waitForFunction(
        () => !store.getModelsByFlavour('affine:note').length
      );
    }
  );
}

const widgets = {
  canvas:
    '<canvas class="widget" tabindex="0" width="80" height="30"></canvas>',
  link: '<a class="widget" href="#here">a link</a>',
  region:
    '<div class="widget" tabindex="0" style="-webkit-user-select:none;user-select:none">a grid</div>',
  shadow: '<div class="widget" style="display:inline-block"></div>',
};
for (const [selection, select] of Object.entries(selections)) {
  await check(
    `keys on a focused widget in a card spare a selected ${selection}`,
    async page => {
      await page.evaluate(code => openEditor(code), blocks);
      const line = text => page.locator('v-line', { hasText: text });
      const input = page.locator('.react-card input');
      await input.waitFor();
      // Something to paste.
      await input.click();
      await page.keyboard.press('Control+a');
      await page.keyboard.press('Control+c');
      for (const [name, html] of Object.entries(widgets)) {
        for (const focus of ['click', 'focus()']) {
          await addToCard(page, html);
          await page.evaluate(name => {
            let widget = document.querySelector('.widget');
            if (name === 'shadow') {
              const root = widget.attachShadow({ mode: 'open' });
              root.innerHTML = '<canvas tabindex="0" width="80" height="30">';
              widget = root.firstChild;
            }
            window.widget = widget;
            window.seen = [];
            widget.addEventListener('keydown', event => seen.push(event.key));
          }, name);
          await select(page, line);
          await selected(page, selection === 'blocks' ? 2 : 1);
          const before = await noteState(page);
          await page.evaluate(() =>
            document.querySelector('affine-toolbar-widget')?.remove()
          );
          if (focus === 'click') {
            await page.locator('.widget').click();
          } else {
            await page.evaluate(() => widget.focus());
          }
          const keys = [
            'Enter',
            'Backspace',
            'Delete',
            'z',
            'Control+x',
            'Control+v',
            'ArrowDown',
            'Enter',
            'Control+a',
            'z',
            'Backspace',
            'Control+x',
            'Control+v',
          ];
          for (const key of keys) {
            await page.keyboard.press(key);
            await page.waitForTimeout(30);
            assert.deepEqual(
              await noteState(page),
              before,
              `${name}, ${focus}, ${key}`
            );
          }
          await page.waitForTimeout(100);
          assert.deepEqual(await noteState(page), before, `${name}, ${focus}`);
          await selected(page, 0);
          assert.deepEqual(
            await page.evaluate(() => [
              widget.getRootNode().activeElement === widget,
              seen.filter(key => key !== 'Control').length,
            ]),
            [true, keys.length],
            `${name}, ${focus}`
          );
          await page.evaluate(() =>
            document.querySelector('.widget').parentElement.remove()
          );
        }
      }
    }
  );
}

// Opens the note on a canvas, with a shape beside it.
async function openCanvas(page) {
  await page.evaluate(code => openEditor(code, 'edgeless'), blocks);
  await page.locator('v-line', { hasText: 'alpha beta' }).waitFor();
  await page.addStyleTag({
    content: 'edgeless-toolbar-widget { display: none }',
  });
  await page.evaluate(() => {
    const { modules } = __AFFINE_EXT__;
    const { GfxControllerIdentifier } = modules['@blocksuite/affine/std/gfx'];
    window.gfx = editor.std.get(GfxControllerIdentifier);
    window.note = store.getModelsByFlavour('affine:note')[0].id;
    window.shape = gfx.surface.addElement({
      type: 'shape',
      shapeType: 'rect',
      xywh: '[600,0,100,100]',
    });
    window.choose = (...elements) =>
      gfx.selection.set({ elements, editing: false });
  });
}
const canvasState = page =>
  page.evaluate(() => ({
    tool: gfx.tool.currentToolName$.peek(),
    zoom: gfx.viewport.zoom,
    shapes: gfx.surface.elementModels.map(({ id, xywh }) => [id, xywh]),
    blocks: Object.values(store.blocks.peek()).map(({ model }) => [
      model.id,
      model.flavour === 'affine:note' ? model.xywh.split(',', 2) : null,
      model.text?.toString(),
    ]),
  }));
const movePointer = async page => {
  for (const x of [400, 420, 440]) {
    await page.mouse.move(x, 600);
  }
};

// What the user had on the canvas before a plugin focused something in a card.
const canvasSelections = {
  note: () => choose(note),
  shape: () => choose(shape),
  'note and shape': () => choose(note, shape),
  nothing: () => gfx.selection.clear(),
  'locked note': () => {
    gfx.getElementById(note).lock();
    choose(note);
  },
  'shape beside a locked note': () => {
    gfx.getElementById(note).lock();
    choose(shape);
  },
};
const canvasTargets = {
  field: () => document.querySelector('.react-card input'),
  'inline field': () => document.querySelector('.chip'),
  editable: () => document.querySelector('.editable'),
  canvas: () => document.querySelector('canvas.widget'),
  'canvas in a shadow root': () =>
    document.querySelector('.shadow-card').shadowRoot.firstChild,
};
for (const [selection, select] of Object.entries(canvasSelections)) {
  await check(
    `keys after focus() in a card spare a canvas with ${selection} selected`,
    async page => {
      await openCanvas(page);
      await addToCard(
        page,
        `<p class="editable" contenteditable="true">hello</p>
        ${widgets.canvas}<div class="shadow-card"></div>`
      );
      await page.evaluate(() => {
        document
          .querySelector('.shadow-card')
          .attachShadow({ mode: 'open' }).innerHTML =
          '<canvas tabindex="0" width="80" height="30">';
      });
      for (const [name, find] of Object.entries(canvasTargets)) {
        await page.evaluate(select);
        await movePointer(page);
        const before = await canvasState(page);
        const target = await page.evaluateHandle(find);
        const focused = () =>
          target.evaluate(el => el.getRootNode().activeElement === el);
        await target.evaluate(el => {
          if ('value' in el) {
            el.value = 'hello';
          }
          el.focus();
        });
        await movePointer(page);
        assert.equal(await focused(), true, `${name}, pointer`);
        const press = async keys => {
          for (const key of keys) {
            await page.keyboard.press(key);
            await page.waitForTimeout(30);
            const after = await canvasState(page);
            if (name === 'field') {
              // This card saves its field in the document, not as text.
              assert.equal(after.blocks.length, before.blocks.length);
            }
            assert.deepEqual(after, before, `${name}, ${key}`);
            assert.equal(await focused(), true, `${name}, ${key}`);
          }
        };
        await press(['End', 'Backspace', 'ArrowLeft', 'Delete', 'h', 't']);
        await movePointer(page);
        await press(['k', 'v', ' ', 'Shift+S', 'Enter', 'Control+a']);
        await press(['n', 'Backspace', 'Delete', 'Control+x']);
        assert.equal(
          await page.evaluate(() => gfx.selection.selectedIds.includes(shape)),
          false,
          name
        );
        // The user turns to the shape, which takes the keys back.
        await page.evaluate(() => choose(shape));
        await page.waitForTimeout(50);
        assert.equal(await focused(), false, name);
        await page.keyboard.press('ArrowRight');
        assert.notDeepEqual(
          (await canvasState(page)).shapes,
          before.shapes,
          name
        );
      }
      await page.keyboard.press('Backspace');
      assert.deepEqual((await canvasState(page)).shapes, []);
    }
  );
}

await check(
  'a field focused by a script opens its note on a canvas',
  async page => {
    await openCanvas(page);
    const input = page.locator('.react-card input');
    const state = () =>
      page.evaluate(() => [
        gfx.selection.selectedIds.map(id => (id === note ? 'note' : id)),
        gfx.selection.editing,
        document.activeElement === document.querySelector('.react-card input'),
      ]);
    await page.evaluate(() => choose(note));
    await input.evaluate(el => el.focus());
    assert.deepEqual(await state(), [['note'], true, true]);
    // As in a note that the user opened, Escape closes it.
    await page.keyboard.press('Escape');
    await page.waitForTimeout(50);
    assert.deepEqual(await state(), [[], false, false]);
    // A locked note stays closed.
    await page.evaluate(() => gfx.getElementById(note).lock());
    await input.evaluate(el => el.focus());
    assert.deepEqual(await state(), [[], true, true]);
    await page.keyboard.press('Escape');
    await page.waitForTimeout(50);
    assert.deepEqual(await state(), [[], false, false]);
  }
);

for (const locked of [false, true]) {
  await check(
    `the caret can leave a card only into ${locked ? 'no locked note' : 'an open note'} on a canvas`,
    async page => {
      await openCanvas(page);
      await addToCard(page, '<p class="editable" contenteditable="true"></p>');
      if (locked) {
        await page.evaluate(() => gfx.getElementById(note).lock());
      }
      const text = JSON.stringify(await noteState(page));
      await page.evaluate(() => choose(shape));
      await page.locator('.editable').evaluate(el => el.focus());
      await page.keyboard.type('a');
      await page.keyboard.press('ArrowRight');
      await page.keyboard.press('ArrowRight');
      await page.waitForTimeout(100);
      await page.keyboard.type('x');
      await page.waitForTimeout(100);
      assert.equal(await page.locator('.editable').textContent(), 'a');
      assert.equal(await page.evaluate(() => gfx.selection.editing), !locked);
      if (locked) {
        assert.equal(JSON.stringify(await noteState(page)), text);
        // The canvas has its keys again.
        await page.keyboard.press('h');
        assert.equal((await canvasState(page)).tool, 'pan');
      } else {
        assert.notEqual(JSON.stringify(await noteState(page)), text);
      }
    }
  );
}

await check(
  'the canvas gets its keys back from a card that lost the focus',
  async page => {
    await openCanvas(page);
    const input = page.locator('.react-card input');
    const tool = async key => {
      await page.keyboard.press(key);
      return (await canvasState(page)).tool;
    };
    await page.evaluate(() => gfx.getElementById(note).lock());
    const ends = {
      blur: () => input.evaluate(el => el.blur()),
      removal: () =>
        page.evaluate(() => document.querySelector('.temporary').remove()),
      'click beside it': () => page.mouse.click(20, 650),
    };
    for (const [name, end] of Object.entries(ends)) {
      if (name === 'removal') {
        await addToCard(page, '<input class="temporary">');
        await page.locator('.temporary').evaluate(el => el.focus());
      } else {
        await input.evaluate(el => el.focus());
      }
      assert.equal(await tool('h'), 'default', name);
      await end();
      await movePointer(page);
      assert.equal(await tool('h'), 'pan', name);
      assert.equal(await tool('v'), 'default', name);
      assert.equal(await page.evaluate(() => gfx.selection.editing), false);
    }
  }
);

await check(
  'Undo leaves the keys of a canvas to whatever has them now',
  async page => {
    await openCanvas(page);
    await page.evaluate(() => {
      gfx.getElementById(note).lock();
      store.resetHistory();
    });
    const input = page.locator('.react-card input');
    const press = async key => {
      await page.keyboard.press(key);
      await page.waitForTimeout(50);
      return page.evaluate(() => [
        gfx.tool.currentToolName$.peek(),
        gfx.selection.editing,
      ]);
    };
    const edit = async () => {
      await page.evaluate(() => choose(shape));
      await input.evaluate(el => el.focus());
      await page.keyboard.type('x');
      await page.keyboard.press('Escape');
    };
    await edit();
    for (const key of ['Control+z', 'Control+Shift+z', 'Control+z']) {
      assert.deepEqual(await press(key), ['default', false], key);
      assert.deepEqual(await press('h'), ['pan', false], key);
      assert.deepEqual(await press('v'), ['default', false], key);
    }
    // A field in the open note still has them, until it loses the focus.
    await page.evaluate(() => store.resetHistory());
    await edit();
    await page.evaluate(() => {
      store.withoutTransact(() => gfx.getElementById(note).unlock());
    });
    await input.evaluate(el => el.focus());
    assert.deepEqual(await press('End'), ['default', true]);
    await page.evaluate(() => store.undo());
    assert.deepEqual(await press('h'), ['default', true]);
    await input.evaluate(el => el.blur());
    assert.deepEqual(await press('h'), ['pan', false]);
  }
);

await check(
  'text selected in a card by a script spares a selected note on a canvas',
  async page => {
    await openCanvas(page);
    await addToCard(
      page,
      '<p class="label" style="-webkit-user-select:text;user-select:text">label</p>'
    );
    for (const element of ['note', 'shape']) {
      await page.evaluate(element => choose(window[element]), element);
      const before = await canvasState(page);
      await page.evaluate(() =>
        getSelection().selectAllChildren(document.querySelector('p.label'))
      );
      await page.waitForTimeout(100);
      await movePointer(page);
      for (const key of ['Backspace', 'Delete', 'ArrowLeft', 'h']) {
        await page.keyboard.press(key);
      }
      await page.waitForTimeout(100);
      assert.deepEqual(await canvasState(page), before, element);
      assert.equal(await page.evaluate(() => String(getSelection())), 'label');
    }
    await page.evaluate(() => choose(shape));
    await page.waitForTimeout(50);
    assert.equal(await page.evaluate(() => String(getSelection())), '');
    await page.keyboard.press('Backspace');
    assert.deepEqual((await canvasState(page)).shapes, []);
  }
);

await check(
  'Enter in a card inside a text on a canvas stays there',
  async page => {
    await openCanvas(page);
    await page.evaluate(() => {
      const text = store.addBlock(
        'affine:edgeless-text',
        { xywh: '[600,200,250,60]' },
        gfx.surface
      );
      store.moveBlocks(
        [store.getModelById(blocks.text)],
        store.getModelById(text)
      );
      window.text = text;
    });
    const field = page.locator('affine-edgeless-text .chip');
    await field.waitFor();
    await page.evaluate(() => choose(text));
    const before = await canvasState(page);
    await field.evaluate(el => el.focus());
    for (const key of ['a', 'Enter', 'b', 'Backspace', 'Enter', 'c']) {
      await page.keyboard.press(key);
      await page.waitForTimeout(50);
    }
    assert.equal(await focusedField(page), 'ac');
    assert.deepEqual(await canvasState(page), before);
  }
);

await check('deleting stays in an empty editable element', async page => {
  await page.evaluate(code => openEditor(code), blocks);
  await page.locator('.react-card input').waitFor();
  await addToCard(page, '<p class="editable" contenteditable="true">ab</p>');
  const before = await noteState(page);
  const field = page.locator('.editable');
  await field.click();
  await page.keyboard.press('End');
  for (const key of ['Backspace', 'Delete']) {
    for (let i = 0; i < 4; i++) {
      await page.keyboard.press(key);
      await page.waitForTimeout(30);
    }
  }
  await page.keyboard.type('new');
  assert.equal(await field.textContent(), 'new');
  assert.deepEqual(await noteState(page), before);
});

// Ways to select from the last line of an editable element up to its end, and
// what is then left of that line.
const toFieldEnd = {
  'a triple click': [line => line.click({ clickCount: 3 }), ''],
  'Shift and an arrow key': [
    async (line, page) => {
      await line.click();
      await page.keyboard.press('End');
      await page.keyboard.press('ArrowLeft');
      for (let i = 0; i < 4; i++) {
        await page.keyboard.press('Shift+ArrowRight');
      }
    },
    'last lin',
  ],
  'a script': [
    line =>
      line.evaluate(el => {
        // The end is a place in an element around the card, not in a text.
        let view = el.closest('.react-card');
        while (!view.localName.startsWith('affine-ext-')) {
          view = view.parentElement;
        }
        const around = view.parentNode;
        const after = [...around.childNodes].indexOf(view) + 1;
        document
          .getSelection()
          .setBaseAndExtent(el.lastChild ?? el, 0, around, after);
      }),
    '',
  ],
  'dragging into the note': [
    async (line, page) => {
      const from = await line.boundingBox();
      const to = await page
        .locator('v-line', { hasText: 'gamma delta' })
        .boundingBox();
      await page.mouse.move(from.x + 1, from.y + from.height / 2);
      await page.mouse.down();
      for (const y of [from.y + from.height + 4, to.y + to.height / 2]) {
        await page.mouse.move(to.x + 200, y, { steps: 4 });
      }
      await page.mouse.up();
    },
    '',
  ],
};
const fieldKeys = {
  Backspace: '',
  Delete: '',
  'Control+x': '',
  z: 'z',
  // Without a key press, as from a menu.
  'delete command': '',
};
for (const [how, [select, rest]] of Object.entries(toFieldEnd)) {
  for (const mode of ['page', 'edgeless']) {
    await check(
      `keys act on what ${how} selects in a card's editable element (${mode})`,
      async page => {
        await (mode === 'page'
          ? page.evaluate(code => openEditor(code), blocks)
          : openCanvas(page));
        await page.locator('.react-card input').waitFor();
        if (mode === 'edgeless') {
          const line = page.locator('v-line', { hasText: 'alpha beta' });
          await line.dblclick({ force: true });
          await page.waitForFunction(() => gfx.selection.editing);
        }
        const before = await noteState(page);
        for (const html of [
          '<p class="editable" contenteditable="true">last line</p>',
          '<div class="editable" contenteditable="true"><p>one two</p><p>last line</p></div>',
        ]) {
          const first = html.includes('one two') ? 'one two' : '';
          for (const [key, typed] of Object.entries(fieldKeys)) {
            await page.evaluate(() =>
              document.querySelector('.editable')?.parentElement.remove()
            );
            await addToCard(page, html);
            const field = page.locator('.editable');
            await select(field.getByText('last line'), page);
            await page.waitForTimeout(100);
            if (key === 'delete command') {
              await page.evaluate(() => document.execCommand('delete'));
            } else {
              await page.keyboard.press(key);
            }
            await page.waitForTimeout(50);
            const name = `${key}, ${html}`;
            assert.equal(
              (await field.textContent()).trim(),
              first + rest + typed,
              name
            );
            await page.keyboard.type('new');
            await page.waitForTimeout(50);
            assert.equal(
              await field.textContent(),
              first + rest + typed + 'new',
              name
            );
            assert.deepEqual(await noteState(page), before, name);
          }
        }
      }
    );
  }
}

await check(
  'dragging from the note into an editable element in a card selects no text there',
  async page => {
    await page.evaluate(code => openEditor(code), blocks);
    await page.locator('.react-card input').waitFor();
    await addToCard(
      page,
      '<p class="editable" contenteditable="true">one two</p>'
    );
    const field = page.locator('.editable');
    const line = page.locator('v-line', { hasText: 'ma delta' });
    const from = await line.boundingBox();
    const to = await field.boundingBox();
    await page.mouse.move(from.x + 30, from.y + from.height / 2);
    await page.mouse.down();
    await page.mouse.move(to.x + 25, to.y + to.height / 2, { steps: 6 });
    await page.mouse.up();
    await page.waitForTimeout(100);
    await page.keyboard.type('z');
    await page.waitForTimeout(100);
    assert.equal(await field.innerHTML(), 'one two');
    // The key replaces what is selected, from the first text below the card. It
    // does so in the note's text, and not only on the page.
    const texts = () =>
      page.evaluate(() =>
        ['text', 'first', 'second'].map(
          name =>
            store.getModelById(blocks[name])?.props.text.toString() ?? null
        )
      );
    assert.deepEqual(await texts(), ['zma delta', null, null]);
    const shown = await line.textContent();
    assert.equal(shown.replace(/\u200c/g, ''), 'zma delta');
    await page.evaluate(() => store.undo());
    assert.deepEqual(await texts(), [
      'see [[a]] ok',
      'alpha beta',
      'gamma delta',
    ]);
  }
);

// Opens the note with the React card between 'gamma delta' and 'omega end', and
// with an editable element in that card.
async function openAroundCard(page, mode) {
  await (mode === 'page'
    ? page.evaluate(code => openEditor(code), blocks)
    : openCanvas(page));
  await page.locator('.react-card input').waitFor();
  await page.evaluate(() => {
    const { Text } = __AFFINE_EXT__.modules['@blocksuite/affine/store'];
    const holder = name => store.getModelById(blocks[name]).parent;
    // So that all of the note is in view on the canvas.
    for (const name of ['lit', 'plain', 'fragile']) {
      store.deleteBlock(holder(name));
    }
    const card = holder('react');
    const note = card.parent;
    store.moveBlocks([card], note);
    blocks.last = store.addBlock(
      'affine:paragraph',
      { text: new Text('omega end') },
      note
    );
  });
  await page.locator('v-line', { hasText: 'omega end' }).waitFor();
  await page.waitForTimeout(100);
  await addToCard(
    page,
    '<p class="editable" contenteditable="true">one two</p>'
  );
  // It can cover the card, and then the pointer is not over the element.
  await page.addStyleTag({
    content: 'affine-toolbar-widget { display: none }',
  });
  if (mode === 'edgeless') {
    const line = page.locator('v-line', { hasText: 'gamma delta' });
    await line.dblclick({ force: true });
    await page.waitForFunction(() => gfx.selection.editing);
  }
}
const aroundCard = page =>
  page.evaluate(() => [
    ...['first', 'second', 'last'].map(
      name => store.getModelById(blocks[name])?.props.text.toString() ?? null
    ),
    document.querySelector('.editable')?.textContent ?? null,
  ]);
const typedOver = { Backspace: '', Delete: '', z: 'z' };

// Where the caret starts, the key, and what is left of the lines around the card
// after one press and after two. The second press passes the card.
const extensions = {
  'Shift+ArrowDown': [
    ['gamma delta', 'Home', 'ArrowRight'],
    typed => [`g${typed}`, 'omega end', 'one two'],
    typed => [`g${typed}omega end`, null, null],
  ],
  'Shift+ArrowUp': [
    ['omega end', 'End', 'ArrowLeft'],
    typed => ['gamma delta', `${typed}d`, 'one two'],
    typed => [`gamma delta${typed}d`, null, null],
  ],
  'Shift+ArrowRight': [
    ['gamma delta', 'End', 'ArrowLeft'],
    typed => [`gamma delt${typed}`, 'omega end', 'one two'],
    typed => [`gamma delt${typed}omega end`, null, null],
  ],
  'Shift+ArrowLeft': [
    ['omega end', 'Home', 'ArrowRight'],
    typed => ['gamma delta', `${typed}mega end`, 'one two'],
    typed => [`gamma delta${typed}mega end`, null, null],
  ],
};
for (const mode of ['page', 'edgeless']) {
  for (const [key, [[text, ...keys], ...wanted]] of Object.entries(
    extensions
  )) {
    await check(
      `${key} takes a selection in the note past an editable element in a card (${mode})`,
      async page => {
        // Chromium itself does not always pass one.
        for (const presses of engine === chromium ? [1] : [1, 2]) {
          for (const [last, typed] of Object.entries(typedOver)) {
            await page.reload();
            await page.waitForFunction(() => window.ready);
            await openAroundCard(page, mode);
            await page
              .locator('v-line', { hasText: text })
              .click({ force: true });
            for (const start of keys) {
              await page.keyboard.press(start);
            }
            for (let i = 0; i < presses; i++) {
              await page.waitForTimeout(80);
              await page.keyboard.press(key);
            }
            await page.waitForTimeout(80);
            await selected(page, 1);
            await page.keyboard.press(last);
            await page.waitForTimeout(80);
            assert.deepEqual(
              await aroundCard(page),
              ['alpha beta', ...wanted[presses - 1](typed)],
              `${presses} times, then ${last}`
            );
          }
        }
      }
    );
  }
  for (const text of ['gamma delta', 'omega end']) {
    await check(
      `a key replaces what dragging from '${text}' into an editable element selects (${mode})`,
      async page => {
        for (const [key, typed] of Object.entries(typedOver)) {
          await page.reload();
          await page.waitForFunction(() => window.ready);
          await openAroundCard(page, mode);
          const from = await page
            .locator('v-line', { hasText: text })
            .boundingBox();
          const to = await page.locator('.editable').boundingBox();
          await page.mouse.move(from.x + 30, from.y + from.height / 2);
          await page.mouse.down();
          await page.mouse.move(to.x + 20, to.y + to.height / 2, { steps: 6 });
          await page.mouse.up();
          await page.waitForTimeout(100);
          const at = await page.evaluate(() => getSelection().anchorOffset);
          assert(at > 0 && at < text.length);
          await page.keyboard.press(key);
          await page.waitForTimeout(80);
          const [, second, last, field] = await aroundCard(page);
          assert.equal(field, 'one two', key);
          if (text === 'gamma delta') {
            assert.deepEqual(
              [second, last],
              [text.slice(0, at) + typed, 'omega end'],
              key
            );
          } else if (engine !== chromium) {
            // Chromium selects nothing when dragging up into one.
            assert.deepEqual(
              [second, last],
              ['gamma delta', typed + text.slice(at)],
              key
            );
          }
        }
      }
    );
  }
}

// Each way to select all, whatever the layout calls the key.
const selectAll = {
  'the A key': page => page.keyboard.press('Control+a'),
  'the menu': page => page.evaluate(() => document.execCommand('selectAll')),
};
if (engine === chromium) {
  for (const [layout, key] of [
    ['Persian', 'ش'],
    ['Russian', 'ф'],
    ['Greek', 'α'],
  ]) {
    selectAll[`a ${layout} layout`] = async page => {
      const client = await page.context().newCDPSession(page);
      for (const type of ['rawKeyDown', 'keyUp']) {
        await client.send('Input.dispatchKeyEvent', {
          type,
          key,
          code: 'KeyA',
          windowsVirtualKeyCode: 65,
          modifiers: 2,
        });
      }
      await client.detach();
    };
  }
}
for (const [name, run] of Object.entries(selectAll)) {
  for (const mode of ['page', 'edgeless']) {
    await check(
      `select all with ${name} stays in a card's editable element (${mode})`,
      async page => {
        await (mode === 'page'
          ? page.evaluate(code => openEditor(code), blocks)
          : openCanvas(page));
        await page.locator('.react-card input').waitFor();
        await addToCard(
          page,
          `<div class="editable" contenteditable="true"><p>draft</p><p>two</p></div>
          <input class="plain" value="draft">
          <div class="host"></div>${widgets.canvas}`
        );
        await page.evaluate(() => {
          document
            .querySelector('.host')
            .attachShadow({ mode: 'open' }).innerHTML =
            '<div contenteditable="true">draft</div>';
        });
        const before = await noteState(page);
        for (const find of [
          () => document.querySelector('.editable'),
          () => document.querySelector('.host').shadowRoot.firstChild,
          () => document.querySelector('input.plain'),
        ]) {
          const field = await page.evaluateHandle(find);
          const text = () =>
            field.evaluate(el => (el.value ?? el.textContent).trim());
          await field.evaluate(el => el.focus());
          for (const want of ['new', 'newer']) {
            await run(page);
            await page.waitForTimeout(50);
            await page.keyboard.type(want);
            await page.waitForTimeout(50);
            assert.equal(await text(), want, String(find));
            assert.deepEqual(await noteState(page), before, String(find));
          }
        }
        // There is nothing to select in a canvas, and the note stays out of it.
        // With the menu, Chromium goes back to the field that had the focus.
        await page.locator('canvas.widget').evaluate(el => el.focus());
        await run(page);
        await page.waitForTimeout(50);
        await page.keyboard.press('Backspace');
        await page.keyboard.type('x');
        await page.waitForTimeout(50);
        assert.deepEqual(await noteState(page), before);
        assert.equal(
          await page.evaluate(
            () => !!document.activeElement.closest('.react-card')
          ),
          true
        );
      }
    );
  }
}

await check(
  'a button in a card can use the selection in the note',
  async page => {
    await page.evaluate(code => openEditor(code), blocks);
    const line = text => page.locator('v-line', { hasText: text });
    await page.locator('.react-card input').waitFor();
    await selections.word(page, line);
    await selected(page, 1);
    const before = await noteState(page);
    await page.locator('.react-card button').click();
    await page.waitForTimeout(100);
    await selected(page, 1);
    await page.keyboard.press('Enter');
    assert.deepEqual(await noteState(page), before);
    // Copy still means the text that is shown as selected.
    await page.keyboard.press('Control+c');
    await page.waitForTimeout(100);
    const input = page.locator('.react-card input');
    await input.click();
    await page.keyboard.press('End');
    await page.keyboard.press('Control+v');
    assert.equal((await input.inputValue()).trim(), 'helloalpha');
  }
);

await check('an editable element in a card is a field too', async page => {
  await page.evaluate(code => openEditor(code), blocks);
  const line = text => page.locator('v-line', { hasText: text });
  await page.locator('.react-card input').waitFor();
  await addToCard(page, '<p class="editable" contenteditable="true">draft</p>');
  const field = page.locator('.editable');
  for (const [selection, select] of Object.entries(selections)) {
    await select(page, line);
    await selected(page, selection === 'blocks' ? 2 : 1);
    const before = await noteState(page);
    await page.evaluate(() =>
      document.querySelector('affine-toolbar-widget')?.remove()
    );
    await field.click();
    const keys = async (want, ...presses) => {
      for (const key of presses) {
        await page.keyboard.press(key);
        await page.waitForTimeout(30);
      }
      assert.equal((await field.textContent()).trim(), want, `${presses}`);
      assert.deepEqual(await noteState(page), before, `${presses}`);
    };
    await keys('a', 'Control+a', 'a');
    await keys('ab', 'b');
    await keys('abab', 'Control+a', 'Control+c', 'End', 'Control+v');
    await keys('', 'Control+a', 'Control+x');
    await keys('abab', 'Control+v');
    await keys('', 'Control+a', 'Backspace');
    await keys('draft', 'd', 'r', 'a', 'f', 't');
    await selected(page, 0);
  }
});

await check('a view can use Undo and other keys itself', async page => {
  await page.evaluate(code => openEditor(code), blocks);
  const line = text => page.locator('v-line', { hasText: text });
  await selections.caret(page, line);
  await page.keyboard.type('x');
  await line('axlpha beta').waitFor();
  await addToCard(page, widgets.canvas);
  await page.evaluate(() => {
    window.widget = document.querySelector('.widget');
    window.own = event => event.preventDefault();
    widget.addEventListener('keydown', own);
  });
  await page.locator('.widget').click();
  const before = await noteState(page);
  await page.keyboard.press('Control+z');
  await page.waitForTimeout(100);
  assert.deepEqual(await noteState(page), before);
  // A key that the view leaves alone still reaches the document.
  await page.evaluate(() => widget.removeEventListener('keydown', own));
  await page.keyboard.press('Control+z');
  await line('alpha beta').waitFor();
});

await check('pressing any button in a card spares the note', async page => {
  await page.evaluate(code => openEditor(code), blocks);
  const line = text => page.locator('v-line', { hasText: text });
  await page.locator('.react-card input').waitFor();
  await addToCard(
    page,
    `<style>.press { -webkit-user-select: none; user-select: none }</style>
    <button class="press">native</button>
    <div class="press" role="button" tabindex="0">role</div>
    <details><summary class="press">summary</summary></details>
    <button class="press handles">handles keys</button>`
  );
  await page.evaluate(() => {
    // A toolbar that moves between its buttons and handles other keys too.
    document.querySelector('.handles').addEventListener('keydown', event => {
      if (event.key !== 'Control') {
        event.preventDefault();
      }
    });
  });
  for (const [selection, select] of Object.entries(selections)) {
    for (const button of await page.locator('.press').all()) {
      const name = `${await button.textContent()}, ${selection}`;
      await select(page, line);
      const count = selection === 'blocks' ? 2 : 1;
      await selected(page, count);
      const before = await noteState(page);
      await page.evaluate(() =>
        document.querySelector('affine-toolbar-widget')?.remove()
      );
      await button.click();
      await page.waitForTimeout(50);
      await selected(page, count);
      const keys = ['Enter', ' '];
      if (name.startsWith('handles')) {
        keys.push('Backspace', 'Delete', 'ArrowDown');
      }
      for (const key of keys) {
        await page.keyboard.press(key);
      }
      await page.waitForTimeout(50);
      assert.deepEqual(await noteState(page), before, name);
      await selected(page, count);
    }
  }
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
