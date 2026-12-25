import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createHost, fixture, id, memory } from './host-fixture.mjs';
import { uiFixture } from './ui-fixture.mjs';

/** What a device keeps between two starts of the app. */
function device() {
  let saved = null;
  let full = false;
  const holds = new Set();
  return {
    holds,
    get saved() {
      return JSON.parse(saved ?? '{}');
    },
    set full(value) {
      full = value;
    },
    drafts: {
      get: () => saved,
      set(value) {
        if (full) {
          throw new DOMException('full', 'QuotaExceededError');
        }
        saved = value;
      },
      hold(label) {
        holds.add(label);
        return () => holds.delete(label);
      },
    },
  };
}

async function start(t, kept) {
  const app = await uiFixture(undefined, kept.drafts);
  t.after(app.dispose);
  const { document, ui, window } = app;
  const open = ({ note = '', key = 'note:1', draw } = {}) => {
    const heard = [];
    const panel = ui.openPanel(
      'Note',
      body => {
        const field = ui.controls.textarea('Note', note);
        field.addEventListener('input', () => heard.push(field.value));
        const secret = document.createElement('input');
        secret.type = 'password';
        secret.setAttribute('aria-label', 'Key');
        body.append(field, secret);
        draw?.(body);
        return { dispose: () => body.replaceChildren() };
      },
      { draft: key }
    );
    const dialog = [...document.querySelectorAll('dialog')].at(-1);
    return {
      dialog,
      heard,
      panel,
      body: dialog.querySelector('.ext-content'),
      field: dialog.querySelector('textarea'),
      secret: dialog.querySelector('[type=password]'),
      message: () => dialog.querySelector('.ext-draft span')?.textContent,
      discard: () => dialog.querySelector('.ext-draft button').click(),
    };
  };
  const type = (field, value) => {
    field.value = value;
    field.dispatchEvent(new window.Event('input', { bubbles: true }));
  };
  const escape = dialog =>
    dialog.dispatchEvent(new window.Event('cancel', { cancelable: true }));
  return { ...app, open, type, escape };
}

test('text that was not saved is back after a reload', async t => {
  const kept = device();
  const first = await start(t, kept);
  const { field, secret, message } = first.open({ note: 'old' });
  assert.equal(message(), undefined);
  first.type(field, 'old and new');
  first.type(secret, 'hidden');
  assert(!JSON.stringify(kept.saved).includes('hidden'));

  // The page is gone without an event. The next one has only the device.
  const second = await start(t, kept);
  const again = second.open({ note: 'old' });
  assert.equal(again.field.value, 'old and new');
  assert.deepEqual(again.heard, ['old and new'], 'the plugin hears of it');
  assert.equal(again.message(), 'Your unsaved text is back.');
  assert.equal(second.open({ note: 'old', key: 'note:2' }).field.value, 'old');
});

test('only the plugin ends a draft, not the ways to leave a panel', async t => {
  const kept = device();
  const { open, type, escape, ui, lifetime } = await start(t, kept);
  const leave = {
    escape: ({ dialog }) => escape(dialog),
    button: ({ dialog }) => dialog.querySelector('.ext-close').click(),
    dispose: ({ panel }) => panel.dispose(),
  };
  for (const [name, close] of Object.entries(leave)) {
    const panel = open();
    type(panel.field, name);
    close(panel);
    assert(panel.panel.signal.aborted, name);
    assert.equal(open().field.value, name);
  }
  for (const close of [
    ({ panel }) => panel.close(),
    ({ body }) => ui.dismiss(body),
  ]) {
    const panel = open();
    type(panel.field, 'saved');
    close(panel);
    assert(panel.panel.signal.aborted);
    assert.deepEqual(kept.saved, {});
    assert.equal(open().field.value, '');
  }
  const last = open();
  type(last.field, 'update');
  lifetime.dispose();
  assert.equal(kept.saved['note:1'].values.Note, 'update');
});

test('a person can start over, and typing the old text again ends the draft', async t => {
  const kept = device();
  const { document, open, type } = await start(t, kept);
  type(open({ note: 'old' }).field, 'new');
  const again = open({ note: 'old' });
  again.discard();
  assert.equal(again.field.value, 'old');
  assert.equal(again.message(), undefined);
  assert.equal(document.activeElement, again.field);
  assert.deepEqual(kept.saved, {});
  type(again.field, 'newer');
  type(again.field, 'old');
  assert.deepEqual(kept.saved, {});
});

test('the message says when the saved text is another one now', async t => {
  const { open, type } = await start(t, device());
  type(open({ note: 'old' }).field, 'mine');
  const again = open({ note: 'theirs' });
  assert.equal(again.field.value, 'mine');
  assert.match(again.message(), /has changed since/);
  assert.equal(
    again.dialog.querySelector('.ext-draft q').textContent,
    'theirs'
  );
  again.discard();
  assert.equal(again.field.value, 'theirs');
});

test('the message stays until the draft is over, also after more typing', async t => {
  const { open, type } = await start(t, device());
  const reopen = note => {
    const panel = open({ note });
    return { ...panel, leave: () => panel.panel.dispose() };
  };
  const first = reopen('old');
  type(first.field, 'mine');
  first.leave();
  const second = reopen('theirs');
  type(second.field, 'mine!');
  second.leave();
  const third = reopen('theirs');
  assert.equal(third.field.value, 'mine!');
  assert.match(third.message(), /has changed since/);
  // Their text was taken, and then changed again.
  type(third.field, 'theirs');
  type(third.field, 'theirs, too');
  third.leave();
  const fourth = reopen('theirs');
  assert.equal(fourth.message(), 'Your unsaved text is back.');
  fourth.discard();
  type(fourth.field, 'new');
  fourth.leave();
  assert.equal(reopen('theirs').message(), 'Your unsaved text is back.');
  const long = reopen('x'.repeat(1000));
  assert.equal(
    long.dialog.querySelector('.ext-draft q').textContent,
    'x'.repeat(300) + '…'
  );
});

test('another window that saves does not take the text of this one', async t => {
  const kept = device();
  const { open, type, escape, window } = await start(t, kept);
  const mine = open({ note: 'old' });
  type(mine.field, 'mine');
  const other = open({ note: 'old' });
  type(other.field, 'theirs');
  other.panel.close();
  assert.deepEqual(kept.saved, {});

  // The plugin refuses to save it here, and then the page may reload.
  mine.field.dispatchEvent(new window.Event('submit', { bubbles: true }));
  assert.equal(kept.saved['note:1'].values.Note, 'mine');
  open({ note: 'old' }).panel.close();
  assert.deepEqual(kept.saved, {});
  escape(mine.dialog);
  const again = open({ note: 'theirs' });
  assert.equal(again.field.value, 'mine');
  assert.match(again.message(), /has changed since/);

  // A window without new text leaves the draft of another one alone.
  again.discard();
  const idle = open({ note: 'theirs' });
  type(again.field, 'newer');
  escape(idle.dialog);
  assert.equal(kept.saved['note:1'].values.Note, 'newer');
  again.panel.close();
  assert.deepEqual(kept.saved, {}, 'nothing is kept after a save');
});

test('a select hears of its draft as of a choice', async t => {
  const { document, open, type } = await start(t, device());
  const heard = [];
  const draw = body => {
    const select = document.createElement('select');
    select.name = 'color';
    for (const name of ['red', 'blue']) {
      const option = document.createElement('option');
      option.value = name;
      select.append(option);
    }
    select.addEventListener('change', () => heard.push(select.value));
    body.append(select);
  };
  const first = open({ draw });
  type(first.dialog.querySelector('select'), 'blue');
  first.panel.dispose();
  assert.deepEqual(heard, []);
  const again = open({ draw });
  assert.equal(again.dialog.querySelector('select').value, 'blue');
  assert.deepEqual(heard, ['blue']);
});

test('fields that are drawn later or again keep their text', async t => {
  const kept = device();
  const { ui, open, type } = await start(t, kept);
  const more = (body, value = '') => {
    const field = ui.controls.field('More');
    field.value = value;
    body.append(field);
    return field;
  };
  const settle = () => new Promise(resolve => setTimeout(resolve, 50));
  const first = open();
  const field = more(first.body);
  await settle();
  type(field, 'later');
  // Drawn again with what is in it now, which is still not saved.
  field.remove();
  const drawn = more(first.body, 'later');
  await settle();
  type(first.field, 'note');
  assert.deepEqual(kept.saved['note:1'].values, {
    Note: 'note',
    More: 'later',
  });
  drawn.remove();

  const second = open();
  type(second.field, 'other');
  assert.equal(kept.saved['note:1'].values.More, 'later');
  const late = more(second.body);
  await settle();
  assert.equal(late.value, 'later');
  second.panel.dispose();

  // Two fields come back at once, and one of them was changed by others.
  let body;
  ui.openPanel(
    'Note',
    element => {
      body = element;
      return { dispose() {} };
    },
    { draft: 'note:1' }
  );
  const note = ui.controls.textarea('Note', 'theirs');
  body.append(note);
  more(body);
  await settle();
  assert.equal(note.value, 'other');
  const { values, from } = kept.saved['note:1'];
  assert.deepEqual(values, { Note: 'other', More: 'later' });
  assert.equal(from.Note, '');
  assert.match(body.textContent, /has changed since/);
});

test('a question for one line keeps it too', async t => {
  const kept = device();
  const { document, ui, type, escape } = await start(t, kept);
  const ask = () => {
    const answer = ui.input('Name', 'old', { draft: 'name' });
    const dialog = [...document.querySelectorAll('dialog')].at(-1);
    return { answer, dialog, field: dialog.querySelector('.ext-field') };
  };
  const first = ask();
  type(first.field, 'typed');
  escape(first.dialog);
  assert.equal(await first.answer, null);
  const second = ask();
  assert.equal(second.field.value, 'typed');
  second.dialog.querySelector('form').requestSubmit();
  assert.equal(await second.answer, 'typed');
  assert.deepEqual(kept.saved, {});
  const third = ask();
  assert.equal(third.field.value, 'old');
  type(third.field, 'no');
  [...third.dialog.querySelectorAll('.ext-footer button')][0].click();
  assert.equal(await third.answer, null);
  assert.deepEqual(kept.saved, {});
});

test('the app asks while the device refuses to keep a draft', async t => {
  t.mock.method(console, 'warn', () => {});
  const kept = device();
  const { open, type } = await start(t, kept);
  const { field, panel } = open();
  kept.full = true;
  type(field, 'a');
  type(field, 'ab');
  assert.deepEqual([...kept.holds], ['Note']);
  kept.full = false;
  type(field, 'abc');
  assert.equal(kept.holds.size, 0);
  type(field, 'x'.repeat(600_000));
  assert.equal(kept.holds.size, 1);
  panel.dispose();
  assert.equal(kept.holds.size, 0);
});

test('the oldest drafts make room for new ones', async t => {
  let now = 1;
  t.mock.method(Date, 'now', () => now++);
  const kept = device();
  const { open, type } = await start(t, kept);
  for (let i = 0; i < 32; i++) {
    const { field, panel } = open({ key: `note:${i}` });
    type(field, 'text');
    panel.dispose();
  }
  const keys = Object.keys(kept.saved);
  assert.equal(keys.length, 30);
  assert(!keys.includes('note:1'));
  assert(keys.includes('note:31'));
});

test('drafts belong to one plugin and go with its data', async () => {
  const storage = memory();
  const host = createHost({ storage });
  await host.load([fixture(id)]);
  const { preferences } = host;
  const drafts = preferences.draftStorage(id);
  drafts.set('{"a":1}');
  assert.equal(preferences.draftStorage('org.other').get(), null);
  assert.equal(drafts.get(), '{"a":1}');
  preferences.clearDeviceData(id);
  assert.equal(drafts.get(), null);
});
