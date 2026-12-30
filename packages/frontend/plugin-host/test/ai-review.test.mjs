import assert from 'node:assert/strict';
import { test } from 'node:test';

import { loadModule } from './load-module.mjs';
import { i18n, uiFixture } from './ui-fixture.mjs';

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
  // The exact values, IDs and versions wait behind a fold.
  const exact = dialog.querySelector('details');
  assert.equal(exact.open, false);
  assert(exact.textContent.includes('example.plugin · 1.0.0'));
  assert(exact.textContent.includes('Document (doc)'));
  assert.deepEqual(
    [...exact.querySelectorAll('pre')].map(element => element.textContent),
    [before, after]
  );
  assert.deepEqual(
    [...dialog.querySelectorAll('dd')].map(element => element.textContent),
    [before, after]
  );
  assert.equal(dialog.querySelector('script'), null);
  assert.equal(dialog.querySelector('dd p').dir, 'auto');
  const [reject, apply] = dialog.querySelectorAll('.ext-footer button');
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
    buttons: () => [...dialog.querySelectorAll('.ext-footer button')],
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
            before: { text: '<b>old</b>' },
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
    ['First', 'Second']
  );
  assert.equal(
    dialog.querySelector('legend').textContent,
    'com.affine.plugins.ai.remove'
  );
  assert.equal(dialog.querySelector('b'), null);
  assert.equal(dialog.querySelector('fieldset').querySelector('dl'), null);
  assert.equal(dialog.querySelector('fieldset li').textContent, '<b>old</b>');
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
  assert.equal(page.status(), 'com.affine.plugins.ai.status.applied-undo');
  undo.focus();
  undoable = false;
  page.show({ status: 'applied' });
  assert.equal(page.status(), 'com.affine.plugins.ai.status.applied');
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

/** The dialog in English, without what is behind the fold. */
async function read(context, preview) {
  const fixture = await uiFixture();
  context.after(fixture.dispose);
  const { window, document, HTMLElement } = fixture;
  const { presentAIReview } = await loadModule(
    '../src/ai-review.ts',
    { window, document, HTMLElement },
    { '@affine/i18n': i18n }
  );
  const panel = presentAIReview(
    {
      id: 'proposal',
      status: 'reviewing',
      owner: { id: 'org.example.plugin', name: 'Plugin', version: '1.0.0' },
      summary: preview.summary,
      expiresAt: Date.now() + 300_000,
    },
    preview,
    { confirm: async () => {}, reject() {}, subscribe: () => () => {} }
  );
  context.after(() => panel.dispose());
  const dialog = document.querySelector('dialog');
  const shown = dialog.querySelector('.ext-ai-details').cloneNode(true);
  shown.querySelector('details').remove();
  return {
    dialog,
    text: shown.textContent,
    fields: [...shown.querySelectorAll('fieldset')].map(field => ({
      title: field.querySelector('legend').textContent,
      lines: [...field.querySelectorAll('p, small, li')]
        .filter(item => !item.querySelector('p, li'))
        .map(item => item.textContent),
      marks: [...field.querySelectorAll('del, ins')].map(
        item => item.textContent
      ),
    })),
  };
}

const note = 'hMv7TNxMPUTtaSzMB6TYt';
const uuid = n => `f1355399-3d4b-47b0-bfc4-de95f485920${n}`;

test('a review says in words what changes, without IDs, code or empty values', async context => {
  const { text, fields } = await read(context, {
    summary: 'Tidy up',
    document: { id: note, title: 'Tea' },
    changes: [
      { target: uuid(1), before: 'Buy milk 🥛', after: 'Buy oat milk 🥛' },
      {
        type: 'block.insert',
        target: uuid(2),
        label: 'Shopping',
        place: { at: 'after', text: 'Shopping' },
        before: null,
        after: [
          {
            flavour: 'affine:list',
            text: 'Bread',
            props: { type: 'todo', checked: false },
            children: [{ flavour: 'affine:paragraph', text: 'Whole grain' }],
          },
          { flavour: 'affine:divider' },
        ],
      },
      {
        type: 'block.update',
        target: uuid(3),
        label: 'Eggs',
        before: { checked: false },
        after: { checked: true },
      },
      {
        type: 'block.move',
        target: uuid(4),
        label: 'Tea',
        place: { at: 'before', text: 'Coffee' },
        before: { parent: uuid(5) },
        after: { before: uuid(6) },
      },
      {
        type: 'block.delete',
        target: uuid(7),
        label: 'Old',
        before: {
          flavour: 'affine:paragraph',
          text: 'Old',
          props: { collapsed: false },
          children: [
            {
              flavour: 'affine:bookmark',
              props: { url: 'https://example.com' },
            },
          ],
        },
        after: null,
      },
      { type: 'doc.meta', target: 'title', before: 'Tea', after: 'Tea time' },
      { type: 'doc.meta', target: 'tags', before: [], after: ['Kitchen'] },
      {
        type: 'canvas.update',
        target: uuid(8),
        before: { kind: 'shape', text: 'Boil', bounds: [0, 0, 1, 1] },
        after: { kind: 'shape', text: 'Boil water', bounds: [0, 0, 2, 1] },
      },
    ],
  });
  assert.doesNotMatch(
    text,
    /f1355399|hMv7|null|undefined|[{}[\]]|affine:|kind/
  );
  assert.deepEqual(fields, [
    {
      title: 'Change',
      lines: ['Buy milk 🥛', 'Buy oat milk 🥛'],
      marks: ['oat '],
    },
    {
      title: 'Add',
      lines: [
        'Goes after “Shopping”',
        'Bread',
        'Type: todo',
        'Done: No',
        'Whole grain',
        'Divider',
      ],
      marks: [],
    },
    { title: 'Change: Eggs', lines: ['No', 'Yes'], marks: ['No', 'Yes'] },
    { title: 'Move: Tea', lines: ['Goes before “Coffee”'], marks: [] },
    {
      title: 'Remove',
      lines: [
        'Old',
        'https://example.com',
        'See "Details" for the exact values.',
      ],
      marks: [],
    },
    { title: 'Change: Title', lines: ['Tea', 'Tea time'], marks: [' time'] },
    {
      title: 'Change: Tags',
      lines: ['Empty', 'Kitchen'],
      marks: ['Empty', 'Kitchen'],
    },
    {
      title: 'Change',
      lines: ['Boil', 'Boil water', 'See "Details" for the exact values.'],
      marks: [' water'],
    },
  ]);
});

test('characters that turn the direction of text are visible everywhere', async context => {
  const { dialog, text } = await read(context, {
    summary: 'Pay \u202e001\u202c',
    document: { id: note, title: 'Bills\u200f' },
    changes: [
      { target: uuid(1), before: 'Pay 100', after: 'Pay \u202e001\u202c' },
      {
        type: 'block.insert',
        target: uuid(2),
        before: null,
        after: { flavour: 'affine:paragraph', text: '\u2066new\u2069' },
      },
    ],
    diagram: {
      shapes: [
        {
          id: uuid(3),
          shape: 'rect',
          bounds: [0, 0, 400, 80],
          text: '\u061cbox',
          rotate: 0,
        },
      ],
      connectors: [],
    },
  });
  const hidden = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/;
  assert.doesNotMatch(dialog.textContent, hidden);
  for (const shown of [
    'Pay [U+202E]001[U+202C]',
    'Bills[U+200F]',
    '[U+2066]new[U+2069]',
    '[U+061C]box',
  ]) {
    assert(text.includes(shown), shown);
  }
});

test('signs that nobody sees are visible, and words that need them stay as they are', async context => {
  const words = 'می\u200cخواهم क्\u200dष 👨\u200d👩\u200d👧 ❤\ufe0f';
  const { dialog, text } = await read(context, {
    summary: 'Pay a\u200bb c\u200cd \u2060x\ufeff y\u00adz \u{e0041}',
    document: { id: note, title: words },
    changes: [{ target: uuid(1), before: 'pay', after: 'p\u200day\u200d' }],
  });
  assert.doesNotMatch(dialog.textContent, /[\u200b\u2060\ufeff\u00ad]/);
  for (const shown of [
    'Pay a[U+200B]b c[U+200C]d [U+2060]x[U+FEFF] y[U+00AD]z [U+E0041]',
    'p[U+200D]ay[U+200D]',
    words,
  ]) {
    assert(text.includes(shown), shown);
  }
});

test('a drawing is shown as a picture and as a list, and its data behind the fold', async context => {
  const shape = (n, text, existing = false) => ({
    id: uuid(n),
    shape: 'rect',
    bounds: [n * 200, 0, 160, 80],
    text,
    existing,
    rotate: 0,
    filled: true,
  });
  const data = { type: 'shape', seed: 2036324614, fillColor: '#fcd34d' };
  const { dialog, text, fields } = await read(context, {
    summary: 'Two steps',
    document: { id: note, title: 'Tea' },
    diagram: {
      shapes: [shape(1, 'Boil water'), shape(2, 'Add tea'), shape(3, '', true)],
      connectors: [
        {
          id: uuid(4),
          source: uuid(1),
          target: uuid(2),
          sourcePosition: [1, 0.5],
          targetPosition: [0, 0.5],
          mode: 'orthogonal',
        },
      ],
    },
    changes: [1, 2, 4].map(n => ({
      target: uuid(n),
      before: null,
      after: data,
    })),
  });
  assert.doesNotMatch(text, /f1355399|seed|null|[{}]/);
  assert.deepEqual(fields, [
    {
      title: 'Add',
      lines: ['Boil water', 'Add tea', 'Arrow from “Boil water” to “Add tea”'],
      marks: [],
    },
  ]);
  assert.match(text, /dashed outline are already there/);
  assert.equal(dialog.querySelectorAll('details pre').length, 6);
  assert.match(dialog.querySelector('details').textContent, /2036324614/);
});

test('arrows with right angles go around the shapes of a grid', async () => {
  const { orthogonalPath } = await loadModule(
    '../src/ai-diagram.ts',
    {},
    {
      '@affine/i18n': i18n,
    }
  );
  const at = (x, y) => ({ bounds: [x, y, 160, 80], rotate: 0 });
  const grid = [at(0, 0), at(210, 0), at(0, 130), at(210, 130)];
  const boxes = grid.map(({ bounds: [x, y, w, h] }) => [x, y, x + w, y + h]);
  for (const source of grid) {
    for (const target of grid) {
      if (source === target) continue;
      const start = [source.bounds[0] + 160, source.bounds[1] + 40];
      const end = [target.bounds[0], target.bounds[1] + 40];
      const path = orthogonalPath(source, target, start, end, boxes);
      assert.deepEqual([path[0], path.at(-1)], [start, end]);
      for (const [index, b] of path.slice(1).entries()) {
        const a = path[index];
        assert(a[0] === b[0] || a[1] === b[1], 'Only right angles');
        for (const [left, top, right, bottom] of boxes) {
          assert(
            Math.max(a[0], b[0]) <= left ||
              Math.min(a[0], b[0]) >= right ||
              Math.max(a[1], b[1]) <= top ||
              Math.min(a[1], b[1]) >= bottom,
            `${JSON.stringify(path)} crosses a shape`
          );
        }
      }
    }
  }
  assert.deepEqual(
    orthogonalPath(grid[0], grid[1], [160, 40], [210, 40], boxes),
    [
      [160, 40],
      [210, 40],
    ]
  );
});
