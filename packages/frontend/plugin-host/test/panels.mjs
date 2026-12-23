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
      Object.assign(window, { notify, observeNativeDialogs, create(anchor, navigated) {
        const lifetime = new Lifetime();
        return { lifetime, ui: { ...ui(lifetime, anchor, navigated), ...platformUI(lifetime) } };
      } });`,
    resolveDir: resolve(import.meta.dirname, '..'),
    loader: 'ts',
  },
  bundle: true,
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
  const show = options =>
    page.evaluate(options => void (window.panel = show(options)), options);
  await page.locator('#note').focus();
  await show();
  await popover.click({ position: { x: 20, y: 20 } });
  assert.equal(await popover.count(), 1);
  await page.locator('#other').click();
  assert.equal(await popover.count(), 0);
  assert.equal(await page.evaluate(() => document.activeElement.id), 'other');

  await show();
  await page.keyboard.press('Escape');
  assert.equal(await popover.count(), 0);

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
