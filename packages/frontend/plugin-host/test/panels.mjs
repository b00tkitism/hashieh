// Panels, notifications and the sandbox depend on the browser's top layer,
// focus and frame isolation, which happy-dom does not have. Run with
// node --test test/panels.mjs; PANEL_BROWSER=webkit selects WebKit.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { after, before, test } from 'node:test';

import { build } from 'esbuild';
import * as playwright from 'playwright';

const strings = JSON.parse(
  await readFile(
    resolve(import.meta.dirname, '../../i18n/src/resources/en.json'),
    'utf8'
  )
);
const { outputFiles } = await build({
  stdin: {
    contents: `
      import { Lifetime } from './src/lifetime';
      import { ui, notify } from './src/ui';
      import { platformUI } from './src/platform-ui';
      import { observeNativeDialogs } from '../core/src/mobile/modules/back-coordinator/native-dialogs';
      import * as Dialog from '@radix-ui/react-dialog';
      import { createElement as h, useState } from 'react';
      import { createRoot } from 'react-dom/client';
      // The parts of AFFiNE's Modal that concern focus, keys and scrolling.
      // Peek view keeps Radix from closing it and answers Escape by itself.
      function AppModal({ peek }) {
        const [open, setOpen] = useState(true);
        window.closeAppModal = () => setOpen(false);
        return h(Dialog.Root, { open, onOpenChange: setOpen },
          h(Dialog.Portal, null,
            h(Dialog.Overlay, { style: { position: 'fixed', inset: 0 } },
              h(Dialog.Content, {
                className: 'app-modal',
                'aria-describedby': undefined,
                onEscapeKeyDown: peek ? event => event.preventDefault() : undefined,
                style: { position: 'fixed', inset: '40px 300px auto 40px', height: 200, overflow: 'hidden', transform: 'translateX(0)' },
              },
              h(Dialog.Title, null, 'App'),
              h('div', { id: 'edit', contentEditable: true, suppressContentEditableWarning: true }, 'text')))));
      }
      function openAppModal(peek) {
        const root = document.createElement('div');
        document.body.append(root);
        createRoot(root).render(h(AppModal, { peek }));
        if (peek) document.addEventListener('keydown', event => {
          if (event.key === 'Escape') closeAppModal();
        });
      }
      // A panel whose field belongs to React, and which draws after a while.
      function openReactPanel(ui) {
        function Form() {
          const [text, setText] = useState('');
          return h('label', null, 'Text', h('textarea', {
            name: 'text', value: text, onChange: event => setText(event.target.value),
          }), h('output', null, text));
        }
        return ui.openPanel('React', body => {
          const root = createRoot(body);
          setTimeout(() => root.render(h(Form)), 50);
          return { dispose: () => root.unmount() };
        }, { draft: 'react' });
      }
      const drafts = {
        get: () => localStorage.getItem('drafts'),
        set: value => localStorage.setItem('drafts', value),
        hold: () => () => {},
      };
      Object.assign(window, { notify, observeNativeDialogs, openAppModal, openReactPanel, create(anchor, navigated) {
        const lifetime = new Lifetime();
        return { lifetime, ui: { ...ui(lifetime, anchor, navigated, drafts), ...platformUI(lifetime) } };
      } });`,
    resolveDir: resolve(import.meta.dirname, '..'),
    loader: 'ts',
  },
  bundle: true,
  define: { 'process.env.NODE_ENV': '"production"' },
  format: 'iife',
  write: false,
  plugins: [
    {
      name: 'strings',
      setup(build) {
        build.onResolve({ filter: /^@affine\/i18n$/ }, () => ({
          path: 'i18n',
          namespace: 'strings',
        }));
        build.onLoad({ filter: /.*/, namespace: 'strings' }, () => ({
          contents: `const strings = ${JSON.stringify(strings)};
            export const I18n = new Proxy({}, { get: (_, key) => () => {
              if (!strings[key]) throw Error('Missing string ' + key);
              return strings[key];
            } });`,
        }));
      },
    },
  ],
});

let browser;
let server;
let origin;
before(async () => {
  server = createServer((_, response) => {
    response.setHeader('content-type', 'text/html');
    response.end(`<!doctype html><html lang="en"><meta name="viewport" content="width=device-width"><body style="margin:0">
      <div id="scroller" style="height:100vh;overflow:auto">
        <div style="height:300px"></div>
        <p id="note" contenteditable="true">Hello</p>
        <input id="other" aria-label="Other">
        <div style="height:3000px"></div>
      </div></body></html>`);
  });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  origin = `http://127.0.0.1:${server.address().port}`;
  browser = await playwright[process.env.PANEL_BROWSER ?? 'chromium'].launch();
});
after(async () => {
  await browser?.close();
  server?.close();
});

async function open(t, options) {
  const context = await browser.newContext({
    viewport: { width: 1000, height: 800 },
    ...options,
  });
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  const errors = [];
  page.on('pageerror', error => errors.push(String(error)));
  t.after(() => assert.deepEqual(errors, []));
  await page.goto(origin);
  await page.addScriptTag({ content: outputFiles[0].text });
  await page.evaluate(() => Object.assign(window, create()));
  return page;
}

// What a user can see and press, not only what is in the document.
const onTop = locator =>
  locator.evaluate(element => {
    const box = element.getBoundingClientRect();
    const hit = document.elementFromPoint(
      box.left + box.width / 2,
      box.top + box.height / 2
    );
    return !!hit && element.contains(hit);
  });
const toast = (page, text) =>
  page.locator('.affine-ext-toasts .ext-toast').filter({ hasText: text });
const frames = page =>
  page.evaluate(
    () =>
      new Promise(done =>
        requestAnimationFrame(() => requestAnimationFrame(done))
      )
  );

test('a message survives the panel that sent it and stays on top of a plugin dialog', async t => {
  const page = await open(t);
  await page.evaluate(() => {
    ui.openPanel('Outer', () => ({ dispose() {} }));
    const inner = ui.openPanel('Inner', () => ({ dispose() {} }));
    ui.notify('Card saved');
    inner.close();
  });
  await toast(page, 'Card saved').waitFor({ timeout: 2000 });
  assert(await onTop(toast(page, 'Card saved')));

  await page.evaluate(() => {
    const own = document.createElement('dialog');
    own.id = 'own';
    own.style.cssText =
      'inset:0;width:100vw;height:100vh;max-width:none;max-height:none';
    own.innerHTML = '<button>Inside</button>';
    document.querySelector('#scroller').append(own);
    own.showModal();
    ui.notify('Upload failed', {
      kind: 'error',
      action: { label: 'Retry', run: () => (window.retried = true) },
    });
  });
  await toast(page, 'Upload failed').waitFor();
  assert(await onTop(toast(page, 'Upload failed')));
  assert(await onTop(toast(page, 'Card saved')));
  await page.getByRole('alert').filter({ hasText: 'Upload failed' }).waitFor();
  await toast(page, 'Upload failed')
    .getByRole('button', { name: 'Retry' })
    .click({ timeout: 2000 });
  assert.equal(await page.evaluate(() => window.retried), true);
  assert.equal(await toast(page, 'Upload failed').count(), 0);
  // Closing the plugin's dialog keeps what it did not own.
  await page.evaluate(() => document.querySelector('#own').remove());
  assert(await onTop(toast(page, 'Card saved')));
});

test('messages stack at the end side, keep editor focus and are read out once', async t => {
  const page = await open(t);
  await page.evaluate(() => {
    document.documentElement.dir = 'rtl';
    document.querySelector('#note').focus();
    ui.notify('First');
    ui.notify('دوم', { kind: 'success' });
  });
  const [first, second] = await Promise.all(
    ['First', 'دوم'].map(text => toast(page, text).boundingBox())
  );
  assert(
    first.y + first.height <= second.y || second.y + second.height <= first.y,
    'The messages overlap'
  );
  assert(first.x < 100 && second.x < 100, 'RTL messages belong on the left');
  await page.getByRole('status').filter({ hasText: 'First' }).waitFor();
  assert.equal(await page.getByRole('status').getByText('First').count(), 1);
  await toast(page, 'First').getByRole('button', { name: 'Close' }).click();
  assert.equal(await toast(page, 'First').count(), 0);
  assert.equal(await page.evaluate(() => document.activeElement.id), 'note');
  await page.evaluate(() => lifetime.dispose());
  assert.equal(await page.locator('.ext-toast').count(), 0);
});

test('messages leave the navigation and the buttons of a sheet free on a phone', async t => {
  const page = await open(t, {
    viewport: { width: 390, height: 800 },
    hasTouch: true,
    isMobile: browser.browserType().name() === 'chromium',
  });
  await page.evaluate(() => {
    void ui.confirm('Delete?');
    for (let i = 0; i < 3; i++) {
      ui.notify('Saved ' + i);
    }
  });
  assert(await onTop(page.getByRole('button', { name: 'OK' })));
  const box = await toast(page, 'Saved 2').boundingBox();
  assert(box.y + box.height <= 800 - 62, `Covered: ${JSON.stringify(box)}`);
  assert(box.x >= 0 && box.x + box.width <= 390);
});

// A message moves only when a scroll or a keyboard has come to rest, which
// takes longer on a busy computer.
async function eventually(check) {
  for (const end = Date.now() + 5000; ;) {
    try {
      return await check();
    } catch (error) {
      if (Date.now() > end) {
        throw error;
      }
      await new Promise(done => setTimeout(done, 50));
    }
  }
}

// The controls of the open dialog with any part under a message.
const covered = page =>
  page.evaluate(() => {
    const root = document.querySelector('.affine-ext-toasts');
    const { left, top, right, bottom } = root.getBoundingClientRect();
    const dialog = [...document.querySelectorAll('dialog[open],.app-modal')].at(
      -1
    );
    const view = dialog.getBoundingClientRect();
    return [...dialog.querySelectorAll('button,input')]
      .filter(control => {
        const box = control.getBoundingClientRect();
        return (
          !root.contains(control) &&
          Math.min(box.right, right) > Math.max(box.left, left) &&
          Math.min(box.bottom, bottom, view.bottom) >
            Math.max(box.top, top, view.top)
        );
      })
      .map(control => control.textContent || control.tagName);
  });

for (const [width, height] of [
  [390, 800],
  // The smallest window of the desktop app is 640 wide and 480 high.
  [641, 480],
  [800, 600],
  [1000, 700],
]) {
  test(`messages never lie over the buttons of a dialog at ${width}x${height}`, async t => {
    for (const count of [1, 3]) {
      for (const before of [true, false]) {
        for (const kind of [
          'confirm',
          'long',
          'panel',
          'fullscreen',
          'popover',
        ]) {
          const page = await open(t, { viewport: { width, height } });
          await page.evaluate(
            ({ kind, count, before }) => {
              const messages = () => {
                for (let i = 0; i < count; i++) {
                  ui.notify(
                    `Updates need your approval. Paused until you decide: Board ${i}`,
                    {
                      kind: 'warning',
                      durationMs: null,
                      action: { label: 'Review', run() {} },
                    }
                  );
                }
              };
              if (before) {
                messages();
              }
              if (kind === 'confirm') {
                void ui.confirm('Delete this card?');
              } else if (kind === 'long') {
                void ui.confirm({
                  title: 'Delete this board?',
                  message: 'All of its cards go away with it. '.repeat(12),
                });
              } else {
                ui.openPanel(
                  'Board',
                  el => {
                    el.innerHTML =
                      '<p>Text</p>'.repeat(30) +
                      '<div class="ext-footer"><button>Cancel</button><button>Save</button></div>';
                    return { dispose() {} };
                  },
                  { presentation: kind === 'panel' ? 'dialog' : kind }
                );
              }
              if (!before) {
                messages();
              }
            },
            { kind, count, before }
          );
          await frames(page);
          const name = `${kind}, ${count}, ${before ? 'before' : 'after'}`;
          assert.deepEqual(await covered(page), [], name);
          // At the end of a long text are the buttons that answer it.
          await page.evaluate(() => {
            const dialog = [...document.querySelectorAll('dialog[open]')].at(
              -1
            );
            for (const part of dialog.querySelectorAll('.ext-content')) {
              part.scrollTop = part.scrollHeight;
            }
          });
          await eventually(async () =>
            assert.deepEqual(await covered(page), [], `${name}, scrolled`)
          );
          // A message that nobody sees would be no better.
          assert(await onTop(toast(page, `Board ${count - 1}`)), name);
          await page.context().close();
        }
      }
    }
  });
}

test('a keyboard over a full panel does not hide a message', async t => {
  const page = await open(t, {
    viewport: { width: 390, height: 800 },
    hasTouch: true,
    isMobile: browser.browserType().name() === 'chromium',
  });
  // No engine opens a keyboard on request, so report it as a phone would.
  await page.evaluate(() => {
    const view = Object.assign(new EventTarget(), {
      scale: 1,
      offsetTop: 0,
      height: innerHeight,
    });
    Object.defineProperty(window, 'visualViewport', { value: view });
    window.keyboard = (height, offsetTop) => {
      Object.assign(view, { height, offsetTop });
      view.dispatchEvent(new Event('resize'));
      view.dispatchEvent(new Event('scroll'));
    };
    ui.openPanel(
      'Card',
      el => {
        el.innerHTML =
          '<button>Save</button>' +
          '<input style="display:block;width:100%;height:44px;margin-block-end:8px">'.repeat(
            8
          );
        return { dispose() {} };
      },
      { presentation: 'fullscreen' }
    );
    ui.notify('Not saved', { kind: 'error', durationMs: null });
  });
  // The end of its animation is a reason of its own to look for a place.
  await page.evaluate(() =>
    Promise.all(document.getAnimations().map(one => one.finished))
  );
  await frames(page);
  const message = toast(page, 'Not saved');
  const before = await message.boundingBox();
  assert(before.y > 460, `Not below the fields: ${before.y}`);
  // Android makes the view smaller. iOS also moves it down the page.
  for (const [height, top] of [
    [460, 0],
    [460, 200],
  ]) {
    for (const step of [0.3, 0.7, 1]) {
      await page.evaluate(
        ([height, top]) => keyboard(height, top),
        [800 - (800 - height) * step, top * step]
      );
      await page.waitForTimeout(30);
    }
    await eventually(async () => {
      const { y, height: tall } = await message.boundingBox();
      assert(
        y >= top && y + tall <= top + height,
        `Out of sight at ${y} in ${top} to ${top + height}`
      );
      // There is only room over a field now, and never over a button.
      assert.deepEqual(
        (await covered(page)).filter(name => name !== 'INPUT'),
        []
      );
    });
  }
  await page.evaluate(() => keyboard(800, 0));
  await eventually(async () => assert.deepEqual(await covered(page), []));
});

test('a message changes its place at most once for a scroll', async t => {
  const page = await open(t, { viewport: { width: 800, height: 600 } });
  await page.evaluate(() => {
    ui.openPanel(
      'Board',
      el => {
        // Each row leaves room for the message above and below its button.
        el.innerHTML =
          '<p style="height:200px"><button style="width:100%">Open</button></p>'.repeat(
            20
          );
        return { dispose() {} };
      },
      { presentation: 'fullscreen' }
    );
    ui.notify('Card saved', { durationMs: null });
  });
  await frames(page);
  const places = await page.evaluate(async () => {
    const part = document.querySelector('.ext-content');
    const root = document.querySelector('.affine-ext-toasts');
    const seen = [];
    const look = () => {
      const { left, top } = root.getBoundingClientRect();
      if (seen.at(-1) !== `${left},${top}`) {
        seen.push(`${left},${top}`);
      }
      return new Promise(done => requestAnimationFrame(done));
    };
    await look();
    // On a busy computer a scroll can stall, which is a scroll that has ended.
    let ends = 1;
    let last = performance.now();
    for (let i = 0; i < 80; i++) {
      part.scrollTop += 30;
      if (i % 10 === 9) {
        // As a virtual list does.
        part.append(document.createElement('i'));
      }
      await look();
      const now = performance.now();
      if (now - last > 100) {
        ends++;
      }
      last = now;
    }
    const end = performance.now() + 500;
    while (performance.now() < end) {
      await look();
    }
    return { ends, changes: seen.length - 1, scrolled: part.scrollTop };
  });
  assert(places.scrolled > 2000, `Scrolled ${places.scrolled}`);
  assert(places.changes <= places.ends, JSON.stringify(places));
  await eventually(async () => assert.deepEqual(await covered(page), []));
});

test('a message goes back to its corner when the dialog closes', async t => {
  const page = await open(t, { viewport: { width: 641, height: 480 } });
  await page.evaluate(() => ui.notify('Card saved', { durationMs: null }));
  const settled = () =>
    page.evaluate(async () => {
      await new Promise(done => requestAnimationFrame(done));
      await Promise.all(document.getAnimations().map(one => one.finished));
    });
  await settled();
  const usual = await toast(page, 'Card saved').boundingBox();
  await page.evaluate(() => {
    window.panel = ui.openPanel(
      'Board',
      el => {
        el.innerHTML =
          '<div class="ext-footer"><button>Cancel</button><button>Save</button></div>';
        return { dispose() {} };
      },
      { presentation: 'fullscreen' }
    );
    const footer = document.querySelector('.ext-footer');
    footer.style.cssText = 'position:absolute;inset:auto 10px 10px auto';
  });
  await settled();
  assert.deepEqual(await covered(page), []);
  const moved = await toast(page, 'Card saved').boundingBox();
  assert.notEqual(moved.y, usual.y);
  // Not from under the mouse of someone who is about to press it.
  await toast(page, 'Card saved').hover();
  await page.evaluate(({ x, y }) => {
    const button = document.createElement('button');
    button.textContent = 'Later';
    button.style.cssText = `position:fixed;left:${x + 20}px;top:${y + 10}px`;
    document.querySelector('.ext-footer').append(button);
  }, moved);
  await settled();
  assert.deepEqual(await toast(page, 'Card saved').boundingBox(), moved);
  await page.mouse.move(5, 5);
  await settled();
  assert.deepEqual(await covered(page), []);
  await page.evaluate(() => panel.close());
  await settled();
  assert.deepEqual(await toast(page, 'Card saved').boundingBox(), usual);
});

for (const [reason, act] of [
  ['escape', page => page.keyboard.press('Escape')],
  ['backdrop', page => page.mouse.click(5, 5)],
  [
    'button',
    page =>
      page
        .getByRole('dialog', { name: 'Draft' })
        .getByRole('button', { name: 'Close' })
        .click(),
  ],
  [
    'back',
    page =>
      page.evaluate(() => {
        const entries = [];
        const stop = observeNativeDialogs(entry => {
          entries.push(entry);
          return { dispose: () => entries.splice(entries.indexOf(entry), 1) };
        });
        entries.at(-1).handle();
        stop();
      }),
  ],
]) {
  test(`a panel can ask before closing by ${reason}`, async t => {
    const page = await open(t);
    await page.evaluate(() => {
      window.reasons = [];
      ui.openPanel('Below', () => ({ dispose() {} }));
      window.panel = ui.openPanel('Draft', el => {
        el.innerHTML = '<textarea autofocus>Half a card</textarea>';
        return { dispose() {} };
      });
      panel.onBeforeClose(async reason => {
        reasons.push(reason);
        return ui.confirm({
          title: 'Discard the card?',
          confirmLabel: 'Discard',
          cancelLabel: 'Keep editing',
          danger: true,
          signal: panel.signal,
        });
      });
    });
    const prompt = page.getByRole('alertdialog', { name: 'Discard the card?' });
    await act(page);
    await prompt.waitFor();
    // A dangerous question starts on the harmless answer.
    assert.equal(
      await page.evaluate(() => document.activeElement.textContent),
      'Keep editing'
    );
    await prompt.getByRole('button', { name: 'Keep editing' }).click();
    await prompt.waitFor({ state: 'detached' });
    assert.equal(await page.locator('textarea').inputValue(), 'Half a card');
    assert.equal(
      await page.evaluate(() => document.activeElement.tagName),
      'TEXTAREA'
    );
    await act(page);
    await prompt.getByRole('button', { name: 'Discard' }).click();
    await page.locator('textarea').waitFor({ state: 'detached' });
    assert.deepEqual(await page.evaluate(() => reasons), [reason, reason]);
    assert.equal(await page.getByRole('dialog', { name: 'Below' }).count(), 1);
  });
}

test('a panel that the browser closes without asking opens again to ask', async t => {
  const page = await open(t);
  // Chrome on Android lets a page refuse Back once, then closes the dialog.
  // Send the same events, because no desktop browser does that for Escape.
  await page.evaluate(() => {
    window.reasons = [];
    window.panel = ui.openPanel('Draft', () => ({ dispose() {} }));
    window.answer = false;
    panel.onBeforeClose(reason => {
      reasons.push(reason);
      return answer;
    });
    window.force = () => {
      const dialog = document.querySelector('dialog');
      dialog.dispatchEvent(new Event('cancel'));
      dialog.close();
    };
    force();
  });
  await page.waitForFunction(() => window.reasons.length === 1);
  assert(await page.evaluate(() => !!document.querySelector('dialog:modal')));
  assert(await onTop(page.locator('dialog h3')));
  await page.evaluate(() => {
    window.answer = true;
    force();
  });
  await page.locator('dialog').waitFor({ state: 'detached' });
  assert.deepEqual(await page.evaluate(() => reasons), ['back', 'back']);
});

test('typing goes on under a popover, which follows its place and answers keys', async t => {
  const page = await open(t);
  await page.locator('#note').click();
  await page.keyboard.press('End');
  await page.evaluate(() => {
    window.keys = [];
    window.panel = ui.openPanel(
      'Suggestions',
      el => {
        el.innerHTML = '<button id="pick">Pick</button><input id="inside">';
        el.querySelector('#pick').onclick = () => (window.picked = true);
        return { dispose: () => (window.ended = true) };
      },
      {
        presentation: 'popover',
        anchor: () => document.querySelector('#note').getBoundingClientRect(),
      }
    );
    panel.onKeyDown(event => {
      keys.push(event.key);
      if (event.key === 'ArrowDown' || event.key === 'Enter') {
        event.preventDefault();
      }
    });
    document
      .querySelector('#note')
      .addEventListener('keydown', event => keys.push('note ' + event.key));
  });
  const popover = page.getByRole('dialog', { name: 'Suggestions' });
  await page.keyboard.type(' me');
  await page.keyboard.press('Enter');
  assert.equal(await page.locator('#note').innerText(), 'Hello me');
  assert.deepEqual(await page.evaluate(() => keys), [
    ' ',
    'note  ',
    'm',
    'note m',
    'e',
    'note e',
    'Enter',
  ]);
  const gap = async () => {
    await page.evaluate(() =>
      Promise.all(document.getAnimations().map(item => item.finished))
    );
    await frames(page);
    const [box, note] = await Promise.all([
      popover.boundingBox(),
      page.locator('#note').boundingBox(),
    ]);
    return Math.round(box.y - note.y - note.height);
  };
  const before = await gap();
  assert(before >= 0 && before <= 16, `Not next to its place: ${before}`);
  await page.evaluate(
    () => (document.querySelector('#scroller').scrollTop = 120)
  );
  assert.equal(await gap(), before);
  // Buttons do not take the caret from the note.
  await page.locator('#pick').click();
  assert.equal(await page.evaluate(() => window.picked), true);
  await page.keyboard.type('!');
  assert.equal(await page.locator('#note').innerText(), 'Hello me!');
  // A field does, and closing puts it back where it was.
  await page.locator('#inside').click();
  await page.keyboard.type('x');
  await page.keyboard.press('Escape');
  assert.equal(await popover.count(), 0);
  await page.keyboard.type('?');
  assert.equal(await page.locator('#note').innerText(), 'Hello me!?');
});

test('the caret returns to where it was before the browser reported it', async t => {
  const page = await open(t);
  await page.locator('#note').click();
  await page.keyboard.press('End');
  await page.evaluate(() => {
    ui.openPanel(
      'Card',
      el => {
        el.innerHTML = '<input id="inside">';
        return { dispose() {} };
      },
      { presentation: 'popover' }
    );
    // Browsers send this event late, on a busy page after the focus has moved.
    window.addEventListener(
      'selectionchange',
      event => event.stopImmediatePropagation(),
      true
    );
  });
  await page.keyboard.type(' me');
  await page.locator('#inside').click();
  await page.keyboard.type('x');
  await page.keyboard.press('Escape');
  await page.keyboard.type('?');
  assert.equal(await page.locator('#note').innerText(), 'Hello me?');
});

test('a popover takes the focus only when asked, whatever its fields say', async t => {
  for (const how of ['never', 'option', 'method', 'click']) {
    // Browsers follow the attribute once per page.
    const page = await open(t);
    await page.locator('#note').click();
    await page.keyboard.press('End');
    await page.evaluate(how => {
      window.panel = ui.openPanel(
        'Card',
        el => {
          el.innerHTML = '<input id="inside" autofocus>';
          return { dispose() {} };
        },
        { presentation: 'popover', focus: how === 'option' }
      );
      if (how === 'method') {
        panel.focus();
      }
    }, how);
    if (how === 'click') {
      await page.locator('#inside').click();
    }
    await page.waitForTimeout(150);
    await page.keyboard.type('!');
    const [note, inside] = await Promise.all([
      page.locator('#note').innerText(),
      page.locator('#inside').inputValue(),
    ]);
    assert.deepEqual(
      [how, note, inside],
      how === 'never' ? [how, 'Hello!', ''] : [how, 'Hello', '!']
    );
  }
});

test('a popover closes outside, with Escape, without its place, on navigation and on disable', async t => {
  const page = await open(t);
  await page.evaluate(() => {
    const listeners = new Set();
    window.navigate = () => listeners.forEach(run => run());
    Object.assign(
      window,
      create(
        id => document.getElementById(id) ?? undefined,
        run => {
          listeners.add(run);
          return () => listeners.delete(run);
        }
      )
    );
    window.listening = () => listeners.size;
    window.show = options =>
      ui.openPanel('Card', () => ({ dispose() {} }), {
        presentation: 'popover',
        ...options,
      });
    const block = document.createElement('p');
    block.id = 'block';
    document.querySelector('#scroller').prepend(block);
  });
  const popover = page.getByRole('dialog', { name: 'Card' });
  // A key of the same millisecond may be the one that opened the popover.
  const show = options =>
    page.evaluate(async options => {
      window.panel = show(options);
      await new Promise(done => setTimeout(done, 5));
    }, options);
  await page.locator('#note').focus();
  await show();
  await popover.click({ position: { x: 20, y: 20 } });
  assert.equal(await popover.count(), 1);
  await page.locator('#other').click();
  // It was still there once in WebKit, right after the click.
  await popover.waitFor({ state: 'detached' });
  assert.equal(await page.evaluate(() => document.activeElement.id), 'other');

  await show();
  await page.keyboard.press('Escape');
  await popover.waitFor({ state: 'detached' });

  await show();
  await page.evaluate(() => ui.dismiss(document.querySelector('dialog h3')));
  await popover.waitFor({ state: 'detached' });

  await show();
  await page.evaluate(() => {
    window.reasons = [];
    window.veto = panel.onBeforeClose(reason => {
      reasons.push(reason);
      return false;
    });
  });
  await page.locator('#other').click();
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => reasons.length >= 2);
  assert.equal(await popover.count(), 1);
  assert.deepEqual(await page.evaluate(() => reasons), ['backdrop', 'escape']);
  await page.evaluate(() => navigate());
  assert.equal(await popover.count(), 0);
  assert.equal(await page.evaluate(() => listening()), 0);

  await show({ anchor: { blockId: 'block' } });
  assert.equal(await popover.count(), 1);
  await page.evaluate(() => document.getElementById('block').remove());
  await popover.waitFor({ state: 'detached' });

  await show();
  await page.evaluate(() => lifetime.dispose());
  assert.equal(await popover.count(), 0);
});

test('a popover works inside a dialog and yields to one opened later', async t => {
  const page = await open(t);
  await page.evaluate(() => {
    ui.openPanel('Form', el => {
      el.innerHTML = '<input id="field" autofocus>';
      return { dispose() {} };
    });
    ui.openPanel(
      'Hints',
      el => {
        el.innerHTML = '<button>Use it</button>';
        el.firstChild.onclick = () => (window.used = true);
        return { dispose() {} };
      },
      {
        presentation: 'popover',
        anchor: () => document.querySelector('#field').getBoundingClientRect(),
      }
    );
  });
  await page.keyboard.type('a');
  assert.equal(await page.locator('#field').inputValue(), 'a');
  await page.getByRole('button', { name: 'Use it' }).click({ timeout: 2000 });
  assert.equal(await page.evaluate(() => window.used), true);
  await page.evaluate(() => void ui.confirm('Sure?'));
  await page.keyboard.press('Escape');
  await page.getByRole('alertdialog').waitFor({ state: 'detached' });
  assert.equal(await page.getByRole('dialog', { name: 'Hints' }).count(), 1);
  await page.keyboard.press('Escape');
  assert.equal(await page.getByRole('dialog', { name: 'Hints' }).count(), 0);
  assert.equal(await page.getByRole('dialog', { name: 'Form' }).count(), 1);
});

test('a finger can scroll without closing a popover, and a tap closes it', async t => {
  const page = await open(t, { hasTouch: true });
  await page.evaluate(() => {
    ui.openPanel('Card', () => ({ dispose() {} }), { presentation: 'popover' });
    window.touch = type =>
      document.querySelector('#note').dispatchEvent(
        new PointerEvent(type, {
          pointerType: 'touch',
          bubbles: true,
          composed: true,
        })
      );
    touch('pointerdown');
    touch('pointercancel');
  });
  const popover = page.getByRole('dialog', { name: 'Card' });
  assert.equal(await popover.count(), 1);
  await page.locator('#other').tap();
  assert.equal(await popover.count(), 0);
});

// A popover with a draft that asks before it closes, as the types recommend.
const openDraft = page =>
  page.evaluate(() => {
    window.answers = [];
    window.panel = ui.openPanel(
      'Draft',
      el => {
        el.innerHTML = '<textarea autofocus>Half a card</textarea>';
        return { dispose() {} };
      },
      { presentation: 'popover', focus: true }
    );
    panel.onBeforeClose(async () => {
      const answer = await ui.confirm({
        title: 'Discard the card?',
        confirmLabel: 'Discard',
        cancelLabel: 'Keep editing',
        danger: true,
        signal: panel.signal,
      });
      answers.push(answer);
      return answer;
    });
  });

for (const [name, options, press] of [
  ['a tap', { hasTouch: true }, (page, x, y) => page.touchscreen.tap(x, y)],
  ['a click', {}, (page, x, y) => page.mouse.click(x, y)],
  [
    'a drag',
    {},
    async (page, x, y) => {
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(x + 200, y + 40, { steps: 3 });
      await page.mouse.up();
    },
  ],
]) {
  test(`${name} outside a popover leaves its question open and ready for keys`, async t => {
    const page = await open(t, options);
    const prompt = page.getByRole('alertdialog', { name: 'Discard the card?' });
    const focused = () =>
      page.evaluate(() => document.activeElement.textContent.trim());
    await openDraft(page);
    // Learn where the answers will be: the press may be at the same place.
    await page.keyboard.press('Escape');
    const { x, y, width, height } = await prompt
      .getByRole('button', { name: 'Discard' })
      .boundingBox();
    await page.keyboard.press('Escape');
    await prompt.waitFor({ state: 'detached' });
    await page.evaluate(() => (window.answers = []));
    for (const at of [
      [500, 100],
      [x + width / 2, y + height / 2],
    ]) {
      await press(page, ...at);
      await prompt.waitFor();
      // Longer than any event that can still belong to the press.
      await page.waitForTimeout(700);
      assert.deepEqual(await page.evaluate(() => answers), []);
      assert.equal(await prompt.count(), 1);
      assert.equal(await focused(), 'Keep editing');
      await page.keyboard.press('Enter');
      await prompt.waitFor({ state: 'detached' });
      assert.deepEqual(await page.evaluate(() => answers.splice(0)), [false]);
      assert.equal(await page.locator('textarea').inputValue(), 'Half a card');
      assert.equal(await focused(), 'Half a card');
    }
    await press(page, 500, 100);
    await prompt.getByRole('button', { name: 'Discard' }).click();
    await page.locator('textarea').waitFor({ state: 'detached' });
    assert.deepEqual(await page.evaluate(() => answers), [true]);
  });
}

test('selecting text from inside a panel to outside it does not close it', async t => {
  const page = await open(t);
  await page.evaluate(() => {
    ui.openPanel('Text', el => {
      el.innerHTML = '<p id="words">Some words to select</p>';
      return { dispose() {} };
    });
  });
  const box = await page.locator('#words').boundingBox();
  await page.mouse.move(box.x + 60, box.y + 5);
  await page.mouse.down();
  await page.mouse.move(5, box.y + 5, { steps: 4 });
  await page.mouse.up();
  assert.equal(await page.getByRole('dialog', { name: 'Text' }).count(), 1);
  await page.mouse.click(5, 5);
  assert.equal(await page.getByRole('dialog', { name: 'Text' }).count(), 0);
});

test('the tap that opens a panel does not close it', async t => {
  const page = await open(t, { hasTouch: true });
  await page.evaluate(() => {
    document.querySelector('#note').onpointerup = () =>
      ui.openPanel('Opened', () => ({ dispose() {} }));
  });
  await page.locator('#note').tap({ position: { x: 5, y: 5 } });
  await page.waitForTimeout(700);
  const panel = page.getByRole('dialog', { name: 'Opened' });
  assert.equal(await panel.count(), 1);
  await page.touchscreen.tap(5, 5);
  await panel.waitFor({ state: 'detached' });
});

// Radix moves the focus into its dialog a moment after showing it.
const openApp = async (page, peek) => {
  await page.evaluate(peek => openAppModal(peek), peek);
  await page.waitForFunction(() =>
    document.querySelector('.app-modal')?.contains(document.activeElement)
  );
};

for (const peek of [false, true]) {
  const modal = peek ? 'peek view' : 'an app dialog';
  test(`a popover over ${modal} can be typed in and scrolled`, async t => {
    const page = await open(t);
    await openApp(page, peek);
    await page.locator('#edit').click();
    await page.keyboard.press('End');
    await page.evaluate(() => {
      window.left = [];
      document.addEventListener('focusout', event =>
        left.push(document.querySelector('#edit').contains(event.relatedTarget))
      );
      window.show = focus =>
        ui.openPanel(
          'Card',
          el => {
            el.innerHTML =
              '<input id="inside" autofocus><input id="second"><div style="height:2000px">Long</div>';
            return { dispose() {} };
          },
          { presentation: 'popover', focus }
        );
      show(false);
    });
    const popover = page.getByRole('dialog', { name: 'Card' });
    const app = page.locator('.app-modal');
    // WebKit can answer the test before the page has handled the key.
    const closed = () => popover.waitFor({ state: 'detached', timeout: 2000 });
    const active = () => page.evaluate(() => document.activeElement.id);
    // The page keeps the caret until a field is used.
    await page.keyboard.type('1');
    assert.equal(await page.locator('#edit').innerText(), 'text1');
    await page.locator('#inside').click();
    await page.keyboard.type('abc');
    assert.equal(await page.locator('#inside').inputValue(), 'abc');
    await page.keyboard.press('Tab');
    assert.equal(await active(), 'second');
    assert.equal(await page.locator('#edit').innerText(), 'text1');
    // The editor has to learn that the focus has left it.
    assert.equal(await page.evaluate(() => left[0]), false);
    await page.locator('#inside').hover();
    await page.mouse.wheel(0, 300);
    await page.waitForFunction(
      () => document.querySelector('.ext-popover .ext-content').scrollTop > 0
    );
    await page.keyboard.press('Escape');
    await closed();
    assert.equal(await app.count(), 1);
    await page.keyboard.type('2');
    assert.equal(await page.locator('#edit').innerText(), 'text12');

    await page.evaluate(() => void show(true));
    assert.equal(await active(), 'inside');
    // The editor under the popover: Escape is for the popover first.
    await page.locator('#edit').evaluate(element => element.focus());
    await page.keyboard.press('Escape');
    await closed();
    assert.equal(await app.count(), 1);
    // The same from any other control of the dialog that is below it.
    await page.evaluate(() => {
      const button = document.createElement('button');
      button.id = 'control';
      document.querySelector('.app-modal').append(button);
      void show(false);
      button.focus();
    });
    await page.keyboard.press('Escape');
    await closed();
    assert.equal(await app.count(), 1);
    await page.keyboard.press('Escape');
    await app.waitFor({ state: 'detached' });
  });

  test(`Escape answers a question over ${modal}, not the dialog below`, async t => {
    const page = await open(t);
    await openApp(page, peek);
    const app = page.locator('.app-modal');
    const prompt = page.getByRole('alertdialog', { name: 'Sure?' });
    await app.waitFor();
    for (const blurred of [false, true]) {
      await page.evaluate(blurred => {
        window.answer = undefined;
        void ui.confirm('Sure?').then(value => (window.answer = value));
        if (blurred) {
          document.activeElement.blur();
        }
      }, blurred);
      await prompt.waitFor();
      await page.keyboard.press('Escape');
      await prompt.waitFor({ state: 'detached', timeout: 2000 });
      assert.equal(await page.evaluate(() => window.answer), false);
      assert.equal(await app.count(), 1);
    }
    // What is in a panel still sees the key and can use it first.
    await page.evaluate(() => {
      window.keys = [];
      ui.openPanel('Search', el => {
        el.innerHTML = '<input autofocus>';
        el.firstChild.addEventListener('keydown', event => {
          if (keys.push(event.key) === 1) {
            event.preventDefault();
          }
        });
        return { dispose() {} };
      });
    });
    const panel = page.getByRole('dialog', { name: 'Search' });
    await page.keyboard.press('Escape');
    assert.equal(await panel.count(), 1);
    await page.keyboard.press('Escape');
    assert.equal(await panel.count(), 0);
    assert.deepEqual(await page.evaluate(() => keys), ['Escape', 'Escape']);
    assert.equal(await app.count(), 1);
    await page.keyboard.press('Escape');
    await app.waitFor({ state: 'detached' });
  });
}

test('Escape closes a popover from wherever the user went on working', async t => {
  const page = await open(t);
  await page.evaluate(() => {
    const host = document.createElement('editor-host');
    host.innerHTML = '<p id="block" contenteditable="true">Block</p>';
    // The real editor uses Escape to select the block. It listens here.
    document.addEventListener('keydown', event => {
      if (event.key === 'Escape' && host.contains(event.target)) {
        event.preventDefault();
        window.selected = true;
      }
    });
    document.querySelector('#scroller').prepend(host);
    window.show = () => {
      window.keys = [];
      window.panel = ui.openPanel('Pinned', () => ({ dispose() {} }), {
        presentation: 'popover',
      });
      panel.onBeforeClose(reason => reason !== 'backdrop');
      panel.onKeyDown(event => keys.push(event.key));
    };
  });
  const popover = page.getByRole('dialog', { name: 'Pinned' });
  for (const id of ['#block', '#note', '#other']) {
    await page.evaluate(() => {
      document.activeElement.blur();
      show();
    });
    await page.locator(id).click();
    await page.keyboard.type('a');
    assert.equal(await popover.count(), 1);
    await page.keyboard.press('Escape');
    assert.equal(await popover.count(), 0, `Still open from ${id}`);
    // Other keys stay with the place they were typed in.
    assert.deepEqual(await page.evaluate(() => keys), ['Escape']);
  }
  assert.equal(await page.evaluate(() => window.selected), undefined);

  // A menu or dialog that opened later comes first.
  await page.evaluate(() => {
    show();
    const menu = document.createElement('input');
    menu.id = 'menu';
    menu.onkeydown = event => {
      if (event.key === 'Escape') {
        event.preventDefault();
        menu.remove();
      }
    };
    document.body.append(menu);
    menu.focus();
  });
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('#menu').count(), 0);
  assert.equal(await popover.count(), 1);
  await openApp(page, true);
  await page.locator('#edit').focus();
  await page.keyboard.press('Escape');
  await page.locator('.app-modal').waitFor({ state: 'detached' });
  assert.equal(await popover.count(), 1);
});

test('a popover survives an anchor callback that fails for a moment', async t => {
  const page = await open(t);
  const logged = [];
  page.on('console', message => logged.push(message.text()));
  await page.evaluate(() => {
    window.calls = 0;
    window.broken = () => calls > 3 && calls < 8;
    ui.openPanel('Card', () => ({ dispose() {} }), {
      presentation: 'popover',
      anchor: () => {
        calls++;
        if (broken()) {
          throw new Error('anchor boom');
        }
        return new DOMRect(100, calls < 4 ? 100 : 300, 20, 20);
      },
    });
  });
  const popover = page.getByRole('dialog', { name: 'Card' });
  await page.waitForFunction(() => calls > 20);
  assert((await popover.boundingBox()).y > 300, 'It no longer follows');
  assert.equal(logged.filter(text => text.includes('anchor boom')).length, 1);
  // One that keeps failing has lost its place.
  await page.evaluate(() => (window.broken = () => true));
  await popover.waitFor({ state: 'detached', timeout: 5000 });
  const last = await page.evaluate(() => window.calls);
  await frames(page);
  assert.equal(await page.evaluate(() => window.calls), last);
});

// The caret in the note, and nothing while it is elsewhere. Browsers disagree
// about the selection while a field or a button has the focus.
const caretAnchor = page =>
  page.evaluate(() => {
    window.caret = () => {
      const note = document.querySelector('#note');
      return document.activeElement === note
        ? note.getBoundingClientRect()
        : undefined;
    };
    // The example in the types.
    window.selected = () =>
      getSelection()?.rangeCount
        ? getSelection().getRangeAt(0).getBoundingClientRect()
        : undefined;
    window.draft = (presentation, anchor, focus) => {
      window.log = [];
      window.panel = ui.openPanel(
        'Draft',
        el => {
          el.innerHTML = '<input id="field"><button id="save">Save</button>';
          el.querySelector('#save').onclick = () => log.push('saved');
          return { dispose: () => log.push('disposed') };
        },
        { presentation, anchor: window[anchor], focus }
      );
    };
    window.guard = () =>
      panel.onBeforeClose(async reason => {
        log.push(reason);
        const answer = await ui.confirm({
          title: 'Discard?',
          confirmLabel: 'Discard',
          cancelLabel: 'Keep editing',
          danger: true,
          signal: panel.signal,
        });
        log.push(answer);
        return answer;
      });
  });
const hold = async (page, x, y) => {
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.waitForTimeout(150);
  await page.mouse.up();
};
const middle = async locator => {
  const { x, y, width, height } = await locator.boundingBox();
  return [x + width / 2, y + height / 2];
};

for (const presentation of ['popover', 'dialog']) {
  for (const anchor of ['caret', 'selected']) {
    test(`a ${presentation} at the ${anchor} place keeps its draft while it is in use`, async t => {
      const page = await open(t);
      const field = page.locator('#field');
      const prompt = page.getByRole('alertdialog', { name: 'Discard?' });
      const log = () => page.evaluate(() => window.log.splice(0));
      await caretAnchor(page);
      await page.locator('#note').click();
      await page.evaluate(
        ([presentation, anchor]) => {
          draft(presentation, anchor, true);
          guard();
        },
        [presentation, anchor]
      );
      await page.evaluate(() =>
        Promise.all(document.getAnimations().map(item => item.finished))
      );
      const before = await page.locator('dialog').boundingBox();
      await field.click();
      await page.keyboard.type('Half');
      // An ordinary button, pressed as slowly as people do.
      await hold(page, ...(await middle(page.locator('#save'))));
      await page.waitForTimeout(100);
      assert.deepEqual(await log(), ['saved']);
      await page.evaluate(() => {
        const away = document.createElement('input');
        away.id = 'away';
        away.style.cssText = 'position:fixed;top:20px;left:600px';
        document.body.append(away);
      });
      const outside = await middle(page.locator('#away'));
      for (const [reason, act] of [
        ['escape', () => page.keyboard.press('Escape')],
        [
          'button',
          () =>
            page
              .getByRole('dialog', { name: 'Draft' })
              .getByRole('button', { name: 'Close' })
              .click(),
        ],
        ['backdrop', () => hold(page, 900, 100)],
        // This one gives the focus to something else in the page.
        ['backdrop', () => hold(page, ...outside)],
      ]) {
        await field.focus();
        await act();
        await prompt.waitFor();
        await page.waitForTimeout(100);
        assert.deepEqual(await log(), [reason]);
        await prompt.getByRole('button', { name: 'Keep editing' }).click();
        await prompt.waitFor({ state: 'detached' });
        await page.waitForTimeout(100);
        assert.deepEqual(await log(), [false]);
        assert.equal(await field.inputValue(), 'Half');
      }
      // The selection in the panel is not the place that it belongs to.
      assert.deepEqual(await page.locator('dialog').boundingBox(), before);
      await field.focus();
      await page.keyboard.press('Escape');
      await prompt.getByRole('button', { name: 'Discard' }).click();
      await field.waitFor({ state: 'detached' });
      assert.deepEqual(await log(), ['escape', true, 'disposed']);
    });
  }
}

test('a popover stays under what its plugin or the app opens above it, and then follows its place again', async t => {
  const page = await open(t);
  const popover = page.getByRole('dialog', { name: 'Draft' });
  await caretAnchor(page);
  await page.locator('#note').click();
  await page.evaluate(() => {
    draft('popover', 'caret');
    void ui.confirm('Sure?');
  });
  const prompt = page.getByRole('alertdialog', { name: 'Sure?' });
  await prompt.waitFor();
  await page.waitForTimeout(100);
  assert.equal(await popover.count(), 1);
  await page.keyboard.press('Escape');
  await prompt.waitFor({ state: 'detached' });
  await page.waitForTimeout(100);
  assert.equal(await popover.count(), 1);

  await page.evaluate(() => {
    ui.openPanel(
      'Picker',
      el => ((el.innerHTML = '<input>'), { dispose() {} }),
      {
        presentation: 'popover',
        focus: true,
      }
    );
  });
  await page.waitForTimeout(100);
  assert.equal(await popover.count(), 1);
  await page.keyboard.press('Escape');
  await page.waitForTimeout(100);
  assert.equal(await popover.count(), 1);

  await page.evaluate(() => {
    const menu = document.createElement('div');
    menu.setAttribute('role', 'menu');
    menu.innerHTML = '<button>Item</button>';
    document.body.append(menu);
    menu.firstChild.focus();
  });
  await page.waitForTimeout(100);
  assert.equal(await popover.count(), 1);
  // Work elsewhere in the page still ends it.
  await page.evaluate(() => document.querySelector('#other').focus());
  await popover.waitFor({ state: 'detached' });
});

for (const lower of ['popover', 'dialog']) {
  test(`keys in a ${lower} reach the popover that was opened from it`, async t => {
    const page = await open(t);
    await page.evaluate(lower => {
      window.keys = [];
      ui.openPanel(
        'A',
        el => {
          el.innerHTML = '<input id="field"><input id="second">';
          return { dispose() {} };
        },
        { presentation: lower, focus: true }
      ).focus();
      ui.openPanel('B', () => ({ dispose() {} }), {
        presentation: 'popover',
      }).onKeyDown(event => {
        keys.push(event.key);
        if (event.key === 'ArrowDown') {
          event.preventDefault();
        }
      });
    }, lower);
    const names = () =>
      page.evaluate(() =>
        [...document.querySelectorAll('dialog h3')].map(item => item.innerText)
      );
    await page.keyboard.press('ArrowDown');
    await page.keyboard.type('x');
    assert.equal(await page.locator('#field').inputValue(), 'x');
    await page.keyboard.press('Tab');
    await page.keyboard.type('y');
    await page.keyboard.press('Escape');
    assert.deepEqual(await page.evaluate(() => keys), [
      'ArrowDown',
      'x',
      'Tab',
      'Escape',
    ]);
    assert.deepEqual(await names(), ['A']);
    await page.keyboard.press('Escape');
    assert.deepEqual(await names(), []);
  });
}

test('a field gets the focus back from a panel that stays, whatever is named anew meanwhile', async t => {
  const page = await open(t);
  for (const asks of [false, true])
    for (const by of ['Close', 'the page'])
      for (const part of ['#in', '#around', 'dialog', 'body', 'html']) {
        await page.evaluate(
          ([part, asks]) => {
            const panel = ui.openPanel('Card', element => {
              element.innerHTML = '<p id="around"><input id="in"></p>';
              return { dispose() {} };
            });
            const named = document.querySelector(part);
            const { id } = named;
            window.field = document.querySelector('#in');
            window.finish = () => {
              panel.dispose();
              named.id = id;
            };
            panel.onBeforeClose(() => {
              named.id = 'new';
              return asks ? Promise.resolve(false) : false;
            });
          },
          [part, asks]
        );
        await page.waitForTimeout(150);
        await page.evaluate(() => field.focus());
        if (by === 'Close')
          await page
            .getByRole('dialog', { name: 'Card' })
            .getByRole('button', { name: 'Close' })
            .click();
        else await hold(page, 5, 5);
        await page.waitForTimeout(50);
        assert(
          await page.evaluate(() => document.activeElement === field),
          `${part} by ${by}, asks: ${asks}`
        );
        await page.evaluate(() => finish());
      }
});

test('the editor gets the focus when the button that opened a panel is gone', async t => {
  const page = await open(t);
  for (const gone of ['as the panel closes', 'as it gets the focus back']) {
    await page.evaluate(gone => {
      document.querySelector('editor-host')?.remove();
      const host = document.createElement('editor-host');
      host.tabIndex = -1;
      host.innerHTML = '<button>Edit</button>';
      document.body.append(host);
      const button = host.firstChild;
      button.focus();
      const panel = ui.openPanel('Card', el => {
        el.innerHTML = '<input id="in">';
        return { dispose() {} };
      });
      document.querySelector('#in').focus();
      if (gone.startsWith('as it')) button.onfocus = () => button.remove();
      else button.remove();
      panel.close();
    }, gone);
    await page.waitForTimeout(50);
    assert.equal(
      await page.evaluate(() => document.activeElement.localName),
      'editor-host',
      gone
    );
  }
});

test('Escape goes to a menu of the editor before the popover, and never to the editor', async t => {
  const page = await open(t);
  await openApp(page, true);
  for (const inApp of [false, true]) {
    await page.evaluate(inApp => {
      const host = document.createElement('editor-host');
      host.innerHTML = '<p id="block" contenteditable="true">Block</p>';
      (inApp ? document.querySelector('.app-modal') : document.body).append(
        host
      );
      window.selected = 0;
      document.addEventListener('keydown', event => {
        if (event.key === 'Escape' && host.contains(event.target)) {
          selected++;
        }
      });
      host.firstChild.focus();
      ui.openPanel('Card', () => ({ dispose() {} }), {
        presentation: 'popover',
      });
      // Like the slash menu, which leaves the focus in the text.
      const menu = document.createElement('div');
      menu.id = 'menu';
      document.body.append(menu);
      const controller = new AbortController();
      host.firstChild.addEventListener(
        'keydown',
        event => {
          if (event.key === 'Escape') {
            controller.abort();
            menu.remove();
            event.preventDefault();
            event.stopPropagation();
          }
        },
        { capture: true, signal: controller.signal }
      );
    }, inApp);
    const popover = page.getByRole('dialog', { name: 'Card' });
    const state = async () => [
      await page.locator('#menu').count(),
      await popover.count(),
      await page.evaluate(() => window.selected),
      await page.locator('.app-modal').count(),
    ];
    if (!inApp) {
      await page.evaluate(() => closeAppModal());
      await page.locator('.app-modal').waitFor({ state: 'detached' });
      await page.locator('#block').focus();
    }
    const app = inApp ? 1 : 0;
    await page.keyboard.press('Escape');
    assert.deepEqual(await state(), [0, 1, 0, app]);
    await page.keyboard.press('Escape');
    assert.deepEqual(await state(), [0, 0, 0, app]);
    await page.evaluate(() => document.querySelector('editor-host').remove());
    if (!inApp) {
      await openApp(page, true);
    }
  }
});

// Every way in which a key can still be down when something opens.
const holdKey = async (page, key, repeats = 3) => {
  await page.keyboard.down(key);
  await page.waitForTimeout(100);
  for (let i = 0; i < repeats; i++) {
    await page.keyboard.down(key);
  }
  await page.waitForTimeout(100);
};

for (const key of ['Enter', ' ', 'Escape']) {
  test(`${key === ' ' ? 'Space' : key} that opens a question does not answer it, even when held`, async t => {
    const page = await open(t);
    const prompt = page.getByRole('alertdialog', { name: 'Send?' });
    await page.evaluate(key => {
      window.ask = danger => {
        window.answer = undefined;
        void ui
          .confirm({ title: 'Send?', danger })
          .then(value => (window.answer = value));
      };
      // In the page, in a field of a panel and through the panel itself.
      window.listen = (target, danger) =>
        target.addEventListener(
          'keydown',
          event => event.key === key && ask(danger),
          { once: true }
        );
      window.inside = (shortcut, danger) => {
        const panel = ui.openPanel('Draft', el => {
          el.innerHTML = '<textarea id="field" autofocus></textarea>';
          return { dispose() {} };
        });
        if (shortcut) {
          const once = panel.onKeyDown(event => {
            if (event.key === key) {
              once.dispose();
              // Escape would close the panel as well.
              if (key === 'Escape') event.preventDefault();
              ask(danger);
            }
          });
        } else {
          listen(document.querySelector('#field'), danger);
        }
      };
    }, key);
    for (const danger of [false, true]) {
      for (const start of ['page', 'field', 'panel']) {
        if (key === 'Escape' && start === 'field') continue;
        await page.evaluate(
          ([start, danger]) => {
            if (start === 'page') {
              const note = document.querySelector('#note');
              note.focus();
              listen(note, danger);
            } else {
              inside(start === 'panel', danger);
            }
          },
          [start, danger]
        );
        await holdKey(page, key);
        const where = `${start}, danger ${danger}`;
        assert.equal(await prompt.count(), 1, where);
        await page.keyboard.up(key);
        await page.waitForTimeout(100);
        assert.equal(await prompt.count(), 1, where);
        assert.equal(await page.evaluate(() => window.answer), undefined);
        // The next press counts.
        await page.keyboard.press(key);
        await prompt.waitFor({ state: 'detached' });
        assert.equal(
          await page.evaluate(() => window.answer),
          key !== 'Escape' && !danger
        );
        await page.evaluate(() => document.querySelector('dialog')?.remove());
        await page.evaluate(() => {
          lifetime.dispose();
          Object.assign(window, create());
        });
      }
    }
  });
}

test('a held Enter presses nothing in a panel that opens or comes back', async t => {
  const page = await open(t);
  await page.evaluate(() => {
    window.log = [];
    const button = document.createElement('button');
    button.id = 'open';
    document.body.prepend(button);
    window.on = run => {
      button.onclick = run;
      button.focus();
    };
    window.note = name => value => log.push([name, value]);
  });
  const log = () => page.evaluate(() => window.log.splice(0));
  const closed = () => page.locator('dialog').waitFor({ state: 'detached' });
  for (const [open, name, answer] of [
    [
      () => on(() => ui.confirm('Delete?').then(note('confirm'))),
      'confirm',
      true,
    ],
    [
      () => on(() => ui.quickPick(['One', 'Two']).then(note('pick'))),
      'pick',
      'One',
    ],
    [() => on(() => ui.input('Name', 'x').then(note('input'))), 'input', 'x'],
  ]) {
    await page.evaluate(open);
    await holdKey(page, 'Enter');
    assert.deepEqual(await log(), [], name);
    await page.keyboard.up('Enter');
    await page.keyboard.press('Enter');
    await closed();
    assert.deepEqual(await log(), [[name, answer]]);
  }

  // The answer is given while the key is down, and the panel below returns.
  await page.evaluate(() => {
    ui.openPanel('Card', el => {
      el.innerHTML = '<button autofocus>Delete</button>';
      el.firstChild.onclick = () => {
        log.push('asked');
        void ui.confirm('Delete?').then(note('confirm'));
      };
      return { dispose() {} };
    });
  });
  await page.keyboard.press('Enter');
  await page.getByRole('alertdialog').waitFor();
  await holdKey(page, 'Enter');
  assert.deepEqual(await log(), ['asked', ['confirm', true]]);
  await page.keyboard.up('Enter');
  // A held key still repeats where it was pressed.
  await page.evaluate(() => {
    document.querySelector('dialog').close();
    ui.openPanel('Text', el => {
      el.innerHTML = '<textarea autofocus></textarea>';
      return { dispose() {} };
    });
  });
  await page.locator('textarea').waitFor();
  await holdKey(page, 'Enter');
  await page.keyboard.up('Enter');
  assert.equal(await page.locator('textarea').inputValue(), '\n\n\n\n');
});

test('a list that Enter opened next to the text does not take the held key', async t => {
  const page = await open(t);
  await page.evaluate(() => {
    window.keys = [];
    const field = document.querySelector('#other');
    field.focus();
    field.addEventListener(
      'keydown',
      () =>
        ui
          .openPanel('List', () => ({ dispose() {} }), {
            presentation: 'popover',
          })
          .onKeyDown(event => keys.push(event.key)),
      { once: true }
    );
  });
  await holdKey(page, 'Enter');
  assert.deepEqual(await page.evaluate(() => keys), []);
  await page.keyboard.up('Enter');
  await page.keyboard.press('Enter');
  assert.deepEqual(await page.evaluate(() => keys), ['Enter']);
});

test('the Escape that opens a popover does not close it', async t => {
  const page = await open(t);
  await page.evaluate(() => {
    const field = document.querySelector('#other');
    field.focus();
    field.addEventListener(
      'keydown',
      () =>
        ui.openPanel('Card', () => ({ dispose() {} }), {
          presentation: 'popover',
        }),
      { once: true }
    );
  });
  const popover = page.getByRole('dialog', { name: 'Card' });
  await page.keyboard.press('Escape');
  await page.waitForTimeout(100);
  assert.equal(await popover.count(), 1);
  await page.keyboard.press('Escape');
  assert.equal(await popover.count(), 0);
});

const settled = page =>
  page.evaluate(() =>
    Promise.all(document.getAnimations().map(item => item.finished))
  );

for (const anchor of ['function', 'blockId']) {
  test(`a popover in use keeps following its ${anchor} anchor when that moves under it`, async t => {
    const page = await open(t);
    await page.evaluate(anchor => {
      const scroller = document.querySelector('#scroller');
      const word = document.createElement('span');
      word.id = 'word';
      word.textContent = 'word';
      word.style.marginLeft = '60px';
      scroller.children[0].after(word);
      scroller.scrollTop = 100;
      Object.assign(
        window,
        create(() => word)
      );
      ui.openPanel(
        'Card',
        el => {
          el.innerHTML = `<input id="inside" value="text"><div contenteditable="true" id="rich">${'<p>Line</p>'.repeat(5)}</div>`;
          return { dispose() {} };
        },
        {
          presentation: 'popover',
          focus: true,
          anchor:
            anchor === 'function'
              ? () => word.getBoundingClientRect()
              : { blockId: 'block' },
        }
      );
    }, anchor);
    await settled(page);
    const popover = page.locator('dialog');
    const word = page.locator('#word');
    const gap = async () => {
      const [a, b] = [await word.boundingBox(), await popover.boundingBox()];
      return Math.round(b.y - a.y - a.height);
    };
    const start = await gap();
    assert(start > 0, `Starts ${start} below`);
    for (const field of ['#inside', '#rich']) {
      await page.locator(field).focus();
      if (field === '#rich') {
        await page.keyboard.press('Control+A');
      }
      // A step of a mouse wheel moves the word past the gap.
      for (const top of [40, 100, 60, 0, 50, 100]) {
        await page.evaluate(top => {
          document.querySelector('#scroller').scrollTop = top;
        }, top);
        await frames(page);
        assert.equal(await gap(), start, `${field} at ${top}`);
      }
    }
  });
}

for (const presentation of ['popover', 'dialog']) {
  test(`a ${presentation} does not run after a selection in itself`, async t => {
    const page = await open(t);
    await page.evaluate(() => {
      const range = () =>
        getSelection()?.rangeCount ? getSelection().getRangeAt(0) : undefined;
      let last;
      window.anchors = {
        // The example in the types.
        range: () => range()?.getBoundingClientRect(),
        lastLine: () => Array.from(range()?.getClientRects() ?? []).at(-1),
        end: () => {
          const box = range()?.getBoundingClientRect();
          return box && new DOMRect(box.right, box.bottom, 0, 0);
        },
        block: () =>
          getSelection().anchorNode?.parentElement.getBoundingClientRect(),
        // Read when the selection changes, not once per frame.
        stored: () => last ?? range()?.getBoundingClientRect(),
      };
      document.addEventListener('selectionchange', () => {
        last = range()?.getBoundingClientRect();
      });
    });
    for (const name of ['range', 'lastLine', 'end', 'block', 'stored']) {
      await page.locator('#note').click();
      await page.keyboard.press('Control+A');
      await page.evaluate(
        ([presentation, name]) => {
          window.panel = ui.openPanel(
            'Long',
            el => {
              el.innerHTML = `<div id="text" contenteditable="true">${Array.from({ length: 60 }, (_, i) => `<p>Word${i} and more</p>`).join('')}</div>`;
              return { dispose() {} };
            },
            { presentation, anchor: anchors[name] }
          );
        },
        [presentation, name]
      );
      await settled(page);
      await frames(page);
      const dialog = page.locator('dialog');
      const before = await dialog.boundingBox();
      const same = async what => {
        await frames(page);
        assert.deepEqual(
          await dialog.boundingBox(),
          before,
          `${name}: ${what}`
        );
      };
      await page.getByText('Word1 and').dblclick({ position: { x: 10, y: 8 } });
      await same('select');
      for (let i = 1; i <= 5; i++) {
        await page.mouse.wheel(0, 60);
        await page.waitForTimeout(60);
        await same(`wheel ${i}`);
      }
      assert(
        (await page.evaluate(
          () => document.querySelector('.ext-content').scrollTop
        )) > 100
      );
      for (let i = 0; i < 25; i++) {
        await page.keyboard.press('Shift+ArrowDown');
      }
      await same('extend');
      await page.keyboard.press('Control+A');
      await same('select all');
      await page.keyboard.press('ArrowDown');
      await same('caret');
      await page.evaluate(() => panel.close());
    }
  });
}

test('an anchor that closes its panel is not called again', async t => {
  const page = await open(t);
  for (const presentation of ['popover', 'dialog']) {
    for (const end of ['close', 'stop']) {
      for (const result of ['undefined', 'rectangle', 'error']) {
        // At the first call the panel is not shown yet.
        for (const at of [1, 5]) {
          const what = [presentation, end, result, at].join();
          await page.evaluate(
            ([presentation, end, result, at]) => {
              Object.assign(window, create());
              window.calls = 0;
              window.disposed = 0;
              const mine = lifetime;
              let panel;
              try {
                ui.openPanel(
                  'Card',
                  (_, self) => {
                    panel = self;
                    return { dispose: () => disposed++ };
                  },
                  {
                    presentation,
                    anchor: () => {
                      if (++calls >= at) {
                        end === 'close' ? panel.close() : mine.dispose();
                        if (result === 'error') throw new Error('gone');
                        if (result === 'undefined') return undefined;
                      }
                      return new DOMRect(100, 100 + calls, 20, 20);
                    },
                  }
                );
              } catch (error) {
                if (error.message !== 'gone') throw error;
              }
            },
            [presentation, end, result, at]
          );
          await page.waitForFunction(at => calls >= at, at);
          await page.waitForTimeout(100);
          const state = await page.evaluate(() => [
            calls,
            disposed,
            document.querySelectorAll('dialog').length,
          ]);
          assert.deepEqual(state, [at, 1, 0], what);
        }
      }
    }
  }
  // Nothing of them is left that would answer for a later panel.
  await page.evaluate(() => {
    Object.assign(window, create());
    window.keys = [];
    document.querySelector('#other').focus();
    ui.openPanel('Card', () => ({ dispose() {} }), {
      presentation: 'popover',
    }).onKeyDown(event => keys.push(event.key));
  });
  await page.keyboard.press('a');
  assert.deepEqual(await page.evaluate(() => keys), ['a']);
});

test('a panel whose field closes it when it gets the focus leaves nothing behind', async t => {
  const page = await open(t);
  for (const presentation of ['popover', 'dialog']) {
    await page.evaluate(presentation => {
      window.calls = 0;
      ui.openPanel(
        'Card',
        (el, panel) => {
          el.innerHTML = '<input autofocus>';
          el.firstChild.onfocus = () => panel.close();
          return { dispose() {} };
        },
        {
          presentation,
          focus: true,
          anchor: () => (calls++, new DOMRect(100, 100, 20, 20)),
        }
      );
    }, presentation);
    await page.waitForTimeout(100);
    assert.equal(await page.locator('dialog').count(), 0);
    assert.equal(await page.evaluate(() => calls), 1);
  }
  await page.locator('#other').focus();
  await page.keyboard.type('abc');
  assert.equal(await page.locator('#other').inputValue(), 'abc');
});

test('popovers opened from the same place share its keys, the newest first', async t => {
  const page = await open(t);
  await page.evaluate(() => {
    window.keys = [];
    document.querySelector('#note').focus();
    const popover = (name, uses) => {
      const { ui } = create();
      ui.openPanel(name, () => ({ dispose() {} }), {
        presentation: 'popover',
      }).onKeyDown(event => {
        keys.push(name + event.key);
        if (uses.includes(event.key)) event.preventDefault();
      });
    };
    popover('A', ['ArrowDown', 'x']);
    // One without handlers must not matter either.
    create().ui.openPanel('Status', () => ({ dispose() {} }), {
      presentation: 'popover',
    });
    popover('C', ['x']);
    document.querySelector('#note').addEventListener('keydown', event => {
      keys.push('note' + event.key);
    });
  });
  const keys = () => page.evaluate(() => window.keys.splice(0));
  await page.keyboard.press('ArrowDown');
  assert.deepEqual(await keys(), ['CArrowDown', 'AArrowDown']);
  await page.keyboard.press('x');
  assert.deepEqual(await keys(), ['Cx']);
  await page.keyboard.press('y');
  assert.deepEqual(await keys(), ['Cy', 'Ay', 'notey']);
  assert.match(await page.locator('#note').innerText(), /^[^x]*y[^x]*$/);
  // Escape closes one at a time.
  for (const left of [2, 1, 0]) {
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('dialog').count(), left);
  }
  assert.deepEqual(
    (await keys()).filter(key => !key.startsWith('note')),
    ['CEscape', 'AEscape']
  );
});

for (const over of ['the page', 'a dialog']) {
  test(`reading a message leaves a popover over ${over} at its place`, async t => {
    const page = await open(t);
    await caretAnchor(page);
    for (const anchor of ['selected', 'caret']) {
      await page.evaluate(over => {
        Object.assign(window, create());
        if (over === 'a dialog') {
          ui.openPanel('Below', el => {
            el.append(document.querySelector('#note').cloneNode(true));
            const [below] = [...document.querySelectorAll('#note')].slice(-1);
            document.querySelector('#scroller #note').id = 'hidden';
            window.restore = () =>
              (document.querySelector('#hidden').id = 'note');
            below.id = 'note';
            return { dispose: () => restore() };
          });
        }
      }, over);
      await page.locator('#note').click();
      await page.evaluate(anchor => {
        draft('popover', anchor);
        ui.notify('Upload failed for a file', {
          kind: 'error',
          durationMs: null,
        });
      }, anchor);
      await settled(page);
      const popover = page.getByRole('dialog', { name: 'Draft' });
      const before = await popover.boundingBox();
      const text = page.locator('.ext-toast-text');
      await text.dblclick({ position: { x: 20, y: 12 } });
      await page.waitForTimeout(150);
      assert.match(
        await page.evaluate(() => String(getSelection())),
        /^Upload\s*$/
      );
      assert.deepEqual(await popover.boundingBox(), before, anchor);
      await page.evaluate(() => lifetime.dispose());
    }
  });
}

test('a panel takes the focus when its mount asks for it', async t => {
  for (const presentation of ['popover', 'dialog']) {
    const page = await open(t);
    await page.locator('#note').click();
    await page.evaluate(presentation => {
      ui.openPanel(
        'Card',
        (el, panel) => {
          el.innerHTML = '<input id="inside">';
          panel.focus();
          return { dispose() {} };
        },
        { presentation }
      );
    }, presentation);
    await page.waitForTimeout(100);
    await page.keyboard.type('x');
    assert.equal(await page.locator('#inside').inputValue(), 'x');
    assert.equal(await page.locator('#note').innerText(), 'Hello');
  }
});

test('the time of a message stands still while the window is hidden', async t => {
  const page = await open(t);
  // No engine hides a page on request, so report it as a browser would.
  await page.evaluate(() => {
    window.hide = value => {
      Object.defineProperty(document, 'hidden', {
        value,
        configurable: true,
      });
      document.dispatchEvent(new Event('visibilitychange'));
    };
    ui.notify('Before', { kind: 'error', durationMs: 1500 });
    hide(true);
    ui.notify('During', { kind: 'error', durationMs: 1500 });
  });
  await page.waitForTimeout(2500);
  const shown = await page.evaluate(async () => {
    const start = performance.now();
    hide(false);
    const times = {};
    while (Object.keys(times).length < 2 && performance.now() - start < 5000) {
      const text = document.querySelector('.ext-toast-list')?.innerText ?? '';
      for (const name of ['Before', 'During']) {
        if (!text.includes(name)) {
          times[name] ??= performance.now() - start;
        }
      }
      await new Promise(done => setTimeout(done, 20));
    }
    return times;
  });
  for (const name of ['Before', 'During']) {
    assert(shown[name] > 1200 && shown[name] < 3000, JSON.stringify(shown));
  }
});

for (const [width, height] of [
  [1000, 800],
  [390, 800],
  [800, 360],
]) {
  test(`every message is seen when many arrive at ${width}x${height}`, async t => {
    const page = await open(t, { viewport: { width, height } });
    const seen = await page.evaluate(async () => {
      const visible = new Set();
      const count = 25;
      for (let i = 1; i <= count; i++) {
        ui.notify(`File ${i} failed`, { kind: 'error', durationMs: 700 });
      }
      const texts = () =>
        [...document.querySelectorAll('.ext-toast-text')].filter(text => {
          const { left, top, width, height } = text.getBoundingClientRect();
          const hit = document.elementFromPoint(
            left + width / 2,
            top + height / 2
          );
          return text.contains(hit);
        });
      const first = texts().map(text => text.textContent);
      const list = document.querySelector('.ext-toast-list');
      const share = list.getBoundingClientRect().height / innerHeight;
      const end = performance.now() + 30_000;
      while (list.childElementCount && performance.now() < end) {
        texts().forEach(text => visible.add(text.textContent));
        await new Promise(done => setTimeout(done, 30));
      }
      return {
        first,
        share,
        visible: visible.size,
        left: list.childElementCount,
      };
    });
    assert(seen.first.includes('File 25 failed'), JSON.stringify(seen.first));
    assert(seen.share < 0.7, `Covers ${seen.share} of the window`);
    assert.deepEqual([seen.visible, seen.left], [25, 0]);
  });
}

test('a message out of view returns when its result changes', async t => {
  const page = await open(t);
  await page.evaluate(() => {
    window.first = ui.notify('Importing', { durationMs: null });
    for (let i = 0; i < 20; i++) {
      ui.notify(`Other ${i}`, { durationMs: null });
    }
  });
  assert.equal(await onTop(toast(page, 'Importing')), false);
  await page.evaluate(() => first.update('Import failed', { kind: 'error' }));
  assert(await onTop(toast(page, 'Import failed')));
  // A dialog that opens takes the messages along, still at the newest.
  await page.evaluate(() => {
    ui.openPanel('Later', () => ({ dispose() {} }));
    ui.notify('Newest');
  });
  assert(await onTop(toast(page, 'Newest')));
});

test('fullscreen fills the window and auto becomes a sheet on a phone', async t => {
  const page = await open(t);
  const show = presentation =>
    page.evaluate(presentation => {
      window.panel?.close();
      window.panel = ui.openPanel('Large', () => ({ dispose() {} }), {
        presentation,
      });
      const dialog = document.querySelector('dialog');
      return Promise.all(
        dialog.getAnimations().map(item => item.finished)
      ).then(() => {
        const { x, y, width, height } = dialog.getBoundingClientRect();
        return [x, y, width, height].map(Math.round);
      });
    }, presentation);
  assert.deepEqual(await show('fullscreen'), [0, 0, 1000, 800]);
  const [x, , width] = await show('auto');
  assert(x > 0 && width < 600);
  await page.setViewportSize({ width: 390, height: 700 });
  const sheet = await show('auto');
  assert.deepEqual([sheet[0], sheet[2]], [0, 390]);
  assert.equal(sheet[1] + sheet[3], 700);
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('dialog').count(), 0);
});

test('keys in a picker that searches wait for the new items', async t => {
  const page = await open(t);
  /** Open a picker with old items, and search for something else in it. */
  const search = async () => {
    await page.evaluate(() => {
      window.answers = [];
      window.picked = 'nothing yet';
      ui.quickPick(() => new Promise(resolve => answers.push(resolve))).then(
        value => (window.picked = value)
      );
    });
    await answer(1, 'Old 1', 'Old 2');
    await page.getByRole('button', { name: 'Old 2' }).waitFor();
    await page.keyboard.type('new');
  };
  const answer = async (count, ...items) => {
    await page.waitForFunction(count => answers.length === count, count);
    await page.evaluate(
      items => answers.at(-1)(items.map(label => ({ label, value: label }))),
      items
    );
  };
  const picked = value =>
    page.waitForFunction(value => window.picked === value, value);
  const press = async (...keys) => {
    for (const key of keys) await page.keyboard.press(key);
  };
  const focused = () =>
    page.evaluate(
      () => document.activeElement.textContent || document.activeElement.type
    );

  await search();
  await press('Enter');
  await answer(2, 'New 1', 'New 2');
  await picked('New 1');

  await search();
  await press('ArrowDown', 'ArrowDown', 'ArrowDown', 'ArrowUp', 'Enter');
  await answer(2, 'New 1', 'New 2', 'New 3');
  await picked('New 2');

  await search();
  await press('ArrowDown');
  assert.equal(await focused(), 'search');
  await answer(2, 'New 1', 'New 2');
  await page.waitForFunction(
    () => document.activeElement.textContent === 'New 1'
  );
  await press('ArrowDown', 'Enter');
  await picked('New 2');

  // They were for what the field said then.
  await search();
  await press('Enter');
  await page.keyboard.type('er');
  await answer(2, 'Newer 1');
  await page.getByRole('button', { name: 'Newer 1' }).waitFor();
  await frames(page);
  assert.equal(await page.evaluate(() => picked), 'nothing yet');
  await press('Enter');
  await picked('Newer 1');

  // Nothing found, and then something else.
  await search();
  await press('ArrowDown', 'Enter');
  await answer(2);
  await page.getByRole('status').filter({ hasText: 'No matches' }).waitFor();
  assert.equal(await focused(), 'search');
  await page.keyboard.type('er');
  await answer(3, 'Newer 1');
  await page.getByRole('button', { name: 'Newer 1' }).waitFor();
  await frames(page);
  assert.equal(await page.evaluate(() => picked), 'nothing yet');
  await press('Escape');
  await picked(undefined);

  // Before the first items there is nothing that Enter could mean.
  await page.evaluate(() => {
    window.answers = [];
    window.picked = 'nothing yet';
    ui.quickPick(() => new Promise(resolve => answers.push(resolve))).then(
      value => (window.picked = value)
    );
  });
  await press('Enter');
  await answer(1, 'Old 1');
  await page.getByRole('button', { name: 'Old 1' }).waitFor();
  await frames(page);
  assert.equal(await page.evaluate(() => picked), 'nothing yet');
});

test('a sandbox exchanges messages, cannot reach the app and ends with its plugin', async t => {
  const page = await open(t);
  const result = await page.evaluate(async () => {
    localStorage.secret = 'x';
    const sandbox = ui.createSandbox({
      allow: 'fullscreen',
      html: `<script>
        const tryTo = run => { try { return String(run()); } catch (error) { return error.name; } };
        addEventListener('message', ({ data, ports: [port] }) => {
          if (data?.type !== 'connect') return;
          port.onmessage = ({ data }) => port.postMessage({
            echo: data,
            origin: self.origin,
            parent: tryTo(() => parent.document.title),
            storage: tryTo(() => localStorage.secret),
          });
        });
      </script>`,
    });
    const answer = new Promise(done => {
      sandbox.port.onmessage = ({ data }) => done(data);
    });
    // Sent before the frame is even in the page.
    sandbox.port.postMessage('hello');
    document.body.append(sandbox.frame);
    await sandbox.ready;
    const reply = await answer;
    window.sandbox = sandbox;
    return { reply, sandbox: sandbox.frame.sandbox.value };
  });
  assert.deepEqual(result, {
    reply: {
      echo: 'hello',
      origin: 'null',
      parent: 'SecurityError',
      storage: 'SecurityError',
    },
    sandbox: 'allow-scripts',
  });
  await page.evaluate(() => lifetime.dispose());
  assert.equal(await page.locator('iframe').count(), 0);
  const ended = await page.evaluate(async () => {
    const { ui, lifetime } = create();
    const { ready } = ui.createSandbox({ html: '' });
    lifetime.dispose();
    return ready.catch(error => error.code);
  });
  assert.equal(ended, 'disposed');
});

test('a sandbox filled after it was attached still receives its port', async t => {
  const page = await open(t);
  const received = await page.evaluate(async () => {
    const { frame, port } = ui.createSandbox();
    document.body.append(frame);
    // The browser reports the empty first document as loaded.
    await new Promise(done => setTimeout(done, 100));
    frame.srcdoc = `<script>
      addEventListener('message', event => event.ports[0].postMessage('ready'));
    </script>`;
    return new Promise(done => {
      port.onmessage = ({ data }) => done(data);
      setTimeout(() => done('lost'), 2000);
    });
  });
  assert.equal(received, 'ready');
});

test('typed text is back after a reload, in plain fields and in those of React', async t => {
  const page = await open(t);
  const reload = async () => {
    await page.reload();
    await page.addScriptTag({ content: outputFiles[0].text });
    await page.evaluate(() => Object.assign(window, create()));
  };
  const plain = () =>
    page.evaluate(() => {
      ui.openPanel(
        'Plain',
        body => {
          body.append(
            Object.assign(document.createElement('textarea'), { name: 'text' })
          );
          return { dispose() {} };
        },
        { draft: 'plain' }
      );
    });
  const react = () => page.evaluate(() => void openReactPanel(ui));
  const field = page.locator('dialog textarea');
  const note = page.locator('.ext-draft [role=status]');
  for (const show of [plain, react]) {
    await show();
    await field.click();
    await page.keyboard.type('Half a thought');
    assert.equal(await note.count(), 0);
    await reload();
    await show();
    await note.filter({ hasText: 'Your unsaved text is back.' }).waitFor();
    assert.equal(await field.inputValue(), 'Half a thought');
    await field.press('End');
    await page.keyboard.type(', and more');
    await page.keyboard.press('Escape');
    await field.waitFor({ state: 'detached' });
    await show();
    await note.waitFor();
    assert.equal(await field.inputValue(), 'Half a thought, and more');
    if (show === react) {
      assert.equal(
        await page.locator('output').textContent(),
        'Half a thought, and more'
      );
    }
    await page.getByRole('button', { name: 'Start over' }).click();
    assert.equal(await field.inputValue(), '');
    assert.equal(await note.count(), 0);
    assert(await field.evaluate(node => node === document.activeElement));
    await reload();
    await show();
    await field.waitFor();
    assert.equal(await field.inputValue(), '');
    await reload();
  }
});
