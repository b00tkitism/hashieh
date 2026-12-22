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
