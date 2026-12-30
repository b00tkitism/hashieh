/**
 * @vitest-environment happy-dom
 */
import type * as SharedUtils from '@blocksuite/affine/shared/utils';
import { openFilesWith } from '@blocksuite/affine/shared/utils';
import { afterEach, expect, test, vi } from 'vitest';

import { AIChatAddContext } from '../ai-chat-add-context/ai-chat-add-context';
import { ChatPanelAddPopover } from './add-popover';

vi.mock('@blocksuite/affine/shared/utils', async importOriginal => ({
  ...(await importOriginal<typeof SharedUtils>()),
  openFilesWith: vi.fn(),
}));
vi.unstubAllGlobals();
customElements.define('source-owner-popover', ChatPanelAddPopover);
class PortalAddPopover extends ChatPanelAddPopover {}
customElements.define('chat-panel-add-popover', PortalAddPopover);
customElements.define('source-owner-add-context', AIChatAddContext);

async function setup() {
  const element = new ChatPanelAddPopover();
  const addImages = vi.fn();
  const addChip = vi.fn().mockResolvedValue(undefined);
  const tracking = vi
    .spyOn(element as unknown as { _track(): void }, '_track')
    .mockImplementation(() => {});
  element.addImages = addImages;
  element.addChip = addChip;
  element.abortController = new AbortController();
  element.docId = 'doc-a';
  element.docDisplayConfig = {
    getDocPrimaryMode: vi.fn(() => 'page'),
  } as unknown as ChatPanelAddPopover['docDisplayConfig'];
  element.searchMenuConfig = {
    getDocMenuGroup: vi.fn(() => ({ name: 'Docs', items: [] })),
    getTagMenuGroup: vi.fn(() => ({ name: 'Tags', items: [] })),
    getCollectionMenuGroup: vi.fn(() => ({ name: 'Collections', items: [] })),
  } as unknown as ChatPanelAddPopover['searchMenuConfig'];
  document.body.append(element);
  await element.updateComplete;
  return { element, addImages, addChip, tracking };
}

afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.mocked(openFilesWith).mockReset();
});

test.each(['image', 'file'] as const)(
  'pending %s picker cannot acquire newly rendered owner callbacks',
  async kind => {
    const { element, addImages, addChip } = await setup();
    const pending = Promise.withResolvers<File[] | null>();
    vi.mocked(openFilesWith).mockReturnValueOnce(pending.promise);
    const selecting =
      kind === 'image' ? element['_addImageChip']() : element['_addFileChip']();
    const newImages = vi.fn();
    const newChip = vi.fn().mockResolvedValue(undefined);
    element.addImages = newImages;
    element.addChip = newChip;
    const image = new File(['image'], 'image.png', { type: 'image/png' });
    const file = new File(['file'], 'file.txt', { type: 'text/plain' });
    pending.resolve(kind === 'image' ? [image] : [image, file]);
    await selecting;
    expect(newImages).not.toHaveBeenCalled();
    expect(newChip).not.toHaveBeenCalled();
    expect(addImages).toHaveBeenCalledExactlyOnceWith([image]);
    expect(addChip).toHaveBeenCalledTimes(kind === 'file' ? 1 : 0);
  }
);

test.each(['doc', 'tag', 'collection'] as const)(
  'a %s action captures its original callback and ID before popup teardown',
  async kind => {
    const { element, addChip } = await setup();
    const replacement = vi.fn().mockResolvedValue(undefined);
    const metadata = { id: 'selected' };
    element.abortController.signal.addEventListener('abort', () => {
      element.addChip = replacement;
      metadata.id = 'different';
      element.remove();
    });
    if (kind === 'doc') await element['_addDocChip'](metadata as never);
    else if (kind === 'tag') await element['_addTagChip'](metadata as never);
    else await element['_addCollectionChip'](metadata as never);
    expect(replacement).not.toHaveBeenCalled();
    expect(addChip).toHaveBeenCalledExactlyOnceWith({
      [kind === 'doc' ? 'docId' : kind === 'tag' ? 'tagId' : 'collectionId']:
        'selected',
      state: 'finished',
    });
  }
);

test.each(['doc', 'tag', 'collection'] as const)(
  'a closed popup cannot publish a %s search result',
  async kind => {
    const { element, addChip } = await setup();
    element.abortController.abort();
    if (kind === 'doc') await element['_addDocChip']({ id: 'stale' } as never);
    else if (kind === 'tag')
      await element['_addTagChip']({ id: 'stale' } as never);
    else await element['_addCollectionChip']({ id: 'stale' } as never);
    expect(addChip).not.toHaveBeenCalled();
  }
);

test('a current picker failure has bounded diagnostics and leaves the menu usable', async () => {
  const { element, addImages } = await setup();
  const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.mocked(openFilesWith).mockRejectedValueOnce(
    new Error('private file path')
  );
  await element['_addImageChip']();
  expect(warning).toHaveBeenCalledExactlyOnceWith(
    'AI chat files could not be selected.'
  );
  expect(error).not.toHaveBeenCalled();
  expect(element.abortController.signal.aborted).toBe(false);
  const image = new File(['image'], 'image.png', { type: 'image/png' });
  vi.mocked(openFilesWith).mockResolvedValueOnce([image]);
  await element['_addImageChip']();
  expect(addImages).toHaveBeenCalledExactlyOnceWith([image]);
});

test.each(['owner', 'replace', 'disconnect'] as const)(
  'the add-context portal aborts its pending picker on %s invalidation',
  async reason => {
    const { element: configuration, addImages, addChip } = await setup();
    const owner = new AbortController();
    const button = new AIChatAddContext();
    button.searchMenuConfig = {
      ...configuration.searchMenuConfig,
      addContextAvailable: true,
    };
    button.docDisplayConfig = configuration.docDisplayConfig;
    button.addChip = addChip;
    button.addImages = addImages;
    button.contextSignal = owner.signal;
    document.body.append(button);
    await button.updateComplete;
    button['toggleAddDocMenu']();
    const portal = document.querySelector('.blocksuite-portal')!;
    const popover = portal.shadowRoot!.querySelector<PortalAddPopover>(
      'chat-panel-add-popover'
    )!;
    await popover.updateComplete;
    const selecting = Promise.withResolvers<File[] | null>();
    vi.mocked(openFilesWith).mockImplementationOnce(
      (_accept, _multiple, options) => {
        options!.signal!.addEventListener(
          'abort',
          () => selecting.reject(options!.signal!.reason),
          { once: true }
        );
        return selecting.promise;
      }
    );
    const picking = popover['_addImageChip']();
    const signal = vi.mocked(openFilesWith).mock.calls[0][2]!.signal!;
    if (reason === 'owner') owner.abort();
    else if (reason === 'disconnect') button.remove();
    else {
      button.contextSignal = new AbortController().signal;
      await button.updateComplete;
    }
    await picking;
    expect(signal.aborted).toBe(true);
    expect(portal.isConnected).toBe(false);
    expect(addImages).not.toHaveBeenCalled();
    expect(addChip).not.toHaveBeenCalled();
  }
);

test('a reentrant picker created during cancellation supersedes the outer operation', async () => {
  const { element, addImages } = await setup();
  const newest = Promise.withResolvers<File[] | null>();
  let reentered: Promise<void> | undefined;
  vi.mocked(openFilesWith)
    .mockImplementationOnce(
      (_accept, _multiple, options) =>
        new Promise((_resolve, reject) => {
          options!.signal!.addEventListener(
            'abort',
            () => {
              reentered = element['_addImageChip']();
              reject(options!.signal!.reason);
            },
            { once: true }
          );
        })
    )
    .mockReturnValueOnce(newest.promise);
  const first = element['_addImageChip']();
  const outer = element['_addImageChip']();
  const image = new File(['newest'], 'newest.png', { type: 'image/png' });
  newest.resolve([image]);
  await Promise.all([first, outer, reentered]);
  expect(openFilesWith).toHaveBeenCalledTimes(2);
  expect(addImages).toHaveBeenCalledExactlyOnceWith([image]);
});

test.each(['image', 'file'] as const)(
  '%s picker retains its original callbacks through synchronous popup teardown',
  async kind => {
    const { element, addImages, addChip } = await setup();
    const newImages = vi.fn();
    const newChip = vi.fn().mockResolvedValue(undefined);
    element.abortController.signal.addEventListener('abort', () => {
      element.addImages = newImages;
      element.addChip = newChip;
      element.remove();
    });
    const image = new File(['image'], 'image.png', { type: 'image/png' });
    const file = new File(['file'], 'file.txt', { type: 'text/plain' });
    vi.mocked(openFilesWith).mockResolvedValueOnce(
      kind === 'image' ? [image] : [image, file]
    );
    await (kind === 'image'
      ? element['_addImageChip']()
      : element['_addFileChip']());
    expect(newImages).not.toHaveBeenCalled();
    expect(newChip).not.toHaveBeenCalled();
    expect(addImages).toHaveBeenCalledExactlyOnceWith([image]);
    expect(addChip).toHaveBeenCalledTimes(kind === 'file' ? 1 : 0);
  }
);

test.each(['abort', 'disconnect', 'reconnect', 'replace'] as const)(
  'late file selection cannot publish after %s',
  async reason => {
    const { element, addImages, addChip, tracking } = await setup();
    const pending = Promise.withResolvers<File[] | null>();
    vi.mocked(openFilesWith).mockReturnValueOnce(pending.promise);
    const selecting = element['_addFileChip']();
    if (reason === 'abort') element.abortController.abort();
    else if (reason === 'replace')
      element.abortController = new AbortController();
    else {
      element.remove();
      if (reason === 'reconnect') document.body.append(element);
    }
    pending.resolve([
      new File(['image'], 'image.png', { type: 'image/png' }),
      new File(['file'], 'file.txt', { type: 'text/plain' }),
    ]);
    await selecting;
    expect(addImages).not.toHaveBeenCalled();
    expect(addChip).not.toHaveBeenCalled();
    expect(tracking).not.toHaveBeenCalled();
    if (reason === 'replace')
      expect(element.abortController.signal.aborted).toBe(false);
  }
);

test('a later picker supersedes an older selection even when the older picker resolves first', async () => {
  const { element, addImages } = await setup();
  const first = Promise.withResolvers<File[] | null>();
  const second = Promise.withResolvers<File[] | null>();
  vi.mocked(openFilesWith)
    .mockReturnValueOnce(first.promise)
    .mockReturnValueOnce(second.promise);
  const oldSelection = element['_addImageChip']();
  const newSelection = element['_addImageChip']();
  first.resolve([new File(['old'], 'old.png', { type: 'image/png' })]);
  await oldSelection;
  expect(addImages).not.toHaveBeenCalled();
  const image = new File(['new'], 'new.png', { type: 'image/png' });
  second.resolve([image]);
  await newSelection;
  expect(addImages).toHaveBeenCalledExactlyOnceWith([image]);
});

test.each(['image', 'file'] as const)(
  'an empty %s picker result leaves the popup and callbacks untouched',
  async kind => {
    const { element, addImages, addChip } = await setup();
    vi.mocked(openFilesWith).mockResolvedValueOnce([]);
    await (kind === 'image'
      ? element['_addImageChip']()
      : element['_addFileChip']());
    expect(element.abortController.signal.aborted).toBe(false);
    expect(addImages).not.toHaveBeenCalled();
    expect(addChip).not.toHaveBeenCalled();
  }
);
