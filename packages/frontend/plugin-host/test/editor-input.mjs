// Runs ctx.editor and ctx.ui.decorateText of the plugin API in real editors.
// Usage: node test/editor-input.mjs [--webkit]
import assert from 'node:assert/strict';

import {
  check,
  finish,
  isWebKit,
  last,
  line,
  mod,
  notice,
  select,
  settle,
  single,
} from './editor-page.mjs';

const texts = page => page.evaluate(() => textOf('a'));
const caret = page =>
  page.evaluate(() => {
    const at = ctx.selection.get();
    return at && [blocks.a.indexOf(at.id), at.offset, at.length];
  });
const waitForText = (page, index, text) =>
  page
    .waitForFunction(
      ([index, text]) => textOf('a')[index] === text,
      [index, text]
    )
    .catch(async () => assert.equal((await texts(page))[index], text));
/** Change a block to code, as the user would in its menu. */
const addCode = (page, text) =>
  page.evaluate(text => {
    const id = stores.a.addBlock(
      'affine:code',
      { text: new modulesStore.Text(text), language: 'c' },
      blocks.a.note
    );
    blocks.a.push(id);
    return id;
  }, text);
const codeLine = page => page.locator('affine-code v-line').first();
const undo = page => page.keyboard.press(`${mod}+z`);
const list = page => page.getByRole('listbox', { name: 'Suggestions' });
/** Commit text as an input method does. Only Chromium can be told to. */
async function compose(page, steps, commit) {
  const cdp = await page.context().newCDPSession(page);
  for (const text of steps) {
    await cdp.send('Input.imeSetComposition', {
      text,
      selectionStart: text.length,
      selectionEnd: text.length,
    });
  }
  await cdp.send('Input.insertText', { text: commit });
}
const transfer = (page, kind, content, at) =>
  page.evaluate(
    ([kind, { files = [], ...content }, at]) => {
      const data = new DataTransfer();
      for (const [type, value] of Object.entries(content)) {
        data.setData(type, value);
      }
      for (const [name, type] of files) {
        data.items.add(new File(['x'], name, { type }));
      }
      const init = { bubbles: true, cancelable: true, composed: true };
      const event =
        kind === 'paste'
          ? new ClipboardEvent(kind, init)
          : new DragEvent(kind, { ...init, clientX: at[0], clientY: at[1] });
      Object.defineProperty(
        event,
        kind === 'paste' ? 'clipboardData' : 'dataTransfer',
        { value: data }
      );
      const target =
        kind === 'paste'
          ? document.activeElement
          : document.elementFromPoint(...at);
      target.dispatchEvent(event);
      return event.defaultPrevented;
    },
    [kind, content, at]
  );

await check('keys reach a plugin before the editor', async page => {
  await single(page);
  await page.evaluate(() => {
    window.keys = [];
    window.token = ctx.editor.onKeyDown(event => {
      keys.push([
        event.key,
        event.code,
        event.shiftKey,
        event.selections.map(at => [blocks.a.indexOf(at.id), at.offset]),
      ]);
      return ['x', 'Enter'].includes(event.key);
    });
  });
  await line(page, 'left').click();
  await page.keyboard.press('Home');
  await page.evaluate(() => (keys.length = 0));
  await page.keyboard.type('axb');
  await page.keyboard.press('Enter');
  await waitForText(page, 0, 'abfirst line');
  assert.equal(await page.locator('affine-paragraph').count(), 2);
  assert.deepEqual(await page.evaluate(() => keys), [
    ['a', 'KeyA', false, [[0, 0]]],
    ['x', 'KeyX', false, [[0, 1]]],
    ['b', 'KeyB', false, [[0, 1]]],
    ['Enter', 'Enter', false, [[0, 2]]],
  ]);
  // Fields and the title keep their keys.
  await page.evaluate(() => {
    keys.length = 0;
    document.body.insertAdjacentHTML('beforeend', '<input id="field">');
  });
  await page.locator('#field').click();
  await page.keyboard.type('x');
  assert.equal(await page.locator('#field').inputValue(), 'x');
  assert.deepEqual(await page.evaluate(() => keys), []);
  await page.evaluate(() => token.dispose());
  await line(page, 'left').click();
  await page.keyboard.press('Home');
  await page.keyboard.type('x');
  await waitForText(page, 0, 'xabfirst line');
});

await check('key handlers follow priority and flavours', async page => {
  await single(page);
  await addCode(page, 'int x;');
  await page.evaluate(() => {
    window.ran = [];
    const on = (name, answer, options) =>
      ctx.editor.onKeyDown(({ key }) => {
        if (key === 'q') {
          ran.push(name);
          return answer();
        }
      }, options);
    on('code', () => true, { flavours: ['affine:code'], priority: 9 });
    on('low', () => true, { priority: -1 });
    on('throws', () => {
      throw new Error('Broken');
    });
    on('late', () => Promise.resolve(true));
    on('high', () => false, { priority: 1 });
  });
  await line(page, 'left').click();
  await page.keyboard.press('Home');
  await page.keyboard.type('q');
  assert.deepEqual(await page.evaluate(() => ran), [
    'high',
    'throws',
    'late',
    'low',
  ]);
  await page.evaluate(() => (ran.length = 0));
  await codeLine(page).click();
  await page.keyboard.type('q');
  assert.deepEqual(await page.evaluate(() => ran), ['code']);
  assert.deepEqual(await texts(page), ['first line', 'second line', 'int x;']);
});

await check('the menus of the editor keep their keys', async page => {
  await single(page);
  await page.evaluate(() => {
    window.keys = [];
    ctx.editor.onKeyDown(({ key }) => void keys.push(key));
  });
  await line(page, 'left').click();
  await page.keyboard.press('End');
  await page.keyboard.type(' /');
  await page.locator('affine-slash-menu .slash-menu').first().waitFor();
  await page.evaluate(() => (keys.length = 0));
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Escape');
  assert.deepEqual(await page.evaluate(() => keys), []);
});

await check('an input mode stops typing and shows itself', async page => {
  await single(page);
  await page.evaluate(() => {
    window.mode = ctx.editor.setInputMode({
      blockTextInput: true,
      caret: 'block',
      label: 'NORMAL',
    });
    ctx.editor.onKeyDown(({ key }) => {
      if (key === 'i' && mode) {
        mode.dispose();
        mode = undefined;
        return true;
      }
    });
  });
  await line(page, 'left').click();
  await page.keyboard.press('Home');
  await page.keyboard.type('ab c');
  for (const key of ['Enter', 'Backspace', 'Delete', 'Tab']) {
    await page.keyboard.press(key);
  }
  await settle(page);
  assert.deepEqual(await texts(page), ['first line', 'second line']);
  const label = page.getByRole('status').filter({ hasText: 'NORMAL' });
  await label.waitFor();
  const block = page.locator('.affine-ext-caret');
  const at = await block.boundingBox();
  const [letter] = await page.evaluate(() =>
    ctx.selection
      .rects({ ...ctx.selection.get(), length: 1 })
      .map(({ x, width }) => [x, width])
  );
  assert(Math.abs(at.x - letter[0]) < 1 && Math.abs(at.width - letter[1]) < 1);
  await page.keyboard.press('ArrowRight');
  await page.waitForFunction(
    x =>
      document.querySelector('.affine-ext-caret').getBoundingClientRect().x > x,
    at.x
  );
  // At the end there is no character to cover.
  await page.keyboard.press('End');
  await settle(page);
  assert((await block.boundingBox()).width > 4);
  // Shortcuts go on working.
  await page.keyboard.press(`${mod}+a`);
  await page.waitForFunction(() => ctx.selection.get()?.length === 10);
  assert.equal(await block.isVisible(), false);
  await line(page, 'left').click();
  await page.keyboard.press('Home');
  await page.keyboard.type('i');
  assert.equal(await label.count(), 0);
  assert.equal(await block.count(), 0);
  await page.keyboard.type('abi');
  await waitForText(page, 0, 'abifirst line');
  // Two modes: the newer one counts, and stopping the plugin ends both.
  await page.evaluate(() => {
    ctx.editor.setInputMode({ blockTextInput: true, label: 'ONE' });
    ctx.editor.setInputMode({ blockTextInput: false, label: 'TWO' });
  });
  await page.getByRole('status').filter({ hasText: 'TWO' }).waitFor();
  assert.equal(
    await page.evaluate(() => {
      try {
        ctx.editor.setInputMode({ blockTextInput: 'yes' });
      } catch (error) {
        return error.code;
      }
    }),
    'invalid'
  );
  await page.evaluate(() => host.enable('org.example.targets', false));
  assert.equal(await page.locator('.affine-ext-mode').count(), 0);
  await page.keyboard.type('z');
  await waitForText(page, 0, 'abizfirst line');
});

if (!isWebKit) {
  await check(
    'composed text is left alone, unless a mode stops it',
    async page => {
      await single(page);
      await line(page, 'left').click();
      await page.keyboard.press('Home');
      await page.evaluate(() => {
        window.keys = [];
        ctx.editor.onKeyDown(event => {
          keys.push(event.key);
          return true;
        });
        ctx.editor.registerInputRule({ match: /你好/, replace: () => 'hello' });
      });
      await compose(page, ['n', 'ni'], '你');
      await waitForText(page, 0, '你first line');
      await compose(page, ['h', 'hao'], '好');
      await waitForText(page, 0, 'hellofirst line');
      assert.deepEqual(await page.evaluate(() => keys), []);
      await page.evaluate(() =>
        ctx.editor.setInputMode({ blockTextInput: true })
      );
      await compose(page, ['n', 'ni'], '你');
      await settle(page);
      assert.equal((await texts(page))[0], 'hellofirst line');
      assert.equal(
        (await line(page, 'left').textContent()).trim(),
        'hellofirst line'
      );
    }
  );
}

await check(
  'an input rule replaces typed text as a step of its own',
  async page => {
    await single(page);
    await page.evaluate(() => {
      window.matches = [];
      ctx.editor.registerInputRule({
        match: /(\d)\/(\d)/,
        replace: (match, at) => {
          matches.push([...match, at.offset, at.length, at.flavour]);
          return match[2] === '2' ? '½' : undefined;
        },
      });
      ctx.editor.registerInputRule({ match: /->/g, replace: () => '→' });
    });
    await line(page, 'left').click();
    await page.keyboard.press('Home');
    await page.keyboard.type('a 1/2');
    await waitForText(page, 0, 'a ½first line');
    assert.deepEqual(await page.evaluate(() => matches), [
      ['1/2', '1', '2', 2, 3, 'affine:paragraph'],
    ]);
    await page.keyboard.type('!');
    await waitForText(page, 0, 'a ½!first line');
    await undo(page);
    await waitForText(page, 0, 'a ½first line');
    await undo(page);
    await waitForText(page, 0, 'a 1/2first line');
    await page.keyboard.type('->x');
    await page.waitForFunction(() => textOf('a')[0].includes('→x'));
    assert.equal((await texts(page))[0], 'a 1/2→xfirst line');
    // Declined, pasted and remote text stays.
    await page.keyboard.type(' 1/3');
    await waitForText(page, 0, 'a 1/2→x 1/3first line');
    await page.evaluate(() =>
      remote('a', 1, block => block.get('prop:text').insert(0, '1/2'))
    );
    await settle(page);
    assert.equal((await texts(page))[1], '1/2second line');
  }
);

await check('input rules keep formats and leave code alone', async page => {
  await single(page);
  await addCode(page, 'x');
  await page.evaluate(() => {
    ctx.editor.registerInputRule({ match: /->/, replace: () => '→' });
    const text = stores.a.getModelById(blocks.a[0]).text;
    text.format(0, 5, { bold: true });
    text.format(6, 4, { code: true });
  });
  await select(page, 'left', 0, 3, 0);
  await page.keyboard.type('->');
  await waitForText(page, 0, 'fir→st line');
  const runs = () =>
    page.evaluate(() =>
      stores.a
        .getModelById(blocks.a[0])
        .text.toDelta()
        .map(({ insert, attributes }) => [insert, { ...attributes }])
    );
  assert.deepEqual((await runs())[0], ['fir→st', { bold: true }]);
  await select(page, 'left', 0, 9, 0);
  await page.keyboard.type('->');
  await waitForText(page, 0, 'fir→st li->ne');
  await codeLine(page).click();
  await page.keyboard.press('Home');
  await page.keyboard.type('->');
  await settle(page);
  assert.equal((await texts(page))[2], '->x');
  await page.evaluate(() =>
    ctx.editor.registerInputRule({
      match: /=>/,
      flavours: ['affine:code'],
      replace: () => '⇒',
    })
  );
  await page.keyboard.type('=>');
  await waitForText(page, 2, '->⇒x');
});

const addCompletion = (page, delays = {}) =>
  page.evaluate(delays => {
    window.asked = [];
    window.aborted = [];
    window.completion = ctx.editor.registerCompletion({
      trigger: ':',
      provide: async (query, { signal, selection }) => {
        asked.push([query, selection.offset]);
        signal.addEventListener('abort', () => aborted.push(query));
        await new Promise(resolve => setTimeout(resolve, delays[query] ?? 0));
        return ['smile', 'smirk', 'snail']
          .filter(title => title.startsWith(query))
          .map(title => ({
            title,
            text: `<${title}>`,
            description: 'An icon',
          }));
      },
    });
  }, delays);

await check('a list of suggestions follows what is typed', async page => {
  await single(page);
  await addCompletion(page);
  await line(page, 'left').click();
  await page.keyboard.press('End');
  await page.keyboard.type(' :s');
  const options = list(page).getByRole('option');
  await options.nth(2).waitFor();
  const described = () =>
    page.evaluate(() => {
      const el = document.activeElement;
      const option = document.getElementById(
        el.getAttribute('aria-activedescendant')
      );
      return [
        !!document.getElementById(el.getAttribute('aria-controls')),
        option?.getAttribute('aria-selected'),
        option?.querySelector('span').firstChild.data,
      ];
    });
  assert.deepEqual(await described(), [true, 'true', 'smile']);
  await page.keyboard.press('ArrowDown');
  assert.deepEqual(await described(), [true, 'true', 'smirk']);
  await page.keyboard.press('ArrowUp');
  await page.keyboard.press('ArrowUp');
  assert.deepEqual(await described(), [true, 'true', 'snail']);
  // Below the trigger.
  const box = await list(page).boundingBox();
  const text = await line(page, 'left').boundingBox();
  assert(box.y >= text.y + text.height - 2 && box.y < text.y + 60);
  await page.keyboard.type('mi');
  await page.waitForFunction(
    () => document.querySelectorAll('[role=option]').length === 2
  );
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await waitForText(page, 0, 'first line <smirk>');
  assert.equal(await list(page).count(), 0);
  assert.deepEqual(await caret(page), [0, 18, 0]);
  assert.equal(
    await page.evaluate(() =>
      document.activeElement.hasAttribute('aria-controls')
    ),
    false
  );
  await undo(page);
  await waitForText(page, 0, 'first line :smi');
  // A click takes an item too, and the focus stays in the text.
  await page.keyboard.type('l');
  await options.first().click();
  await waitForText(page, 0, 'first line <smile>');
  await page.keyboard.type('.');
  await waitForText(page, 0, 'first line <smile>.');
});

await check('Escape and other places close the list', async page => {
  await single(page);
  await addCompletion(page);
  await line(page, 'left').click();
  await page.keyboard.press('End');
  await page.keyboard.type(' :s');
  await list(page).waitFor();
  await page.keyboard.press('Escape');
  await list(page).waitFor({ state: 'detached' });
  await page.keyboard.type('m');
  await settle(page);
  assert.equal(await list(page).count(), 0);
  // A new trigger opens it again.
  await page.keyboard.type(' :s');
  await list(page).waitFor();
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('ArrowLeft');
  await list(page).waitFor({ state: 'detached' });
  await page.keyboard.press('End');
  await page.keyboard.type(' :s');
  await list(page).waitFor();
  const pane = await page.locator('.pane').boundingBox();
  await page.mouse.click(pane.x + 80, pane.y + pane.height - 20);
  await list(page).waitFor({ state: 'detached' });
  // Moving the caret back does not.
  await line(page, 'left').click();
  await page.keyboard.press('End');
  await settle(page);
  assert.equal(await list(page).count(), 0);
  // Neither does a time.
  await page.keyboard.type(' 10:s');
  await settle(page);
  assert.equal(await list(page).count(), 0);
  // Nothing found: Enter splits the line as usual.
  await page.keyboard.type(' :zz');
  await settle(page);
  await page.keyboard.press('Enter');
  await waitForText(page, 0, 'first line :sm :s :s 10:s :zz');
  await page.keyboard.type(':s');
  await list(page).waitFor();
  await page.evaluate(() => completion.dispose());
  await list(page).waitFor({ state: 'detached' });
});

await check('an old answer is never shown', async page => {
  await single(page);
  await addCompletion(page, { s: 600, sm: 50, smi: 1200 });
  await line(page, 'left').click();
  await page.keyboard.press('End');
  await page.keyboard.type(' :s');
  await page.keyboard.type('m');
  await list(page).getByRole('option').nth(1).waitFor();
  await page.waitForTimeout(700);
  assert.equal(await list(page).getByRole('option').count(), 2);
  assert((await page.evaluate(() => aborted)).includes('s'));
  // While it waits, no item of the last list can be taken by mistake.
  await page.keyboard.type('i');
  await page.getByRole('status').filter({ hasText: 'Loading' }).waitFor();
  assert.equal(await list(page).getByRole('option').count(), 0);
  await page.keyboard.press('Escape');
  await page.waitForTimeout(1300);
  assert.equal(await list(page).count(), 0);
  assert.equal((await texts(page))[0], 'first line :smi');
});

if (!isWebKit) {
  await check('Android gets every quick input', async page => {
    await page.evaluate(() => {
      window.AffineAndroidIME = { getProtocolVersion: () => 1 };
    });
    await single(page);
    await page.evaluate(() => {
      ctx.editor.registerInputRule({ match: /--/, replace: () => '—' });
      ctx.editor.registerInputRule({ match: /->/, replace: () => '→' });
    });
    await line(page, 'left').click();
    await page.keyboard.press('End');
    // The editor puts them into the text one after the other.
    for (const text of ['→', '→—', '→—→', '→—→—']) {
      await page.keyboard.type(text.endsWith('→') ? '->' : '--');
      await waitForText(page, 0, `first line${text}`);
    }
  });

  await check('a word that Android composes finds suggestions', async page => {
    await page.evaluate(() => {
      window.AffineAndroidIME = { getProtocolVersion: () => 1 };
    });
    await single(page);
    await addCompletion(page);
    await line(page, 'left').click();
    await page.keyboard.press('End');
    await page.keyboard.type(' :');
    const options = list(page).getByRole('option');
    await options.nth(2).waitFor();
    const cdp = await page.context().newCDPSession(page);
    const composition = async text => {
      await cdp.send('Input.imeSetComposition', {
        text,
        selectionStart: text.length,
        selectionEnd: text.length,
      });
    };
    await composition('s');
    await composition('sm');
    await page.waitForFunction(
      () => document.querySelectorAll('[role=option]').length === 2
    );
    assert.equal((await texts(page))[0], 'first line :');
    await options.nth(1).click();
    await waitForText(page, 0, 'first line <smirk>');
    assert.deepEqual(await caret(page), [0, 18, 0]);
    assert.equal(
      (await line(page, 'left').textContent()).trim(),
      'first line <smirk>'
    );
    // Enter comes as an input after the end of the word.
    await page.keyboard.type(' :');
    await composition('sna');
    await page.waitForFunction(
      () => document.querySelectorAll('[role=option]').length === 1
    );
    await page.evaluate(() => {
      document.activeElement.dispatchEvent(
        new InputEvent('beforeinput', {
          inputType: 'insertParagraph',
          bubbles: true,
          cancelable: true,
          composed: true,
        })
      );
    });
    await waitForText(page, 0, 'first line <smirk> <snail>');
    assert.equal(await page.locator('affine-paragraph').count(), 2);
  });
}

await check('a plugin decides what its item does', async page => {
  await single(page);
  await page.evaluate(() => {
    ctx.editor.registerCompletion({
      trigger: /#(\w{2,})/,
      provide: query => [{ title: `Tag ${query}`, tag: query }],
      apply: ({ tag }, { doc, range }) => {
        window.applied = [tag, range.offset, range.length];
        doc.replaceText(range.blockId, range.offset, range.length, `[${tag}] `);
        doc.updateBlock(range.blockId, { type: 'h1' });
      },
    });
  });
  await line(page, 'left').click();
  await page.keyboard.press('Home');
  await page.keyboard.type('#a');
  await settle(page);
  assert.equal(await list(page).count(), 0);
  await page.keyboard.type('b');
  await list(page).getByRole('option', { name: 'Tag ab' }).waitFor();
  await page.keyboard.press('Tab');
  await waitForText(page, 0, '[ab] first line');
  assert.deepEqual(await page.evaluate(() => applied), ['ab', 0, 3]);
  const type = () =>
    page.evaluate(() => stores.a.getModelById(blocks.a[0]).props.type);
  assert.equal(await type(), 'h1');
  await undo(page);
  await waitForText(page, 0, '#abfirst line');
  assert.equal(await type(), 'text');
  const refusal = options =>
    page.evaluate(options => {
      try {
        ctx.editor.registerCompletion({ provide: () => [], ...options });
      } catch (error) {
        return error.code;
      }
    }, options);
  assert.equal(await refusal({ trigger: '/' }), 'conflict');
  assert.equal(await refusal({ trigger: ' ' }), 'invalid');
  assert.equal(await refusal({ trigger: ':', provide: 1 }), 'invalid');
});

await check('a paste passes by handlers that decline', async page => {
  await single(page);
  await page.evaluate(() => {
    window.seen = [];
    ctx.editor.onTransfer({ types: ['text/plain'] }, (data, at) => {
      seen.push(['sync', data.kind, data.text, at.offset]);
    });
  });
  await line(page, 'left').click();
  await page.keyboard.press('Home');
  await transfer(page, 'paste', { 'text/plain': 'one,' });
  await waitForText(page, 0, 'one,first line');
  await page.evaluate(() => {
    ctx.editor.onTransfer(
      { types: ['text/*'], priority: 1 },
      async ({ text }) => {
        seen.push(['async', text]);
        await new Promise(resolve => setTimeout(resolve, 50));
        if (text === 'bad,') {
          throw new Error('Broken');
        }
      }
    );
    seen.length = 0;
  });
  await transfer(page, 'paste', { 'text/plain': 'two,' });
  await waitForText(page, 0, 'one,two,first line');
  await transfer(page, 'paste', { 'text/plain': 'bad,' });
  await waitForText(page, 0, 'one,two,bad,first line');
  assert.deepEqual(await page.evaluate(() => seen), [
    ['async', 'two,'],
    ['sync', 'paste', 'two,', 4],
    ['async', 'bad,'],
    ['sync', 'paste', 'bad,', 8],
  ]);
});

await check('a paste becomes what a plugin makes of it', async page => {
  await single(page);
  await addCode(page, 'x');
  await page.evaluate(() => {
    window.seen = [];
    ctx.editor.onTransfer(
      { types: ['text/uri-list', 'text/plain'] },
      async (data, at) => {
        seen.push(data.text);
        if (!data.text.startsWith('https:')) return;
        await window.waiting;
        return doc => {
          doc.replaceText(at.id, at.offset, at.length, `(${data.text})`);
        };
      }
    );
  });
  await select(page, 'left', 0, 0, 5);
  await transfer(page, 'paste', { 'text/plain': 'https://a.test' });
  await waitForText(page, 0, '(https://a.test) line');
  await undo(page);
  await waitForText(page, 0, 'first line');
  // The text changes while the plugin works.
  await page.evaluate(() => {
    window.waiting = new Promise(resolve => (window.go = resolve));
  });
  await select(page, 'left', 0, 0, 0);
  await transfer(page, 'paste', { 'text/plain': 'https://b.test' });
  await page.evaluate(() =>
    remote('a', 0, block => block.get('prop:text').insert(0, '1'))
  );
  await page.evaluate(() => go());
  await notice(page, 'Document changed');
  assert.equal((await texts(page))[0], '1first line');
  await page.evaluate(() => {
    window.waiting = undefined;
    seen.length = 0;
  });
  // Neither in code nor for several blocks.
  await codeLine(page).click();
  await transfer(page, 'paste', { 'text/plain': 'https://c.test' });
  await page.waitForFunction(() => textOf('a')[2].includes('https://c.test'));
  await line(page, 'left').click();
  await page.keyboard.press('Home');
  await page.keyboard.press('Shift+ArrowDown');
  await page.waitForFunction(() => ctx.selection.getAll().length === 2);
  await transfer(page, 'paste', { 'text/plain': 'https://d.test' });
  await settle(page);
  assert.deepEqual(await page.evaluate(() => seen), []);
});

await check(
  'a paste over several blocks goes to handlers that ask for it',
  async page => {
    await single(page);
    await page.evaluate(() => {
      ctx.editor.onTransfer(
        { types: ['text/uri-list'], multiple: true },
        ({ getData }, at) =>
          doc => {
            for (const { id, offset, length } of at) {
              doc.formatText(id, offset, length, {
                link: getData('text/uri-list'),
              });
            }
          }
      );
    });
    await line(page, 'left').click();
    await page.keyboard.press('Home');
    await page.keyboard.press('Shift+ArrowDown');
    await page.waitForFunction(() => ctx.selection.getAll().length === 2);
    const [, second] = await page.evaluate(() =>
      ctx.selection.getAll().map(({ length }) => length)
    );
    await transfer(page, 'paste', { 'text/uri-list': 'https://a.test/' });
    const links = () =>
      page.evaluate(() =>
        blocks.a.slice(0, 2).map(id =>
          stores.a
            .getModelById(id)
            .text.toDelta()
            .map(({ insert, attributes }) => [
              insert.length,
              !!attributes?.link,
            ])
        )
      );
    await page.waitForFunction(
      () =>
        stores.a.getModelById(blocks.a[0]).text.toDelta()[0].attributes?.link
    );
    assert.deepEqual(await links(), [
      [[10, true]],
      second
        ? [
            [second, true],
            [11 - second, false],
          ]
        : [[11, false]],
    ]);
    await undo(page);
    await page.waitForFunction(
      () =>
        !stores.a.getModelById(blocks.a[0]).text.toDelta()[0].attributes?.link
    );
    assert.deepEqual(await links(), [[[10, false]], [[11, false]]]);
  }
);

await check('a read-only note offers no paste', async page => {
  await single(page, true);
  await page.evaluate(() => {
    window.seen = 0;
    ctx.editor.onTransfer({ types: ['text/plain'] }, () => {
      seen++;
      return () => {};
    });
    ctx.editor.registerInputRule({ match: /a/, replace: () => 'b' });
  });
  await line(page, 'left').click();
  await transfer(page, 'paste', { 'text/plain': 'a' });
  await page.keyboard.type('a');
  await settle(page);
  assert.equal(await page.evaluate(() => seen), 0);
  assert.deepEqual(await texts(page), ['first line', 'second line']);
});

await check('files that are dropped know their place', async page => {
  await single(page);
  await page.evaluate(() => {
    window.calls = [];
    ctx.editor.onTransfer(
      { types: ['application/x-cards', 'image/*'] },
      ({ kind, files }, at) => {
        calls.push([
          'drop',
          [
            kind,
            files.map(({ name }) => name),
            blocks.a.indexOf(at.id),
            at.offset,
          ],
        ]);
        return doc => doc.replaceText(at.id, at.offset, 0, '[file]');
      }
    );
  });
  const { x, y } = await page.evaluate(() => {
    const [box] = ctx.selection.rects({
      workspace: 'notes',
      doc: 'a',
      id: blocks.a[1],
      offset: 3,
      length: 1,
    });
    return { x: box.x + 1, y: box.y + box.height / 2 };
  });
  const files = [['deck.cards', 'application/x-cards']];
  assert(await transfer(page, 'drop', { files }, [x, y]));
  assert.deepEqual(await last(page, 'drop'), ['drop', ['deck.cards'], 1, 3]);
  await waitForText(page, 1, 'sec[file]ond line');
  // A block of the note that is moved is no drop from outside.
  await page.evaluate(() => {
    calls.length = 0;
    document.body.dispatchEvent(new DragEvent('dragstart', { bubbles: true }));
  });
  await transfer(page, 'drop', { files }, [x, y]);
  assert.deepEqual(await page.evaluate(() => calls), []);
});

const drawn = page =>
  page.evaluate(() =>
    [...CSS.highlights]
      .filter(([name]) => name.startsWith('ext-'))
      .flatMap(([name, highlight]) =>
        [...highlight].map(range => [
          name.split('-').slice(-2).join('-'),
          range.toString(),
        ])
      )
      .toSorted((a, b) => a.join().localeCompare(b.join()))
  );

await check(
  'decorations know their line and can be drawn again',
  async page => {
    await single(page);
    const code = await addCode(page, '#include <x>\n#define y');
    await codeLine(page).waitFor();
    await page.evaluate(() => {
      window.lines = [];
      window.words = ['first'];
      window.decoration = ctx.ui.decorateText({
        ranges(text, at) {
          lines.push([text, at]);
          if (at.flavour === 'affine:code') return [];
          return words.flatMap(word => {
            const start = text.indexOf(word);
            return start < 0
              ? []
              : [
                  {
                    start,
                    end: start + word.length,
                    ...(word === 'line' && { tone: 'error', look: 'wavy' }),
                    data: word,
                  },
                ];
          });
        },
        click: (text, at) => calls.push(['click', [text, at]]),
      });
    });
    assert.equal(await page.evaluate(() => decoration.supported), true);
    assert.deepEqual(await drawn(page), [['accent-fill', 'first']]);
    const first = await page.evaluate(() => blocks.a[0]);
    const lines = await page.evaluate(() => lines);
    assert.deepEqual(lines[0], [
      'first line',
      { docId: 'a', blockId: first, flavour: 'affine:paragraph', offset: 0 },
    ]);
    assert.deepEqual(
      lines
        .filter(([, at]) => at.blockId === code)
        .map(([text, { flavour, offset }]) => [text, flavour, offset]),
      [
        ['#include <x>', 'affine:code', 0],
        ['#define y', 'affine:code', 13],
      ]
    );
    await page.evaluate(() => {
      words = ['line'];
      lines.length = 0;
      decoration.refresh(blocks.a[1]);
    });
    assert.equal(await page.evaluate(() => lines.length), 1);
    assert.deepEqual(await drawn(page), [
      ['accent-fill', 'first'],
      ['error-wavy', 'line'],
    ]);
    await page.evaluate(() => decoration.refresh());
    assert.deepEqual(await drawn(page), [
      ['error-wavy', 'line'],
      ['error-wavy', 'line'],
    ]);
    const { x, y } = await page.evaluate(() => {
      const [box] = ctx.selection.rects({
        workspace: 'notes',
        doc: 'a',
        id: blocks.a[0],
        offset: 6,
        length: 4,
      });
      return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    });
    await page.mouse.click(x, y);
    const [text, at] = await last(page, 'click');
    assert.equal(text, 'line');
    assert.equal(at.blockId, first);
    assert.deepEqual([at.start, at.end, at.data], [6, 10, 'line']);
    await page.evaluate(() => decoration.dispose());
    assert.deepEqual(await drawn(page), []);
  }
);

await check('a browser without highlights says so', async page => {
  await single(page);
  const supported = await page.evaluate(() => {
    Object.defineProperty(CSS, 'highlights', { value: undefined });
    const token = ctx.ui.decorateText({ ranges: () => [] });
    token.refresh();
    token.dispose();
    return token.supported;
  });
  assert.equal(supported, false);
});

await finish();
