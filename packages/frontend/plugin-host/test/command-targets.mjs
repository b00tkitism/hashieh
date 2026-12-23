// Plugin commands act on the note, block and text that the user sees. Clicks
// the native toolbar, More menu, slash menu, markers and mobile sheet, and
// presses shortcuts, in real editors:
//   node test/command-targets.mjs [--webkit]
// BA_ONLY runs only the checks whose name contains it.
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { build } from 'esbuild';
import { chromium, webkit } from 'playwright';

const isWebKit = process.argv.includes('--webkit');
const fixture = name => resolve(import.meta.dirname, 'fixtures', name);
const { outputFiles } = await build({
  entryPoints: [fixture('command-targets.mjs')],
  bundle: true,
  format: 'esm',
  // Browsers do not have the accessor keyword of BlockSuite's decorators.
  target: 'es2022',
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
const browser = await (isWebKit ? webkit : chromium).launch();
const only = process.env.BA_ONLY ?? '';
const failures = [];
async function check(name, run, { platform } = {}) {
  if (!name.includes(only)) {
    return;
  }
  const context = await browser.newContext({
    viewport: { width: 1280, height: 720 },
  });
  const page = await context.newPage();
  page.setDefaultTimeout(isWebKit ? 20_000 : 8000);
  const errors = [];
  page.on('pageerror', error => errors.push(String(error)));
  if (process.env.BA_DEBUG) {
    page.on('console', message => console.log('  >', message.text()));
  }
  if (platform) {
    await page.addInitScript(value => {
      Object.defineProperty(navigator, 'platform', { get: () => value });
    }, platform);
  }
  try {
    await page.route('**/*', route => {
      const js = route.request().url().endsWith('.js');
      return route.fulfill({
        contentType: js ? 'text/javascript' : 'text/html; charset=utf-8',
        body: js
          ? outputFiles[0].text
          : '<!doctype html><meta charset="utf-8"><body><script type="module" src="/app.js"></script>',
      });
    });
    await page.goto('http://localhost/');
    await page.waitForFunction(() => window.ready);
    await run(page);
    assert.deepEqual(errors, []);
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

const mod = 'Control';
const line = (page, pane, index = 0) =>
  page.locator(`[data-pane="${pane}"] affine-paragraph v-line`).nth(index);
const calls = page => page.evaluate(() => window.calls);
const settle = page => page.waitForTimeout(150);
/** One note in one pane, with a plugin. */
const single = async (page, readonly = false) => {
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
const select = async (page, pane, index, from, length) => {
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
const last = async (page, name) => {
  await page.waitForFunction(name => window.calls.at(-1)?.[0] === name, name);
  return page.evaluate(() => window.calls.at(-1)[1]);
};
const notice = (page, text) =>
  page.getByText(text, { exact: true }).first().waitFor();

/** Dispatch a key as another keyboard or system would report it. */
const pressRaw = (page, init) =>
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

await check('toolbar item receives the selected text', async page => {
  await single(page);
  await select(page, 'left', 0, 0, 5);
  const button = page
    .locator('editor-toolbar [data-testid="extension-targets-text"]')
    .or(page.locator('editor-toolbar').getByLabel('Run text'));
  await button.first().click();
  const at = await last(page, 'text');
  assert.equal(at.selected, 'first');
  assert.equal(at.id, await page.evaluate(() => blocks.a[0]));
});

await check('More item receives the selected text', async page => {
  await single(page);
  await select(page, 'left', 0, 0, 5);
  await page.locator('editor-toolbar').getByLabel('More').first().click();
  await page
    .getByText('Run more', { exact: true })
    .filter({ visible: true })
    .click();
  const at = await last(page, 'more');
  assert.equal(at.selected, 'first');
});

await check('slash item receives the caret after its query', async page => {
  await single(page);
  await select(page, 'left', 1, 11, 0);
  await page.keyboard.type('/run write', { delay: 30 });
  await page
    .locator('affine-slash-menu')
    .getByText('Run write')
    .first()
    .click();
  const at = await last(page, 'write');
  assert.equal(at.offset, 11);
  assert.equal(at.id, await page.evaluate(() => blocks.a[1]));
  assert.deepEqual(await page.evaluate(() => textOf('a')), [
    'first line',
    'second line',
  ]);
});

await check('shortcut follows write and selection rules', async page => {
  await single(page);
  await select(page, 'left', 0, 2, 0);
  await page.keyboard.press('Alt+Shift+C');
  await settle(page);
  assert.deepEqual(await calls(page), []);
  await notice(page, 'Action unavailable');
  await select(page, 'left', 0, 0, 5);
  await page.keyboard.press('Alt+Shift+C');
  assert.equal((await last(page, 'text'))?.selected, 'first');
});

await check('shortcut does not write to a read-only note', async page => {
  await single(page, true);
  await line(page, 'left').click();
  await page.keyboard.press(`${mod}+Shift+G`);
  await settle(page);
  assert.deepEqual(await calls(page), []);
});

await check('shortcut stays quiet in a panel, field or title', async page => {
  await single(page);
  await select(page, 'left', 0, 0, 5);
  await page.evaluate(() => {
    ctx.ui.openPanel('Panel', el => {
      const input = document.createElement('input');
      input.id = 'field';
      el.append(input);
      return { dispose() {} };
    });
    window.prevented = [];
    addEventListener('keydown', e => prevented.push(e.defaultPrevented), true);
  });
  await page.locator('#field').click();
  await page.keyboard.press('Alt+Shift+C');
  await page.keyboard.press(`${mod}+Shift+G`);
  await settle(page);
  assert.deepEqual(await calls(page), []);
  assert(!(await page.evaluate(() => prevented)).includes(true));
});

// Writes like most plugins do: into the current note, at the given block.
const writeOnCall = page =>
  page.evaluate(() => {
    window.onCall = async at => {
      const doc = await ctx.docs.current();
      window.written = doc.id;
      doc.transact(() => doc.replaceText(at.id, 0, 0, '!'));
    };
  });

await check(
  'peek receives the edit instead of the note behind it',
  async page => {
    await single(page);
    await writeOnCall(page);
    await select(page, 'left', 0, 0, 5);
    await page.evaluate(async () => {
      addNote('b', ['peeked line']);
      activate('b', false, true);
      window.peek = await openEditor('b', 'peek');
    });
    assert.deepEqual(await page.evaluate(() => ctx.selection.getAll()), []);
    await select(page, 'peek', 0, 0, 6);
    await page.keyboard.press(`${mod}+Shift+G`);
    await page.waitForFunction(() => textOf('b')[0] === '!peeked line');
    assert.deepEqual(await page.evaluate(() => textOf('a')), [
      'first line',
      'second line',
    ]);
    await page
      .locator('[data-pane=peek] editor-toolbar')
      .getByLabel('Run text')
      .click();
    await page.waitForFunction(() => textOf('b')[0] === '!!peeked line');
    await page.evaluate(() => {
      views.peek.dispose();
      peek.closest('.pane').remove();
    });
    await select(page, 'left', 1, 0, 6);
    await page.keyboard.press(`${mod}+Shift+G`);
    await page.waitForFunction(() => textOf('a')[1] === '!second line');
    assert.deepEqual(await page.evaluate(() => textOf('b')), ['!!peeked line']);
  }
);

await check(
  'no shortcut acts on the note behind an unknown one',
  async page => {
    await single(page);
    await select(page, 'left', 0, 0, 5);
    await page.evaluate(async () => {
      addNote('b', ['peeked line']);
      await openEditor('b', 'peek');
    });
    await line(page, 'peek').click();
    // The second one may run anywhere, but not on a note that is not in front.
    await page.keyboard.press(`${mod}+Shift+G`);
    await page.keyboard.press(`${mod}+Shift+U`);
    await notice(page, 'Action unavailable');
    await settle(page);
    assert.deepEqual(await calls(page), []);
  }
);

await check('fields and editors inside a block keep their keys', async page => {
  await single(page);
  await select(page, 'left', 0, 0, 5);
  await page.evaluate(() => {
    const block = document.createElement('div');
    block.contentEditable = 'false';
    block.innerHTML =
      '<input id="inner"><div id="island" contenteditable="true">own</div>';
    document.querySelector('[data-pane=left] affine-note').append(block);
  });
  for (const id of ['inner', 'island']) {
    await page.locator(`#${id}`).click();
    await page.keyboard.press('Alt+Shift+C');
    await page.keyboard.press(`${mod}+Shift+G`);
  }
  await page.locator('doc-title .inline-editor').first().click();
  await page.keyboard.press(`${mod}+Shift+G`);
  await settle(page);
  assert.deepEqual(await calls(page), []);
  await page.keyboard.press(`${mod}+Shift+U`);
  await last(page, 'anywhere');
  await page.locator('#inner').click();
  await page.keyboard.press(`${mod}+Shift+J`);
  await last(page, 'app');
  await page.keyboard.press('Alt+Shift+M');
  await last(page, 'menu');
});

await check('no shortcut runs while an input method composes', async page => {
  await single(page);
  await select(page, 'left', 0, 5, 0);
  if (!isWebKit) {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Input.imeSetComposition', {
      text: 'にほ',
      selectionStart: 2,
      selectionEnd: 2,
    });
    await page.keyboard.press(`${mod}+Shift+G`);
    await page.keyboard.press(`${mod}+Shift+U`);
    await settle(page);
    assert.deepEqual(await calls(page), []);
    await cdp.send('Input.insertText', { text: '日本' });
    await page.waitForFunction(() => textOf('a')[0] === 'first日本 line');
  }
  for (const init of [{ isComposing: true }, { keyCode: 229 }]) {
    await page.evaluate(
      init =>
        document.activeElement.dispatchEvent(
          new KeyboardEvent('keydown', {
            key: 'G',
            code: 'KeyG',
            ctrlKey: true,
            shiftKey: true,
            bubbles: true,
            ...init,
          })
        ),
      init
    );
  }
  await settle(page);
  assert.deepEqual(await calls(page), []);
  await page.keyboard.press(`${mod}+Shift+G`);
  await last(page, 'write');
});

await check('letters work on other layouts', async page => {
  await single(page);
  // Chrome on Linux reports this for these layouts. Punctuation is on letter
  // keys there, and keyCode names the letter.
  const shift = { altKey: true, shiftKey: true };
  for (const [name, init] of [
    ['bracket', { key: ']', code: 'KeyD', keyCode: 68, ...shift }], // Arabic
    ['quote', { key: "'", code: 'KeyW', keyCode: 87, altKey: true }], // Hebrew
  ]) {
    await page.evaluate(name => {
      window.heard = [];
      const key = { bracket: 'Alt+Shift+D', quote: 'Alt+W' }[name];
      window.unbind = bindKeys(key, () => heard.push(name), true);
    }, name);
    await pressRaw(page, init);
    assert.deepEqual(await page.evaluate(() => heard), [name]);
    await page.evaluate(() => unbind());
  }
  const alt = { altKey: true, shiftKey: true };
  const ctrl = { ctrlKey: true, shiftKey: true };
  for (const [name, init] of [
    ['text', { key: 'ژ', code: 'KeyC', ...alt }],
    ['menu', { key: 'پ', code: 'KeyM', ...alt }],
    ['menu', { key: 'پ', code: 'KeyM', keyCode: 77, ...alt }],
    ['write', { key: 'ل', code: 'KeyG', ...ctrl }],
    // Some layouts type two characters with one key.
    ['write', { key: 'لا', code: 'KeyG', ...ctrl }],
    ['write', { key: 'G', code: 'KeyI', ...ctrl }],
  ]) {
    await page.evaluate(() => (window.calls.length = 0));
    await select(page, 'left', 0, 0, 5);
    assert.equal(
      await pressRaw(page, init),
      false,
      `${init.key} was not handled`
    );
    await last(page, name);
  }
});

await check('punctuation is a letter only on non-Latin layouts', async page => {
  await page.evaluate(() => {
    window.heard = [];
    for (const key of ['Alt+Q', 'Alt+W', 'Alt+Y', 'Alt+KeyQ']) {
      bindKeys(key, () => heard.push(key), true);
    }
  });
  const heard = async init => {
    await pressRaw(page, { altKey: true, ...init });
    return page.evaluate(() => heard.splice(0).join());
  };
  const greek = { key: ';', code: 'KeyQ', keyCode: 186 };
  // Programmer Dvorak reports the same as Greek.
  assert.equal(await heard(greek), 'Alt+KeyQ');
  await pressRaw(page, { key: 'α', code: 'KeyA', keyCode: 65 });
  assert.equal(await heard(greek), 'Alt+Q,Alt+KeyQ');
  // Hebrew has Latin capitals with Shift.
  await pressRaw(page, { key: 'A', code: 'KeyA', keyCode: 65, shiftKey: true });
  assert.equal(await heard(greek), 'Alt+Q,Alt+KeyQ');
  await pressRaw(page, { key: 'a', code: 'KeyA', keyCode: 65 });
  assert.equal(await heard(greek), 'Alt+KeyQ');
  // On AZERTY.
  await pressRaw(page, { key: 'µ', code: 'Backslash', shiftKey: true });
  assert.equal(await heard(greek), 'Alt+KeyQ');
  // Dvorak and BÉPO, as reported by Chrome on Linux.
  for (const init of [
    { key: ',', code: 'KeyW', keyCode: 188 },
    { key: 'é', code: 'KeyW', keyCode: 87 },
    { key: 'Dead', code: 'KeyY', keyCode: 89 },
  ]) {
    assert.equal(await heard(init), '', init.key);
  }
});

await check('only the key of the letter runs its shortcut', async page => {
  await single(page);
  await select(page, 'left', 0, 0, 5);
  // Latin layouts have the letter elsewhere: "," is at KeyM on AZERTY and at
  // KeyW on Dvorak, and "é" is at KeyW on BÉPO. A binding like "KeyM" names
  // the position instead.
  for (const key of [',', ';', '?', '<', 'é', 'É']) {
    for (const init of [
      { key, code: 'KeyG', ctrlKey: true, shiftKey: true },
      { key, code: 'KeyM', altKey: true, shiftKey: true },
    ]) {
      assert.equal(await pressRaw(page, init), true, `${key} ran a command`);
    }
  }
  await settle(page);
  assert.deepEqual(await calls(page), []);
});

await check(
  'Option types text on a Mac, and Command adds the shortcut',
  async page => {
    await single(page);
    const press = init =>
      pressRaw(page, {
        key: 'Ç',
        code: 'KeyC',
        altKey: true,
        shiftKey: true,
        ...init,
      });
    await select(page, 'left', 0, 0, 5);
    assert.equal(await press({}), true);
    assert.equal(await press({ metaKey: true }), false);
    await last(page, 'text');
    assert.equal((await calls(page)).length, 1);
    // A shortcut that works everywhere needs Command as well: usually, the
    // caret is in a note.
    const menu = { key: 'Â', code: 'KeyM' };
    assert.equal(await press(menu), true);
    assert.equal(await press({ ...menu, metaKey: true }), false);
    await last(page, 'menu');
    await page.evaluate(() => document.activeElement.blur());
    assert.equal(await press(menu), true);
    assert.equal(await press({ ...menu, metaKey: true }), false);
    await page.waitForFunction(() => window.calls.length === 3);
    assert.deepEqual(
      await page.evaluate(() =>
        ['text', 'menu', 'app'].map(
          name => registry.get(`targets.${name}`).keyBinding.binding
        )
      ),
      ['$mod+Alt+Shift+KeyC', '$mod+Alt+Shift+M', '$mod+Shift+KeyJ']
    );
  },
  { platform: 'MacIntel' }
);

await check(
  'Option hides the letter, and the key code still names it',
  async page => {
    await single(page);
    const press = init =>
      pressRaw(page, {
        altKey: true,
        shiftKey: true,
        metaKey: true,
        ...init,
      });
    for (const init of [
      // Option can give ASCII characters and dead keys.
      { key: '@', code: 'KeyM' },
      { key: 'Dead', code: 'KeyM' },
      // M is at Semicolon on AZERTY.
      { key: 'Ò', code: 'Semicolon', keyCode: 77 },
    ]) {
      await page.evaluate(() => (window.calls.length = 0));
      await select(page, 'left', 0, 0, 5);
      assert.equal(await press(init), false, `${init.key} was not handled`);
      await last(page, 'menu');
    }
    await page.evaluate(() => (window.calls.length = 0));
    // "," is at KeyM on AZERTY. Option types Greek letters there, too.
    await pressRaw(page, { key: 'π', code: 'KeyP', altKey: true });
    const comma = { key: '∞', code: 'KeyM', keyCode: 188 };
    assert.equal(await press(comma), true);
    await settle(page);
    assert.deepEqual(await calls(page), []);
  },
  { platform: 'MacIntel' }
);

await check('AltGr characters are text', async page => {
  await single(page);
  const reported = await page.evaluate(() =>
    new KeyboardEvent('keydown', { modifierAltGraph: true }).getModifierState(
      'AltGraph'
    )
  );
  if (!reported) {
    // Safari, which only has Option. The check above covers that.
    console.log('   skipped: this browser does not report AltGr');
    return;
  }
  await select(page, 'left', 0, 0, 5);
  const press = modifierAltGraph =>
    page.evaluate(
      modifierAltGraph =>
        document.activeElement.dispatchEvent(
          new KeyboardEvent('keydown', {
            key: '©',
            code: 'KeyC',
            altKey: true,
            shiftKey: true,
            modifierAltGraph,
            bubbles: true,
            cancelable: true,
          })
        ),
      modifierAltGraph
    );
  assert.equal(await press(true), true);
  assert.equal(await press(false), false);
});

await check(
  'palette offers what fits the selection and passes it',
  async page => {
    await single(page);
    const offered = () =>
      page.evaluate(() =>
        registry
          .getAll()
          .filter(command => command.preconditionStrategy())
          .map(command => command.id.split('.')[1])
          .join()
      );
    await select(page, 'left', 0, 3, 0);
    assert.equal(
      await offered(),
      'write,more,mark,hidden,menu,app,single,anywhere'
    );
    await page.evaluate(() => {
      window.token = ctx.commands.present('targets.hidden', (at, source) =>
        source === 'palette' ? false : undefined
      );
    });
    assert.equal(await offered(), 'write,more,mark,menu,app,single,anywhere');
    await select(page, 'left', 0, 0, 5);
    // The palette has the focus when the user picks a command.
    await page.evaluate(() => {
      document.body.insertAdjacentHTML('beforeend', '<input id="palette">');
      document.querySelector('#palette').focus();
    });
    await settle(page);
    assert((await offered()).startsWith('text,'));
    await page.evaluate(() => registry.get('targets.text').run());
    assert.equal((await last(page, 'text')).selected, 'first');
  }
);

await check('markers stay in every pane and act on their block', async page => {
  await single(page);
  await page.evaluate(async () => {
    addNote('b', ['other note']);
    await openEditor('b', 'right');
    await openEditor('a', 'again');
    window.markers = ctx.ui.registerBlockMarkers('targets.mark');
    markers.set('a', [blocks.a[0]]);
    markers.set('b', [blocks.b[0]]);
  });
  const badges = pane =>
    page.locator(`[data-pane="${pane}"] .affine-ext-marker`);
  const everywhere = async () => {
    for (const pane of ['left', 'right', 'again']) {
      await badges(pane).waitFor();
      assert.equal(await badges(pane).count(), 1);
    }
  };
  await everywhere();
  // Selected and changed text neither narrows the target nor outdates it.
  await select(page, 'left', 0, 0, 5);
  await page.keyboard.type('new');
  for (const pane of ['left', 'again']) {
    await badges(pane).click();
    const at = await last(page, 'mark');
    assert.deepEqual([at.doc, at.offset, at.selected], ['a', -1, '']);
    assert(await page.evaluate(at => ctx.selection.isValid([at]), at));
    await page.evaluate(() => (window.calls.length = 0));
  }
  await page.evaluate(() => {
    views.page.dispose();
    activate('b');
  });
  await everywhere();
  await badges('right').click();
  assert.equal((await last(page, 'mark')).doc, 'b');
  await page.evaluate(() => markers.set('a', []));
  await badges('left').waitFor({ state: 'detached' });
  await badges('again').waitFor({ state: 'detached' });
  assert.equal(await badges('right').count(), 1);
  await page.evaluate(() => markers.dispose());
  await badges('right').waitFor({ state: 'detached' });
});

await check('a pane reached by keyboard becomes the active one', async page => {
  await page.evaluate(async () => {
    addNote('a');
    addNote('b', ['other note']);
    await start();
    await openEditor('a', 'left');
    await openEditor('b', 'right');
    splitView({ left: 'a', right: 'b' });
  });
  await page.waitForFunction(() => host.binding.activeDocId === 'a');
  await page.evaluate(() => {
    ctx.ui.registerBlockMarkers('targets.mark').set('b', [blocks.b[0]]);
  });
  await line(page, 'left').click();
  const active = () => page.evaluate(() => host.binding.activeDocId);
  const badge = page.locator('[data-pane="right"] .affine-ext-marker');
  await badge.focus();
  // Focus alone can come from the app, such as when a dialog closes.
  assert.equal(await active(), 'a');
  await page.keyboard.press('Enter');
  assert.equal((await last(page, 'mark')).doc, 'b');
  assert.equal(await active(), 'b');
  await line(page, 'left').click();
  assert.equal(await active(), 'a');
  // The caret, moved there without a click.
  const caretInRight = () =>
    page.evaluate(() => {
      const pane = document.querySelector('[data-pane="right"]');
      const line = pane.querySelector('affine-paragraph v-line');
      line.closest('[contenteditable="true"]').focus();
      const walker = document.createTreeWalker(line, NodeFilter.SHOW_TEXT);
      while (walker.nextNode()?.data !== 'other note');
      getSelection().collapse(walker.currentNode, 2);
    });
  await caretInRight();
  await page.keyboard.press(`${mod}+Shift+G`);
  const at = await last(page, 'write');
  assert.deepEqual(
    [at.doc, at.id],
    ['b', await page.evaluate(() => blocks.b[0])]
  );
  // A shortcut without modifiers can be the first key in the pane.
  await line(page, 'left').click();
  assert.equal(await active(), 'a');
  await caretInRight();
  await page.keyboard.press('F8');
  assert.deepEqual((await last(page, 'single')).doc, 'b');
  assert.equal(await active(), 'b');
  assert.equal((await calls(page)).length, 3);
  assert.equal(await page.getByText('Document changed').count(), 0);
  assert.equal(await page.getByText('Action unavailable').count(), 0);
});

await check('people stay present while another pane is in use', async page => {
  await page.evaluate(async () => {
    addNote('a');
    addNote('b', ['other note']);
    await start();
    await openEditor('a', 'left');
    await openEditor('b', 'right');
    splitView({ left: 'a', right: 'b' });
  });
  const active = id =>
    page.waitForFunction(id => host.binding.activeDocId === id, id);
  await active('a');
  await page.evaluate(async () => {
    const [left, right] = await Promise.all(
      ['a', 'b'].map(id => ctx.docs.get(ctx.workspaces.current, id))
    );
    window.present = {
      left: left.presence.join(blocks.a[0], () => {}),
      right: right.presence.join(blocks.b[0], () => {}),
    };
  });
  const state = () =>
    page.evaluate(() =>
      Object.values(present).map(({ active, signal }) =>
        active ? 'active' : signal.reason
      )
    );
  for (const [pane, id] of [
    ['right', 'b'],
    ['left', 'a'],
    ['right', 'b'],
  ]) {
    await line(page, pane).click();
    await active(id);
    assert.deepEqual(await state(), ['active', 'active']);
  }
  await page.evaluate(() =>
    document.querySelector('.pane[data-pane="left"]').remove()
  );
  await page.waitForFunction(() => present.left.signal.aborted);
  assert.deepEqual(await state(), ['navigated', 'active']);
});

await check('the pane used last counts for a note open twice', async page => {
  await single(page);
  await page.evaluate(() => openEditor('a', 'again'));
  const pane = () =>
    page.evaluate(
      () => host.actions.anchor(blocks.a[0]).closest('.pane').dataset.pane
    );
  await page.evaluate(() =>
    document.body.insertAdjacentHTML(
      'beforeend',
      '<button id="out">out</button>'
    )
  );
  for (const name of ['left', 'again', 'left']) {
    await select(page, name, 1, 0, 6);
    await page.locator('#out').focus();
    assert.equal(await pane(), name);
  }
  await select(page, 'again', 1, 0, 6);
  await page.keyboard.press(`${mod}+Shift+G`);
  assert.equal((await last(page, 'write')).selected, 'second');
});

await check('mobile actions stop when others change the text', async page => {
  await single(page);
  await page.evaluate(() => showSheet());
  const open = () =>
    page.getByRole('button', { name: 'Plugins', exact: true }).click();
  const action = page
    .locator('.ext-actions')
    .getByRole('button', { name: 'Run text' });
  await select(page, 'left', 0, 6, 4);
  await open();
  await page.evaluate(() =>
    remote('a', 0, block => block.get('prop:text').insert(0, 'The '))
  );
  await action.click();
  await notice(page, 'Document changed');
  await settle(page);
  assert.deepEqual(await calls(page), []);
  await select(page, 'left', 0, 10, 4);
  await open();
  // A change elsewhere is no reason to stop.
  await page.evaluate(() =>
    remote('a', 1, block => block.get('prop:text').insert(0, 'The '))
  );
  await action.click();
  assert.equal((await last(page, 'text')).selected, 'line');
  await page.evaluate(() => {
    stores.a.readonly = true;
    views.page.setReadonly(true);
  });
  await open();
  await page.getByText('Plugin commands', { exact: true }).click();
  const listed = await page
    .locator('.ext-content details button')
    .allInnerTexts();
  assert.deepEqual(listed, ['Run more', 'Run hidden', 'Run menu', 'Run app']);
});

await check(
  'a change while the plugin starts stops the command',
  async page => {
    await page.evaluate(async () => {
      addNote('a');
      activate('a');
      const { promise, resolve } = Promise.withResolvers();
      window.finish = resolve;
      await start({ lazy: true, activating: promise });
      await openEditor('a', 'left');
    });
    await line(page, 'left').click();
    await page.waitForFunction(() => host.actions.read().length === 1);
    await page.keyboard.press(`${mod}+Shift+G`);
    await settle(page);
    await page.evaluate(() => {
      remote('a', 0, block => block.get('prop:text').insert(0, 'The '));
      finish();
    });
    await notice(page, 'Document changed');
    assert.deepEqual(await calls(page), []);
    await page.keyboard.press(`${mod}+Shift+G`);
    await last(page, 'write');
  }
);

await check(
  'another note while the plugin starts stops the command',
  async page => {
    await page.evaluate(async () => {
      addNote('a');
      addNote('b', ['other note']);
      activate('a');
      const { promise, resolve } = Promise.withResolvers();
      window.finish = resolve;
      await start({ lazy: true, activating: promise });
      await openEditor('a', 'left');
      await openEditor('b', 'right');
    });
    // Nothing is selected, so no target tells which note was meant.
    assert.equal(await page.evaluate(() => host.actions.read().length), 0);
    await page.evaluate(() => {
      window.running = registry.get('targets.write').run();
      activate('b', false, true);
      finish();
    });
    await notice(page, 'Document changed');
    await page.evaluate(() => running);
    assert.deepEqual(await calls(page), []);
    // The same note again is no reason to stop.
    await page.evaluate(() => {
      const running = registry.get('targets.write').run();
      views.peek.dispose();
      activate('b', false, true);
      return running;
    });
    assert.equal(await last(page, 'write'), null);
  }
);

/** A lazy plugin that starts when the page calls finish(). */
const starting = (page, mode = 'page') =>
  page.evaluate(async mode => {
    addNote('a', ['one', 'two', 'three', 'four']);
    activate('a');
    const { promise, resolve } = Promise.withResolvers();
    window.finish = resolve;
    await start({ lazy: true, activating: promise });
    window.editor = await openEditor('a', 'left', mode);
    window.selectBlocks = (...indexes) => {
      const { selection } = bridge.current().std;
      selection.setGroup(
        'note',
        indexes.map(i =>
          selection.create(modulesStd.BlockSelection, { blockId: blocks.a[i] })
        )
      );
    };
    // What a plugin does without an argument.
    window.onCall = () => {
      window.used = ctx.selection
        .getAll()
        .map(({ id }) => blocks.a.indexOf(id));
    };
  }, mode);

await check(
  'another selection while the plugin starts stops the command',
  async page => {
    await starting(page);
    await line(page, 'left').click();
    const run = (from, to) =>
      page.evaluate(
        async ([from, to]) => {
          selectBlocks(...from);
          window.used = undefined;
          const running = registry.get('targets.write').run();
          selectBlocks(...to);
          finish();
          await running;
          // Only the first command starts the plugin.
          return window.used;
        },
        [from, to]
      );
    assert.equal(await run([0, 1], [2, 3]), undefined);
    await notice(page, 'Document changed');
    assert.deepEqual(await calls(page), []);
    // Each of these waits too, although the plugin has started.
    assert.equal(await run([0, 1], [0, 1, 2]), undefined);
    assert.equal(await run([0, 1], [0]), undefined);
    assert.equal(await run([], [2]), undefined);
    assert.deepEqual(await calls(page), []);
    assert.deepEqual(await run([0, 1], [0, 1]), [0, 1]);
    assert.equal(await last(page, 'write'), null);
    // The handler gets a single block, whatever is selected later.
    assert.deepEqual(await run([1], [2]), [2]);
    assert.equal(
      (await last(page, 'write')).id,
      await page.evaluate(() => blocks.a[1])
    );
  }
);

await check(
  'text across blocks reaches a plugin that starts for it',
  async page => {
    await starting(page);
    await line(page, 'left', 1).click();
    await page.keyboard.press('Home');
    await page.keyboard.press('Shift+ArrowDown');
    await page.keyboard.press('Shift+ArrowRight');
    await page.waitForFunction(() => host.actions.read().length === 2);
    await page.keyboard.press(`${mod}+Shift+G`);
    await settle(page);
    await page.evaluate(() => finish());
    assert.equal(await last(page, 'write'), null);
    assert.deepEqual(await page.evaluate(() => used), [1, 2]);
  }
);

await check(
  'other shapes while the plugin starts stop the command',
  async page => {
    await starting(page, 'edgeless');
    const run = (from, to) =>
      page.evaluate(
        async ([from, to]) => {
          const surface = stores.a.getModelsByFlavour('affine:surface')[0];
          const { gfx } = editor.querySelector('affine-edgeless-root');
          window.shapes ??= [
            ...[0, 100].map(x =>
              surface.addElement({ type: 'shape', xywh: `[${x},0,50,50]` })
            ),
            stores.a.addBlock(
              'affine:image',
              { sourceId: 'missing', xywh: '[200,0,50,50]' },
              surface
            ),
          ];
          const select = indexes =>
            gfx.selection.set({
              elements: indexes.map(i => shapes[i]),
              editing: false,
            });
          select(from);
          const before = calls.length;
          const running = registry.get('targets.write').run();
          select(to);
          finish();
          await running;
          return calls.length - before;
        },
        [from, to]
      );
    // Shapes are no blocks, so the command has no targets at all.
    assert.equal(await run([0], [1]), 0);
    await notice(page, 'Document changed');
    assert.equal(await run([0, 1], [0]), 0);
    assert.equal(await run([0, 1], [0, 1]), 1);
    // The handler gets the image, but not that a shape is selected with it.
    assert.equal(await run([0, 2], [2]), 0);
    assert.equal(await run([0, 2], [0, 2]), 1);
    assert.equal(await run([2], [1]), 1);
    assert.equal(
      (await last(page, 'write')).id,
      await page.evaluate(() => shapes[2])
    );
  }
);

await check('mobile commands act on the blocks selected before', async page => {
  await single(page);
  await page.evaluate(() => showSheet());
  await line(page, 'left').click();
  await page.keyboard.press('Home');
  await page.keyboard.press('Shift+ArrowDown');
  await page.keyboard.press('Shift+ArrowRight');
  await page.waitForFunction(() => ctx.selection.getAll().length === 2);
  await page.evaluate(() => {
    window.onCall = () => {
      window.used = ctx.selection
        .getAll()
        .map(({ id }) => blocks.a.indexOf(id));
    };
  });
  await page.getByRole('button', { name: 'Plugins', exact: true }).click();
  await page.getByText('Plugin commands', { exact: true }).click();
  await page
    .locator('.ext-content details')
    .getByRole('button', { name: 'Run write' })
    .click();
  assert.equal(await last(page, 'write'), null);
  assert.deepEqual(await page.evaluate(() => used), [0, 1]);
});

await check('isValid follows the block and not the selection', async page => {
  await single(page);
  const hold = () =>
    page.evaluate(() => {
      window.held = ctx.selection.getAll();
      return held.map(({ flavour, offset }) => [flavour, offset]);
    });
  const valid = () =>
    page.evaluate(() => [
      ctx.selection.isValid(held),
      ctx.selection.isCurrent(held),
    ]);
  const edit = (index, source) =>
    page.evaluate(
      ([index, source]) => remote('a', index, (0, eval)(source)),
      [index, String(source)]
    );
  await select(page, 'left', 0, 3, 0);
  assert.deepEqual(await hold(), [['affine:paragraph', 3]]);
  assert.deepEqual(await valid(), [true, true]);
  await edit(1, block => block.get('prop:text').insert(0, 'x'));
  assert.deepEqual(await valid(), [true, true]);
  await edit(0, block => block.get('prop:text').insert(8, 'x'));
  assert.deepEqual(await valid(), [false, false]);
  await page.evaluate(() => {
    const { BlockSelection } = modulesStd;
    const { selection } = bridge.current().std;
    window.selectBlock = id =>
      selection.setGroup('note', [
        selection.create(BlockSelection, { blockId: id }),
      ]);
    selectBlock(blocks.a[0]);
  });
  assert.deepEqual(await hold(), [['affine:paragraph', -1]]);
  assert.deepEqual(await valid(), [true, true]);
  await page.evaluate(() => selectBlock(blocks.a[1]));
  assert.deepEqual(await valid(), [true, false]);
  await page.evaluate(() => selectBlock(blocks.a[0]));
  await edit(0, block => block.set('prop:type', 'h1'));
  assert.deepEqual(await valid(), [false, false]);
  // An image that was clicked.
  const image = await page.evaluate(() => addImage('a'));
  await page.locator(`[data-block-id="${image}"]`).first().click();
  await page.waitForFunction(id => ctx.selection.get()?.id === id, image);
  assert.deepEqual(await hold(), [['affine:image', -1]]);
  assert.deepEqual(await valid(), [true, true]);
  await page.evaluate(() => {
    stores.a.readonly = true;
    views.page.setReadonly(true);
  });
  assert.deepEqual(await valid(), [false, false]);
});

await check(
  'the toolbar of a hovered image passes a valid target',
  async page => {
    await single(page);
    const id = await page.evaluate(() => addImage('a'));
    await select(page, 'left', 0, 2, 0);
    // The icon: in WebKit, the buttons of this toolbar have no height.
    const icon = page
      .locator('editor-toolbar')
      .getByLabel('Run write')
      .locator('svg');
    await page.locator(`[data-block-id="${id}"]`).first().hover();
    await icon.click();
    const at = await last(page, 'write');
    assert.deepEqual([at.id, at.flavour, at.offset], [id, 'affine:image', -1]);
    assert.deepEqual(
      await page.evaluate(
        at => [ctx.selection.isValid([at]), ctx.selection.isCurrent([at])],
        at
      ),
      [true, false]
    );
  }
);

await check('blocks on a canvas can be read and stay valid', async page => {
  await page.evaluate(async () => {
    addNote('a');
    activate('a');
    await start();
    window.canvas = await openEditor('a', 'left', 'edgeless');
  });
  const ids = await page.evaluate(() => {
    const surface = stores.a.getModelsByFlavour('affine:surface')[0];
    const { gfx } = canvas.querySelector('affine-edgeless-root');
    const image = stores.a.addBlock(
      'affine:image',
      { sourceId: 'missing', xywh: '[0,0,100,100]', width: 100, height: 100 },
      surface
    );
    const shape = surface.addElement({ type: 'shape', xywh: '[200,0,50,50]' });
    gfx.selection.set({ elements: [image, shape], editing: false });
    return { image, shape };
  });
  // The canvas receives keys after a click, without any focused element.
  await page
    .locator('affine-edgeless-root')
    .click({ position: { x: 500, y: 40 } });
  await page.evaluate(({ image, shape }) => {
    canvas
      .querySelector('affine-edgeless-root')
      .gfx.selection.set({ elements: [image, shape], editing: false });
  }, ids);
  const held = await page.evaluate(() => ctx.selection.getAll());
  assert.deepEqual(
    held.map(({ id, offset }) => [id, offset]),
    [[ids.image, -1]]
  );
  assert(await page.evaluate(held => ctx.selection.isCurrent(held), held));
  await page.keyboard.press(`${mod}+Shift+G`);
  assert.equal((await last(page, 'write')).id, ids.image);
  await page.evaluate(
    id => stores.a.updateBlock(id, { xywh: '[10,0,100,100]' }),
    ids.image
  );
  assert(!(await page.evaluate(held => ctx.selection.isValid(held), held)));
});

await browser.close();
console.log(failures.length ? `${failures.length} failed` : 'All passed');
process.exitCode = failures.length ? 1 : 0;
