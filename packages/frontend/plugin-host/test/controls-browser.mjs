// ctx.ui.controls, ctx.ui.sortable and the theme variables with the real style
// sheets of AFFiNE: how they look in every place, and what the mouse, touch and
// keyboard do with them. Add --webkit for the other engine.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

import { build } from 'esbuild';
import { chromium, webkit } from 'playwright';

const isWebKit = process.argv.includes('--webkit');
const { outputFiles } = await build({
  stdin: {
    contents: `
      import { Lifetime } from './lifetime';
      import { platformUI } from './platform-ui';
      import { settingsStyle } from './settings-style';
      import { ui } from './ui';
      const lifetime = new Lifetime();
      Object.assign(window, {
        lifetime,
        ui: { ...ui(lifetime), ...platformUI(lifetime) },
        settingsStyle,
      });
    `,
    resolveDir: resolve(import.meta.dirname, '../src'),
    loader: 'ts',
  },
  bundle: true,
  format: 'iife',
  write: false,
  logLevel: 'error',
  plugins: [
    {
      name: 'i18n',
      setup(builder) {
        builder.onResolve({ filter: /^@affine\/i18n$/ }, () => ({
          path: 'i18n',
          namespace: 'stub',
        }));
        builder.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
          contents: `export const I18n = new Proxy({}, {
            get: (_, key) => values =>
              [key.split('.').slice(2).join('.'), ...Object.values(values ?? {})].join(' '),
          });`,
        }));
      },
    },
  ],
});
const styles = await Promise.all(
  [
    '../../../../node_modules/@toeverything/theme/dist/style.css',
    '../../component/src/theme/global.css',
  ].map(path => readFile(resolve(import.meta.dirname, path), 'utf8'))
);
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
        body: '<!doctype html><html data-theme="light"><meta charset="utf-8"><body></body>',
      })
    );
    await page.goto('http://localhost/');
    for (const content of styles) {
      await page.addStyleTag({ content });
    }
    await page.addScriptTag({ content: outputFiles[0].text });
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
        height: el.getBoundingClientRect().height,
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

await browser.close();
console.log(failures.length ? `${failures.length} failed` : 'All passed');
process.exitCode = failures.length ? 1 : 0;
