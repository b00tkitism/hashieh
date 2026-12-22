/**
 * @vitest-environment happy-dom
 */
import { afterEach, expect, test, vi } from 'vitest';

import {
  pickDraftRecovery,
  reviewDraftRecovery,
} from './draft-recovery-review';

vi.unstubAllGlobals();
const summary = {
  input: '<img src=x onerror=alert(1)>',
  quote: '  quote\n',
  markdown: '**markdown**',
  images: [
    {
      name: '<script>private</script>.png',
      size: 3,
      type: 'image/png',
      missing: true,
    },
  ],
};

afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

test('review exposes selected documents, attachments, snapshot and HTML as inert text', async () => {
  const controller = new AbortController();
  const extended = {
    ...summary,
    snapshot: '<script>snapshot</script>',
    combinedElementsMarkdown: '**elements**',
    html: '<img src="https://private.invalid/image" onerror="alert(1)">',
    docs: ['<iframe>document</iframe>'],
    attachments: [
      { sourceId: 'private-source', name: '<script>file</script>' },
    ],
  };
  const reviewing = reviewDraftRecovery(
    { before: summary, after: extended },
    'Target account',
    controller.signal
  );
  const dialog = document.querySelector('dialog')!;
  const values = [...dialog.querySelectorAll('textarea')].map(
    textarea => textarea.value
  );
  expect(values).toEqual(
    expect.arrayContaining([
      extended.snapshot,
      extended.combinedElementsMarkdown,
      extended.html,
      JSON.stringify(extended.docs, null, 2),
      JSON.stringify(extended.attachments, null, 2),
    ])
  );
  expect(dialog.querySelector('script,img,a,iframe')).toBeNull();
  controller.abort();
  await expect(reviewing).resolves.toBe(false);
});

test('review shows unsaved visible content separately from the saved replacement target', async () => {
  const visible = { ...summary, input: 'unsaved text', images: [] };
  const controller = new AbortController();
  const reviewing = reviewDraftRecovery(
    { before: summary, after: { ...summary, input: 'recovered text' } },
    'Target account',
    controller.signal,
    visible
  );
  const dialog = document.querySelector('dialog')!;
  expect(
    [...dialog.querySelectorAll('h3')].map(heading => heading.textContent)
  ).toEqual(['Currently visible', 'Currently saved', 'Recovered draft']);
  expect(
    [...dialog.querySelectorAll('textarea')].map(textarea => textarea.value)
  ).toEqual([
    visible.input,
    visible.quote,
    visible.markdown,
    summary.input,
    summary.quote,
    summary.markdown,
    'recovered text',
    summary.quote,
    summary.markdown,
  ]);
  controller.abort();
  await expect(reviewing).resolves.toBe(false);
});

test.each(['cancel', 'escape', 'abort', 'close', 'approve'] as const)(
  'native review is inert, labeled, focused and cleaned after %s',
  async decision => {
    const trigger = document.createElement('button');
    document.body.append(trigger);
    trigger.focus();
    const controller = new AbortController();
    const remove = vi.spyOn(controller.signal, 'removeEventListener');
    const reviewing = reviewDraftRecovery(
      { before: summary, after: summary },
      'Current account · workspace',
      controller.signal
    );
    const dialog = document.querySelector('dialog')!;
    expect(dialog.open).toBe(true);
    expect(dialog.getAttribute('aria-labelledby')).toBe(
      dialog.querySelector('h2')?.id
    );
    expect(document.activeElement).toBe(dialog.querySelector('h2'));
    expect(dialog.querySelectorAll('textarea')).toHaveLength(6);
    expect(
      [...dialog.querySelectorAll('textarea')].every(
        textarea => textarea.readOnly && textarea.dir === 'auto'
      )
    ).toBe(true);
    expect(dialog.querySelector('textarea')?.value).toBe(summary.input);
    expect(dialog.querySelector('script,img,a,iframe')).toBeNull();
    const buttons = dialog.querySelectorAll('button');
    if (decision === 'cancel') buttons[0].click();
    else if (decision === 'approve') buttons[1].click();
    else if (decision === 'escape')
      dialog.dispatchEvent(new Event('cancel', { cancelable: true }));
    else if (decision === 'abort') controller.abort();
    else dialog.close();
    await expect(reviewing).resolves.toBe(decision === 'approve');
    expect(dialog.isConnected).toBe(false);
    expect(document.activeElement).toBe(trigger);
    expect(remove).toHaveBeenCalledWith('abort', expect.any(Function));
  }
);

test.each(['select', 'cancel', 'abort'] as const)(
  'file picking releases its input after %s',
  async decision => {
    vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(() => {});
    const controller = new AbortController();
    const picking = pickDraftRecovery(controller.signal);
    const input = document.querySelector(
      'input[type="file"]'
    )! as HTMLInputElement;
    expect(input.accept).toBe('.json,application/json');
    const file = new File(['{}'], 'draft.json', { type: 'application/json' });
    if (decision === 'abort') controller.abort();
    else if (decision === 'cancel') input.dispatchEvent(new Event('cancel'));
    else {
      Object.defineProperty(input, 'files', { value: [file] });
      input.dispatchEvent(new Event('change'));
    }
    if (decision === 'abort')
      await expect(picking).rejects.toMatchObject({ name: 'AbortError' });
    else
      await expect(picking).resolves.toBe(decision === 'select' ? file : null);
    expect(input.isConnected).toBe(false);
  }
);

test('review lists every selected source as inert text and marks missing files', async () => {
  const controller = new AbortController();
  const reviewing = reviewDraftRecovery(
    {
      before: summary,
      after: {
        ...summary,
        sources: [
          { kind: 'doc', id: 'doc-a', name: '<b>Plan</b>', missing: false },
          { kind: 'tag', id: 'tag-a', name: '', missing: false },
          { kind: 'file', name: 'lost.pdf', size: 7, missing: true },
        ],
      },
    },
    'Target account',
    controller.signal
  );
  const lists = document.querySelectorAll('[aria-label="Selected sources"]');
  expect(lists).toHaveLength(1);
  expect(
    [...lists[0].querySelectorAll('li')].map(item => item.textContent)
  ).toEqual([
    'Document: <b>Plan</b>',
    'Tag: tag-a',
    'File: lost.pdf — 7 bytes — Unavailable',
  ]);
  controller.abort();
  expect(await reviewing).toBe(false);
});
