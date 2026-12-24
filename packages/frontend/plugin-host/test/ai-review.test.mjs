import assert from 'node:assert/strict';
import { test } from 'node:test';

import { loadModule } from './load-module.mjs';
import { uiFixture } from './ui-fixture.mjs';

test('trusted proposal review shows exact escaped content, focuses rejection and ignores synthetic approval', async context => {
  const fixture = await uiFixture();
  context.after(fixture.dispose);
  const { window, document, HTMLElement } = fixture;
  const { presentAIReview } = await loadModule(
    '../src/ai-review.ts',
    { window, document, HTMLElement },
    {
      '@affine/i18n': {
        I18n: new Proxy({}, { get: (_target, key) => () => String(key) }),
      },
    }
  );
  let confirmed = 0;
  let rejected = 0;
  let listener;
  let subscriptions = 0;
  const initial = {
    id: 'proposal',
    status: 'reviewing',
    owner: { id: 'example.plugin', version: '1.0.0', name: 'Plugin' },
    summary: 'Review text',
    document: { id: 'doc', title: 'Document' },
    expiresAt: Date.now() + 300_000,
  };
  const before = '<script>alert("not executable")</script>\nسلام';
  const after = 'Hello 🌏\nمرحبا';
  const panel = presentAIReview(
    initial,
    {
      document: initial.document,
      summary: initial.summary,
      changes: [{ target: 'block', before, after }],
    },
    {
      confirm: async () => {
        confirmed++;
      },
      reject: () => {
        rejected++;
      },
      subscribe(callback) {
        listener = callback;
        subscriptions++;
        return () => {
          subscriptions--;
        };
      },
    }
  );
  context.after(() => panel.dispose());
  const dialog = document.querySelector('dialog');
  assert.equal(
    dialog.getAttribute('aria-label'),
    'com.affine.plugins.ai.review'
  );
  assert(dialog.textContent.includes('example.plugin · 1.0.0'));
  assert(dialog.textContent.includes('Document (doc)'));
  assert.deepEqual(
    [...dialog.querySelectorAll('pre')].map(element => element.textContent),
    [before, after]
  );
  assert.equal(dialog.querySelector('script'), null);
  assert.equal(dialog.querySelector('pre').dir, 'auto');
  const [reject, apply] = dialog.querySelectorAll('.ext-options button');
  assert(document.activeElement === reject, 'Reject receives initial focus');
  apply.click();
  assert.equal(confirmed, 0);
  listener({ ...initial, status: 'stale' });
  assert.equal(apply.disabled, true);
  assert.equal(
    dialog.querySelector('[role=status]').textContent,
    'com.affine.plugins.ai.status.stale'
  );
  reject.click();
  assert.equal(rejected, 1);
  assert.equal(subscriptions, 0);
  assert(
    !document.querySelector('dialog'),
    'Review panel is removed after rejection'
  );
});

test('review Escape respects composition and closes as rejection without applying', async context => {
  const fixture = await uiFixture();
  context.after(fixture.dispose);
  const { window, document, HTMLElement } = fixture;
  const { presentAIReview } = await loadModule(
    '../src/ai-review.ts',
    { window, document, HTMLElement },
    {
      '@affine/i18n': {
        I18n: new Proxy({}, { get: (_target, key) => () => String(key) }),
      },
    }
  );
  let rejected = 0;
  const panel = presentAIReview(
    {
      id: 'proposal',
      status: 'reviewing',
      owner: { id: 'plugin', name: 'Plugin', version: '1.0.0' },
      summary: 'Change',
      document: { id: 'doc', title: 'Document' },
      expiresAt: Date.now() + 5000,
    },
    {
      document: { id: 'doc', title: 'Document' },
      summary: 'Change',
      changes: [],
    },
    {
      confirm: async () => assert.fail('Escape must not apply'),
      reject: () => {
        rejected++;
      },
      subscribe: () => () => {},
    }
  );
  context.after(() => panel.dispose());
  const dialog = document.querySelector('dialog');
  dialog.dispatchEvent(
    new window.KeyboardEvent('keydown', {
      key: 'Escape',
      isComposing: true,
      cancelable: true,
    })
  );
  assert(dialog.isConnected);
  dialog.dispatchEvent(
    new window.KeyboardEvent('keydown', { key: 'Escape', cancelable: true })
  );
  await new Promise(resolve => setTimeout(resolve, 0));
  assert(!document.querySelector('dialog'), 'Escape closes the review panel');
  assert.equal(rejected, 1);
});

async function present(context, preview, controls = {}) {
  const fixture = await uiFixture();
  context.after(fixture.dispose);
  const { window, document, HTMLElement } = fixture;
  const { presentAIReview } = await loadModule(
    '../src/ai-review.ts',
    { window, document, HTMLElement },
    {
      '@affine/i18n': {
        I18n: new Proxy({}, { get: (_target, key) => () => String(key) }),
      },
    }
  );
  const initial = {
    id: 'proposal',
    status: 'reviewing',
    owner: { id: 'plugin', name: 'Plugin', version: '1.0.0' },
    summary: preview.summary,
    expiresAt: Date.now() + 300_000,
  };
  let listener;
  const panel = presentAIReview(initial, preview, {
    confirm: async () => {},
    reject() {},
    subscribe(callback) {
      listener = callback;
      return () => {};
    },
    ...controls,
  });
  context.after(() => panel.dispose());
  const dialog = document.querySelector('dialog');
  return {
    document,
    dialog,
    show: state => listener({ ...initial, ...state }),
    status: () => dialog.querySelector('[role=status]').textContent,
    buttons: () => [...dialog.querySelectorAll('.ext-options button')],
  };
}

test('a review of several notes names each one, and what is added or removed', async context => {
  const { dialog } = await present(context, {
    summary: 'Tidy',
    documents: [
      {
        document: { id: 'a', title: 'First' },
        changes: [
          {
            type: 'block.delete',
            target: 'block',
            label: '<b>old</b>',
            before: { text: 'old' },
            after: null,
          },
        ],
      },
      {
        document: { id: 'b', title: 'Second' },
        changes: [{ target: 'block', before: 'x', after: 'y' }],
      },
    ],
  });
  assert.deepEqual(
    [...dialog.querySelectorAll('.ext-ai-details h3')].map(
      item => item.textContent
    ),
    ['First (a)', 'Second (b)']
  );
  assert.equal(
    dialog.querySelector('legend').textContent,
    'com.affine.plugins.ai.remove: <b>old</b>'
  );
  assert.equal(dialog.querySelector('b'), null);
  assert.equal(
    dialog.querySelectorAll('fieldset')[0].querySelectorAll('pre').length,
    1
  );
});

test('an offline Apply says so and can be repeated, and Undo is there while it works', async context => {
  let undoable = true;
  const page = await present(
    context,
    {
      document: { id: 'a', title: 'First' },
      summary: 'Change',
      changes: [],
    },
    { canUndo: () => undoable, undo: async () => {} }
  );
  const [, apply] = page.buttons();
  page.show({ status: 'reviewing', notice: 'offline' });
  assert.equal(page.status(), 'com.affine.plugins.ai.notice.offline');
  assert.equal(apply.disabled, false);
  assert.equal(page.buttons().length, 2);
  page.show({ status: 'applied' });
  const [close, , undo] = page.buttons();
  assert.equal(undo.textContent, 'com.affine.plugins.ai.undo');
  undo.focus();
  undoable = false;
  page.show({ status: 'applied' });
  assert.equal(page.buttons().length, 2);
  assert(page.document.activeElement === close, 'The focus stays inside');
});

test('a failure after notes were changed says so and offers Undo, any other does not', async context => {
  let undoable = false;
  const page = await present(
    context,
    {
      document: { id: 'a', title: 'First' },
      summary: 'Change and send',
      changes: [],
      details: [{ label: 'To', value: 'Ann' }],
    },
    { canUndo: () => undoable, undo: async () => {} }
  );
  page.show({ status: 'failed' });
  assert.equal(page.status(), 'com.affine.plugins.ai.status.failed');
  assert.equal(page.buttons().length, 2);
  undoable = true;
  page.show({ status: 'failed', notice: 'incomplete' });
  assert.equal(page.status(), 'com.affine.plugins.ai.notice.incomplete');
  const [, apply, undo] = page.buttons();
  assert.equal(apply.disabled, true);
  assert.equal(undo.textContent, 'com.affine.plugins.ai.undo');
});

test('an action shows its details as text and has its own wording', async context => {
  const { dialog, buttons, status } = await present(context, {
    summary: 'Send a message',
    details: [{ label: 'To', value: '<img src=x onerror=alert(1)>' }],
  });
  assert.equal(
    dialog.getAttribute('aria-label'),
    'com.affine.plugins.ai.review-action'
  );
  assert.equal(status(), 'com.affine.plugins.ai.action.reviewing');
  assert.equal(dialog.querySelector('dt').textContent, 'To');
  assert.equal(
    dialog.querySelector('dd').textContent,
    '<img src=x onerror=alert(1)>'
  );
  assert.equal(dialog.querySelector('img'), null);
  assert.equal(buttons()[1].textContent, 'com.affine.plugins.ai.confirm');
});
