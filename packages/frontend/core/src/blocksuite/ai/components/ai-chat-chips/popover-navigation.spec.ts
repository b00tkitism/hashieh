/**
 * @vitest-environment happy-dom
 */
import { computed, signal } from '@preact/signals-core';
import { html } from 'lit';
import { afterEach, expect, test, vi } from 'vitest';

import { ChatPanelAddPopover } from './add-popover';
import { ChatPanelCandidatesPopover } from './candidates-popover';
import type { ChatChip } from './type';

vi.unstubAllGlobals();
customElements.define('navigation-add-popover', ChatPanelAddPopover);
customElements.define(
  'navigation-candidates-popover',
  ChatPanelCandidatesPopover
);

async function setup(
  kind: 'add' | 'candidates',
  initial = ['alpha', 'beta', 'gamma']
) {
  const choices = signal(initial);
  const selected = vi.fn<(docId: string) => void>();
  const element =
    kind === 'add'
      ? new ChatPanelAddPopover()
      : new ChatPanelCandidatesPopover();
  element.abortController = new AbortController();
  element.addChip = async (chip: ChatChip) => {
    if ('docId' in chip) selected(chip.docId);
  };
  element.docDisplayConfig = {
    getTitle: (docId: string) => docId,
    getIcon: () => html``,
  } as unknown as ChatPanelAddPopover['docDisplayConfig'];
  if (element instanceof ChatPanelAddPopover) {
    const items = computed(() =>
      choices.value.map(docId => ({
        key: docId,
        name: docId,
        icon: html``,
        action: () => selected(docId),
      }))
    );
    element.addImages = vi.fn();
    element.searchMenuConfig = {
      addContextAvailable: true,
      getDocMenuGroup: () => ({ name: 'Docs', items: [] }),
      getTagMenuGroup: () => ({ name: 'Tags', items }),
      getCollectionMenuGroup: () => ({ name: 'Collections', items: [] }),
    };
  } else {
    element.referenceDocs = computed(() =>
      choices.value.map(docId => ({ docId, title: docId }))
    );
  }
  document.body.append(element);
  await element.updateComplete;
  if (kind === 'add') {
    element.querySelector<HTMLElement>('[data-id="tags"]')!.click();
    await element.updateComplete;
  }
  const target = element.querySelector<HTMLElement>(
    kind === 'add' ? '.search-input' : '.ai-candidates-popover'
  )!;
  const press = (key: string, isComposing = false, source = target) => {
    const event = new KeyboardEvent('keydown', {
      key,
      isComposing,
      bubbles: true,
      composed: true,
      cancelable: true,
    });
    source.dispatchEvent(event);
    return event;
  };
  return { element, choices, selected, target, press };
}

afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

for (const kind of ['add', 'candidates'] as const) {
  test(`${kind}: Enter on an empty result set is harmless`, async () => {
    const { selected, press } = await setup(kind, []);
    expect(() => press('Enter')).not.toThrow();
    expect(selected).not.toHaveBeenCalled();
  });

  test.each([false, true])(
    `${kind}: selection survives reordering, rendered=%s`,
    async rendered => {
      const { element, choices, selected, press } = await setup(kind);
      press('ArrowDown');
      choices.value = ['gamma', 'alpha', 'beta'];
      if (rendered) await element.updateComplete;
      press('Enter');
      expect(selected).toHaveBeenCalledExactlyOnceWith('beta');
    }
  );

  test.each([false, true])(
    `${kind}: removed selection requires explicit navigation, rendered=%s`,
    async rendered => {
      const { element, choices, selected, press } = await setup(kind);
      press('ArrowDown');
      choices.value = ['alpha'];
      if (rendered) await element.updateComplete;
      expect(() => press('Enter')).not.toThrow();
      expect(selected).not.toHaveBeenCalled();
      press('ArrowDown');
      press('Enter');
      expect(selected).toHaveBeenCalledExactlyOnceWith('alpha');
    }
  );

  test(`${kind}: a stale rendered result cannot be clicked`, async () => {
    const { element, choices, selected } = await setup(kind);
    const button = element.querySelector<HTMLElement>('[data-id="alpha"]')!;
    choices.value = ['beta'];
    button.click();
    expect(selected).not.toHaveBeenCalled();
  });

  test(`${kind}: keyboard events outside the popup are untouched`, async () => {
    const { element, selected, press } = await setup(kind);
    const outside = document.createElement('input');
    document.body.append(outside);
    for (const key of ['ArrowDown', 'ArrowUp', 'Enter', 'Escape']) {
      expect(press(key, false, outside).defaultPrevented).toBe(false);
    }
    expect(selected).not.toHaveBeenCalled();
    expect(element.abortController.signal.aborted).toBe(false);
  });

  test.each(['abort', 'disconnect', 'replace', 'callback', 'display'] as const)(
    `${kind}: obsolete rendered actions reject %s`,
    async reason => {
      const { element, selected } = await setup(kind);
      const button = element.querySelector<HTMLElement>('[data-id="alpha"]')!;
      if (reason === 'abort') element.abortController.abort();
      else if (reason === 'disconnect') element.remove();
      else if (reason === 'replace')
        element.abortController = new AbortController();
      else if (reason === 'callback')
        element.addChip = async () => selected('replacement');
      else element.docDisplayConfig = { ...element.docDisplayConfig };
      button.click();
      expect(selected).not.toHaveBeenCalled();
    }
  );

  test(`${kind}: IME keys do not navigate or activate`, async () => {
    const { selected, press } = await setup(kind);
    expect(press('ArrowDown', true).defaultPrevented).toBe(false);
    expect(press('Enter', true).defaultPrevented).toBe(false);
    expect(selected).not.toHaveBeenCalled();
    press('Enter');
    expect(selected).toHaveBeenCalledExactlyOnceWith('alpha');
  });

  test(`${kind}: explicit arrow navigation wraps`, async () => {
    const { selected, press } = await setup(kind);
    press('ArrowUp');
    press('Enter');
    expect(selected).toHaveBeenLastCalledWith('gamma');
    press('ArrowDown');
    press('Enter');
    expect(selected).toHaveBeenLastCalledWith('alpha');
  });

  test(`${kind}: Escape closes the focused popup`, async () => {
    const { element, press } = await setup(kind);
    expect(press('Escape').defaultPrevented).toBe(true);
    expect(element.abortController.signal.aborted).toBe(true);
  });

  test(`${kind}: mouse selection retains identity across reordered results`, async () => {
    const { element, choices, selected, press } = await setup(kind);
    element
      .querySelector<HTMLElement>('[data-id="gamma"]')!
      .dispatchEvent(new MouseEvent('mousemove', { bubbles: true }));
    choices.value = ['gamma', 'alpha', 'beta'];
    await element.updateComplete;
    press('Enter');
    expect(selected).toHaveBeenCalledExactlyOnceWith('gamma');
  });

  test(`${kind}: popup teardown cancels pending scroll frames`, async () => {
    const { element, press } = await setup(kind);
    const cancel = vi.fn();
    vi.stubGlobal(
      'requestAnimationFrame',
      vi.fn(() => 12345)
    );
    vi.stubGlobal('cancelAnimationFrame', cancel);
    press('ArrowDown');
    element.remove();
    expect(cancel).toHaveBeenCalledWith(12345);
  });

  test(`${kind}: action failure does not expose raw diagnostics`, async () => {
    const { selected, press } = await setup(kind);
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    selected.mockImplementationOnce(() => {
      throw new Error('private document content');
    });
    expect(() => press('Enter')).not.toThrow();
    await Promise.resolve();
    await Promise.resolve();
    expect(warning).toHaveBeenCalledExactlyOnceWith(
      'AI chat source could not be selected.'
    );
    expect(error).not.toHaveBeenCalled();
  });
}

test('candidate popup receives focus for scoped keyboard navigation', async () => {
  const { target } = await setup('candidates');
  expect(document.activeElement).toBe(target);
});

test('add popup does not reuse an old result after the search query changes', async () => {
  const { element, selected, target } = await setup('add');
  const button = element.querySelector<HTMLElement>('[data-id="alpha"]')!;
  (target as HTMLInputElement).value = 'new query';
  target.dispatchEvent(new InputEvent('input', { bubbles: true }));
  button.click();
  expect(selected).not.toHaveBeenCalled();
});

test('add popup distinguishes identical item keys in different groups', async () => {
  const { element, selected, press } = await setup('add');
  if (!(element instanceof ChatPanelAddPopover))
    throw new Error('Expected add popup');
  const first = {
    key: 'same',
    name: 'first',
    icon: html``,
    action: () => selected('first'),
  };
  const second = {
    key: 'same',
    name: 'second',
    icon: html``,
    action: () => selected('second'),
  };
  element['_searchGroups'] = [
    { name: 'first', items: [first] },
    { name: 'second', items: [second] },
  ];
  await element.updateComplete;
  press('ArrowDown');
  press('ArrowDown');
  element['_searchGroups'] = [
    { name: 'second', items: [second] },
    { name: 'first', items: [first] },
  ];
  await element.updateComplete;
  press('Enter');
  expect(selected).toHaveBeenCalledExactlyOnceWith('second');
});

test('add popup overflow action remains usable and reveals hidden results', async () => {
  const { element, selected, press } = await setup('add');
  if (!(element instanceof ChatPanelAddPopover))
    throw new Error('Expected add popup');
  element['_searchGroups'] = [
    {
      name: 'limited',
      maxDisplay: 1,
      items: ['alpha', 'beta'].map(key => ({
        key,
        name: key,
        icon: html``,
        action: () => selected(key),
      })),
    },
  ];
  await element.updateComplete;
  expect(element.querySelector('[data-id="beta"]')).toBeNull();
  element.querySelector<HTMLElement>('[data-id="limited More"]')!.click();
  await element.updateComplete;
  expect(element.querySelector('[data-id="beta"]')).not.toBeNull();
  press('ArrowUp');
  press('Enter');
  expect(selected).toHaveBeenCalledExactlyOnceWith('beta');
});
