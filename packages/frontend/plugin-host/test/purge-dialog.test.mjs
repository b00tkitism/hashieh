import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

import { loadModule } from './load-module.mjs';
import { uiFixture } from './ui-fixture.mjs';

const texts = JSON.parse(
  await readFile(
    new URL('../../i18n/src/resources/en.json', import.meta.url),
    'utf8'
  )
);
const I18n = new Proxy(
  { language: 'en' },
  {
    get: (own, key) =>
      own[key] ??
      ((options = {}) =>
        texts[key].replace(/{{(\w+)}}/g, (_, name) => options[name])),
  }
);

const nothing = {
  shared: 0,
  settings: 0,
  own: 0,
  records: 0,
  notes: 0,
  files: 0,
  fileBytes: 0,
  bytes: 0,
  left: [],
};

async function open(t, answer) {
  const fixture = await uiFixture();
  const { window, document } = fixture;
  const previous = globalThis.document;
  globalThis.document = document;
  const { openPluginData } = await loadModule(
    '../src/purge-dialog.ts',
    {
      ...fixture,
      HTMLElement: window.HTMLElement,
    },
    { '@affine/i18n': { I18n } }
  );
  t.after(() => {
    globalThis.document = previous;
    fixture.dispose();
  });
  const calls = [];
  const session = new AbortController();
  const host = {
    binding: {
      session: session.signal,
      require: () => ({
        docCollection: {
          meta: {
            getDocMeta: id => (id === 'secret' ? {} : { title: `Note ${id}` }),
          },
        },
      }),
    },
    updates: 0,
    update() {
      this.updates++;
    },
    async pluginData(id, options) {
      calls.push(options);
      options.onProgress(1, 4);
      return answer(options);
    },
  };
  openPluginData(host, 'org.example.cards', 'Cards');
  const settle = () => new Promise(resolve => setTimeout(resolve, 20));
  await settle();
  const panel = document.querySelector('.affine-ext-panel');
  return {
    host,
    calls,
    session,
    settle,
    panel,
    document,
    accept: panel.querySelector('.ext-accept'),
    field: panel.querySelector('input'),
    status: () => panel.querySelector('[role="status"]').textContent,
    async type(value) {
      const field = panel.querySelector('input');
      field.value = value;
      field.dispatchEvent(new window.Event('input', { bubbles: true }));
    },
    async submit() {
      panel
        .querySelector('form')
        .dispatchEvent(
          new window.Event('submit', { bubbles: true, cancelable: true })
        );
      await settle();
    },
  };
}

test('data is shown first and deleted only after its name was typed', async t => {
  const data = {
    ...nothing,
    shared: 1200,
    notes: 2,
    records: 5,
    files: 1,
    fileBytes: 2_100_000,
    bytes: 34_000,
    left: [{ id: 'a', reason: 'denied' }],
  };
  const page = await open(t, ({ remove }) =>
    remove ? { ...data, left: [] } : data
  );
  const { panel, accept, calls, host } = page;
  assert.equal(calls[0].remove, false);
  assert.match(panel.textContent, /1,200/);
  assert.match(panel.textContent, /2\.1 MB/);
  assert.match(panel.textContent, /34 kB/);
  assert.match(panel.textContent, /Note a \(no permission\)/);
  assert.match(panel.textContent, /cannot be undone/);
  // Rows without anything are left out.
  assert.doesNotMatch(panel.textContent, /Your own synced values/);
  assert.equal(accept.disabled, true);
  await page.type('Card');
  await page.submit();
  assert.equal(calls.length, 1);
  await page.type(' cards ');
  assert.equal(accept.disabled, false);
  await page.submit();
  assert.equal(calls[1].remove, true);
  assert.match(page.status(), /was deleted/);
  assert.equal(accept.hidden, true);
  assert.equal(host.updates, 1);
  await page.submit();
  assert.equal(calls.length, 2);
});

test('a plugin without data has nothing to delete', async t => {
  const left = Array.from({ length: 25 }, (_, index) => ({
    id: index ? String(index) : 'secret',
    reason: 'missing',
  }));
  const page = await open(t, () => ({ ...nothing, left }));
  assert.match(page.status(), /Nothing of this plugin/);
  assert.equal(page.accept.hidden, true);
  assert.equal(page.field.closest('label').hidden, true);
  assert.match(page.panel.textContent, /Untitled \(not on this device yet\)/);
  assert.match(page.panel.textContent, /and 5 more/);
});

test('a failed deletion says why and can be repeated', async t => {
  let fails = true;
  const page = await open(t, ({ remove }) => {
    if (remove && fails) {
      throw new Error('Workspace closed');
    }
    return { ...nothing, shared: 1, bytes: 10 };
  });
  await page.type('Cards');
  await page.submit();
  assert.match(page.status(), /Workspace closed/);
  assert.equal(page.accept.disabled, false);
  fails = false;
  await page.submit();
  assert.match(page.status(), /was deleted/);
});

test('someone who may not delete the data reads why', async t => {
  let code = 'permission_denied';
  const page = await open(t, ({ remove }) => {
    if (remove) {
      throw Object.assign(new Error('technical'), { code });
    }
    return { ...nothing, shared: 1, bytes: 10 };
  });
  await page.type('Cards');
  await page.submit();
  assert.match(page.status(), /Only an owner or admin/);
  code = 'offline';
  await page.submit();
  assert.match(page.status(), /nothing was deleted/);
});

test('a slow server is no failure', async t => {
  const answer = Promise.withResolvers();
  const data = { ...nothing, shared: 1, bytes: 10 };
  const page = await open(t, ({ remove, onWaiting }) => {
    if (!remove) {
      return data;
    }
    onWaiting();
    return answer.promise;
  });
  await page.type('Cards');
  await page.submit();
  assert.match(page.status(), /has not answered yet/);
  assert.equal(page.accept.disabled, true);
  answer.resolve(data);
  await page.settle();
  assert.match(page.status(), /was deleted/);
});

test('closing the dialog stops the work', async t => {
  const page = await open(t, () => new Promise(() => {}));
  assert.match(page.status(), /1 of 4/);
  const [{ signal }] = page.calls;
  assert.equal(signal.aborted, false);
  const [cancel] = page.panel.querySelectorAll('.ext-footer button');
  cancel.click();
  assert.equal(signal.aborted, true);
  assert.equal(page.document.querySelector('.affine-ext-panel'), null);
});

test('changing workspaces after counting cannot delete the new workspace data', async t => {
  const ui = await open(t, () => ({ ...nothing, shared: 1 }));
  await ui.type('Cards');
  assert.equal(ui.accept.disabled, false);
  ui.session.abort();
  await ui.submit();
  assert.equal(ui.calls.length, 1);
  assert.equal(ui.calls[0].signal.aborted, true);
  assert.equal(ui.document.querySelector('.affine-ext-panel'), null);
});
