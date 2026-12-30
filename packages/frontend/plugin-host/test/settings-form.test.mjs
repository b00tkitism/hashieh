import 'fake-indexeddb/auto';

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

import { Window } from 'happy-dom';

import { createHost, fixture, id, memory } from './host-fixture.mjs';
import { loadModule, Y } from './load-module.mjs';

const texts = JSON.parse(
  await readFile(
    new URL('../../i18n/src/resources/en.json', import.meta.url),
    'utf8'
  )
);
const t = new Proxy(
  {},
  {
    get: (_, key) => options =>
      texts[key].replace(/{{(\w+)}}/g, (_, name) => options[name]),
  }
);

const schema = {
  type: 'object',
  required: ['size', 'token', 'day'],
  properties: {
    name: { type: 'string', title: 'Name' },
    size: {
      type: 'integer',
      title: 'Size',
      description: 'How many cards',
      minimum: 1,
      maximum: 9,
      default: 5,
    },
    ratio: { type: 'number' },
    code: { type: 'string', pattern: '^[a-z]+$' },
    order: {
      enum: ['asc', 'desc'],
      enumNames: ['Oldest first', 'Newest first'],
    },
    token: { type: 'string', format: 'secret', title: 'Token' },
    tint: { type: 'string', format: 'color' },
    day: { type: 'string', format: 'date', default: '2026-01-01' },
    notes: { type: 'string', format: 'multiline' },
    rules: { type: 'array', items: { type: 'number' } },
  },
};

const capabilities = ['storage', 'workspace.write'];
async function start({ storage = memory(), given = schema, ...rest } = {}) {
  const host = createHost({ storage });
  await host.load([
    {
      ...fixture(
        id,
        {
          capabilities,
          contributes: { settings: { $ref: './settings.json' } },
          ...rest,
        },
        { activate: ctx => ctx }
      ),
      schema: given,
    },
  ]);
  await host.start();
  return host;
}

async function open(t_, host) {
  const { default: React, act, createElement } = await import('react');
  const window = new Window();
  const { document } = window;
  const previous = { window: globalThis.window, document: globalThis.document };
  Object.assign(globalThis, {
    window,
    document,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  // It looks once, while it loads, at what the browser can do.
  const { createRoot } = await import('react-dom/client');
  const notices = [];
  const { SettingsForm } = await loadModule(
    '../src/settings-form.tsx',
    { React, window, document },
    {
      react: React,
      '@affine/i18n': { I18n: t, useI18n: () => t },
      './ui': { notify: text => notices.push(text) },
    }
  );
  const element = document.createElement('div');
  document.body.append(element);
  const root = createRoot(element);
  const { schema } = host.entries.get(id).source;
  await act(async () =>
    root.render(createElement(SettingsForm, { runtime: host, id, schema }))
  );
  t_.after(async () => {
    await act(async () => root.unmount());
    Object.assign(globalThis, previous);
    window.close();
  });
  const setting = key => element.querySelector(`[data-setting="${key}"]`);
  const control = key => setting(key)?.querySelector('input, select, textarea');
  const settle = () =>
    act(async () => {
      await new Promise(resolve => setTimeout(resolve, 20));
    });
  await settle();
  // The form reads again what is stored, which can take longer than settle().
  const shows = async (key, state) => {
    for (let i = 0; i < 100 && !state.test(control(key).placeholder); i++) {
      await settle();
    }
  };
  return {
    // Not the elements themselves, which are too much to print on a failure.
    focused: () =>
      document.activeElement?.closest('[data-setting]')?.dataset.setting,
    element,
    settle,
    shows,
    notices,
    setting,
    control,
    problem: key =>
      document.getElementById(
        control(key).getAttribute('aria-describedby')?.split(' ')[0]
      )?.textContent,
    async type(key, value) {
      const field = control(key);
      const { set } = Object.getOwnPropertyDescriptor(
        Object.getPrototypeOf(field),
        'value'
      );
      await act(async () => {
        set.call(field, value);
        field.dispatchEvent(
          new window.Event(field.tagName === 'SELECT' ? 'change' : 'input', {
            bubbles: true,
          })
        );
      });
    },
    async press(target) {
      await act(async () => target.click());
      await settle();
    },
    async save() {
      await act(async () =>
        element
          .querySelector('form')
          .dispatchEvent(
            new window.Event('submit', { bubbles: true, cancelable: true })
          )
      );
      await settle();
    },
  };
}

test('a wrong value gets a message at its field, which gets the focus', async t_ => {
  const host = await start();
  await (await host.activate(id)).secrets.set('token', 'known');
  const form = await open(t_, host);
  const { control, problem } = form;
  assert.equal(control('size').min, '1');
  assert.equal(control('size').max, '9');
  await form.type('name', 'Cards');
  await form.type('size', '12');
  await form.type('code', 'A1');
  await form.type('rules', '[1, "two"]');
  await form.save();
  assert.equal(host.settings(id).name, undefined);
  assert.equal(form.focused(), 'size');
  assert.equal(control('size').getAttribute('aria-invalid'), 'true');
  assert.equal(problem('size'), 'Enter 9 or less');
  assert.match(problem('code'), /expected format/);
  assert.match(problem('rules'), /1 must be number/);
  assert.equal(control('name').getAttribute('aria-invalid'), null);

  await form.type('size', '');
  assert.equal(control('size').getAttribute('aria-invalid'), null);
  // The description stays with the field.
  assert.equal(problem('size'), 'How many cards');
  assert.equal(form.focused(), 'size');
  await form.type('code', 'abc');
  await form.type('rules', '[1,');
  await form.save();
  assert.equal(form.focused(), 'rules');
  assert.equal(problem('rules'), 'Enter valid JSON');
  await form.type('rules', '[1]');
  await form.save();
  const { name, size, code, rules } = host.settings(id);
  assert.deepEqual([name, size, code, rules], ['Cards', 5, 'abc', [1]]);
  assert.deepEqual(form.notices, ['Settings saved']);
});

test('fields fit their formats', async t_ => {
  const host = await start();
  const { control, setting } = await open(t_, host);
  assert.deepEqual(
    ['name', 'size', 'token', 'tint', 'day', 'notes'].map(
      key => control(key).type
    ),
    ['text', 'number', 'password', 'color', 'date', 'textarea']
  );
  assert.deepEqual(
    [...control('order').options].slice(1).map(option => option.textContent),
    ['Oldest first', 'Newest first']
  );
  assert.match(setting('tint').textContent, /Not set/);
  const { settings } = await host.activate(id);
  settings.set('tint', '#ff0000');
  for (const [key, value] of [
    ['tint', 'red'],
    ['day', '2026-02-31'],
    ['day', 'soon'],
  ]) {
    assert.throws(() => settings.set(key, value), { code: 'invalid' });
  }
});

test('a text with several lines from before keeps them', async t_ => {
  const host = await start();
  const { settings } = await host.activate(id);
  settings.set('name', 'one\ntwo');
  const { control } = await open(t_, host);
  assert.equal(control('name').tagName, 'TEXTAREA');
  assert.equal(control('name').value, 'one\ntwo');
});

test('a secret goes to ctx.secrets and never back into the page', async t_ => {
  const storage = memory();
  const host = await start({ storage });
  const { secrets, settings } = await host.activate(id);
  await secrets.delete('token');
  const form = await open(t_, host);
  await form.save();
  assert.equal(form.focused(), 'token');
  assert.match(form.problem('token'), /needs a value/);
  await form.type('token', 'hunter2');
  await form.save();
  assert.equal(await secrets.get('token'), 'hunter2');
  assert.equal(form.control('token').value, '');
  await form.shows('token', /Saved/);
  assert.match(form.control('token').placeholder, /Saved/);
  assert(!form.element.outerHTML.includes('hunter2'));
  assert(!storage.keys().some(key => storage.getItem(key).includes('hunter2')));
  assert(!Object.hasOwn(host.settings(id), 'token'));
  // Saving something else keeps it.
  await form.type('name', 'Cards');
  await form.save();
  assert.equal(await secrets.get('token'), 'hunter2');

  for (const use of [
    () => settings.get('token'),
    () => settings.set('token', 'x'),
    () => settings.set('token', 'x', 'workspace'),
    () => settings.onDidChange('token', () => {}),
    () => host.save(id, { ...host.settings(id), token: 'x' }),
  ]) {
    assert.throws(use, { code: 'invalid', message: /secrets/ });
  }

  // Another tab, or the plugin itself.
  await secrets.delete('token');
  await form.shows('token', /Not set/);
  await form.save();
  assert.match(form.control('token').placeholder, /Not set/);
  assert.match(form.problem('token'), /needs a value/);
});

test('the form says when others have the settings of a newer version', async t_ => {
  const host = await start({ given: { ...schema, required: ['size'] } });
  await host.activate(id);
  const rootYDoc = new Y.Doc();
  host.binding.set({
    id: 'shared',
    rootYDoc,
    docCollection: {
      docs: new Map(),
      slots: { docListUpdated: { subscribe: () => ({ unsubscribe() {} }) } },
    },
  });
  t_.after(() => host.binding.set());
  const text = texts['com.affine.plugins.workspace-settings-newer'];
  const form = await open(t_, host);
  const toggle = () => form.press(form.element.querySelector('label > input'));
  await toggle();
  assert(!form.element.textContent.includes(text));
  await toggle();
  const saved = rootYDoc.getMap('plugin-settings');
  saved.set(`${id}@2:size`, 7);
  // Those of the user have nothing to do with others.
  assert(!form.element.textContent.includes(text));
  await toggle();
  assert(form.element.textContent.includes(text));
  await form.type('size', '3');
  await form.save();
  assert.equal(host.settings(id, true).size, 3);
  assert.equal(saved.get(`${id}@2:size`), 7);
});

for (const settingsVersion of [1, 2])
  for (const apart of [true, false])
    test(`the form saves no setting that nobody touched (format ${settingsVersion}, ${apart ? 'apart' : 'in turns'})`, async t_ => {
      const given = {
        type: 'object',
        required: ['strict', 'note'],
        properties: {
          strict: { type: 'boolean' },
          note: { type: 'string' },
          label: { type: 'string' },
        },
      };
      const member = async (clientID, version) => {
        const host = await start({ given, settingsVersion: version });
        const ctx = await host.activate(id);
        const rootYDoc = new Y.Doc();
        // At a conflict the higher one wins.
        rootYDoc.clientID = clientID;
        host.binding.set({
          id: 'shared',
          rootYDoc,
          docCollection: {
            docs: new Map(),
            slots: {
              docListUpdated: { subscribe: () => ({ unsubscribe() {} }) },
            },
          },
        });
        t_.after(() => host.binding.set());
        return { host, ctx, doc: rootYDoc };
      };
      const one = await member(2, settingsVersion);
      const other = await member(1, 1);
      const sync = () => {
        Y.applyUpdate(one.doc, Y.encodeStateAsUpdate(other.doc));
        Y.applyUpdate(other.doc, Y.encodeStateAsUpdate(one.doc));
      };
      const form = await open(t_, one.host);
      await form.press(form.element.querySelector('label > input'));
      await form.type('label', 'x');
      await form.save();
      assert.deepEqual(form.notices, [
        texts['com.affine.plugins.settings-saved'],
      ]);
      assert.deepEqual(
        [...one.doc.getMap('plugin-settings').keys()],
        [`${id}@${settingsVersion}:label`]
      );
      // The plugin gets what the form shows, and can save as well.
      assert.equal(one.ctx.settings.get('strict', 'workspace'), false);
      assert.equal(one.ctx.settings.get('note', 'workspace'), '');
      one.ctx.settings.set('label', 'y', 'workspace');
      if (!apart) {
        sync();
      }
      other.ctx.settings.set('strict', true, 'workspace');
      other.ctx.settings.set('note', 'z', 'workspace');
      sync();
      assert.deepEqual(one.host.settings(id, true), {
        strict: true,
        note: 'z',
        label: 'y',
      });
    });

test('a required text that may not be empty has to be entered', async t_ => {
  const host = await start({
    given: {
      type: 'object',
      required: ['key', 'on'],
      properties: {
        key: { type: 'string', minLength: 1 },
        on: { type: 'boolean', default: true },
      },
    },
  });
  await host.activate(id);
  assert.deepEqual(host.settings(id), { on: true });
  const form = await open(t_, host);
  await form.save();
  assert.match(form.problem('key'), /needs a value/);
  await form.type('key', 'k');
  await form.save();
  assert.deepEqual(host.settings(id), { on: true, key: 'k' });
});

test('an empty field gives a setting its default back, also a later one', async t_ => {
  const given = initial => ({
    type: 'object',
    properties: { size: { type: 'integer', default: initial } },
  });
  const host = await start({ given: given(5) });
  await host.activate(id);
  host.save(id, { size: 7 });
  const form = await open(t_, host);
  await form.type('size', '');
  await form.save();
  assert.deepEqual(form.notices, [texts['com.affine.plugins.settings-saved']]);
  assert.deepEqual(host.settings(id), { size: 5 });
  assert.deepEqual(host.preferences.device(id).entries().settings, {});
});

test('an emptied text is saved as an empty text, which the user may mean', async t_ => {
  const greeting = { type: 'string', default: 'Hi' };
  const host = await start({
    given: { type: 'object', properties: { greeting } },
  });
  await host.activate(id);
  host.save(id, { greeting: 'Hello' });
  const form = await open(t_, host);
  await form.type('greeting', '');
  await form.save();
  assert.deepEqual(form.notices, [texts['com.affine.plugins.settings-saved']]);
  assert.deepEqual(host.settings(id), { greeting: '' });
});

test('a secret can be cleared, and is not offered for the workspace', async t_ => {
  const optional = { ...schema, required: ['size'] };
  const host = await start({ given: optional });
  const { secrets } = await host.activate(id);
  await secrets.set('token', 'known');
  host.binding.set({
    id: 'shared',
    rootYDoc: new Y.Doc(),
    docCollection: {
      docs: new Map(),
      slots: { docListUpdated: { subscribe: () => ({ unsubscribe() {} }) } },
    },
  });
  t_.after(() => host.binding.set());
  const form = await open(t_, host);
  const clear = form.setting('token').querySelector('button');
  assert.equal(clear.getAttribute('aria-label'), 'Clear Token');
  await form.press(clear);
  assert.equal(await secrets.get('token'), 'known');
  assert.match(form.control('token').placeholder, /Not set/);
  await form.press(form.element.querySelector('label > input'));
  assert(!form.setting('token'));
  assert(form.setting('name'));
});

test('a value from before it was a secret is hidden and dropped', async () => {
  const storage = memory();
  const { token, ...properties } = schema.properties;
  const plain = {
    type: 'object',
    properties: { ...properties, token: { type: 'string' } },
  };
  const old = await start({ storage, given: plain });
  (await old.activate(id)).settings.set('token', 'hunter2');
  const host = await start({ storage });
  assert(!Object.hasOwn(host.settings(id), 'token'));
  (await host.activate(id)).settings.set('name', 'Cards');
  assert(!storage.keys().some(key => storage.getItem(key).includes('hunter2')));
  assert.equal(token.format, 'secret');
});

test('a secret needs storage, and has no default', async () => {
  const reason = async options => {
    const host = await start(options);
    return host.entries.get(id).reason;
  };
  assert.match(await reason({ capabilities: [] }), /storage capability/);
  const token = { type: 'string', format: 'secret', default: 'x' };
  assert.match(
    await reason({ given: { type: 'object', properties: { token } } }),
    /without a default/
  );
});
