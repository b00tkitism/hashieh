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
import { until as soon } from './until.mjs';

const png =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const texts = page => page.evaluate(() => textOf('a'));
/** All lines of the note, and the flavours of other blocks. */
const lines = page =>
  page.evaluate(() =>
    stores.a
      .getModelById(blocks.a.note)
      .children.map(({ flavour, text }) => text?.toString() ?? flavour)
  );
const cellTexts = (page, table) =>
  page.evaluate(id => {
    const { cells } = stores.a.getModelById(id).props;
    return ['r:c', 'r:d'].map(key => cells[key].text.toString());
  }, table);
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
        {
          value: data,
        }
      );
      const { activeElement } = document;
      // Browsers send a paste to the text with the caret.
      const caret = getSelection().focusNode?.parentElement;
      const target =
        kind === 'paste'
          ? activeElement.contains(caret)
            ? caret
            : activeElement
          : document.elementFromPoint(...at);
      if (kind === 'drop') {
        // What the browser sends before.
        Object.defineProperty(data, 'effectAllowed', { value: 'all' });
        for (const name of ['dragenter', 'dragover']) {
          target.dispatchEvent(
            new DragEvent(name, {
              ...init,
              clientX: at[0],
              clientY: at[1],
              dataTransfer: data,
            })
          );
        }
      }
      target.dispatchEvent(event);
      return event.defaultPrevented;
    },
    [kind, content, at]
  );
/** A point in the text of a paragraph. */
const pointIn = (page, index, offset) =>
  page.evaluate(
    ([index, offset]) => {
      const [box] = ctx.selection.rects({
        workspace: 'notes',
        doc: 'a',
        id: blocks.a[index],
        offset,
        length: 1,
      });
      return [box.x + 1, box.y + box.height / 2];
    },
    [index, offset]
  );
/** A handler that declines, or answers with `edit`, once `go` is called. */
const decideLater = (page, options) =>
  page.evaluate(options => {
    window.hold = () => {
      window.waiting = new Promise(resolve => (window.go = resolve));
    };
    hold();
    ctx.editor.onTransfer(options, async () => {
      await window.waiting;
      return window.edit;
    });
  }, options);
const release = page => page.evaluate(() => go());
/** Two lines with a picture between them that takes a while to load. */
const withPicture = {
  'text/plain': 'x',
  'text/html': '<p>1</p><img src="https://a.test/slow.png"><p>2</p>',
};
const slowPicture = (page, loaded) =>
  page.route(/slow\.png$/, async route => {
    await (loaded ?? new Promise(resolve => setTimeout(resolve, 800)));
    await route.fulfill({
      contentType: 'image/png',
      body: Buffer.from(png, 'base64'),
    });
  });
/** It loads until the result is called. */
const heldPicture = async page => {
  const { promise, resolve } = Promise.withResolvers();
  await slowPicture(page, promise);
  return resolve;
};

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
  const describes = title =>
    page.waitForFunction(title => {
      const el = document.activeElement;
      const option = document.getElementById(
        el.getAttribute('aria-activedescendant')
      );
      return (
        !!document.getElementById(el.getAttribute('aria-controls')) &&
        option?.getAttribute('aria-selected') === 'true' &&
        option.querySelector('span').firstChild.data === title
      );
    }, title);
  await describes('smile');
  await page.keyboard.press('ArrowDown');
  await describes('smirk');
  await page.keyboard.press('ArrowUp');
  await page.keyboard.press('ArrowUp');
  await describes('snail');
  // Below the trigger.
  const box = await list(page).boundingBox();
  const text = await line(page, 'left').boundingBox();
  assert(box.y >= text.y + text.height - 2 && box.y < text.y + 60);
  await page.keyboard.type('mi');
  await page.waitForFunction(
    () =>
      asked.some(([query]) => query === 'smi') &&
      document.querySelectorAll('[role=option]').length === 2 &&
      !document.querySelector('.affine-ext-completions[aria-busy]')
  );
  await page.keyboard.press('ArrowDown');
  await describes('smirk');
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
  await page.waitForFunction(
    () =>
      asked.some(([query]) => query === 'smil') &&
      document.querySelectorAll('[role=option]').length === 1 &&
      !document.querySelector('.affine-ext-completions[aria-busy]')
  );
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

/**
 * A list for " :s", and then "m", whose items the test gives when it wants to.
 * The time after which a list says that it is loading passes with `late()`.
 */
async function openWaitingList(page, android, index = 0) {
  if (android) {
    await page.evaluate(() => {
      window.AffineAndroidIME = { getProtocolVersion: () => 1 };
    });
  }
  await single(page);
  await page.evaluate(() => {
    const { setTimeout, clearTimeout } = window;
    const waits = new Map();
    window.setTimeout = (run, time, ...rest) => {
      if (time !== 200) return setTimeout(run, time, ...rest);
      const id = -1 - waits.size;
      waits.set(id, run);
      return id;
    };
    window.clearTimeout = id => {
      if (!waits.delete(id)) clearTimeout(id);
    };
    window.late = () => {
      const all = [...waits.values()];
      waits.clear();
      all.forEach(run => run());
      return all.length;
    };
    window.questions = {};
    window.addList = (name, options) =>
      ctx.editor.registerCompletion({
        trigger: ':',
        provide: query =>
          new Promise((resolve, reject) => {
            questions[name + query] = {
              answer: (...titles) =>
                resolve(titles.map(title => ({ title, text: `<${title}>` }))),
              fail: () => reject(new Error('Offline')),
            };
          }),
        ...options,
      });
    window.completion = addList('');
  });
  await line(page, 'left', index).click();
  await page.keyboard.press('End');
  const type = text =>
    android ? page.keyboard.insertText(text) : page.keyboard.type(text);
  const enter = () =>
    android
      ? page.evaluate(() => {
          const init = { bubbles: true, cancelable: true, composed: true };
          const { activeElement } = document;
          activeElement.dispatchEvent(
            new KeyboardEvent('keydown', { ...init, key: 'Unidentified' })
          );
          activeElement.dispatchEvent(
            new InputEvent('beforeinput', {
              ...init,
              inputType: 'insertParagraph',
            })
          );
        })
      : page.keyboard.press('Enter');
  const asked = query =>
    page.waitForFunction(query => !!questions[query], query);
  const answer = async (query, ...titles) => {
    await asked(query);
    await page.evaluate(
      ([query, titles]) => questions[query].answer(...titles),
      [query, titles]
    );
  };
  await type(' ');
  await type(':');
  await answer('', 'smile', 'smirk', 'snail');
  await list(page).getByRole('option').nth(2).waitFor();
  await type('s');
  await answer('s', 'old one', 'old two');
  await list(page).getByRole('option', { name: 'old two' }).waitFor();
  await type('m');
  await asked('sm');
  const holdEnter = async () => {
    await enter();
    await settle(page);
    assert.deepEqual(await lines(page), [asTyped, 'second line']);
  };
  return { type, enter, holdEnter, asked, answer };
}
const waitForLines = (page, expected) =>
  page
    .waitForFunction(
      expected =>
        JSON.stringify(
          stores.a
            .getModelById(blocks.a.note)
            .children.map(({ text }) => text.toString())
        ) === expected,
      JSON.stringify(expected)
    )
    .catch(async () => assert.deepEqual(await lines(page), expected));
const loading = page => page.getByRole('status').filter({ hasText: 'Loading' });
const asTyped = 'first line :sm';
const both = ['first line <smile>', 'second line'];
const split = [asTyped, '', 'second line'];

/** What is pressed while the list waits, what happens then, and the lines. */
const waitingKeys = {
  'an arrow and Enter take the new item': async (page, { enter, answer }) => {
    await page.keyboard.press('ArrowDown');
    await enter();
    assert.deepEqual(await lines(page), [asTyped, 'second line']);
    await answer('sm', 'smile', 'smirk');
    await waitForLines(page, ['first line <smirk>', 'second line']);
    assert.deepEqual(await caret(page), [0, 18, 0]);
  },
  'arrows go both ways, and Tab takes the item': async (page, { answer }) => {
    for (const key of ['ArrowUp', 'ArrowUp', 'ArrowDown', 'Tab']) {
      await page.keyboard.press(key);
    }
    await answer('sm', 'smile', 'smirk', 'smog');
    await waitForLines(page, ['first line <smog>', 'second line']);
  },
  'arrows alone move in the new list': async (page, { enter, answer }) => {
    await page.keyboard.press('ArrowDown');
    await answer('sm', 'smile', 'smirk');
    await page.getByRole('option', { name: 'smirk', selected: true }).waitFor();
    await enter();
    await waitForLines(page, ['first line <smirk>', 'second line']);
  },
  'a second Enter is one for the note': async (page, all) => {
    await all.holdEnter();
    await all.enter();
    await all.answer('sm', 'smile');
    await waitForLines(page, ['first line <smile>', '', 'second line']);
    await all.type('x');
    await waitForLines(page, ['first line <smile>', 'x', 'second line']);
  },
  'Undo takes back a second Enter before the item': async (page, all) => {
    await all.holdEnter();
    await all.enter();
    await all.answer('sm', 'smile');
    await waitForLines(page, ['first line <smile>', '', 'second line']);
    await undo(page);
    await waitForLines(page, both);
    await undo(page);
    await waitForLines(page, [asTyped, 'second line']);
  },
  'an item is written before a second Enter': async (page, all) => {
    await page.evaluate(() =>
      addList('b', {
        apply: ({ title }, { doc, range }) =>
          doc.setText(range.blockId, `whole ${title}`),
      })
    );
    await all.type('i');
    await all.enter();
    await all.enter();
    await all.answer('smi');
    await all.answer('bsmi', 'line');
    await waitForLines(page, ['whole line', '', 'second line']);
  },
  'an item that fails does not hold a second Enter': async (page, all) => {
    await page.evaluate(() =>
      // Not allowed: it has to write at once.
      addList('b', { apply: () => new Promise(() => {}) })
    );
    await all.type('i');
    await all.enter();
    await all.enter();
    await all.answer('smi');
    await all.answer('bsmi', 'line');
    await waitForLines(page, ['first line :smi', '', 'second line']);
  },
  'an item that is never written ends nothing': async (page, all) => {
    await all.enter();
    await all.enter();
    // The line never says that it is drawn.
    await page.evaluate(() => {
      const roots = [...document.querySelectorAll('[data-v-root]')];
      const { inlineEditor } = roots.find(root =>
        root.inlineEditor?.yTextString.endsWith(':sm')
      );
      const { waitForUpdate } = inlineEditor;
      inlineEditor.waitForUpdate = () => {
        inlineEditor.waitForUpdate = waitForUpdate;
        return new Promise(() => {});
      };
    });
    await all.answer('sm', 'smile');
    // Whether the item is there by then does not matter here.
    await soon(async () => (await lines(page))[1] === '');
    await all.type(':');
    await all.type('t');
    await all.answer('t', 'tree');
    await list(page).getByRole('option', { name: 'tree' }).waitFor();
    await all.enter();
    await soon(async () => (await lines(page))[1] === '<tree>');
  },
  'three times Enter without an item': async (page, all) => {
    await all.holdEnter();
    await all.enter();
    await all.enter();
    await all.answer('sm');
    await all.type('x');
    await waitForLines(page, [asTyped, '', '', 'x', 'second line']);
  },
  'two times Enter, and then text': async (page, all) => {
    await all.holdEnter();
    await all.enter();
    await all.type('x');
    await all.type('y');
    await waitForLines(page, [asTyped, '', 'xy', 'second line']);
  },
  'a plugin sees the letter after Enter': async (page, all) => {
    await page.evaluate(() =>
      ctx.editor.registerInputRule({ match: /x$/, replace: () => 'seen' })
    );
    await all.holdEnter();
    await all.type('x');
    await waitForLines(page, [asTyped, 'seen', 'second line']);
  },
  'Shift alone changes nothing': async (page, { holdEnter, answer }) => {
    await holdEnter();
    await page.keyboard.press('Shift');
    await answer('sm', 'smile');
    await waitForLines(page, both);
  },
  'an empty answer gives Enter back': async (page, all) => {
    await all.holdEnter();
    await all.answer('sm');
    await waitForLines(page, split);
    assert.equal(await list(page).count(), 0);
    await all.type('x');
    await waitForLines(page, [asTyped, 'x', 'second line']);
  },
  'a failed answer gives Enter back': async (page, all) => {
    await all.holdEnter();
    await page.evaluate(() => questions.sm.fail());
    await waitForLines(page, split);
  },
  'a late answer gives Enter back': async (page, all) => {
    await page.keyboard.press('ArrowDown');
    await all.holdEnter();
    assert.equal(await page.evaluate(() => late()), 1);
    await waitForLines(page, split);
    assert.equal(await list(page).count(), 0);
    await all.answer('sm', 'smile');
    await all.type('x');
    await waitForLines(page, [asTyped, 'x', 'second line']);
  },
  'an answer that is gone gives Enter back': async (page, all) => {
    await all.holdEnter();
    await page.evaluate(() => completion.dispose());
    await waitForLines(page, split);
  },
  'an arrow without an item moves nothing': async (page, all) => {
    await page.keyboard.press('ArrowDown');
    await all.answer('sm');
    await list(page).waitFor({ state: 'detached' });
    assert.deepEqual(await caret(page), [0, 14, 0]);
  },
  'text comes after Enter': async (page, all) => {
    await page.keyboard.press('ArrowDown');
    await all.holdEnter();
    await all.type('x');
    await all.type('y');
    await waitForLines(page, [asTyped, 'xy', 'second line']);
    assert.equal(await list(page).count(), 0);
  },
  'text comes after an arrow, in the same line': async (page, all) => {
    await page.keyboard.press('ArrowDown');
    await all.type('i');
    await all.asked('smi');
    await all.answer('smi', 'smile', 'smirk');
    await page.getByRole('option', { name: 'smile', selected: true }).waitFor();
    await all.enter();
    await waitForLines(page, both);
  },
  'an arrow after Enter is one for the note': async (page, all) => {
    await all.holdEnter();
    await page.keyboard.press('ArrowDown');
    await waitForLines(page, split);
    await all.type('x');
    await waitForLines(page, [asTyped, '', 'xsecond line']);
  },
  'Backspace comes after Enter': async (page, all) => {
    await all.holdEnter();
    await page.keyboard.press('Backspace');
    await settle(page);
    await waitForLines(page, [asTyped, 'second line']);
    assert.equal(await list(page).count(), 0);
  },
  'Escape closes the list after Enter': async (page, all) => {
    await all.holdEnter();
    await page.keyboard.press('Escape');
    await waitForLines(page, split);
    await list(page).waitFor({ state: 'detached' });
    await all.type('x');
    await waitForLines(page, [asTyped, 'x', 'second line']);
  },
  'a click comes after Enter': async (page, all) => {
    await all.holdEnter();
    const pane = await page.locator('.pane').boundingBox();
    await page.mouse.click(pane.x + 80, pane.y + pane.height - 20);
    await settle(page);
    // The click makes a line at the end if the last one has text.
    assert.deepEqual((await lines(page)).slice(0, 3), split);
    assert.equal(await list(page).count(), 0);
  },
  'an old item cannot be clicked': async (page, all) => {
    const active = () =>
      page.evaluate(() =>
        document.activeElement.getAttribute('aria-activedescendant')
      );
    assert.equal(await active(), null);
    await list(page).getByRole('option', { name: 'old one' }).click();
    assert.deepEqual(await lines(page), [asTyped, 'second line']);
    await all.answer('sm', 'smile');
    await list(page).getByRole('option', { name: 'smile' }).waitFor();
    assert.ok(await active());
    await list(page).getByRole('option', { name: 'smile' }).click();
    await waitForLines(page, both);
  },
  'a change by others in the word comes after Enter': async (page, all) => {
    await all.holdEnter();
    await page.evaluate(() =>
      remote('a', 0, block => block.get('prop:text').insert(14, 'og'))
    );
    await waitForLines(page, ['first line :smog', '', 'second line']);
    assert.equal(await list(page).count(), 0);
  },
  'a change by others elsewhere changes nothing': async (page, all) => {
    await all.enter();
    await page.evaluate(() =>
      remote('a', 1, block => block.get('prop:text').insert(0, 'the '))
    );
    await settle(page);
    await all.answer('sm', 'smile');
    await waitForLines(page, ['first line <smile>', 'the second line']);
  },
  'without items, Enter is for the note': async (page, all) => {
    await page.evaluate(() => late());
    await loading(page).waitFor();
    await all.enter();
    await waitForLines(page, split);
    await list(page).waitFor({ state: 'detached' });
  },
  'without items, arrows are for the note': async (page, all) => {
    await page.evaluate(() => late());
    await loading(page).waitFor();
    await page.keyboard.press('ArrowDown');
    await list(page).waitFor({ state: 'detached' });
    await all.type('x');
    await waitForLines(page, [asTyped, 'second linex']);
  },
  'items are taken while another plugin loads': async (page, all) => {
    await page.evaluate(() => addList('b'));
    await all.type('i');
    await page.keyboard.press('ArrowDown');
    await all.enter();
    await all.asked('bsmi');
    await all.answer('smi', 'smile', 'smirk');
    await waitForLines(page, ['first line <smirk>', 'second line']);
  },
  'an empty answer waits for another plugin': async (page, all) => {
    await page.evaluate(() => addList('b'));
    await all.type('i');
    await all.enter();
    await all.answer('smi');
    await settle(page);
    assert.deepEqual(await lines(page), ['first line :smi', 'second line']);
    await all.answer('bsmi', 'smile');
    await waitForLines(page, both);
  },
};
for (const [name, run] of Object.entries(waitingKeys)) {
  for (const android of [false, true]) {
    await check(
      `keys wait for the list${android ? ' on Android' : ''}: ${name}`,
      async page => run(page, await openWaitingList(page, android))
    );
  }
}

await check('keys wait for the list: Tab, a quote and code', async page => {
  const { answer } = await openWaitingList(page, false, 1);
  const parentOf = index =>
    page.evaluate(index => {
      const { parent } = stores.a.getModelById(blocks.a[index]);
      return blocks.a.indexOf(parent.id);
    }, index);
  await page.keyboard.press('Tab');
  assert.equal(await parentOf(1), -1);
  await answer('sm');
  await list(page).waitFor({ state: 'detached' });
  assert.equal(await parentOf(1), 0);
  // The browser makes the line break in these two.
  await page.evaluate(() => {
    stores.a.updateBlock(stores.a.getModelById(blocks.a[0]), { type: 'quote' });
    addList('c', { flavours: ['affine:code'] });
  });
  await line(page, 'left').click();
  await page.keyboard.press('End');
  await page.keyboard.type(' :k');
  await answer('k', 'old one');
  await list(page).getByRole('option').waitFor();
  await page.keyboard.type('l');
  await page.keyboard.press('Enter');
  await answer('kl');
  await waitForText(page, 0, 'first line :kl\n');
  await addCode(page, 'int x;');
  await codeLine(page).click();
  await page.keyboard.press('End');
  await page.keyboard.type(' :a');
  await answer('ca', 'old one');
  await list(page).getByRole('option').waitFor();
  await page.keyboard.type('b');
  await page.keyboard.press('Enter');
  await answer('cab');
  await waitForText(page, 2, 'int x; :ab\n');
});

for (const android of [false, true]) {
  await check(
    `keys wait for the list${android ? ' on Android' : ''}: text after Enter in a quote and code`,
    async page => {
      const { type, enter, answer } = await openWaitingList(page, android, 1);
      await answer('sm');
      await list(page).waitFor({ state: 'detached' });
      await page.evaluate(() => {
        const quote = stores.a.getModelById(blocks.a[0]);
        stores.a.updateBlock(quote, { type: 'quote' });
        addList('c', { flavours: ['affine:code'] });
        window.questions = {};
      });
      await addCode(page, 'int x;');
      for (const [index, asked, text, target] of [
        [0, '', 'first line', line(page, 'left')],
        [2, 'c', 'int x;', codeLine(page)],
      ]) {
        await target.click();
        await page.keyboard.press('End');
        await type(' ');
        await type(':');
        await answer(asked, 'old one');
        await list(page).getByRole('option').waitFor();
        await type('k');
        await page.waitForFunction(asked => questions[asked], `${asked}k`);
        await settle(page);
        await enter();
        await type('x');
        await type('y');
        await waitForText(page, index, `${text} :k\nxy`);
      }
    }
  );
}

await check(
  'Enter is for the place of the caret in the same frame',
  async page => {
    const { answer } = await openWaitingList(page, false);
    await answer('sm', 'old three');
    await list(page).getByRole('option', { name: 'old three' }).waitFor();
    await page.evaluate(() => (questions = {}));
    /** Move the caret, and stop before the frame in which the list hears of it. */
    const move = async (key, offset) => {
      await page.evaluate(() => {
        const { requestAnimationFrame } = window;
        const runs = [];
        window.requestAnimationFrame = run => runs.push(run);
        window.goOn = () => {
          window.requestAnimationFrame = requestAnimationFrame;
          runs.forEach(run => requestAnimationFrame(run));
        };
      });
      await page.keyboard.press(key);
      await page.waitForFunction(
        offset =>
          [...document.querySelectorAll('[data-v-root]')].some(
            ({ inlineEditor }) => {
              const at = inlineEditor?.getInlineRange();
              return at?.index === offset && inlineEditor.yTextLength > 11;
            }
          ),
        offset,
        { polling: 10 }
      );
    };
    await move('ArrowLeft', 13);
    await page.keyboard.press('Enter');
    await answer('s', 'snail');
    await page.evaluate(() => goOn());
    await waitForLines(page, ['first line <snail>m', 'second line']);
    await page.keyboard.press('End');
    await page.keyboard.type(' :a');
    await answer('a', 'old four');
    await list(page).getByRole('option', { name: 'old four' }).waitFor();
    await move('Home', 0);
    await page.keyboard.press('Enter');
    await page.evaluate(() => goOn());
    await waitForLines(page, ['', 'first line <snail>m :a', 'second line']);
  }
);

await check(
  'Enter right after a letter never takes an old item',
  async page => {
    const { asked, answer } = await openWaitingList(page, true);
    await answer('sm', 'old three');
    await list(page).getByRole('option', { name: 'old three' }).waitFor();
    // Android draws the letter some frames later.
    await page.evaluate(() => {
      for (const [inputType, data] of [
        ['insertText', 'i'],
        ['insertParagraph'],
      ]) {
        document.activeElement.dispatchEvent(
          new InputEvent('beforeinput', {
            inputType,
            data,
            bubbles: true,
            cancelable: true,
            composed: true,
          })
        );
      }
    });
    await asked('smi');
    await answer('smi', 'smile');
    await waitForLines(page, both);
  }
);

if (!isWebKit) {
  await check('a composition comes after an Enter that waits', async page => {
    const { holdEnter } = await openWaitingList(page, false);
    await holdEnter();
    await compose(page, ['に', 'にほ'], '日本');
    await waitForLines(page, [asTyped, '日本', 'second line']);
  });
}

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

const moved = 'Nothing was inserted, because you have moved on. Try again.';

await check('a declined paste goes where it was pasted', async page => {
  await single(page);
  await decideLater(page, { types: ['text/plain'] });
  await line(page, 'left').click();
  await page.keyboard.press('Home');
  await transfer(page, 'paste', { 'text/plain': 'one,' });
  await line(page, 'left', 1).click();
  await page.keyboard.press('Home');
  await page.keyboard.type('typed ');
  await release(page);
  await waitForText(page, 0, 'one,first line');
  assert.equal((await texts(page))[1], 'typed second line');
  // The user stays in the line where they went on.
  assert.deepEqual(await caret(page), [1, 6, 0]);
  // Selected text is replaced, also after a click into nothing.
  await page.evaluate(() => hold());
  await select(page, 'left', 0, 0, 3);
  await transfer(page, 'paste', { 'text/plain': 'two' });
  await line(page, 'left', 1).click();
  await page.evaluate(() => {
    document.activeElement.blur();
    document.getSelection().removeAllRanges();
  });
  await release(page);
  await waitForText(page, 0, 'two,first line');
  assert.equal((await texts(page))[1], 'typed second line');
  // The text of a browser tab in the background keeps its formats.
  await page.evaluate(() => hold());
  await line(page, 'left', 1).click();
  await page.keyboard.press('Home');
  await transfer(page, 'paste', {
    'text/plain': 'bold',
    'text/html': '<b>bold</b>',
  });
  await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      value: 'hidden',
    });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await release(page);
  await waitForText(page, 1, 'boldtyped second line');
  assert.deepEqual(
    await page.evaluate(
      () => stores.a.getModelById(blocks.a[1]).text.toDelta()[0]
    ),
    { insert: 'bold', attributes: { bold: true } }
  );
});

await check('a declined paste leaves the caret with the user', async page => {
  await single(page);
  await decideLater(page, { types: ['text/plain'] });
  const paste = async (index, content) => {
    await page.evaluate(() => hold());
    await line(page, 'left', index).click();
    await page.keyboard.press('End');
    await transfer(page, 'paste', content);
  };
  await paste(0, { 'text/plain': ' LINK' });
  await page.keyboard.press('Enter');
  await page.keyboard.type('Call Anna ');
  await release(page);
  // The very next key already belongs to the line of the user.
  await page.keyboard.type('on Monday');
  await waitForText(page, 0, 'first line LINK');
  await page.keyboard.type(' at 9');
  await settle(page);
  assert.deepEqual(await lines(page), [
    'first line LINK',
    'Call Anna on Monday at 9',
    'second line',
  ]);
  // Several lines with formats, while text in another line is selected.
  await paste(0, {
    'text/plain': 'x',
    'text/html': '<p>one <b>two</b></p><p>three</p>',
  });
  await select(page, 'left', 1, 0, 4);
  await release(page);
  await page.waitForFunction(
    () => stores.a.getModelById(blocks.a.note).children.length === 4
  );
  await settle(page);
  await page.keyboard.type('Ring');
  await settle(page);
  assert.deepEqual(await lines(page), [
    'first line LINKone two',
    'three',
    'Ring Anna on Monday at 9',
    'second line',
  ]);
});

await check('the caret moves with the text behind a paste', async page => {
  await single(page);
  await decideLater(page, { types: ['text/plain'], multiple: true });
  const pasteAt = async (offset, length, content, keys) => {
    await page.evaluate(() => hold());
    await select(page, 'left', 0, offset, length);
    await transfer(page, 'paste', content);
    for (const key of keys) await page.keyboard.press(key);
    await settle(page);
    await release(page);
  };
  await pasteAt(0, 5, { 'text/plain': 'the 1st' }, ['End', 'ArrowLeft']);
  await waitForText(page, 0, 'the 1st line');
  await settle(page);
  await page.keyboard.type('_');
  await waitForText(page, 0, 'the 1st lin_e');
  await pasteAt(4, 0, { 'text/plain': 'very-' }, ['Home']);
  await waitForText(page, 0, 'the very-1st lin_e');
  await settle(page);
  await page.keyboard.type('_');
  await waitForText(page, 0, '_the very-1st lin_e');
  // What is behind the paste goes to the last new line.
  const html = '<p>a</p><p>b</p>';
  await pasteAt(4, 0, { 'text/plain': 'x', 'text/html': html }, ['End']);
  await waitForText(page, 0, '_thea');
  await settle(page);
  await page.keyboard.type('!');
  await settle(page);
  assert.deepEqual(await lines(page), [
    '_thea',
    'b very-1st lin_e!',
    'second line',
  ]);
  // Both ends of a paste over several lines are in the first one afterwards.
  await page.evaluate(() => hold());
  await select(page, 'left', 0, 4, 0);
  await page.keyboard.press('Shift+ArrowDown');
  await page.waitForFunction(() => ctx.selection.getAll().length === 2);
  await transfer(page, 'paste', { 'text/plain': 'X' });
  await line(page, 'left', 1).click();
  await page.keyboard.press('End');
  await settle(page);
  await release(page);
  await page.waitForFunction(
    () => stores.a.getModelById(blocks.a.note).children.length === 2
  );
  await settle(page);
  await page.keyboard.type('?');
  await settle(page);
  const [joined, second] = await lines(page);
  assert.match(joined, /^_theX.*lin_e!\?$/);
  assert.equal(second, 'second line');
});

await check('a declined paste leaves the caret in a cell', async page => {
  await single(page);
  const table = await page.evaluate(() => addTable('a'));
  await decideLater(page, {
    types: ['text/plain'],
    flavours: ['affine:paragraph', 'affine:table'],
  });
  const cells = page.locator('affine-table-cell rich-text');
  const enter = async index => {
    await cells.nth(index).click();
    // The editor drops the caret of the first click after one in a line.
    await settle(page);
    await cells.nth(index).click();
    // The editor puts the caret at the end a little later, also after a key.
    await settle(page);
    await page.keyboard.press('End');
  };
  const goOn = async start => {
    await page.keyboard.type(start);
    await release(page);
    await page.keyboard.type(' on');
    await settle(page);
    await page.keyboard.type('!');
    await settle(page);
    await page.evaluate(() => hold());
  };
  // From a line to a cell, from there to another one, and back to a line.
  await line(page, 'left').click();
  await page.keyboard.press('End');
  await transfer(page, 'paste', { 'text/plain': '-1' });
  await enter(0);
  await goOn(' go');
  assert.deepEqual(await texts(page), ['first line-1', 'second line']);
  assert.deepEqual(await cellTexts(page, table), [
    'one cell go on!',
    'other cell',
  ]);
  await transfer(page, 'paste', { 'text/plain': '-2' });
  await enter(1);
  // After a change to the table, the paste would be refused.
  await goOn('');
  assert.deepEqual(await cellTexts(page, table), [
    'one cell go on!-2',
    'other cell on!',
  ]);
  await transfer(page, 'paste', { 'text/plain': '-3' });
  await line(page, 'left', 1).click();
  await page.keyboard.press('End');
  await goOn(' go');
  assert.deepEqual(await cellTexts(page, table), [
    'one cell go on!-2',
    'other cell on!-3',
  ]);
  assert.deepEqual(await texts(page), ['first line-1', 'second line go on!']);
  // Behind the paste in the same cell.
  await enter(0);
  await page.keyboard.press('Home');
  await transfer(page, 'paste', { 'text/plain': 'a ' });
  await page.keyboard.press('End');
  await page.keyboard.press('ArrowLeft');
  await goOn('');
  assert.equal((await cellTexts(page, table))[0], 'a one cell go on!- on!2');
});

await check(
  'pastes that are declined together keep their places',
  async page => {
    await single(page);
    await decideLater(page, { types: ['text/plain'] });
    const paste = async (index, text, html) => {
      await line(page, 'left', index).click();
      await page.keyboard.press('End');
      await transfer(page, 'paste', {
        'text/plain': text,
        ...(html && { 'text/html': html }),
      });
    };
    await paste(0, 'AAA');
    await paste(1, 'BBB');
    await release(page);
    await waitForText(page, 0, 'first lineAAA');
    await waitForText(page, 1, 'second lineBBB');
    await settle(page);
    assert.deepEqual(await caret(page), [1, 14, 0]);
    // New lines of the first paste move the place of the second.
    await page.evaluate(() => hold());
    await paste(0, 'x', '<p>1</p><p>2</p>');
    await paste(1, 'x', '<p>3</p><p>4</p>');
    await release(page);
    await page
      .waitForFunction(
        () => stores.a.getModelById(blocks.a.note).children.length === 4
      )
      .catch(() => {});
    await settle(page);
    assert.deepEqual(await lines(page), [
      'first lineAAA1',
      '2',
      'second lineBBB3',
      '4',
    ]);
    // The second one no longer finds its line as it was.
    await page.evaluate(() => hold());
    await paste(0, 'C');
    await transfer(page, 'paste', { 'text/plain': 'D' });
    await release(page);
    await notice(page, 'Document changed');
    await settle(page);
    assert.equal((await lines(page))[0], 'first lineAAA1C');
  }
);

await check('a declined paste waits for an input method', async page => {
  if (isWebKit) return;
  await single(page);
  await decideLater(page, { types: ['text/plain'] });
  await line(page, 'left').click();
  await page.keyboard.press('End');
  await transfer(page, 'paste', { 'text/plain': '-1' });
  await line(page, 'left', 1).click();
  await page.keyboard.press('End');
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Input.imeSetComposition', {
    text: 'ni',
    selectionStart: 2,
    selectionEnd: 2,
  });
  await release(page);
  await settle(page);
  assert.equal((await texts(page))[0], 'first line');
  await cdp.send('Input.insertText', { text: '你' });
  await waitForText(page, 0, 'first line-1');
  await settle(page);
  await page.keyboard.type('!');
  await waitForText(page, 1, 'second line你!');
});

await check('a paste is refused if its line was composed in', async page => {
  if (isWebKit) return;
  await single(page);
  await decideLater(page, { types: ['text/plain'] });
  const cdp = await page.context().newCDPSession(page);
  const composeWhile = async (index, change) => {
    await line(page, 'left', index).click();
    await page.keyboard.press('Home');
    await cdp.send('Input.imeSetComposition', {
      text: 'ni',
      selectionStart: 2,
      selectionEnd: 2,
    });
    await release(page);
    await settle(page);
    await change?.();
    await cdp.send('Input.insertText', { text: '你好' });
    await notice(page, 'Document changed');
    await settle(page);
    await page.evaluate(() => hold());
  };
  // Selected text, which is no longer where it was.
  await select(page, 'left', 0, 6, 4);
  await transfer(page, 'paste', { 'text/plain': '[P]' });
  await composeWhile(0);
  assert.deepEqual(await texts(page), ['你好first line', 'second line']);
  await page.waitForFunction(
    () => !document.body.textContent.includes('Document changed')
  );
  // Someone else changes the line, while the user composes in another one.
  await line(page, 'left').click();
  await page.keyboard.press('End');
  await transfer(page, 'paste', { 'text/plain': '[P]' });
  await composeWhile(1, () =>
    page.evaluate(() =>
      remote('a', 0, block => block.get('prop:text').insert(0, 'PEER '))
    )
  );
  assert.deepEqual(await texts(page), [
    'PEER 你好first line',
    '你好second line',
  ]);
  await page.waitForFunction(
    () => !document.body.textContent.includes('Document changed')
  );
  // The edit of a plugin would take the composed text away.
  await page.evaluate(() => {
    window.edit = doc => doc.replaceText(blocks.a[0], 0, 0, '[E]');
  });
  await line(page, 'left').click();
  await page.keyboard.press('End');
  await transfer(page, 'paste', { 'text/plain': '[P]' });
  await composeWhile(0);
  assert.equal((await texts(page))[0], '你好PEER 你好first line');
});

await check('a declined paste into code leaves the caret alone', async page => {
  await single(page);
  await addCode(page, 'int x;');
  await decideLater(page, { types: ['text/plain'], flavours: ['affine:code'] });
  await codeLine(page).click();
  await page.keyboard.press('End');
  await transfer(page, 'paste', { 'text/plain': ' // y' });
  await line(page, 'left').click();
  await page.keyboard.press('End');
  await page.keyboard.type(' go');
  await release(page);
  await page.keyboard.type(' on');
  await settle(page);
  await page.keyboard.type('!');
  await settle(page);
  assert.deepEqual(await texts(page), [
    'first line go on!',
    'second line',
    'int x; // y',
  ]);
});

await check('a slow picture does not take the caret along', async page => {
  await single(page);
  await slowPicture(page);
  await decideLater(page, { types: ['text/plain'] });
  await line(page, 'left').click();
  await page.keyboard.press('End');
  await transfer(page, 'paste', withPicture);
  await line(page, 'left', 1).click();
  await page.keyboard.press('End');
  await release(page);
  await page.keyboard.type(' typed while it loads', { delay: 60 });
  await page
    .waitForFunction(
      () => stores.a.getModelById(blocks.a.note).children.length === 4
    )
    .catch(() => {});
  await settle(page);
  await page.keyboard.type('!');
  await settle(page);
  assert.deepEqual(await lines(page), [
    'first line1',
    'affine:image',
    '2',
    'second line typed while it loads!',
  ]);
});

await check(
  'a line that changes later leaves the caret in a cell',
  async page => {
    await single(page);
    const table = await page.evaluate(() => addTable('a'));
    const arrive = await heldPicture(page);
    await decideLater(page, { types: ['text/plain'] });
    const cell = page.locator('affine-table-cell rich-text').first();
    const enter = async () => {
      await cell.click();
      // The editor drops the caret of the first click after one in a line.
      await settle(page);
      await cell.click();
      await settle(page);
      await page.keyboard.press('End');
    };
    // The user leaves the line only after the plugin has declined.
    await line(page, 'left').click();
    await page.keyboard.press('End');
    await transfer(page, 'paste', withPicture);
    await release(page);
    await settle(page);
    await enter();
    await page.keyboard.type('ab');
    assert.ok(!(await lines(page)).includes('affine:image'));
    arrive();
    await page.waitForFunction(() =>
      stores.a
        .getModelById(blocks.a.note)
        .children.some(({ flavour }) => flavour === 'affine:image')
    );
    await settle(page);
    await page.keyboard.type('cd');
    await settle(page);
    assert.equal((await cellTexts(page, table))[0], 'one cellabcd');
    assert.deepEqual(await lines(page), [
      'first line1',
      'affine:image',
      '2',
      'second line',
      'affine:table',
    ]);
    // Another client changes the line that the user has just left.
    await line(page, 'left').click();
    await settle(page);
    await enter();
    await page.evaluate(() =>
      remote('a', 0, block => block.get('prop:text').insert(0, 'PEER '))
    );
    await settle(page);
    await page.keyboard.type('ef');
    await settle(page);
    assert.equal((await cellTexts(page, table))[0], 'one cellabcdef');
    assert.equal((await texts(page))[0], 'PEER first line1');
  }
);

/** Text fields as a Lit component has them, which the document cannot see. */
const defineField = page =>
  page.evaluate(() => {
    if (customElements.get('shadow-field')) return;
    customElements.define(
      'shadow-field',
      class extends HTMLElement {
        constructor() {
          super();
          this.attachShadow({ mode: 'open' }).innerHTML =
            '<textarea id="field"></textarea>';
        }
      }
    );
  });
/** Places where the user can type while the note keeps its selection. */
const fields = {
  'a field': async page => {
    await page.evaluate(() =>
      document.body.insertAdjacentHTML('beforeend', '<input id="field">')
    );
    return page.locator('#field').last();
  },
  'a popover of a plugin': async page => {
    await defineField(page);
    await page.evaluate(() => {
      window.panel?.dispose();
      window.panel = ctx.ui.openPanel(
        'Form',
        el => {
          el.append(document.createElement('shadow-field'));
          return { dispose() {} };
        },
        { presentation: 'popover' }
      );
    });
    return page.locator('#field').last();
  },
  // As the box of Ask AI.
  'a box in the page': async page => {
    await defineField(page);
    await page.evaluate(() => {
      const box = document.createElement('shadow-field');
      box.contentEditable = 'false';
      box.dataset.rangeSyncExclude = 'true';
      document.querySelector('affine-page-root').append(box);
    });
    return page.locator('#field').last();
  },
  'a frame': async page => {
    await page.evaluate(() => {
      const frame = document.createElement('iframe');
      frame.srcdoc = '<input id="field">';
      document.body.append(frame);
    });
    return page.frameLocator('iframe >> nth=-1').locator('#field');
  },
};
/** Where the editor has the caret, also while the user types elsewhere. */
const selectedAt = page =>
  page.evaluate(() => {
    const [at] = document.querySelector('editor-host').selection.value;
    return at?.from && [blocks.a.indexOf(at.from.blockId), at.from.index];
  });

for (const [name, open] of Object.entries(fields)) {
  await check(
    `a line that changes later leaves the focus in ${name}`,
    async page => {
      await single(page);
      const arrive = await heldPicture(page);
      await decideLater(page, { types: ['text/plain'] });
      await line(page, 'left').click();
      await page.keyboard.press('End');
      await transfer(page, 'paste', withPicture);
      await release(page);
      await settle(page);
      let field = await open(page);
      await field.click();
      await page.keyboard.type('ab');
      assert.ok(!(await lines(page)).includes('affine:image'));
      arrive();
      await page.waitForFunction(() =>
        stores.a
          .getModelById(blocks.a.note)
          .children.some(({ flavour }) => flavour === 'affine:image')
      );
      await settle(page);
      await page.keyboard.type('cd');
      await settle(page);
      assert.equal(await field.inputValue(), 'abcd');
      assert.deepEqual(await lines(page), [
        'first line1',
        'affine:image',
        '2',
        'second line',
      ]);
      // Another client changes the line that the user has just left.
      await line(page, 'left').click();
      await page.keyboard.press('End');
      await settle(page);
      field = await open(page);
      await field.click();
      await page.keyboard.type('ab');
      for (let i = 1; i < 3; i++) {
        await page.evaluate(() =>
          remote('a', 0, block => block.get('prop:text').insert(0, 'PEER '))
        );
        await settle(page);
        // The caret of the editor stays with the text around it.
        assert.deepEqual(await selectedAt(page), [0, 11 + 5 * i]);
        await page.keyboard.type('cd');
      }
      await settle(page);
      assert.equal(await field.inputValue(), 'abcdcd');
      assert.equal((await texts(page))[0], 'PEER PEER first line1');
      // Back in the line, the caret is where the user puts it.
      await line(page, 'left').click();
      await page.keyboard.press('End');
      await page.keyboard.type('!');
      await settle(page);
      assert.equal((await texts(page))[0], 'PEER PEER first line1!');
    }
  );

  await check(
    `a cell that changes later leaves the focus in ${name}`,
    async page => {
      await single(page);
      const table = await page.evaluate(() => addTable('a'));
      await page.locator('affine-table-cell rich-text').first().click();
      await page.keyboard.press('End');
      await page.keyboard.type('!');
      await settle(page);
      const field = await open(page);
      await field.click();
      await page.keyboard.type('ab');
      await page.evaluate(table => {
        blocks.a.push(table);
        remote('a', blocks.a.length - 1, block =>
          block.get('prop:cells.r:c.text').insert(0, 'PEER ')
        );
      }, table);
      await settle(page);
      await page.keyboard.type('cd');
      await settle(page);
      assert.equal(await field.inputValue(), 'abcd');
      assert.equal((await cellTexts(page, table))[0], 'PEER one cell!');
    }
  );
}

await check('a box in the page can give the caret back', async page => {
  await single(page);
  await line(page, 'left').click();
  await page.keyboard.press('End');
  await settle(page);
  const field = await fields['a box in the page'](page);
  await field.click();
  await page.evaluate(() =>
    remote('a', 0, block => block.get('prop:text').insert(0, 'PEER '))
  );
  await settle(page);
  // Ask AI does this when it starts, with the focus still in its box.
  await page.evaluate(() => {
    const { selection } = document.querySelector('editor-host');
    selection.set([...selection.value]);
  });
  await settle(page);
  await page.keyboard.type('!');
  await waitForText(page, 0, 'PEER first line!');
  assert.equal(await field.inputValue(), '');
});

/** Open a panel with a field, and type in it. */
const typeInPanel = async (page, presentation = 'popover') => {
  await defineField(page);
  await page.evaluate(presentation => {
    if (presentation === 'question') {
      ctx.ui.input('Form');
      return;
    }
    window.panel = ctx.ui.openPanel(
      'Form',
      el => {
        el.append(document.createElement('shadow-field'));
        return { dispose() {} };
      },
      { presentation }
    );
  }, presentation);
  const field = page.locator('#field, .ext-field').last();
  await field.click();
  await page.keyboard.type('ab');
  await settle(page);
  return field;
};
const peerWrites = (page, offset, text, index = 0) =>
  page.evaluate(
    ([offset, text, index]) =>
      remote('a', index, block => block.get('prop:text').insert(offset, text)),
    [offset, text, index]
  );
/** Close the panel, and go on typing where the user was before. */
const goOn = async (page, close = 'Escape') => {
  if (close === 'Escape') {
    await page.keyboard.press('Escape');
  } else {
    await page.evaluate(() => panel.dispose());
  }
  await page.locator('.affine-ext-panel').waitFor({ state: 'detached' });
  await settle(page);
  await page.keyboard.type('!');
  await settle(page);
};

for (const [name, presentation, close] of [
  ['a popover', 'popover'],
  ['a popover that its plugin closes', 'popover', 'dispose'],
  ['a dialog', 'dialog'],
  ['a question', 'question'],
]) {
  await check(
    `the caret is still in a changed line after ${name}`,
    async page => {
      await single(page);
      await select(page, 'left', 0, 5, 0);
      await typeInPanel(page, presentation);
      await peerWrites(page, 10, ' PEER');
      await settle(page);
      await goOn(page, close);
      assert.equal((await texts(page))[0], 'first! line PEER');
      // The text before the caret moves it.
      await typeInPanel(page, presentation);
      await peerWrites(page, 0, 'NEW ');
      await peerWrites(page, 0, 'A ');
      await settle(page);
      await goOn(page, close);
      assert.equal((await texts(page))[0], 'A NEW first!! line PEER');
    }
  );
}

await check('selected text is still selected after a panel', async page => {
  await single(page);
  await select(page, 'left', 0, 0, 5);
  await typeInPanel(page);
  await peerWrites(page, 10, ' PEER');
  await settle(page);
  await goOn(page);
  assert.equal((await texts(page))[0], '! line PEER');
  // Only the format changes, so the text looks the same.
  await select(page, 'left', 0, 2, 4);
  await typeInPanel(page);
  await page.evaluate(() =>
    remote('a', 0, block => block.get('prop:text').format(0, 4, { bold: true }))
  );
  await settle(page);
  await goOn(page);
  assert.equal((await texts(page))[0], '! ! PEER');
});

await check('an empty line gets the caret back after a panel', async page => {
  await single(page);
  await line(page, 'left').click();
  await page.keyboard.press('End');
  await settle(page);
  await page.keyboard.press('Enter');
  await settle(page);
  await typeInPanel(page);
  const index = await page.evaluate(() => {
    const [, id] = stores.a.getModelById(blocks.a.note).children;
    return blocks.a.push(id.id) - 1;
  });
  await peerWrites(page, 0, 'PEER', index);
  await settle(page);
  await goOn(page);
  assert.equal((await texts(page))[index], 'PEER!');
});

await check('a cell gets the caret back after a panel', async page => {
  await single(page);
  const table = await page.evaluate(() => addTable('a'));
  await page.locator('affine-table-cell rich-text').first().click();
  await page.keyboard.press('End');
  await settle(page);
  await page.evaluate(table => blocks.a.push(table), table);
  const change = (offset, text) =>
    page.evaluate(
      ([offset, text]) =>
        remote('a', blocks.a.length - 1, block =>
          block.get('prop:cells.r:c.text').insert(offset, text)
        ),
      [offset, text]
    );
  await typeInPanel(page);
  await change(0, 'PEER ');
  await settle(page);
  await goOn(page);
  assert.equal((await cellTexts(page, table))[0], 'PEER one cell!');
  await page.keyboard.press('Shift+ArrowLeft');
  await page.keyboard.press('Shift+ArrowLeft');
  await settle(page);
  await typeInPanel(page);
  await change(5, 'NEW ');
  await settle(page);
  await goOn(page);
  assert.equal((await cellTexts(page, table))[0], 'PEER NEW one cel!');
  // The edit comes together with the end of the panel.
  let expected = 'PEER NEW one cel!';
  for (const first of ['edit', 'close']) {
    await typeInPanel(page);
    await page.evaluate(first => {
      const edit = () =>
        remote('a', blocks.a.length - 1, block =>
          block.get('prop:cells.r:c.text').insert(0, 'A ')
        );
      if (first === 'edit') edit();
      panel.dispose();
      if (first === 'close') edit();
    }, first);
    await settle(page);
    await page.keyboard.type('!');
    await settle(page);
    expected = `A ${expected}!`;
    assert.equal((await cellTexts(page, table))[0], expected);
  }
  // Nothing has changed.
  await typeInPanel(page);
  await goOn(page);
  assert.equal((await cellTexts(page, table))[0], `${expected}!`);
});

await check('a form can write into the line of the caret', async page => {
  await single(page);
  await select(page, 'left', 0, 5, 0);
  const field = await typeInPanel(page);
  await page.evaluate(async () => {
    const doc = await ctx.docs.get(ctx.workspaces.current, 'a');
    let written = 0;
    document.querySelector('shadow-field').addEventListener('input', event => {
      const { value } = event.composedPath()[0];
      const text = value.slice(written);
      written = value.length;
      doc.transact(() =>
        doc.replaceText(blocks.a[0], textOf('a')[0].length, 0, text)
      );
    });
  });
  await page.keyboard.type('cd');
  await waitForText(page, 0, 'first lineabcd');
  await settle(page);
  assert.equal(await field.inputValue(), 'abcd');
  await goOn(page);
  assert.equal((await texts(page))[0], 'first! lineabcd');
});

await check(
  'a line that changes as its panel closes keeps the caret',
  async page => {
    await single(page);
    for (const [first, expected] of [
      ['edit', 'NEW first! line'],
      ['close', 'NEW NEW first!! line'],
    ]) {
      if (first === 'edit') await select(page, 'left', 0, 5, 0);
      await typeInPanel(page);
      await page.evaluate(first => {
        const edit = () =>
          remote('a', 0, block => block.get('prop:text').insert(0, 'NEW '));
        if (first === 'edit') edit();
        panel.dispose();
        if (first === 'close') edit();
      }, first);
      await settle(page);
      await page.keyboard.type('!');
      await settle(page);
      assert.equal((await texts(page))[0], expected);
    }
  }
);

/** Open a panel without a field. The page keeps its selection behind it. */
const openButtons = async (page, presentation, at = 0) => {
  await page.evaluate(
    ([presentation, at]) => {
      if (presentation === 'confirm') {
        ctx.ui.confirm('Sure?');
        return;
      }
      window.panel = ctx.ui.openPanel(
        'Buttons',
        el => {
          const button = document.createElement('button');
          button.id = 'insert';
          button.textContent = 'Insert';
          button.onclick = async () => {
            const doc = await ctx.docs.get(ctx.workspaces.current, 'a');
            doc.transact(() => doc.replaceText(blocks.a[0], at, 0, 'XY'));
          };
          el.append(button);
          return { dispose() {} };
        },
        { presentation }
      );
    },
    [presentation, at]
  );
  await page.locator('.affine-ext-panel').waitFor();
  await settle(page);
};

for (const presentation of ['confirm', 'dialog', 'fullscreen', 'popover']) {
  await check(
    `the selection follows its text behind buttons: ${presentation}`,
    async page => {
      await single(page);
      // A caret, with nothing changed and with a change in front of it.
      await select(page, 'left', 0, 5, 0);
      await openButtons(page, presentation);
      await goOn(page);
      assert.equal((await texts(page))[0], 'first! line');
      await openButtons(page, presentation);
      await peerWrites(page, 0, 'NEW ');
      await settle(page);
      await peerWrites(page, 0, 'A ');
      await settle(page);
      await goOn(page);
      assert.equal((await texts(page))[0], 'A NEW first!! line');
      // A selected word.
      await select(page, 'left', 0, 14, 4);
      await openButtons(page, presentation);
      await peerWrites(page, 0, 'NEW ');
      await settle(page);
      await goOn(page);
      assert.equal((await texts(page))[0], 'NEW A NEW first!! !');
    }
  );
}

for (const presentation of ['dialog', 'fullscreen', 'popover']) {
  await check(
    `a button writes into the line of the caret: ${presentation}`,
    async page => {
      await single(page);
      await select(page, 'left', 0, 5, 0);
      const insertTwice = async at => {
        await openButtons(page, presentation, at);
        for (let i = 0; i < 2; i++) {
          await page.locator('#insert').click();
          await settle(page);
        }
        await goOn(page, 'dispose');
      };
      await insertTwice(5);
      assert.equal((await texts(page))[0], 'firstXYXY! line');
      await insertTwice(0);
      assert.equal((await texts(page))[0], 'XYXYfirstXYXY!! line');
    }
  );
}

await check('a field used after a button keeps the caret', async page => {
  await single(page);
  await select(page, 'left', 0, 5, 0);
  await openButtons(page, 'dialog');
  await peerWrites(page, 0, 'NEW ');
  await settle(page);
  await page.evaluate(() => {
    const field = document.createElement('input');
    field.id = 'field';
    document.querySelector('#insert').after(field);
  });
  await page.locator('#field').click();
  await page.keyboard.type('ab');
  await peerWrites(page, 0, 'A ');
  await settle(page);
  await goOn(page);
  assert.equal((await texts(page))[0], 'A NEW first! line');
});

await check(
  'a line that changes as a dialog with buttons closes keeps the caret',
  async page => {
    await single(page);
    await select(page, 'left', 0, 5, 0);
    let expected = 'first line';
    for (const first of ['edit', 'close']) {
      await openButtons(page, 'dialog');
      await page.evaluate(first => {
        const edit = () =>
          remote('a', 0, block => block.get('prop:text').insert(0, 'NEW '));
        if (first === 'edit') edit();
        panel.dispose();
        if (first === 'close') edit();
      }, first);
      await settle(page);
      await page.keyboard.type('!');
      await settle(page);
      expected = `NEW ${expected.replace(' line', '! line')}`;
      assert.equal((await texts(page))[0], expected);
    }
  }
);

await check('a plugin can select other text behind its dialog', async page => {
  await single(page);
  await select(page, 'left', 0, 5, 0);
  await openButtons(page, 'dialog');
  await page.evaluate(() => {
    const { selection } = document.querySelector('editor-host');
    const [text] = selection.value;
    selection.setGroup('note', [
      selection.create(text.constructor, {
        from: { blockId: blocks.a[0], index: 2, length: 0 },
        to: null,
      }),
    ]);
  });
  await settle(page);
  await goOn(page);
  assert.equal((await texts(page))[0], 'fi!rst line');
});

/**
 * Select text from an open panel, as a dialog to find and replace does, or
 * replace text, or both at once.
 */
const behind = (page, at, { select = true, text } = {}) =>
  page.evaluate(
    async ([[index, offset, length], select, text]) => {
      const doc = await ctx.docs.get(ctx.workspaces.current, 'a');
      const id = blocks.a[index];
      if (select) {
        const { workspace } = ctx.selection.get();
        ctx.selection.set({ workspace, doc: 'a', id, offset, length });
      }
      if (text !== undefined) {
        doc.transact(() => doc.replaceText(id, offset, length, text));
      }
    },
    [at, select, text]
  );

for (const [name, open] of [
  ['a dialog with buttons', page => openButtons(page, 'dialog')],
  ['a popover with buttons', page => openButtons(page, 'popover')],
  ['a dialog with a field', page => typeInPanel(page, 'dialog')],
  ['a popover with a field', page => typeInPanel(page, 'popover')],
]) {
  await check(
    `what a plugin selects behind ${name} follows its text`,
    async page => {
      await single(page);
      const start = async () => {
        for (const [index, text] of ['first line', 'second line'].entries()) {
          await page.evaluate(
            ([index, text]) =>
              remote('a', index, block => {
                const old = block.get('prop:text');
                old.delete(0, old.length);
                old.insert(0, text);
              }),
            [index, text]
          );
        }
        await settle(page);
        await select(page, 'left', 0, 3, 0);
        await open(page);
      };
      // The user was in the first line. The plugin selects there or below.
      for (const [index, word] of ['first', 'second'].entries()) {
        const close = async (selected, expected) => {
          await page.evaluate(() => panel.dispose());
          await page
            .locator('.affine-ext-panel')
            .waitFor({ state: 'detached' });
          await settle(page);
          assert.deepEqual(await caret(page), [index, ...selected]);
          await page.keyboard.type('!');
          await settle(page);
          const lines = ['first line', 'second line'];
          lines[index] = expected;
          assert.deepEqual(await texts(page), lines);
        };
        const first = [index, 0, word.length];
        const second = [index, word.length + 1, 4];
        // Replaced after a pause and at once, by less and by more text.
        await start();
        await behind(page, first);
        await settle(page);
        await behind(page, first, { select: false, text: '2nd' });
        await settle(page);
        await close([3, 0], '2nd! line');
        await start();
        await behind(page, second, { text: 'x' });
        await settle(page);
        await close([word.length + 2, 0], `${word} x!`);
        await start();
        await behind(page, first, { text: 'a longer one' });
        await settle(page);
        await close([12, 0], 'a longer one! line');
        // Another client writes in front of it, twice.
        await start();
        await behind(page, second);
        await settle(page);
        for (const text of ['NEW ', 'A ']) {
          await peerWrites(page, 0, text, index);
          await settle(page);
        }
        await close([word.length + 7, 4], `A NEW ${word} !`);
        // The change comes together with the end of the panel.
        await start();
        await behind(page, second);
        await settle(page);
        await page.evaluate(index => {
          remote('a', index, block => block.get('prop:text').insert(0, 'NEW '));
          panel.dispose();
        }, index);
        await close([word.length + 5, 4], `NEW ${word} !`);
      }
    }
  );
}

await check(
  'the line that a plugin left does not take the caret',
  async page => {
    await single(page);
    await select(page, 'left', 0, 3, 0);
    await openButtons(page, 'dialog');
    await behind(page, [1, 7, 4]);
    await settle(page);
    await peerWrites(page, 0, 'NEW ');
    await settle(page);
    await goOn(page);
    assert.deepEqual(await texts(page), ['NEW first line', 'second !']);
  }
);

await check(
  'a panel leaves the user in the same one of two views',
  async page => {
    await single(page);
    await page.evaluate(() => openEditor('a', 'right'));
    await line(page, 'right').waitFor();
    await select(page, 'left', 0, 5, 0);
    await select(page, 'right', 1, 6, 0);
    const inPane = () =>
      page.evaluate(
        () =>
          document.activeElement.closest('[data-pane]')?.dataset.pane ??
          document.activeElement.tagName
      );
    assert.equal(await inPane(), 'right');
    // The first view still had its old caret and took over.
    await peerWrites(page, 0, 'NEW ');
    await settle(page);
    assert.deepEqual(await caret(page), [1, 6, 0]);
    assert.equal(await inPane(), 'right');
    for (const presentation of ['popover', 'dialog']) {
      await openButtons(page, presentation);
      await peerWrites(page, 0, 'NEW ', 1);
      await settle(page);
      await goOn(page, 'dispose');
      assert.equal(await inPane(), 'right');
    }
    assert.deepEqual(await texts(page), [
      'NEW first line',
      'NEW NEW second!! line',
    ]);
  }
);

/** A button outside the note, with the focus. It runs the source of `press`. */
const focusButton = async (page, place, press) => {
  await page.evaluate(
    ([place, press]) => {
      const button = document.createElement('button');
      button.id = 'press';
      button.textContent = 'Press';
      window.presses = 0;
      const run = new Function('doc', press);
      button.onclick = async () => {
        window.presses++;
        run(await ctx.docs.get(ctx.workspaces.current, 'a'));
      };
      if (place === 'sidebar') {
        const aside = document.createElement('aside');
        aside.append(button);
        document.body.append(aside);
        return;
      }
      window.panel = ctx.ui.openPanel(
        'Button',
        el => {
          el.append(button);
          return { dispose() {} };
        },
        { presentation: place }
      );
    },
    [place, press]
  );
  await page.locator('#press').focus();
  await settle(page);
};
const pressEnter = async (page, times) => {
  for (let i = 1; i <= times; i++) {
    await page.keyboard.press('Enter');
    await settle(page);
    assert.equal(await page.evaluate(() => document.activeElement.id), 'press');
    assert.equal(await page.evaluate(() => window.presses), i);
  }
};

for (const place of ['popover', 'dialog', 'sidebar']) {
  await check(
    `a button keeps the focus while it replaces text: ${place}`,
    async page => {
      await single(page);
      await page.evaluate(() =>
        remote('a', 1, block => {
          const text = block.get('prop:text');
          text.delete(0, text.length);
          text.insert(0, 'cat one cat two cat three cat four');
        })
      );
      await settle(page);
      await select(page, 'left', 0, 3, 0);
      // The first press only selects. The others replace, and select the next.
      await focusButton(
        page,
        place,
        `const id = blocks.a[1];
        const { workspace } = ctx.selection.get();
        if (window.presses > 1) {
          const at = textOf('a')[1].indexOf('cat');
          doc.transact(() => doc.replaceText(id, at, 3, 'dog'));
        }
        const offset = textOf('a')[1].indexOf('cat');
        if (offset >= 0) {
          ctx.selection.set({ workspace, doc: 'a', id, offset, length: 3 });
        }`
      );
      await pressEnter(page, 4);
      assert.deepEqual(await caret(page), [1, 26, 3]);
      await page.keyboard.press('Enter');
      await settle(page);
      assert.deepEqual(await texts(page), [
        'first line',
        'dog one dog two dog three dog four',
      ]);
      if (place !== 'sidebar') {
        await goOn(page, 'dispose');
        assert.equal(
          (await texts(page))[1],
          'dog one dog two dog three dog! four'
        );
      }
    }
  );

  await check(
    `a button keeps the focus while the line of the caret changes: ${place}`,
    async page => {
      await single(page);
      await select(page, 'left', 0, 5, 0);
      await focusButton(
        page,
        place,
        `doc.transact(() => doc.replaceText(blocks.a[0], 0, 0, 'X'));`
      );
      await pressEnter(page, 2);
      assert.deepEqual(await caret(page), [0, 7, 0]);
      // Another client writes there, and a plugin has the line drawn again.
      await peerWrites(page, 0, 'NEW ');
      await settle(page);
      assert.deepEqual(await caret(page), [0, 11, 0]);
      await page.evaluate(() => {
        window.presses = 0;
        document
          .querySelector('affine-paragraph [data-v-root]')
          .inlineEditor.render();
      });
      await settle(page);
      await pressEnter(page, 1);
      assert.deepEqual(await texts(page), ['XNEW XXfirst line', 'second line']);
      if (place !== 'sidebar') {
        await goOn(page, 'dispose');
        assert.equal((await texts(page))[0], 'XNEW XXfirst! line');
      }
    }
  );
}

await check('a button keeps the focus while a cell changes', async page => {
  await single(page);
  const table = await page.evaluate(() => addTable('a'));
  await page.locator('affine-table-cell rich-text').first().click();
  await page.keyboard.press('End');
  await settle(page);
  await page.evaluate(table => blocks.a.push(table), table);
  await focusButton(
    page,
    'popover',
    `remote('a', blocks.a.length - 1, block =>
      block.get('prop:cells.r:c.text').insert(0, 'A ')
    );`
  );
  await pressEnter(page, 3);
  await goOn(page, 'dispose');
  assert.equal((await cellTexts(page, table))[0], 'A A A one cell!');
});

await check('a click after a panel puts the caret there', async page => {
  await single(page);
  const table = await page.evaluate(() => addTable('a'));
  const cell = page.locator('affine-table-cell rich-text').first();
  const other = line(page, 'left', 1);
  for (const [from, to, expected] of [
    [line(page, 'left'), other, ['first line', 'second line!', 'one cell']],
    [other, cell, ['first line', 'second line!', 'one cell!']],
    [cell, other, ['first line', 'second line!!', 'one cell!']],
  ]) {
    await from.click();
    await page.keyboard.press('Home');
    await settle(page);
    // The popover stays open. The click alone takes the focus from its field.
    await typeInPanel(page);
    await page.evaluate(() =>
      remote('a', 0, block => block.get('prop:text').insert(0, 'NEW '))
    );
    await settle(page);
    const box = await to.boundingBox();
    await page.mouse.click(box.x + box.width - 2, box.y + box.height / 2);
    await settle(page);
    // TableCell places its caret in requestAnimationFrame. On a busy WebKit
    // runner that frame can come after the next key. Require the exact cell
    // to acquire focus from the click before trying to type in it.
    if (to === cell) {
      await soon(
        () =>
          cell.evaluate(el => {
            const owner = el.closest('affine-table-cell');
            return (
              !!owner &&
              owner === document.activeElement?.closest('affine-table-cell')
            );
          }),
        'The clicked cell did not take focus'
      );
    }
    await page.keyboard.press('End');
    await page.keyboard.type('!');
    await settle(page);
    await page.evaluate(() => {
      panel.dispose();
      remote('a', 0, block => block.get('prop:text').delete(0, 4));
    });
    await settle(page);
    assert.deepEqual(
      [...(await texts(page)), (await cellTexts(page, table))[0]],
      expected
    );
  }
  // Dragging selects from where the pointer went down.
  await typeInPanel(page);
  const start = await pointIn(page, 1, 0);
  const end = await pointIn(page, 1, 6);
  await page.mouse.move(...start);
  await page.mouse.down();
  await page.mouse.move(...end, { steps: 4 });
  // Let the browser render the last drag position before releasing.
  await page.evaluate(
    () =>
      new Promise(resolve =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
      )
  );
  await page.mouse.up();
  await settle(page);
  const [index, offset, length] = await caret(page);
  assert.equal(index, 1);
  assert.ok(offset <= 1 && length >= 5, `${offset}, ${length}`);
});

await check('a plugin can select the old offset after a change', async page => {
  await single(page);
  await select(page, 'left', 0, 5, 0);
  await page.evaluate(async () => {
    const doc = await ctx.docs.get(ctx.workspaces.current, 'a');
    const { workspace } = ctx.selection.get();
    const id = blocks.a[0];
    doc.transact(() => doc.replaceText(id, 0, 0, 'NEW '));
    ctx.selection.set({ workspace, doc: 'a', id, offset: 5, length: 0 });
    window.now = ctx.selection.get().offset;
  });
  assert.equal(await page.evaluate(() => now), 5);
  await settle(page);
  assert.deepEqual(await caret(page), [0, 5, 0]);
  await page.keyboard.type('!');
  await settle(page);
  assert.equal((await texts(page))[0], 'NEW f!irst line');
});

/** Edit the text of a note on a canvas. */
const openCanvasText = async page => {
  await page.evaluate(async () => {
    addNote('a');
    activate('a');
    await start();
    await openEditor('a', 'left', 'edgeless');
  });
  const text = line(page, 'left');
  await text.waitFor();
  const box = await text.boundingBox();
  const at = [box.x + 20, box.y + box.height / 2];
  await page.mouse.click(...at);
  await settle(page);
  await page.mouse.dblclick(...at);
  await settle(page);
  await page.mouse.click(...at);
};

await check('text on a canvas gets the caret back', async page => {
  await openCanvasText(page);
  await page.keyboard.press('Home');
  for (let i = 0; i < 5; i++) await page.keyboard.press('ArrowRight');
  await settle(page);
  assert.deepEqual(await caret(page), [0, 5, 0]);
  for (const open of [
    page => openButtons(page, 'dialog'),
    page => openButtons(page, 'popover'),
    page => typeInPanel(page, 'dialog'),
    page => typeInPanel(page, 'popover'),
  ]) {
    await open(page);
    await peerWrites(page, 0, 'A ');
    await settle(page);
    await goOn(page, 'dispose');
  }
  assert.equal((await texts(page))[0], 'A A A A first!!!! line');
});

await check('a cell keeps its caret behind a dialog', async page => {
  await single(page);
  const table = await page.evaluate(() => addTable('a'));
  await page.locator('affine-table-cell rich-text').first().click();
  await page.keyboard.press('End');
  await settle(page);
  await page.keyboard.press('ArrowLeft');
  await settle(page);
  await page.evaluate(table => blocks.a.push(table), table);
  let expected = 'one cel|l';
  for (const presentation of ['confirm', 'dialog', 'fullscreen', 'popover']) {
    await openButtons(page, presentation);
    await page.evaluate(() =>
      remote('a', blocks.a.length - 1, block =>
        block.get('prop:cells.r:c.text').insert(0, 'A ')
      )
    );
    await settle(page);
    await goOn(page);
    expected = `A ${expected.replace('|', '!|')}`;
    assert.equal(
      (await cellTexts(page, table))[0],
      expected.replace('|', ''),
      presentation
    );
  }
});

await check('a slow paste moves the caret behind an open panel', async page => {
  await single(page);
  const arrive = await heldPicture(page);
  await decideLater(page, { types: ['text/plain'] });
  await line(page, 'left').click();
  await page.keyboard.press('End');
  await transfer(page, 'paste', withPicture);
  await release(page);
  await settle(page);
  await typeInPanel(page);
  assert.ok(!(await lines(page)).includes('affine:image'));
  arrive();
  await page.waitForFunction(
    () => stores.a.getModelById(blocks.a.note).children.length === 4
  );
  await settle(page);
  await goOn(page);
  assert.deepEqual(await lines(page), [
    'first line1',
    'affine:image',
    '2!',
    'second line',
  ]);
});

await check('text over two lines stays selected after a panel', async page => {
  await single(page);
  await select(page, 'left', 0, 6, 0);
  await page.keyboard.press('Shift+ArrowDown');
  await page.waitForFunction(() => ctx.selection.getAll().length === 2);
  await settle(page);
  await typeInPanel(page);
  await goOn(page);
  assert.match((await lines(page)).join('|'), /^first !.*line$/);
  assert.equal((await lines(page)).length, 1);
});

for (const [name, edit, expected, index = 0] of [
  [
    'becomes shorter',
    async ({ keyboard }) => {
      for (let i = 0; i < 5; i++) await keyboard.press('Backspace');
    },
    ['first1', 'affine:image', '2', 'second line'],
  ],
  [
    'gets text in front',
    async ({ keyboard }) => {
      await keyboard.press('Home');
      await keyboard.type('abc ');
    },
    ['abc first line1', 'affine:image', '2', 'second line'],
  ],
  [
    'is split',
    async page => {
      await page.keyboard.press('Home');
      await page.keyboard.press('ArrowRight');
      await settle(page);
      await page.keyboard.press('Enter');
    },
    ['f', 'irst line1', 'affine:image', '2', 'second line'],
  ],
  [
    'is joined with the line above',
    async ({ keyboard }) => {
      await keyboard.press('Home');
      await keyboard.press('Backspace');
    },
    ['first linesecond line1', 'affine:image', '2'],
    1,
  ],
  [
    'becomes a list',
    async ({ keyboard }) => {
      await keyboard.press('Home');
      await keyboard.type('- ');
    },
    ['first line1', 'affine:image', '2', 'second line'],
  ],
  [
    'gets a line above',
    async page => {
      await line(page, 'left').click();
      await page.keyboard.press('End');
      await settle(page);
      await page.keyboard.press('Enter');
      await page.keyboard.type('new');
    },
    ['first line', 'new', 'second line1', 'affine:image', '2'],
    1,
  ],
  [
    'is deleted',
    page =>
      page.evaluate(() => {
        stores.a.deleteBlock(stores.a.getModelById(blocks.a[1]));
      }),
    ['first line', '1', 'affine:image', '2'],
    1,
  ],
]) {
  await check(
    `a slow paste keeps its place when its line ${name}`,
    async page => {
      await single(page);
      const arrive = await heldPicture(page);
      await decideLater(page, { types: ['text/plain'] });
      await line(page, 'left', index).click();
      await page.keyboard.press('End');
      await transfer(page, 'paste', withPicture);
      await release(page);
      await settle(page);
      await edit(page);
      assert.ok(!(await lines(page)).includes('affine:image'));
      arrive();
      await page.waitForFunction(() =>
        stores.a
          .getModelById(blocks.a.note)
          .children.some(({ flavour }) => flavour === 'affine:image')
      );
      await settle(page);
      assert.deepEqual(await lines(page), expected);
    }
  );
}

/** Ways to leave the text and to come back, without a change of the selection. */
const detours = {
  // What a page hears then. Tests cannot switch the tab in every browser.
  'another tab': page =>
    page.evaluate(async () => {
      const { activeElement } = document;
      const hear = (target, name, bubbles) =>
        target.dispatchEvent(
          new FocusEvent(name, { bubbles, composed: bubbles })
        );
      hear(activeElement, 'blur', false);
      hear(activeElement, 'focusout', true);
      hear(window, 'blur', false);
      await new Promise(resolve => setTimeout(resolve, 50));
      hear(window, 'focus', false);
      hear(activeElement, 'focus', false);
      hear(activeElement, 'focusin', true);
    }),
  'a button beside the page': page =>
    page.evaluate(async () => {
      const { activeElement } = document;
      const button = document.createElement('button');
      document.body.append(button);
      button.focus();
      await new Promise(resolve => setTimeout(resolve, 50));
      activeElement.focus({ preventScroll: true });
      button.remove();
    }),
  'a panel with a field': async page => {
    await typeInPanel(page);
    await page.evaluate(() => panel.dispose());
  },
};
const pressTimes = async (page, key, times) => {
  for (let i = 0; i < times; i++) await page.keyboard.press(key);
  await settle(page);
};
/** Extend the selection to the left by two characters, and delete it. */
const extendAndDelete = async page => {
  await settle(page);
  await pressTimes(page, 'Shift+ArrowLeft', 2);
  await page.keyboard.press('Backspace');
  await settle(page);
};
const title = page => page.evaluate(() => stores.a.root.props.title.toString());

for (const [name, detour] of Object.entries(detours)) {
  await check(
    `text selected backwards goes on from its start after ${name}`,
    async page => {
      await single(page);
      await select(page, 'left', 0, 8, 0);
      await pressTimes(page, 'Shift+ArrowLeft', 3);
      await detour(page);
      await extendAndDelete(page);
      assert.deepEqual(await texts(page), ['firne', 'second line']);
      await page.keyboard.type('st li');
      await settle(page);
      // Over two lines.
      await select(page, 'left', 1, 4, 0);
      await pressTimes(page, 'Shift+ArrowUp', 1);
      const start = await page.evaluate(
        () =>
          document.querySelector('editor-host').selection.value[0].from.index
      );
      await detour(page);
      await extendAndDelete(page);
      assert.deepEqual(await lines(page), [
        `${'first line'.slice(0, start - 2)}nd line`,
      ]);
    }
  );

  await check(
    `a title selected backwards goes on from its start after ${name}`,
    async page => {
      await single(page);
      await page.evaluate(() => stores.a.root.props.title.insert('bcdef', 1));
      // The user comes from the text of the note.
      await line(page, 'left').click();
      await settle(page);
      await page.locator('doc-title .inline-editor').click();
      await page.keyboard.press('End');
      await pressTimes(page, 'Shift+ArrowLeft', 2);
      await detour(page);
      await extendAndDelete(page);
      assert.equal(await title(page), 'ab');
    }
  );

  await check(
    `text on a canvas selected backwards goes on after ${name}`,
    async page => {
      await openCanvasText(page);
      await page.keyboard.press('Home');
      await pressTimes(page, 'ArrowRight', 8);
      await pressTimes(page, 'Shift+ArrowLeft', 3);
      await detour(page);
      await extendAndDelete(page);
      assert.equal((await texts(page))[0], 'firne');
    }
  );

  await check(
    `a selection dragged upwards can be extended after ${name}`,
    async page => {
      await single(page);
      const first = await line(page, 'left', 0).boundingBox();
      const second = await line(page, 'left', 1).boundingBox();
      await page.mouse.move(second.x + 45, second.y + second.height / 2);
      await page.mouse.down();
      await page.mouse.move(first.x + 40, first.y + first.height / 2, {
        steps: 8,
      });
      await page.mouse.up();
      await page.waitForFunction(
        () => document.querySelector('editor-host').selection.value[0]?.to
      );
      await settle(page);
      const range = () =>
        page.evaluate(() => {
          const [{ from, to, reverse }] =
            document.querySelector('editor-host').selection.value;
          return { start: from.index, end: to?.length, reverse };
        });
      const dragged = await range();
      assert.equal(dragged.reverse, true);
      await detour(page);
      await settle(page);
      assert.deepEqual(await range(), dragged);
      await page.keyboard.down('Shift');
      await page.mouse.click(first.x + 8, first.y + first.height / 2);
      await page.keyboard.up('Shift');
      await settle(page);
      const extended = await range();
      assert.ok(extended.start < dragged.start);
      assert.equal(extended.end, dragged.end);
    }
  );
}

await check('a caret keeps its column in another tab', async page => {
  await page.evaluate(async () => {
    addNote('a', ['a long first line', 'ab', 'another long line']);
    activate('a');
    await start();
    await openEditor('a', 'left');
  });
  await select(page, 'left', 0, 12, 0);
  const down = async detour => {
    await line(page, 'left', 0).click();
    await page.keyboard.press('Home');
    await pressTimes(page, 'ArrowRight', 12);
    await pressTimes(page, 'Shift+ArrowDown', 1);
    await detour?.(page);
    await pressTimes(page, 'Shift+ArrowDown', 1);
    return page.evaluate(
      () => document.querySelector('editor-host').selection.value[0].to
    );
  };
  assert.deepEqual(await down(detours['another tab']), await down());
});

await check(
  'other clients can write while the user selects upwards',
  async page => {
    await page.evaluate(async () => {
      addNote('a', ['line 0', 'line 1', 'line 2', 'line 3', 'line 4']);
      activate('a');
      await start();
      await openEditor('a', 'left');
    });
    await select(page, 'left', 4, 6, 0);
    for (let i = 0; i < 4; i++) {
      await pressTimes(page, 'Shift+ArrowUp', 1);
      await peerWrites(page, 0, 'A ', 4);
      await settle(page);
    }
    const selected = await page.evaluate(() => {
      const [{ from, to, reverse }] =
        document.querySelector('editor-host').selection.value;
      return [from.blockId, to.blockId, reverse].map(value =>
        typeof value === 'string' ? blocks.a.indexOf(value) : value
      );
    });
    assert.deepEqual(selected, [0, 4, true]);
    await page.keyboard.press('Backspace');
    await settle(page);
    assert.equal((await lines(page)).length, 1);
  }
);

await check(
  'other clients can write while the user selects a title backwards',
  async page => {
    await single(page);
    await page.evaluate(() => stores.a.root.props.title.insert('bcdef', 1));
    await page.locator('doc-title .inline-editor').click();
    await page.keyboard.press('End');
    for (let i = 0; i < 3; i++) {
      await pressTimes(page, 'Shift+ArrowLeft', 1);
      await page.evaluate(() =>
        remote('a', 0, first => {
          const root = [...first.parent.values()].find(
            block => block.get('sys:flavour') === 'affine:page'
          );
          root.get('prop:title').insert(0, 'N');
        })
      );
      await settle(page);
    }
    await page.keyboard.press('Backspace');
    await settle(page);
    assert.equal(await title(page), 'NNNabc');
  }
);

// Without plugins as well: a title and a cell must not think that they still
// have the caret while the user is in other text of the page.
const press = async (page, ...keys) => {
  for (const key of keys) await pressTimes(page, key, 1);
};
const typeText = async (page, text) => {
  await page.keyboard.type(text);
  await settle(page);
};
const clickEnd = async (page, target) => {
  await target.click();
  await settle(page);
  await press(page, 'End');
};
const titleText = page => page.locator('doc-title .inline-editor');
const cellText = (page, index) =>
  page.locator('affine-table-cell rich-text').nth(index);
/** What AFFiNE's own keys and commands do to go to the end of a text. */
const focusEndOf = async (page, target) => {
  await target.evaluate(el => el.closest('rich-text').inlineEditor.focusEnd());
  await settle(page);
};

for (const [name, keys, wanted] of [
  ['ArrowUp', ['Home', 'ArrowUp'], ['Zabc', 'hey']],
  ['ArrowUp from a selected block', ['Escape', 'ArrowUp'], ['Zabc', 'hey']],
  ['Backspace', ['Home', 'Backspace'], ['abcZhey', 'first line']],
]) {
  await check(`${name} in the first line goes to the title`, async page => {
    await single(page);
    await clickEnd(page, titleText(page));
    await typeText(page, 'bc');
    await press(page, 'Enter');
    await typeText(page, 'hey');
    await press(page, ...keys);
    await typeText(page, 'Z');
    assert.deepEqual([await title(page), (await lines(page))[0]], wanted);
  });
}

for (const [key, wanted] of [
  ['Backspace', ['abcZ', 'first line']],
  ['ArrowUp', ['Zabc', '']],
]) {
  await check(`${key} in a new line goes to the title`, async page => {
    await single(page);
    await clickEnd(page, titleText(page));
    await typeText(page, 'bc');
    await press(page, 'Enter', key);
    await typeText(page, 'Z');
    assert.deepEqual([await title(page), (await lines(page))[0]], wanted);
  });
}

await check('Tab and Shift+Tab go from cell to cell and back', async page => {
  await single(page);
  const table = await page.evaluate(() => addTable('a'));
  await clickEnd(page, cellText(page, 0));
  await typeText(page, '1');
  for (const [key, text] of [
    ['Tab', '2'],
    ['Shift+Tab', '3'],
    ['Tab', '4'],
  ]) {
    await press(page, key);
    await typeText(page, text);
  }
  assert.deepEqual(await cellTexts(page, table), [
    'one cell13',
    'other cell24',
  ]);
  // The user clicks beside the text of a cell.
  const { x, y } = await page
    .locator('affine-table-cell td')
    .first()
    .boundingBox();
  await page.mouse.click(x + 3, y + 3);
  await settle(page);
  await typeText(page, '5');
  assert.equal((await cellTexts(page, table))[0], 'one cell135');
});

await check('the caret goes back to a place it was at before', async page => {
  await single(page);
  const table = await page.evaluate(() => addTable('a'));
  const places = {
    title: titleText(page),
    cell: cellText(page, 0),
    other: cellText(page, 1),
  };
  const detours = {
    ...places,
    line: line(page, 'left'),
    field: page.locator('#beside'),
    button: page.locator('#button'),
  };
  await page.evaluate(() => {
    const aside = document.createElement('aside');
    aside.innerHTML = '<input id="beside"><button id="button">Press</button>';
    aside.style.cssText = 'position:fixed;right:0;bottom:0';
    document.body.append(aside);
  });
  const wanted = { title: 'a', cell: 'one cell', other: 'other cell' };
  for (const [from, place] of Object.entries(places)) {
    for (const [to, detour] of Object.entries(detours)) {
      // A line takes the caret back from a cell that gets it by itself.
      if (from === to || (from !== 'title' && to === 'line')) continue;
      await clickEnd(page, place);
      await detour.click();
      await settle(page);
      await focusEndOf(page, place);
      await typeText(page, '!');
      wanted[from] += '!';
      const [cell, other] = await cellTexts(page, table);
      assert.deepEqual(
        { title: await title(page), cell, other },
        wanted,
        `from ${from} to ${to}`
      );
    }
  }
  assert.deepEqual(await texts(page), ['first line', 'second line']);
});

/** A table, and controls in the note and beside it that take the focus. */
const addControls = async page => {
  const table = await page.evaluate(() => {
    const table = addTable('a');
    const image = stores.a.getModelById(addImage('a'));
    stores.a.updateBlock(image, { caption: 'caption' });
    addDatabase('a');
    const aside = document.createElement('aside');
    aside.innerHTML = '<input id="beside"><button id="button">Press</button>';
    aside.style.cssText = 'position:fixed;right:0;bottom:0';
    document.body.append(aside);
    return table;
  });
  await cellText(page, 1).waitFor();
  const controls = {
    field: page.locator('#beside'),
    button: page.locator('#button'),
    caption: page.locator('.block-caption-editor'),
    'database title': page.locator('affine-database-title textarea').first(),
  };
  await controls['database title'].waitFor();
  return { table, controls };
};

await check(
  'a click beside the text of a cell goes to the cell',
  async page => {
    await single(page);
    const { table, controls } = await addControls(page);
    const cell = page.locator('affine-table-cell td').first();
    let wanted = 'one cell';
    for (const [name, control] of Object.entries(controls)) {
      for (const corner of ['start', 'end']) {
        await clickEnd(page, cellText(page, 0));
        await control.click();
        await settle(page);
        const { x, y, width, height } = await cell.boundingBox();
        await (corner === 'start'
          ? page.mouse.click(x + 3, y + 3)
          : page.mouse.click(x + width - 6, y + height - 6));
        await settle(page);
        await typeText(page, '!');
        wanted += '!';
        assert.deepEqual(
          [await cellTexts(page, table), await texts(page)],
          [
            [wanted, 'other cell'],
            ['first line', 'second line'],
          ],
          `from the ${name} to the ${corner}`
        );
      }
    }
  }
);

await check('the first click after a line goes to the cell', async page => {
  await single(page);
  const { table } = await addControls(page);
  const cells = ['one cell', 'other cell'];
  const written = ['first line', 'second line'];
  for (let i = 0; i < 6; i++) {
    const at = i % 2;
    await clickEnd(page, line(page, 'left', at));
    await typeText(page, 'a');
    written[at] += 'a';
    const { x, y, width, height } = await page
      .locator('affine-table-cell td')
      .nth(at)
      .boundingBox();
    // On the text, behind it, and beside its line. The handles are elsewhere.
    const [right, down] = [
      [0.2, 0.5],
      [0.8, 0.5],
      [0.8, 0.95],
    ][i % 3];
    await page.mouse.click(x + width * right, y + height * down);
    await settle(page);
    await typeText(page, '!');
    const now = await cellTexts(page, table);
    assert.equal(now[at].length, cells[at].length + 1, `click ${i + 1}`);
    assert.deepEqual(await texts(page), written);
    cells[at] = now[at];
  }
});

for (const [before, keys] of [
  [[], ['ArrowUp']],
  [[], ['Home', 'ArrowLeft']],
  [['line', 'field'], ['ArrowUp']],
  [['title', 'caption'], ['ArrowUp']],
  [
    ['title', 'caption'],
    ['Home', 'ArrowLeft'],
  ],
]) {
  const name = [...before, 'a cell', ...keys].join(', ');
  await check(`one key leaves a cell: ${name}`, async page => {
    await single(page);
    const { table, controls } = await addControls(page);
    const places = {
      ...controls,
      line: line(page, 'left', 1),
      title: titleText(page),
    };
    for (const place of before) {
      await places[place].click();
      await settle(page);
    }
    await cellText(page, 0).click();
    await settle(page);
    await press(page, ...keys);
    await typeText(page, 'Z');
    assert.deepEqual(await cellTexts(page, table), ['one cell', 'other cell']);
    const [first, second] = await texts(page);
    assert.equal(first, 'first line');
    // ArrowUp keeps the distance from the left, which depends on the font.
    if (keys.includes('ArrowLeft')) assert.equal(second, 'second lineZ');
    assert.match(second, /Z/);
    assert.equal(second.replace('Z', ''), 'second line');
  });
}

await check(
  'a cell does not take the keys of a field in the note',
  async page => {
    await single(page);
    const { table } = await addControls(page);
    await page.evaluate(() => {
      const box = document.createElement('div');
      box.contentEditable = 'false';
      box.innerHTML = '<input id="inside">';
      // Above the controls beside the note, which are higher in some fonts.
      box.style.cssText = 'position:fixed;right:0;bottom:80px';
      document.querySelector('affine-page-root').append(box);
    });
    for (const key of ['Tab', 'Shift+Tab']) {
      await clickEnd(page, cellText(page, key === 'Tab' ? 0 : 1));
      await page.locator('#inside').click();
      await settle(page);
      await press(page, key);
      const isInCell = await page.evaluate(
        () => !!document.activeElement.closest('affine-table-cell')
      );
      assert.ok(!isInCell, key);
      assert.deepEqual(await cellTexts(page, table), [
        'one cell',
        'other cell',
      ]);
    }
  }
);

await check(
  'a cell does not take the focus from a selected block',
  async page => {
    await single(page);
    const { table } = await addControls(page);
    // The editor selects the block, and takes the focus out of the field.
    await page.evaluate(() => {
      const field = document.createElement('input');
      field.id = 'inside';
      document.querySelector('affine-image').append(field);
    });
    await clickEnd(page, cellText(page, 0));
    await page.locator('#inside').click();
    await settle(page);
    await typeText(page, 'Z');
    await press(page, 'Backspace');
    assert.deepEqual(await cellTexts(page, table), ['one cell', 'other cell']);
    assert.ok(!(await lines(page)).includes('affine:image'));
  }
);

await check(
  'a cell selected backwards stays so after a late paste elsewhere',
  async page => {
    await single(page);
    const table = await page.evaluate(() => addTable('a'));
    await decideLater(page, { types: ['text/plain'] });
    await page.evaluate(() => hold());
    await select(page, 'left', 0, 5, 0);
    await transfer(page, 'paste', { 'text/plain': '[P]' });
    const cell = page.locator('affine-table-cell rich-text').first();
    // The editor drops the caret of the first click after one in a line.
    for (let i = 0; i < 2; i++) {
      await cell.click();
      await settle(page);
    }
    await page.keyboard.press('End');
    await pressTimes(page, 'Shift+ArrowLeft', 2);
    await release(page);
    await waitForText(page, 0, 'first[P] line');
    await extendAndDelete(page);
    assert.equal((await cellTexts(page, table))[0], 'one ');
  }
);

await check(
  'other text selected backwards stays so behind a panel',
  async page => {
    await single(page);
    await page.evaluate(() => {
      const text = document.createElement('p');
      text.id = 'other';
      text.contentEditable = 'true';
      text.textContent = 'abcdef';
      document.body.append(text);
      text.focus();
      getSelection().setBaseAndExtent(text.firstChild, 5, text.firstChild, 4);
    });
    await typeInPanel(page);
    await page.evaluate(() => panel.dispose());
    await extendAndDelete(page);
    assert.equal(await page.locator('#other').textContent(), 'abf');
  }
);

await check('a declined paste leaves a selected block selected', async page => {
  await single(page);
  await page.evaluate(() => {
    blocks.a.divider = stores.a.addBlock('affine:divider', {}, blocks.a.note);
    stores.a.addBlock(
      'affine:paragraph',
      { text: new modulesStore.Text('last line') },
      blocks.a.note
    );
  });
  await decideLater(page, { types: ['text/plain'] });
  const selected = () =>
    page.evaluate(() =>
      document
        .querySelector('editor-host')
        .std.selection.value.filter(({ type }) => type !== 'cursor')
        .map(({ type, blockId }) => [type, blockId])
    );
  // The toolbar of the selected block can cover the middle of a line.
  const enter = async index => {
    await line(page, 'left', index).click({ position: { x: 2, y: 5 } });
    await settle(page);
  };
  const paste = async (index, content = { 'text/plain': '[P]' }) => {
    await page.evaluate(() => hold());
    await enter(index);
    await page.keyboard.press('End');
    await transfer(page, 'paste', content);
  };
  const [first, second, divider] = await page.evaluate(() => [
    ...blocks.a,
    blocks.a.divider,
  ]);
  // The last line, a line above and one with new lines behind it.
  await paste(2);
  await page.locator('affine-divider').click();
  assert.deepEqual(await selected(), [['block', divider]]);
  await release(page);
  await settle(page);
  assert.deepEqual(await selected(), [['block', divider]]);
  await paste(0);
  await enter(1);
  await page.keyboard.press('Escape');
  assert.deepEqual(await selected(), [['block', second]]);
  await release(page);
  await settle(page);
  assert.deepEqual(await selected(), [['block', second]]);
  await slowPicture(page);
  await paste(0, withPicture);
  await page.locator('affine-divider').click();
  await release(page);
  await page.locator('affine-image').waitFor();
  await settle(page);
  assert.deepEqual(await selected(), [['block', divider]]);
  await page.keyboard.press('Backspace');
  await settle(page);
  assert.deepEqual(await lines(page), [
    'first line[P]1',
    'affine:image',
    '2',
    'second line',
    'last line[P]',
  ]);
  // The line of the paste itself.
  await paste(0);
  await page.keyboard.press('Escape');
  assert.deepEqual(await selected(), [['block', first]]);
  await release(page);
  await settle(page);
  assert.deepEqual(await selected(), [['block', first]]);
});

for (const kind of ['paste', 'drop']) {
  await check(
    `a declined ${kind} on a canvas leaves the user in the text`,
    async page => {
      await page.evaluate(async () => {
        addNote('a');
        stores.a.addBlock(
          'affine:bookmark',
          { xywh: '[0,200,364,120]', index: 'a5', url: 'https://a.test' },
          stores.a.getModelsByFlavour('affine:surface')[0]
        );
        activate('a');
        await start();
        await openEditor('a', 'left', 'edgeless');
      });
      await decideLater(page, { types: ['Files', 'text/plain'] });
      const card = page.locator('affine-edgeless-bookmark');
      const until = async (kind, x, y) => {
        // The first click only selects the note.
        for (let i = 0; i < 8; i++) {
          await page.mouse.click(x, y);
          await page.waitForTimeout(400);
          if (await page.evaluate(k => ctx.selection.get()?.kind === k, kind)) {
            return;
          }
        }
        assert.fail(`No ${kind} was selected`);
      };
      const added = () =>
        page.evaluate(() =>
          stores.a.getModelsByFlavour('affine:attachment').map(({ props }) => {
            const [x, y, w, h] = JSON.parse(props.xywh);
            return [x + w / 2, y + h / 2];
          })
        );
      await card.waitFor();
      const box = await card.boundingBox();
      const at = [box.x + 30, box.y + 30];
      await until('canvas', ...at);
      const files = [['a.bin', 'application/x-cards']];
      await transfer(page, kind, { files }, at);
      const text = await line(page, 'left', 1).boundingBox();
      await until('text', text.x + 20, text.y + text.height / 2);
      await page.keyboard.press('End');
      await page.keyboard.type(' go');
      await release(page);
      const arrive = async () => {
        await page.waitForFunction(
          () => stores.a.getModelsByFlavour('affine:attachment').length
        );
        await settle(page);
      };
      // Known: WebKit can lose the caret at a key in the moment of the arrival.
      if (isWebKit) await arrive();
      await page.keyboard.type(' on');
      await arrive();
      await page.keyboard.type('!');
      await waitForText(page, 1, 'second line go on!');
      // It is where the pointer was then, on the card.
      const [[, y]] = await added();
      assert.ok(y > 200 && y < 320, `at ${y}`);
    }
  );
}

await check('a declined paste stays out of other fields', async page => {
  await single(page);
  await decideLater(page, { types: ['text/plain'] });
  await page.evaluate(() =>
    document.body.insertAdjacentHTML('beforeend', '<input id="field">')
  );
  await line(page, 'left').click();
  await transfer(page, 'paste', { 'text/plain': 'one' });
  await page.locator('#field').fill('mine');
  await page.locator('#field').selectText();
  await release(page);
  await notice(page, moved);
  assert.equal(await page.locator('#field').inputValue(), 'mine');
  assert.deepEqual(await texts(page), ['first line', 'second line']);
  await page.keyboard.type('still here');
  assert.equal(await page.locator('#field').inputValue(), 'still here');
});

await check('a declined paste goes into its own cell', async page => {
  await single(page);
  const table = await page.evaluate(() => addTable('a'));
  await decideLater(page, {
    types: ['text/plain'],
    flavours: ['affine:table'],
  });
  const cells = page.locator('affine-table-cell rich-text');
  const paste = async (text, elsewhere) => {
    await page.evaluate(() => hold());
    await cells.first().click();
    // The editor drops the caret of the first click after one in a line.
    await settle(page);
    await cells.first().click();
    await page.keyboard.press('End');
    await transfer(page, 'paste', { 'text/plain': text });
    await elsewhere?.click();
    await release(page);
    await page
      .waitForFunction(
        ([id, text]) =>
          stores.a
            .getModelById(id)
            .props.cells['r:c'].text.toString()
            .endsWith(text),
        [table, text]
      )
      .catch(() => {});
  };
  await paste('-1');
  assert.deepEqual(await cellTexts(page, table), ['one cell-1', 'other cell']);
  await paste('-2', cells.nth(1));
  assert.deepEqual(await cellTexts(page, table), [
    'one cell-1-2',
    'other cell',
  ]);
  await paste('-3', line(page, 'left'));
  assert.deepEqual(await cellTexts(page, table), [
    'one cell-1-2-3',
    'other cell',
  ]);
  assert.deepEqual(await texts(page), ['first line', 'second line']);
});

await check('a declined paste needs an open database cell', async page => {
  await single(page);
  await page.evaluate(() => (window.database = addDatabase('a')));
  await decideLater(page, {
    types: ['text/plain'],
    flavours: ['affine:paragraph', 'affine:database'],
  });
  const row = () =>
    page.evaluate(() =>
      stores.a.getModelById(database).children[0].text.toString()
    );
  const paste = async () => {
    await page.evaluate(() => hold());
    await line(page, 'left').click();
    await settle(page);
    await page.locator('affine-database rich-text').first().dblclick();
    await settle(page);
    await page.keyboard.press('End');
    await transfer(page, 'paste', { 'text/plain': '-1' });
  };
  await paste();
  await release(page);
  await settle(page);
  assert.equal(await row(), 'a row-1');
  // AFFiNE stops editing a cell when the user leaves it.
  await paste();
  await line(page, 'left').click();
  await settle(page);
  await release(page);
  await notice(page, moved);
  assert.equal(await row(), 'a row-1');
  assert.deepEqual(await texts(page), ['first line', 'second line']);
});

await check('a declined drop of text leaves the note alone', async page => {
  await single(page);
  await decideLater(page, { types: ['text/uri-list'] });
  await select(page, 'left', 0, 0, 5);
  const link = 'https://a.test/';
  await transfer(
    page,
    'drop',
    { 'text/uri-list': link, 'text/plain': link },
    await pointIn(page, 1, 3)
  );
  await release(page);
  await settle(page);
  assert.deepEqual(await texts(page), ['first line', 'second line']);
  assert.equal(await line(page, 'left').innerText(), 'first line');
  await page.keyboard.type('Q');
  await waitForText(page, 0, 'Q line');
  assert.equal(await line(page, 'left').innerText(), 'Q line');
});

const dropLineIs = (page, shown) =>
  page.waitForFunction(
    shown => !!document.querySelector('affine-drop-indicator')?.rect === shown,
    shown
  );

await check('AFFiNE notices that a plugin takes a drop', async page => {
  await single(page);
  await decideLater(page, { types: ['Files'] });
  const files = [['a.bin', 'application/x-cards']];
  const at = await pointIn(page, 1, 3);
  await page.evaluate(at => {
    const dataTransfer = new DataTransfer();
    dataTransfer.items.add(new File(['x'], 'a.bin'));
    Object.defineProperty(dataTransfer, 'effectAllowed', { value: 'all' });
    for (const name of ['dragenter', 'dragover']) {
      document.elementFromPoint(...at).dispatchEvent(
        new DragEvent(name, {
          bubbles: true,
          cancelable: true,
          clientX: at[0],
          clientY: at[1],
          dataTransfer,
        })
      );
    }
  }, at);
  await dropLineIs(page, true);
  // The line goes at once, and not only when the plugin has decided.
  await transfer(page, 'drop', { files }, at);
  await dropLineIs(page, false);
  await page.evaluate(() => {
    const id = blocks.a[1];
    edit = doc => doc.replaceText(id, 0, 6, 'file');
  });
  await release(page);
  await waitForText(page, 1, 'file line');
  await settle(page);
  await dropLineIs(page, false);
  // The toolbar hides during a drag.
  await select(page, 'left', 0, 0, 5);
  await page.locator('affine-toolbar-widget editor-toolbar').waitFor();
});

await check('a declined file lands where it was dropped', async page => {
  await single(page);
  await decideLater(page, { types: ['Files'] });
  const files = [['a.bin', 'application/x-cards']];
  const order = () =>
    page.evaluate(() =>
      stores.a
        .getModelById(blocks.a.note)
        .children.map(({ flavour, text }) => text?.toString() || flavour)
    );
  const file = 'affine:attachment';
  const waitForFiles = count =>
    page
      .waitForFunction(
        count =>
          stores.a
            .getModelById(blocks.a.note)
            .children.filter(({ flavour }) => flavour === 'affine:attachment')
            .length === count,
        count
      )
      .catch(() => {});
  // At once, before the editor would draw its line again.
  await transfer(page, 'drop', { files }, await pointIn(page, 0, 3));
  await release(page);
  await waitForFiles(1);
  const [first, second] = ['first line', 'second line'];
  const start = await order();
  assert.equal(start.filter(item => item === file).length, 1);
  assert.notEqual(start.at(-1), file);
  // The note moves, and the user goes on in another field.
  await page.evaluate(() => {
    hold();
    document.body.insertAdjacentHTML('beforeend', '<input id="field">');
  });
  await transfer(page, 'drop', { files }, await pointIn(page, 0, 3));
  await page.evaluate(() => {
    for (const text of ['x', 'y', 'z']) {
      stores.a.addBlock(
        'affine:paragraph',
        { text: new modulesStore.Text(text) },
        blocks.a.note,
        0
      );
    }
  });
  await page.locator('#field').click();
  await settle(page);
  await release(page);
  await waitForFiles(2);
  assert.deepEqual(
    (await order()).filter(item => item !== file),
    ['z', 'y', 'x', first, second]
  );
  const items = await order();
  const near = items.slice(items.indexOf('x') + 1, items.indexOf(second));
  assert.equal(near.filter(item => item === file).length, 2);
});

await check('hooks for typed text refuse cells', async page => {
  await single(page);
  const refusals = await page.evaluate(() =>
    ['affine:table', 'affine:database'].flatMap(flavour =>
      [
        () =>
          ctx.editor.registerInputRule({
            match: /->/,
            replace: () => '',
            flavours: ['affine:paragraph', flavour],
          }),
        () =>
          ctx.editor.registerCompletion({
            trigger: ':',
            provide: () => [],
            flavours: [flavour],
          }),
      ].map(register => {
        try {
          register();
          return 'accepted';
        } catch ({ code }) {
          return code;
        }
      })
    )
  );
  assert.deepEqual(
    refusals,
    Array.from({ length: 4 }, () => 'invalid')
  );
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
