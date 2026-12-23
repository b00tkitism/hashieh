/**
 * @vitest-environment happy-dom
 */
import { signal } from '@preact/signals-core';
import { act, createElement, StrictMode, useLayoutEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { BehaviorSubject } from 'rxjs';
import { afterEach, expect, test, vi } from 'vitest';

import { AIAppEvents } from '../../provider/ai-app-events';
import { AIChatRuntime, DocAIChatSessionStrategy } from '../../runtime/chat';
import { useAIChatRuntime } from '../../runtime/chat/use-runtime';
import type { AIRequestService } from '../../runtime/request';
import type { ChatChip, SelectedContextChip } from '../ai-chat-chips';
import { getChipKey } from '../ai-chat-chips/utils';
import { ChatContextOwnership } from '../ai-chat-content/context-ownership';
import type { ChatContextValue } from '../ai-chat-content/type';
import { AIChatComposer } from './ai-chat-composer';

vi.unstubAllGlobals();
customElements.define('lifecycle-composer', AIChatComposer);

const runtimes = new Set<AIChatRuntime>();
const selection: SelectedContextChip = {
  uuid: 'selected-a',
  snapshot: 'private snapshot',
  combinedElementsMarkdown: 'private markdown',
  html: '<p>private html</p>',
  state: 'finished',
};

function createRuntime() {
  const strategy = new DocAIChatSessionStrategy();
  vi.spyOn(strategy, 'loadInitialSession').mockResolvedValue(null);
  const runtime = new AIChatRuntime({
    scope: { kind: 'doc', workspaceId: 'workspace-a', docId: 'doc-a' },
    request: { cancelActiveEditorWork: vi.fn() } as unknown as AIRequestService,
    strategy,
  });
  runtimes.add(runtime);
  return runtime;
}

async function setup(connect = true) {
  const element = new AIChatComposer();
  const account = new BehaviorSubject({ id: 'account-a' });
  const controller = new AbortController();
  element.aiDraftService = {
    signal: controller.signal,
    isCurrent: () => !controller.signal.aborted,
  } as AIChatComposer['aiDraftService'];
  element.serverService = {
    server: { account$: account },
  } as unknown as AIChatComposer['serverService'];
  element.workspaceId = 'workspace-a';
  element.docId = 'doc-a';
  element.host = {} as AIChatComposer['host'];
  element.runtime = createRuntime();
  element.runtimeSnapshot = element.runtime.getSnapshot();
  element.chatContextValue = {
    quote: '',
    markdown: '',
    messages: [],
    status: 'idle',
    error: null,
    images: [],
    abortController: null,
    snapshot: null,
    combinedElementsMarkdown: null,
    attachments: [],
    docs: [],
    html: null,
  };
  const contextOwnership = new ChatContextOwnership();
  element.updateContext = vi.fn(context => {
    element.chatContextValue = contextOwnership.update(
      element.chatContextValue as ChatContextValue,
      context
    );
  });
  element.updateImages = vi.fn(change => {
    const update = contextOwnership.updateImages(
      element.chatContextValue as ChatContextValue,
      change
    );
    if (update) element.chatContextValue = update.value;
  });
  element.captureSendContext = () => {
    const captured = contextOwnership.capture(
      element.chatContextValue as ChatContextValue
    );
    return {
      value: captured.value,
      isCurrent: () => !controller.signal.aborted,
      isUnchanged: () =>
        captured.isUnchanged(element.chatContextValue as ChatContextValue),
      holds: captured.holds,
      consume: () => {
        const update = captured.consume(
          element.chatContextValue as ChatContextValue
        );
        if (update) element.chatContextValue = update.value;
        return !!update;
      },
    };
  };
  element.docDisplayConfig = {
    getTitle: vi.fn(id => `Doc ${id}`),
    getTagTitle: vi.fn(id => `Tag ${id}`),
    getTagPageIds: vi.fn(() => ['tag-doc']),
    getCollectionTitle: vi.fn(id => `Collection ${id}`),
    getCollectionPageIds: vi.fn(() => ['collection-doc']),
    getTags: () => ({ signal: signal([]), cleanup: vi.fn() }),
    getCollections: () => ({ signal: signal([]), cleanup: vi.fn() }),
  } as unknown as AIChatComposer['docDisplayConfig'];
  element.notificationService = {
    toast: vi.fn(),
  } as unknown as AIChatComposer['notificationService'];
  if (connect) {
    document.body.append(element);
    await element.updateComplete;
    await element.updateComplete;
  }
  const controls = element.querySelector('ai-chat-input') as HTMLElement & {
    addChip: (chip: ChatChip) => Promise<void>;
    addImages: (images: File[]) => void;
    isContextCurrent: () => boolean;
    contextSignal: AbortSignal;
  };
  return { element, account, controller, controls };
}

afterEach(() => {
  document.body.replaceChildren();
  for (const runtime of runtimes) runtime.dispose();
  runtimes.clear();
  AIAppEvents.requestOpenWithChat.next(null);
  AIAppEvents.requestSendWithChat.next(null);
  vi.restoreAllMocks();
});

const recoveredContext = () => ({
  snapshot: 'recovered snapshot',
  combinedElementsMarkdown: 'recovered markdown',
  html: '<p>recovered HTML</p>',
  docs: ['recovered-doc'],
  attachments: [{ sourceId: 'recovered-blob', name: 'recovered.pdf' }],
});

test('restored parent context projects removable sources without invoking the runtime', async () => {
  const { element } = await setup(false);
  element.updateContext(recoveredContext());
  const dispatch = vi.spyOn(element.runtime!, 'dispatch');
  document.body.append(element);
  await element.updateComplete;
  expect(element.chips).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ docId: 'recovered-doc', origin: 'selection' }),
      expect.objectContaining({
        sourceId: 'recovered-blob',
        origin: 'selection',
      }),
      expect.objectContaining({
        snapshot: 'recovered snapshot',
        html: '<p>recovered HTML</p>',
      }),
    ])
  );
  expect(dispatch).not.toHaveBeenCalled();
});

test('replacing restored sources leaves independently selected sources intact', async () => {
  const { element } = await setup();
  await element['addChip']({ docId: 'recovered-doc', state: 'finished' });
  element.updateContext(recoveredContext());
  await element.updateComplete;
  expect(
    element.chips.filter(
      chip => 'docId' in chip && chip.docId === 'recovered-doc'
    )
  ).toHaveLength(2);
  const selected = element.chips.find(
    chip => chip.origin === 'selection' && 'docId' in chip
  )!;
  await element['removeChip'](selected);
  expect(element.chatContextValue.docs).toEqual([]);
  expect(element.runtime!.getSnapshot().composer.scopeSelection.items).toEqual([
    expect.objectContaining({ docId: 'recovered-doc' }),
  ]);
  element.updateContext({
    snapshot: null,
    combinedElementsMarkdown: null,
    html: null,
    attachments: [],
  });
  await element.updateComplete;
  expect(element.chips).toEqual([
    expect.objectContaining({ docId: 'recovered-doc' }),
  ]);
});

test.each(['docs', 'attachments', 'snapshot'] as const)(
  'a stale rendered recovered %s source cannot remove a new equal selection',
  async field => {
    const { element } = await setup();
    AIAppEvents.requestOpenWithChat.next({
      host: element.host!,
      context: recoveredContext(),
    });
    await element.updateComplete;
    const chip = element.chips.find(chip =>
      field === 'docs'
        ? 'docId' in chip
        : field === 'attachments'
          ? 'sourceId' in chip
          : 'snapshot' in chip
    )!;
    element.updateContext({ [field]: recoveredContext()[field] });
    await element['removeChip'](chip);
    expect(element.chatContextValue[field]).toEqual(recoveredContext()[field]);
  }
);

test.each(['account', 'draft', 'runtime', 'host', 'reconnect'] as const)(
  'recovered-source callbacks do not survive %s replacement',
  async reason => {
    const { element, account, controller } = await setup();
    element.updateContext(recoveredContext());
    await element.updateComplete;
    const chip = element.chips.find(chip => 'docId' in chip)!;
    vi.mocked(element.updateContext).mockClear();
    if (reason === 'account') account.next({ id: 'account-b' });
    else if (reason === 'draft') controller.abort();
    else if (reason === 'runtime') element.runtime = createRuntime();
    else if (reason === 'host') element.host = {} as AIChatComposer['host'];
    else {
      element.remove();
      document.body.append(element);
    }
    await element['removeChip'](chip);
    await element.updateComplete;
    await element['removeChip'](chip);
    expect(element.updateContext).not.toHaveBeenCalled();
  }
);

test.each(['account', 'draft', 'initialize', 'dispose', 'disconnect'] as const)(
  'clears selected context synchronously on %s invalidation',
  async reason => {
    const { element, account, controller, controls } = await setup();
    const contextSignal = controls.contextSignal;
    expect(contextSignal.aborted).toBe(false);
    element.chips = [selection];
    if (reason === 'account') account.next({ id: 'account-b' });
    else if (reason === 'draft') controller.abort();
    else if (reason === 'initialize') {
      void element.runtime!.dispatch({ type: 'initialize' });
    } else if (reason === 'dispose') element.runtime!.dispose();
    else element.remove();
    expect(element.chips).toEqual([]);
    expect(contextSignal.aborted).toBe(true);
  }
);

test.each(['runtime', 'host', 'workspace', 'doc', 'server', 'draft'] as const)(
  'does not preserve selected context when replacing %s',
  async field => {
    const { element } = await setup();
    element.chips = [selection];
    if (field === 'runtime') element.runtime = createRuntime();
    else if (field === 'host') element.host = {} as AIChatComposer['host'];
    else if (field === 'workspace') element.workspaceId = 'workspace-b';
    else if (field === 'doc') element.docId = 'doc-b';
    else if (field === 'server') {
      element.serverService = {
        server: { account$: new BehaviorSubject({ id: 'account-a' }) },
      } as unknown as AIChatComposer['serverService'];
    } else {
      element.aiDraftService = {
        signal: new AbortController().signal,
        isCurrent: () => true,
      } as AIChatComposer['aiDraftService'];
    }
    await element.updateComplete;
    expect(element.chips).toEqual([]);
  }
);

test('consecutive rendered image additions delegate append intent instead of replacing stale arrays', async () => {
  const { element, controls } = await setup();
  const image = new File(['image'], 'image.png');
  const second = new File(['second'], 'second.png');
  controls.addImages([image]);
  controls.addImages([second]);
  expect(element.updateImages).toHaveBeenNthCalledWith(1, {
    type: 'append',
    images: [image],
  });
  expect(element.updateImages).toHaveBeenNthCalledWith(2, {
    type: 'append',
    images: [second],
  });
  expect(element.chatContextValue.images).toEqual([image, second]);
});

test('ordinary runtime updates and same-account profile changes retain selected context', async () => {
  const { element, account, controls } = await setup();
  const contextSignal = controls.contextSignal;
  element.chips = [selection];
  account.next({ id: 'account-a' });
  await element.runtime!.dispatch({ type: 'setComposerText', text: 'draft' });
  element.runtimeSnapshot = element.runtime!.getSnapshot();
  await element.updateComplete;
  expect(element.chips).toContainEqual(selection);
  expect(contextSignal.aborted).toBe(false);
  expect(controls.contextSignal).toBe(contextSignal);
});

test.each(['normal', 'strict'] as const)(
  'initial React %s runtime ownership is established before a connected composer receives queued context',
  async mode => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const { element } = await setup(false);
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    function Owner() {
      useAIChatRuntime(element.runtime!);
      useLayoutEffect(() => {
        document.body.append(element);
        return () => element.remove();
      }, []);
      return null;
    }
    AIAppEvents.requestOpenWithChat.next({
      host: element.host!,
      context: { docs: ['requested-doc'], html: '<p>requested selection</p>' },
    });
    try {
      await act(async () =>
        root.render(
          mode === 'strict'
            ? createElement(StrictMode, null, createElement(Owner))
            : createElement(Owner)
        )
      );
      await element.updateComplete;
      expect(element.chips).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ docId: 'requested-doc' }),
          expect.objectContaining({ html: '<p>requested selection</p>' }),
        ])
      );
    } finally {
      await act(async () => root.unmount());
      vi.unstubAllGlobals();
    }
  }
);

test('a different account cannot adopt old runtime selectors before scope reinitialization', async () => {
  const { element, account } = await setup();
  await element['addChip']({ docId: 'private-doc', state: 'finished' });
  account.next({ id: 'account-b' });
  await element.updateComplete;
  expect(element.chips).toEqual([]);
  await element['addChip']({ docId: 'blocked-doc', state: 'finished' });
  expect(element.runtime!.getSnapshot().composer.scopeSelection.items).toEqual([
    expect.objectContaining({ docId: 'private-doc' }),
  ]);
  await element.runtime!.dispatch({ type: 'initialize' });
  await element.updateComplete;
  await element['addChip']({ docId: 'new-owner-doc', state: 'finished' });
  expect(element.chips).toEqual([
    expect.objectContaining({ docId: 'new-owner-doc' }),
  ]);
});

test('an aborted draft cannot be used until its replacement arrives', async () => {
  const { element, controller } = await setup();
  controller.abort();
  await element.updateComplete;
  await element['addChip']({ docId: 'blocked-doc', state: 'finished' });
  expect(element.chips).toEqual([]);
  element.aiDraftService = {
    signal: new AbortController().signal,
    isCurrent: () => true,
  } as AIChatComposer['aiDraftService'];
  await element.updateComplete;
  await element['addChip']({ docId: 'current-doc', state: 'finished' });
  expect(element.chips).toEqual([
    expect.objectContaining({ docId: 'current-doc' }),
  ]);
});

test('input context is invalidated before a child render can send stale chips', async () => {
  const { element, controls } = await setup();
  const isContextCurrent = controls.isContextCurrent;
  expect(isContextCurrent()).toBe(true);
  const initializing = element.runtime!.dispatch({ type: 'initialize' });
  expect(isContextCurrent()).toBe(false);
  await initializing;
  await element.updateComplete;
  expect(controls.isContextCurrent()).toBe(true);
  expect(isContextCurrent()).toBe(false);
});

test('repeated detach and reconnect releases owner observers and accepts only new callbacks', async () => {
  const { element, account, controls } = await setup();
  for (let iteration = 0; iteration < 3; iteration++) {
    const { addChip } = controls;
    expect(account.observers).toHaveLength(1);
    element.remove();
    expect(account.observers).toHaveLength(0);
    expect(element.runtime!['listeners'].size).toBe(0);
    document.body.append(element);
    await element.updateComplete;
    await addChip({ docId: 'stale-doc', state: 'finished' });
    expect(element.chips).toEqual([]);
  }
  await controls.addChip({ docId: 'current-doc', state: 'finished' });
  expect(element.chips).toEqual([
    expect.objectContaining({ docId: 'current-doc' }),
  ]);
});

test.each(['doc', 'file', 'tag', 'collection', 'attachment'] as const)(
  'adding and removing a %s uses the same canonical selector',
  async kind => {
    const { element } = await setup();
    const chips: Record<typeof kind, ChatChip> = {
      doc: { docId: 'doc-context', state: 'finished' },
      file: { file: new File(['data'], 'file.txt'), state: 'finished' },
      tag: { tagId: 'tag-context', state: 'finished' },
      collection: { collectionId: 'collection-context', state: 'finished' },
      attachment: {
        sourceId: 'attachment-context',
        name: 'file.txt',
        state: 'finished',
      },
    };
    await element['addChip'](chips[kind]);
    expect(element.chips).toHaveLength(1);
    expect(
      element.runtime!.getSnapshot().composer.scopeSelection.items
    ).toHaveLength(1);
    await element['removeChip'](element.chips[0]);
    expect(element.chips).toEqual([]);
    expect(
      element.runtime!.getSnapshot().composer.scopeSelection.items
    ).toEqual([]);
    expect(element.runtime!.getSnapshot().composer.attachments).toEqual([]);
  }
);

test('failed removal restores canonical chips and reports only a generic failure', async () => {
  const { element } = await setup();
  await element['addChip']({ docId: 'retained-doc', state: 'finished' });
  vi.spyOn(element.runtime!, 'dispatch').mockRejectedValueOnce(
    new Error('Private provider error')
  );
  await element['removeChip'](element.chips[0]);
  expect(element.chips).toEqual([
    expect.objectContaining({ docId: 'retained-doc' }),
  ]);
  expect(element.notificationService.toast).toHaveBeenCalledWith(
    'Could not remove chat context'
  );
});

test('clearing a runtime cannot restore selectors from a stale parent snapshot', async () => {
  const { element } = await setup();
  await element['addChip']({ docId: 'old-doc', state: 'finished' });
  element.runtimeSnapshot = element.runtime!.getSnapshot();
  element.runtime = undefined;
  await element.updateComplete;
  expect(element.chips).toEqual([]);
});

test.each(['account-aba', 'disconnect', 'scope', 'host'] as const)(
  'retained picker callbacks cannot add context after %s',
  async reason => {
    const { element, account, controls } = await setup();
    const { addChip, addImages } = controls;
    if (reason === 'account-aba') {
      account.next({ id: 'account-b' });
      account.next({ id: 'account-a' });
    } else if (reason === 'disconnect') {
      element.remove();
      document.body.append(element);
    } else if (reason === 'scope') {
      await element.runtime!.dispatch({ type: 'initialize' });
    } else element.host = {} as AIChatComposer['host'];
    await element.updateComplete;
    await addChip({ docId: 'stale-doc', state: 'finished' });
    addImages([new File(['secret'], 'old-owner.png')]);
    expect(
      element.runtime!.getSnapshot().composer.scopeSelection.items
    ).toEqual([]);
    expect(element.chatContextValue.images).toEqual([]);
    expect(element.chips).toEqual([]);
  }
);

test('late failed additions do not change a replacement chip with the same identifier', async () => {
  const { element } = await setup();
  const pending = Promise.withResolvers<void>();
  vi.spyOn(element.runtime!, 'dispatch').mockReturnValueOnce(pending.promise);
  const adding = element['addChip']({ docId: 'same-doc', state: 'processing' });
  element.runtime = createRuntime();
  await element.updateComplete;
  const replacement: ChatChip = { docId: 'same-doc', state: 'finished' };
  element.chips = [replacement];
  pending.reject(new Error('Private provider error'));
  await adding;
  expect(element.chips).toEqual([replacement]);
});

test('context errors use the generic failure tooltip instead of exposing private errors', async () => {
  const { element } = await setup();
  vi.spyOn(element.runtime!, 'dispatch').mockRejectedValueOnce(
    new Error('Private provider error')
  );
  await element['addChip']({ docId: 'failing-doc', state: 'processing' });
  expect(element.chips).toEqual([
    { docId: 'failing-doc', state: 'failed', tooltip: undefined },
  ]);
});

test('removing selected context also clears its HTML', async () => {
  const { element } = await setup();
  element.chips = [selection];
  element.chatContextValue = { ...element.chatContextValue, ...selection };
  await element['removeChip'](selection);
  expect(element.chatContextValue).toMatchObject({
    snapshot: null,
    combinedElementsMarkdown: null,
    html: null,
  });
});

test('replacing selected context uses event content immediately without clearing the new context', async () => {
  const { element } = await setup();
  element.chips = [selection];
  const context = {
    html: '<p>new html</p>',
    snapshot: 'new snapshot',
    combinedElementsMarkdown: 'new markdown',
    docs: ['new-doc'],
    attachments: [{ sourceId: 'new-blob', name: 'new.pdf' }],
  };
  AIAppEvents.requestOpenWithChat.next({ host: element.host!, context });
  expect(element.chips).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        html: context.html,
        snapshot: context.snapshot,
        combinedElementsMarkdown: context.combinedElementsMarkdown,
      }),
    ])
  );
  await element.updateComplete;
  expect(element.chatContextValue).toMatchObject(context);
  expect(element.chips).not.toContainEqual(selection);
  expect(element.runtime!.getSnapshot().composer.scopeSelection.items).toEqual(
    []
  );
  expect(element.chips).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ origin: 'selection', docId: 'new-doc' }),
      expect.objectContaining({ origin: 'selection', sourceId: 'new-blob' }),
    ])
  );
});

test('chip render keys distinguish kinds, attachments and same-named File objects', () => {
  const first = new File(['first'], 'same.txt');
  const second = new File(['second'], 'same.txt');
  const chips: ChatChip[] = [
    { docId: 'same', state: 'finished' },
    { tagId: 'same', state: 'finished' },
    { collectionId: 'same', state: 'finished' },
    { sourceId: 'same', name: 'same', state: 'finished' },
    { sourceId: 'other', name: 'other', state: 'finished' },
    { sourceId: 'same', name: 'same', state: 'finished', origin: 'selection' },
    { docId: 'same', state: 'finished', origin: 'selection' },
    { ...selection, uuid: 'same' },
    { file: first, state: 'finished' },
    { file: second, state: 'finished' },
  ];
  expect(new Set(chips.map(getChipKey)).size).toBe(chips.length);
  expect(getChipKey({ file: first, state: 'processing' })).toBe(
    getChipKey({ file: first, state: 'finished' })
  );
});

test.each(['documents', 'clear'] as const)(
  'an explicit open %s event cannot reuse the previous selected payload',
  async kind => {
    const { element } = await setup();
    element.chips = [selection];
    element.chatContextValue = { ...element.chatContextValue, ...selection };
    AIAppEvents.requestOpenWithChat.next({
      host: element.host!,
      input: 'prompt',
      context:
        kind === 'documents' ? { docs: ['new-doc'] } : { snapshot: null },
    });
    expect(element.chips.some(chip => 'snapshot' in chip)).toBe(false);
    await element.updateComplete;
    expect(element.chips).toHaveLength(kind === 'documents' ? 1 : 0);
  }
);

test('external send requests do not replace the current selected payload', async () => {
  const { element } = await setup();
  element.chips = [selection];
  element.chatContextValue = { ...element.chatContextValue, ...selection };
  const before = element.chatContextValue;
  AIAppEvents.requestSendWithChat.next({
    host: element.host!,
    input: 'pending prompt',
    context: { docs: ['new-doc'], snapshot: null },
  });
  await element.updateComplete;
  expect(element.chatContextValue).toEqual(before);
  expect(element.chips.some(chip => 'snapshot' in chip)).toBe(true);
});

test('a late successful add cannot overwrite a failure in a replacement scope', async () => {
  const { element } = await setup();
  const pending = Promise.withResolvers<void>();
  vi.spyOn(element.runtime!, 'dispatch').mockReturnValueOnce(pending.promise);
  const adding = element['addChip']({ docId: 'old-doc', state: 'processing' });
  element.runtime = createRuntime();
  await element.updateComplete;
  vi.spyOn(element.runtime!, 'dispatch').mockRejectedValueOnce(
    new Error('Failure')
  );
  await element['addChip']({ docId: 'new-doc', state: 'processing' });
  const failedChip = element.chips[0];
  expect(failedChip.state).toBe('failed');
  pending.resolve();
  await adding;
  expect(element.chips).toEqual([failedChip]);
});

test('late removal rejection cannot toast or restore context into a replacement view', async () => {
  const { element } = await setup();
  await element['addChip']({ docId: 'old-doc', state: 'finished' });
  const pending = Promise.withResolvers<void>();
  vi.spyOn(element.runtime!, 'dispatch').mockReturnValueOnce(pending.promise);
  const removing = element['removeChip'](element.chips[0]);
  element.runtime = createRuntime();
  await element.updateComplete;
  pending.reject(new Error('Private error'));
  await removing;
  expect(element.notificationService.toast).not.toHaveBeenCalled();
  expect(element.chips).toEqual([]);
});

test('a late failed add cannot replace a re-added chip in the same scope', async () => {
  const { element } = await setup();
  const pending = Promise.withResolvers<void>();
  vi.spyOn(element.runtime!, 'dispatch').mockReturnValueOnce(pending.promise);
  const adding = element['addChip']({ docId: 'same-doc', state: 'processing' });
  await element['removeChip'](element.chips[0]);
  await element['addChip']({ docId: 'same-doc', state: 'finished' });
  const currentChip = element.chips[0];
  pending.reject(new Error('Private error'));
  await adding;
  expect(element.chips).toEqual([currentChip]);
  expect(currentChip.state).toBe('finished');
});
