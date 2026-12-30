// ctx.ui.controls, ctx.ui.sortable and the theme variables with the real style
// sheets of AFFiNE: how they look in every place, and what the mouse, touch and
// keyboard do with them. Add --webkit for the other engine.
import assert from 'node:assert/strict';

import { chromium, webkit } from 'playwright';

import { script, styles } from './ui-bundle.mjs';

const isWebKit = process.argv.includes('--webkit');
const browser = await (isWebKit ? webkit : chromium).launch();
const only = process.env.BA_ONLY ?? '';
const failures = [];
async function check(name, run, options = {}) {
  if (!name.includes(only)) {
    return;
  }
  const context = await browser.newContext({
    viewport: { width: 1000, height: 800 },
    ...options,
  });
  const page = await context.newPage();
  page.setDefaultTimeout(isWebKit ? 20_000 : 8000);
  const errors = [];
  page.on('pageerror', error => errors.push(String(error)));
  try {
    await page.route('**/*', route =>
      route.fulfill({
        contentType: 'text/html',
        // Without the second, a phone lays the page out 980 pixels wide.
        body: '<!doctype html><html data-theme="light"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><body></body>',
      })
    );
    await page.goto('http://localhost/');
    for (const content of styles) {
      await page.addStyleTag({ content });
    }
    await page.addScriptTag({ content: script });
    await run(page, context);
    assert.deepEqual(errors, []);
    console.log('ok', name);
  } catch (error) {
    failures.push(name);
    console.error('not ok', name, error, errors);
  } finally {
    await context.close();
  }
}

// Every place where a plugin can mount, each with its own text styles.
const places = ['panel', 'app', 'doc', 'block', 'settings'];
const fill = page =>
  page.evaluate(() => {
    const at = (tag, css, parent = document.body) => {
      const el = document.createElement(tag);
      parent.append(el);
      el.style.cssText = css;
      return el;
    };
    const controls = el => {
      const { controls } = ui;
      const set = {
        input: controls.field('Name', { value: 'a' }),
        textarea: controls.textarea('Note', 'b'),
        button: controls.button('Plain'),
        primary: controls.button('Save', { kind: 'primary' }),
        danger: controls.button('Delete', { kind: 'danger' }),
      };
      for (const [name, control] of Object.entries(set)) {
        control.dataset.test = name;
        el.append(control);
      }
    };
    const host = {
      app: at('div', 'width:240px;font:15px/2 serif;color:red'),
      doc: at('aside', 'width:280px;font-size:12px'),
      block: at(
        'div',
        'width:400px;font:18px/28px cursive',
        Object.assign(at('div', ''), { contentEditable: 'true' })
      ),
      settings: at('section', 'width:400px'),
    };
    host.block.contentEditable = 'false';
    host.settings.className = 'ext-settings';
    at('style', '').textContent = settingsStyle;
    for (const [name, el] of Object.entries(host)) {
      el.dataset.place = name;
      controls(el);
    }
    ui.openPanel('Panel', el => {
      el.dataset.place = 'panel';
      controls(el);
      return { dispose() {} };
    });
  });
const measure = page =>
  page.evaluate(places => {
    const look = el => {
      const css = getComputedStyle(el);
      return {
        background: css.backgroundColor,
        border: `${css.borderTopWidth} ${css.borderTopColor}`,
        radius: css.borderTopLeftRadius,
        // WebKit measures some 44 pixel boxes as 43.99997.
        height: Math.round(el.getBoundingClientRect().height),
        color: css.color,
        font: `${css.fontSize} ${css.fontFamily.slice(0, 12)}`,
        padding: `${css.paddingTop} ${css.paddingLeft}`,
      };
    };
    return Object.fromEntries(
      places.map(place => [
        place,
        Object.fromEntries(
          [...document.querySelectorAll(`[data-place=${place}] [data-test]`)]
            // The dialog opens with a transition.
            .map(el => [el.dataset.test, look(el)])
        ),
      ])
    );
  }, places);
async function sameEverywhere(page, theme) {
  await fill(page);
  await page.evaluate(theme => {
    document.documentElement.dataset.theme = theme;
    document.activeElement?.blur();
  }, theme);
  // Past the animation of the panel and the transitions of colours.
  await page.waitForTimeout(400);
  const looks = await measure(page);
  assert.deepEqual(Object.keys(looks.panel).length, 5);
  for (const place of places.slice(1)) {
    assert.deepEqual(looks[place], looks.panel, `${place} in ${theme}`);
  }
  const { panel } = looks;
  assert.notEqual(panel.input.border.split(' ')[0], '0px');
  assert.notEqual(panel.primary.background, panel.button.background);
  assert.notEqual(panel.danger.color, panel.button.color);
  return panel;
}

await check('controls look the same in every place', async page => {
  const light = await sameEverywhere(page, 'light');
  assert.equal(light.button.height, 32);
  assert.equal(light.input.height, 36);
  await page.evaluate(() => document.body.replaceChildren());
  const dark = await sameEverywhere(page, 'dark');
  assert.notEqual(dark.button.color, light.button.color);
});
await check(
  'controls are 44 pixels high for touch, in every place',
  async page => {
    const touch = await sameEverywhere(page, 'light');
    for (const [name, { height }] of Object.entries(touch)) {
      assert(height >= 44, `${name} is ${height}`);
    }
    assert.equal(touch.input.font.split(' ')[0], '16px');
  },
  { viewport: { width: 390, height: 740 }, hasTouch: true, isMobile: true }
);

await check('a form field names and describes its control', async page => {
  await page.evaluate(() => {
    const { controls } = ui;
    const row = controls.formField('Board title', controls.field('Title'), {
      description: 'Shown on the card.',
      required: true,
    });
    document.body.append(row);
    window.row = row;
  });
  const input = page.getByRole('textbox', { name: 'Board title', exact: true });
  await input.waitFor();
  // The label is on screen, and a click on it goes to the field.
  await page.getByText('Board title').click();
  assert(await input.evaluate(el => el === document.activeElement));
  await page.evaluate(() => row.setError('Give it a title.'));
  const described = await input.evaluate(el =>
    el
      .getAttribute('aria-describedby')
      .split(' ')
      .map(id => document.getElementById(id).textContent)
  );
  assert.deepEqual(described, ['Shown on the card.', 'Give it a title.']);
  assert.equal(await page.getByRole('alert').textContent(), 'Give it a title.');
  const red = await page.getByRole('alert').evaluate(el => {
    const at = css => getComputedStyle(el).getPropertyValue(css);
    return [
      at('color'),
      getComputedStyle(row.querySelector('input')).borderColor,
    ];
  });
  assert.equal(red[0], red[1]);
});

await check(
  'menus and their submenus work by mouse and keyboard',
  async page => {
    await page.evaluate(() => {
      const { controls } = ui;
      window.seen = [];
      window.size = 'S';
      const actions = () => [
        { label: 'Wrap', checked: true, onClick: () => seen.push('wrap') },
        {
          label: 'Size',
          separatorBefore: true,
          children: ['S', 'M'].map(label => ({
            label,
            radio: true,
            checked: size === label,
            onClick: () => (size = label),
          })),
        },
      ];
      ui.openPanel('Panel', el => {
        window.menu = controls.menu('View', actions(), {
          icon: 'M4 6h16M4 12h16',
        });
        window.bar = controls.toolbar('Tools', [
          { label: 'Bold', icon: 'M6 4h8v16H6z', checked: true, onClick() {} },
          { label: 'More', children: actions() },
        ]);
        el.append(menu, bar);
        return { dispose() {} };
      });
    });
    const item = name =>
      page
        .locator('[role^=menuitem]')
        .filter({ has: page.getByText(name, { exact: true }) });
    await page.getByRole('button', { name: 'View' }).click();
    // Hovering opens the submenu beside its item.
    await item('Size').hover();
    if (process.env.BA_DEBUG) {
      await page.waitForTimeout(500);
      console.log(
        await page.evaluate(() =>
          [...document.querySelectorAll('[role=menu]')].map(el => [
            el.outerHTML.slice(0, 600),
            JSON.stringify(el.getBoundingClientRect()),
          ])
        )
      );
    }
    const small = page.getByRole('menuitemradio', { name: 'S', exact: true });
    await small.waitFor();
    const parent = await item('Size').boundingBox();
    const beside = await small.boundingBox();
    assert(beside.x >= parent.x + parent.width - 2, 'beside the item');
    await page.getByRole('menuitemradio', { name: 'M' }).click();
    assert.equal(await page.evaluate(() => size), 'M');
    assert.equal(await page.getByRole('menu').count(), 0);
    // The keyboard, in both directions of text.
    for (const [direction, into, out] of [
      ['ltr', 'ArrowRight', 'ArrowLeft'],
      ['rtl', 'ArrowLeft', 'ArrowRight'],
    ]) {
      await page.evaluate(
        dir => (document.documentElement.dir = dir),
        direction
      );
      await page.getByRole('button', { name: 'View' }).focus();
      await page.keyboard.press('ArrowDown');
      await page.keyboard.press('ArrowDown');
      await page.keyboard.press(into);
      assert(await small.evaluate(el => el === document.activeElement));
      const at = await item('Size').boundingBox();
      const inner = await small.boundingBox();
      assert(
        direction === 'rtl' ? inner.x < at.x : inner.x > at.x,
        `side in ${direction}`
      );
      await page.keyboard.press(out);
      assert.equal(await page.getByRole('menu').count(), 1);
      await page.keyboard.press('Escape');
      assert.equal(await page.getByRole('menu').count(), 0);
      // The panel stays.
      await page.getByRole('dialog').waitFor();
    }
    // A toolbar item with children, opened with a click.
    await page.getByRole('button', { name: 'More' }).click();
    await item('Wrap').click();
    assert.deepEqual(await page.evaluate(() => seen), ['wrap']);
  }
);

await check(
  'a search result count is on the page and heard once',
  async page => {
    await page.evaluate(() => {
      const list = window.ui.controls.searchableList(
        'Find a page',
        Array.from({ length: 250 }, (_, i) => ({
          label: `Page ${i}`,
          onClick() {},
        })),
        'Nothing here'
      );
      window.ui.openPanel('Pages', el => {
        el.append(list);
        return { dispose() {} };
      });
    });
    const input = page.getByRole('combobox');
    // Only what screen readers know about.
    const heard = text =>
      page
        .locator('.ext-picker [role=status] > :not([aria-hidden])')
        .filter({ hasText: text })
        .waitFor();
    await input.fill('zzz');
    await page.getByText('Nothing here').waitFor();
    await heard('Nothing here');
    // Two elements with this text would be an error here.
    await page.getByText('Nothing here').waitFor();
    await input.fill('page');
    await heard('100 / 250');
    for (let i = 0; i < 100; i++) {
      await input.press('ArrowDown');
    }
    await heard('200 / 250');
    await page.getByText('200 / 250').waitFor();
    for (let i = 0; i < 100; i++) {
      await input.press('ArrowDown');
    }
    const status = page.locator('.ext-picker [role=status]');
    assert.equal(await status.textContent(), '');
    assert.equal((await status.boundingBox())?.height ?? 0, 0);
  }
);

await check('checkboxes, selects and tabs are drawn and usable', async page => {
  await page.evaluate(() => {
    const { controls } = ui;
    document.body.append(
      controls.checkbox('Done'),
      controls.checkbox('Wrap', { switch: true }),
      controls.select('Size', ['S', 'M']),
      controls.date('Due'),
      controls.progress('Upload', { value: 1, max: 2 }),
      controls.tabs('Sections', [
        { id: 'a', label: 'First', content: () => controls.field('In A') },
        { id: 'b', label: 'Second', content: () => controls.field('In B') },
      ])
    );
  });
  for (const name of ['Done', 'Wrap']) {
    const box = page.getByLabel(name, { exact: true });
    const size = await box.boundingBox();
    // AFFiNE takes the box away from every input.
    assert(size.width >= 16 && size.height >= 16, `${name} is not drawn`);
    await page.getByText(name, { exact: true }).click();
    assert(await box.isChecked());
  }
  await page.getByRole('combobox', { name: 'Size' }).selectOption('M');
  await page.getByLabel('Due').fill('2026-03-04');
  assert.equal(await page.getByRole('progressbar').count(), 1);
  await page.getByRole('tab', { name: 'First' }).focus();
  await page.keyboard.press('ArrowRight');
  await page.getByRole('textbox', { name: 'In B' }).waitFor();
  assert(!(await page.getByRole('textbox', { name: 'In A' }).isVisible()));
});

await check(
  'theme variables work in every place and follow the theme',
  async page => {
    await page.evaluate(() => {
      // Also where a part of the page has a theme of its own.
      document.body.innerHTML =
        '<div class="mine"></div><div data-theme="dark"><div class="mine"></div></div>';
      ui.injectStyle(
        '.mine { color: var(--hashieh-ext-text); background: var(--hashieh-ext-surface);' +
          ' border: 1px solid var(--hashieh-ext-line); border-radius: var(--hashieh-ext-radius) }'
      );
    });
    const look = () =>
      page.evaluate(() =>
        [...document.querySelectorAll('.mine')].map(el => {
          const css = getComputedStyle(el);
          return [css.color, css.backgroundColor, css.borderTopColor];
        })
      );
    const [outer, inner] = await look();
    assert.notDeepEqual(outer, inner);
    await page.evaluate(
      () => (document.documentElement.dataset.theme = 'dark')
    );
    const [now] = await look();
    assert.deepEqual(now, inner);
  }
);

const touch = {
  viewport: { width: 390, height: 740 },
  hasTouch: true,
  isMobile: true,
};
const atLeast44 = async (locator, name) => {
  const box = await locator.boundingBox();
  assert(
    Math.round(box.width) >= 44 && Math.round(box.height) >= 44,
    `${name} is ${box.width} by ${box.height}`
  );
};
await check(
  'the buttons of host panels are 44 pixels for touch',
  async page => {
    await page.evaluate(() => {
      ui.openPanel('Panel', el => {
        const plain = document.createElement('button');
        plain.textContent = 'Mine';
        el.append(plain);
        return { dispose() {} };
      });
    });
    await page.waitForTimeout(300);
    await atLeast44(page.getByRole('button', { name: 'close' }), 'Close');
    const mine = await page.getByRole('button', { name: 'Mine' }).boundingBox();
    assert(Math.round(mine.height) >= 44, `button is ${mine.height}`);
  },
  touch
);
for (const [name, options] of [
  ['a phone', touch],
  ['a tablet', { viewport: { width: 1000, height: 700 }, hasTouch: true }],
]) {
  await check(
    `markers beside a block are 44 pixels and apart on ${name}`,
    async page => {
      await page.evaluate(() => {
        const style = document.createElement('style');
        style.textContent = markerStyle;
        document.head.append(style);
        document.body.innerHTML =
          '<div style="margin:40px 100px;width:200px"><div class="affine-block-component" style="position:relative;--affine-ext-marker-count:2">text' +
          [0, 1]
            .map(
              index =>
                `<button class="affine-ext-marker" aria-label="m${index}" style="--marker-index:${index}"><svg viewBox="0 0 24 24"><path d="M4 4h16v16H4z"/></svg></button>`
            )
            .join('') +
          '</div></div>';
      });
      const [first, second] = [0, 1].map(index =>
        page.getByRole('button', { name: `m${index}` })
      );
      const coarse = await page.evaluate(
        () => matchMedia('(pointer: coarse)').matches
      );
      if (!coarse) {
        return console.log('  no coarse pointer in this engine at this size');
      }
      await atLeast44(first, 'the first marker');
      await atLeast44(second, 'the second marker');
      const [a, b] = [await first.boundingBox(), await second.boundingBox()];
      assert(Math.abs(a.x - b.x) >= 43.5, `markers overlap: ${a.x} ${b.x}`);
    },
    options
  );
}
if (!isWebKit) {
  await check('the Close icon shows in forced colours', async page => {
    await page.emulateMedia({ forcedColors: 'active' });
    await page.evaluate(() => {
      ui.openPanel('Panel', el => {
        el.append(document.createElement('button'));
        return { dispose() {} };
      });
      document.activeElement.blur();
    });
    await page.waitForTimeout(300);
    const close = page.getByRole('button', { name: 'close' });
    const shot = (await close.screenshot()).toString('base64');
    // The number of pixels that differ from the background of the button.
    const drawn = await page.evaluate(async shot => {
      const image = new Image();
      image.src = 'data:image/png;base64,' + shot;
      await image.decode();
      const canvas = document.createElement('canvas');
      canvas.width = image.width;
      canvas.height = image.height;
      const context = canvas.getContext('2d');
      context.drawImage(image, 0, 0);
      const { data } = context.getImageData(0, 0, image.width, image.height);
      let count = 0;
      for (let i = 0; i < data.length; i += 4) {
        if (Math.abs(data[i] - data[0]) > 80) count++;
      }
      return count;
    }, shot);
    assert(drawn > 12, `only ${drawn} pixels are drawn`);
  });
}

await check('a panel mirrors in right-to-left text', async page => {
  await page.evaluate(() => {
    document.documentElement.dir = 'rtl';
    ui.openPanel('افزونه', el => {
      el.append(
        ui.controls.formField('نام', ui.controls.field('نام'), {
          description: 'نام افزونه',
        })
      );
      return { dispose() {} };
    });
  });
  const dialog = page.getByRole('dialog');
  const box = await dialog.boundingBox();
  const close = await dialog
    .getByRole('button', { name: 'close' })
    .boundingBox();
  assert(close.x + close.width / 2 < box.x + box.width / 2, 'Close at the end');
  const label = await dialog.getByText('نام', { exact: true }).boundingBox();
  assert(
    label.x + label.width / 2 > box.x + box.width / 2,
    'text at the start'
  );
  assert.equal(await dialog.evaluate(el => el.scrollWidth - el.clientWidth), 0);
});

for (const [name, viewport, width] of [
  ['a window', { width: 1000, height: 800 }, 280],
  ['a phone', { width: 320, height: 640 }, 160],
]) {
  await check(
    `a long message has the width of its notice on ${name}`,
    async page => {
      const measure = (text, label, dir) =>
        page.evaluate(
          ([text, label, dir]) => {
            document.documentElement.dir = dir;
            const notice = ui.notify(text, { action: { label, run() {} } });
            const box = selector => {
              const { left, right, top, bottom, width } = document
                .querySelector(selector)
                .getBoundingClientRect();
              return { left, right, top, bottom, width };
            };
            const boxes = {
              toast: box('.ext-toast'),
              text: box('.ext-toast-text'),
              action: box('.ext-toast-action'),
              close: box('.ext-toast > button'),
            };
            notice.dispose();
            return boxes;
          },
          [text, label, dir]
        );
      const long =
        'The import has stopped because two of the notes have the same title. ' +
        'Rename one of them and start the import again.';
      const label = 'Show both notes with this title';
      for (const dir of ['ltr', 'rtl']) {
        const { toast, text, action, close } = await measure(long, label, dir);
        assert(text.width >= width, `${dir}: the text is ${text.width} wide`);
        assert(action.top >= text.bottom - 1, `${dir}: the action is beside`);
        assert.equal(close.left < text.left, dir === 'rtl', `${dir}: mirrored`);
        // Close stays at the top, and nothing sticks out.
        assert(close.top < text.top + 12);
        for (const box of [text, action, close]) {
          assert(box.left >= toast.left && box.right <= toast.right);
          assert(box.bottom <= toast.bottom);
        }
        const short = await measure('Saved', 'Undo', dir);
        assert(short.action.top < short.text.bottom, 'a short text');
      }
      // One that is longer than the notice is wide.
      const { toast, action } = await measure(long, label.repeat(3), 'ltr');
      assert(action.right <= toast.right && action.left >= toast.left);
    },
    { viewport }
  );
}

await browser.close();
console.log(failures.length ? `${failures.length} failed` : 'All passed');
process.exitCode = failures.length ? 1 : 0;
