/**
 * @vitest-environment happy-dom
 */
import 'fake-indexeddb/auto';

import { signal } from '@preact/signals-core';
import { Framework, MemoryMemento } from '@toeverything/infra';
import { deleteDB } from 'idb';
import { render } from 'lit';
import { BehaviorSubject } from 'rxjs';
import { afterEach, expect, test, vi } from 'vitest';

import { MobileBackCoordinator } from '../../../../mobile/modules/back-coordinator';
import {
  type AIDraftGlobal,
  AIDraftService,
} from '../../../../modules/ai-button/services/ai-draft';
import { AIDraftStorage } from '../../../../modules/ai-button/services/ai-draft-storage';
import {
  CacheStorage,
  GlobalState,
} from '../../../../modules/storage/providers/global';
import { GlobalStateService } from '../../../../modules/storage/services/global';
import { AIChatRuntime, DocAIChatSessionStrategy } from '../../runtime/chat';
import type { AIRequestService } from '../../runtime/request';
import { AIChatAddContext } from '../ai-chat-add-context/ai-chat-add-context';
import { ChatPanelChips } from '../ai-chat-chips/chat-panel-chips';
import { AIChatContent } from '../ai-chat-content/ai-chat-content';
import { AIChatTabs } from '../ai-chat-toolbar/ai-chat-tabs';
import { AIChatToolbar } from '../ai-chat-toolbar/ai-chat-toolbar';
import { AISessionHistory } from '../ai-chat-toolbar/ai-session-history';
import { AIChatInput } from './ai-chat-input';
import { ChatInputPreference } from './preference-popup';

vi.unstubAllGlobals();
customElements.define('ai-chat-input', AIChatInput);
customElements.define('ai-chat-content', AIChatContent);
customElements.define('ai-chat-toolbar', AIChatToolbar);
customElements.define('ai-chat-tabs', AIChatTabs);
customElements.define('ai-session-history', AISessionHistory);
customElements.define('ai-chat-add-context', AIChatAddContext);
customElements.define('chat-panel-chips', ChatPanelChips);
customElements.define('chat-input-preference', ChatInputPreference);

const services = new Set<AIDraftService | AIDraftStorage>();
const databases = new Set<string>();

async function createInput() {
  const input = new AIChatInput();
  const textarea = document.createElement('textarea');
  textarea.value = 'pending question';
  input.isInputEmpty = false;
  Object.defineProperty(input, 'textarea', { value: textarea });
  input.chatContextValue = {
    images: [new File(['image'], 'image.png', { type: 'image/png' })],
    quote: 'selected quote',
    markdown: 'selected markdown',
  } as AIChatInput['chatContextValue'];
  const globalState = new MemoryMemento();
  const files = new MemoryMemento();
  const cache: CacheStorage = {
    get: async <T>(key: string) => files.get<T>(key),
    set: async (key, value) => {
      files.set(key, value);
    },
    del: async key => {
      files.del(key);
    },
    clear: async () => {
      files.clear();
    },
    keys: async () => files.keys(),
    watch: <T>(key: string) => files.watch<T>(key),
  };
  const image = input.chatContextValue.images[0];
  const cacheKey = 'AIDraftFile:' + image.name + image.size;
  files.set(cacheKey, new TextEncoder().encode('image').buffer);
  globalState.set<AIDraftGlobal>('AIDrafts', {
    input: textarea.value,
    quote: 'selected quote',
    markdown: 'selected markdown',
    images: [
      { name: image.name, size: image.size, type: image.type, cacheKey },
    ],
  });
  const framework = new Framework();
  const databaseName = `ai-input-draft-${crypto.randomUUID()}`;
  databases.add(databaseName);
  framework
    .impl(GlobalState, globalState)
    .impl(CacheStorage, cache)
    .service(GlobalStateService, [GlobalState])
    .service(AIDraftStorage, () => new AIDraftStorage(databaseName))
    .service(
      AIDraftService,
      container =>
        new AIDraftService(
          container.get(AIDraftStorage),
          {
            server: {
              id: 'server',
              baseUrl: 'https://draft.example.invalid',
              account$: new BehaviorSubject({ id: 'account' }),
            },
          } as never,
          container.get(GlobalStateService),
          cache
        )
    );
  const provider = framework.provider();
  const manager = provider.get(AIDraftService);
  const storage = provider.get(AIDraftStorage);
  services.add(manager);
  services.add(storage);
  input.aiDraftService = manager.createDraft('workspace-1', 'doc-1');
  await input.aiDraftService.setDraft({
    input: textarea.value,
    ...input.chatContextValue,
  });
  const setDraft = vi.spyOn(input.aiDraftService, 'setDraft');
  const content = new AIChatContent();
  content.aiDraftService = input.aiDraftService;
  content.chatContextValue = {
    ...content.chatContextValue,
    ...input.chatContextValue,
  };
  input.updateContext = change => {
    content['updateContext'](change);
    input.chatContextValue = content.chatContextValue;
  };
  const settleDrafts = async () => {
    for (const result of setDraft.mock.results) {
      if (result.type === 'return') await result.value;
    }
  };
  input.chips = [];
  input.reasoningConfig = { enabled: signal(false), setEnabled: vi.fn() };
  input.aiToolsConfigService = {
    config: { value: {} },
  } as AIChatInput['aiToolsConfigService'];
  input.aiModelService = {
    modelId: { value: 'test-model' },
  } as AIChatInput['aiModelService'];

  let finish!: () => void;
  const finished = new Promise<void>(resolve => {
    finish = resolve;
  });
  const request = {
    createSessionWithHistory: vi.fn().mockResolvedValue({
      sessionId: 'session-1',
      docId: 'doc-1',
      messages: [],
    }),
    executeAction: vi.fn().mockResolvedValue({
      async *[Symbol.asyncIterator]() {
        await finished;
        yield 'answer';
      },
    }),
    getActiveEditorContext: vi.fn(),
    cancelActiveEditorWork: vi.fn(),
    histories: { ids: vi.fn().mockResolvedValue([]) },
  } as unknown as AIRequestService;
  input.runtime = new AIChatRuntime({
    scope: { kind: 'doc', workspaceId: 'workspace-1', docId: 'doc-1' },
    request,
    strategy: new DocAIChatSessionStrategy(),
  });
  const dispatch = vi.spyOn(input.runtime, 'dispatch');
  return {
    input,
    textarea,
    setDraft,
    dispatch,
    finish,
    globalState,
    cache,
    storage,
    settleDrafts,
  };
}

afterEach(async () => {
  for (const service of services) service.dispose();
  services.clear();
  await Promise.all([...databases].map(name => deleteDB(name)));
  databases.clear();
  vi.restoreAllMocks();
});

test.each(['  indented code\nnext line  \n', 'Hello ', '  \n\t'])(
  'draft persistence preserves exact whitespace: %j',
  async value => {
    const { input, textarea, dispatch } = await createInput();
    textarea.value = value;
    await input['_handleInput']();
    expect((await input.aiDraftService!.getDraft()).input).toBe(value);
    expect(textarea.value).toBe(value);
    expect(input.isInputEmpty).toBe(!value.trim());
    expect(dispatch).not.toHaveBeenCalled();
    input.runtime?.dispose();
  }
);

test('composer exposes labeled native actions, bidirectional input and real disabled state', async () => {
  const { input, dispatch, finish, settleDrafts } = await createInput();
  input.searchMenuConfig = {
    addContextAvailable: false,
  } as AIChatInput['searchMenuConfig'];
  input.isInputEmpty = true;
  const target = document.createElement('div');
  render(input['render'](), target);
  const textarea = target.querySelector('textarea');
  expect(textarea?.getAttribute('aria-label')).toBe('Message to AI');
  expect(textarea?.dir).toBe('auto');
  const send = target.querySelector<HTMLButtonElement>(
    '[data-testid="chat-panel-send"]'
  );
  expect(send?.tagName).toBe('BUTTON');
  expect(send?.getAttribute('aria-label')).toBe('Send message');
  expect(send?.disabled).toBe(true);
  send?.click();
  expect(dispatch).not.toHaveBeenCalled();
  const removeQuote =
    target.querySelector<HTMLButtonElement>('.chat-quote-close');
  expect(removeQuote?.getAttribute('aria-label')).toBe(
    'Remove quoted selection'
  );
  removeQuote?.click();
  expect(input.chatContextValue.quote).toBe('');
  input.runtimeSnapshot = {
    ...input.runtime!.getSnapshot(),
    status: 'loading',
  };
  render(input['render'](), target);
  const stop = target.querySelector<HTMLButtonElement>(
    '[data-testid="chat-panel-stop"]'
  );
  expect(stop?.getAttribute('aria-label')).toBe('Stop generating');
  expect(stop?.disabled).toBe(false);
  stop?.click();
  expect(dispatch).toHaveBeenCalledWith({ type: 'stop' });
  finish();
  await settleDrafts();
  input.runtime?.dispose();
});

test('chat toolbar actions are labeled native buttons and pin state is announced', async () => {
  const toolbar = new AIChatToolbar();
  toolbar.runtimeSnapshot = {
    status: 'idle',
    uiPolicy: { canCreateNewSession: true, canPinActiveSession: true },
  } as AIChatToolbar['runtimeSnapshot'];
  const dispatch = vi.fn().mockResolvedValue(undefined);
  toolbar.runtime = {
    dispatch,
    getSnapshot: () => toolbar.runtimeSnapshot,
    captureScope: () => () => true,
  } as unknown as AIChatRuntime;
  const target = toolbar;
  document.body.append(toolbar);
  await toolbar.updateComplete;
  try {
    const buttons = Array.from(target.querySelectorAll('button'));
    expect(buttons.map(button => button.getAttribute('aria-label'))).toEqual([
      'New chat',
      'Pin this chat',
      'Chat history',
    ]);
    expect(buttons[1].getAttribute('aria-pressed')).toBe('false');
    buttons[0].click();
    await vi.waitFor(() =>
      expect(dispatch).toHaveBeenCalledWith({ type: 'createNewSession' })
    );
    toolbar.session = { pinned: true } as AIChatToolbar['session'];
    toolbar.runtimeSnapshot = {
      ...toolbar.runtimeSnapshot,
      status: 'transmitting',
    };
    await toolbar.updateComplete;
    const pin = target.querySelector<HTMLButtonElement>(
      '[data-testid="ai-panel-pin-chat"]'
    );
    expect(pin?.getAttribute('aria-label')).toBe('Unpin this chat');
    expect(pin?.getAttribute('aria-pressed')).toBe('true');
    expect(pin?.disabled).toBe(true);
  } finally {
    toolbar.remove();
  }
});

test('keeps input and attachments on preparation failure and clears them on accepted retry before streaming finishes', async () => {
  const { input, textarea, setDraft, dispatch, finish, settleDrafts } =
    await createInput();
  const originalImages = input.chatContextValue.images;
  vi.spyOn(FileReader.prototype, 'readAsDataURL').mockImplementationOnce(
    function (this: FileReader) {
      this.dispatchEvent(new ProgressEvent('error'));
    }
  );

  await expect(
    input['_onTextareaSend'](new MouseEvent('click'))
  ).rejects.toBeDefined();
  expect(textarea.value).toBe('pending question');
  expect(input.isInputEmpty).toBe(false);
  expect(setDraft).not.toHaveBeenCalled();
  expect(input.chatContextValue.images).toEqual(originalImages);
  expect(input.chatContextValue.quote).toBe('selected quote');
  expect(dispatch).not.toHaveBeenCalled();

  const completion = input['_onTextareaSend'](new MouseEvent('click'));
  await vi.waitFor(() => expect(dispatch).toHaveBeenCalledOnce());
  expect(textarea.value).toBe('');
  expect(input.isInputEmpty).toBe(true);
  expect(setDraft).toHaveBeenCalledWith({ input: '' });
  expect(input.chatContextValue.images).toEqual([]);
  expect(input.chatContextValue.quote).toBe('');
  expect(input.runtime?.getSnapshot().status).toBe('loading');
  await settleDrafts();
  expect(await input.aiDraftService!.getDraft()).toMatchObject({
    input: '',
    images: [],
    quote: '',
    markdown: '',
  });
  finish();
  await completion;
  expect(input.runtime?.getSnapshot().status).toBe('success');
});

test('preserves edits and newly attached images while preparing and ignores duplicate submission', async () => {
  const { input, textarea, setDraft, dispatch, finish, settleDrafts } =
    await createInput();
  const readers: FileReader[] = [];
  vi.spyOn(FileReader.prototype, 'readAsDataURL').mockImplementationOnce(
    function (this: FileReader) {
      readers.push(this);
    }
  );
  const sentImage = input.chatContextValue.images[0];
  const completion = input['_onTextareaSend'](new MouseEvent('click'));
  await input['_onTextareaSend'](new MouseEvent('click'));
  expect(dispatch).not.toHaveBeenCalled();

  textarea.value = 'next question';
  await input['_handleInput']();
  const nextImage = new File(['new image'], 'next.png', { type: 'image/png' });
  input.updateContext({
    images: [sentImage, nextImage],
    quote: 'new quote',
    markdown: 'new markdown',
  });
  const reader = readers[0];
  Object.defineProperty(reader, 'result', {
    value: 'data:image/png;base64,aW1hZ2U=',
  });
  reader.dispatchEvent(new ProgressEvent('load'));
  await vi.waitFor(() => expect(dispatch).toHaveBeenCalledOnce());

  expect(textarea.value).toBe('next question');
  expect(setDraft).not.toHaveBeenCalledWith({ input: '' });
  expect(input.chatContextValue.images).toEqual([nextImage]);
  expect(input.chatContextValue.quote).toBe('new quote');
  expect(input.chatContextValue.markdown).toBe('new markdown');
  await settleDrafts();
  expect(await input.aiDraftService!.getDraft()).toMatchObject({
    input: 'next question',
    images: [{ name: 'next.png' }],
    quote: 'new quote',
    markdown: 'new markdown',
  });
  expect(dispatch.mock.calls[0][0]).toMatchObject({
    input: 'pending question',
    attachments: [sentImage],
  });
  finish();
  await completion;
});

test.each(['unavailable', 'busy'] as const)(
  'keeps the draft when the runtime is %s',
  async mode => {
    const { input, textarea, setDraft, finish, settleDrafts } =
      await createInput();
    let competingSend: Promise<void> | undefined;
    input.updateContext({ images: [] });
    await settleDrafts();
    setDraft.mockClear();
    if (mode === 'unavailable') input.runtime = null;
    if (mode === 'busy') {
      competingSend = input.runtime!.dispatch({
        type: 'send',
        input: 'another sender',
      });
    }
    await input['_onTextareaSend'](new MouseEvent('click'));
    expect(textarea.value).toBe('pending question');
    expect(setDraft).not.toHaveBeenCalled();
    finish();
    await competingSend;
  }
);

test('keeps the draft when another sender occupies the runtime during preparation', async () => {
  const { input, textarea, setDraft, finish } = await createInput();
  const readers: FileReader[] = [];
  vi.spyOn(FileReader.prototype, 'readAsDataURL').mockImplementationOnce(
    function (this: FileReader) {
      readers.push(this);
    }
  );
  const originalImages = input.chatContextValue.images;
  const completion = input['_onTextareaSend'](new MouseEvent('click'));
  const competingSend = input.runtime!.dispatch({
    type: 'send',
    input: 'another sender',
  });
  const reader = readers[0];
  Object.defineProperty(reader, 'result', {
    value: 'data:image/png;base64,aW1hZ2U=',
  });
  reader.dispatchEvent(new ProgressEvent('load'));
  await completion;
  expect(textarea.value).toBe('pending question');
  expect(input.chatContextValue.images).toEqual(originalImages);
  expect(setDraft).not.toHaveBeenCalled();
  finish();
  await competingSend;
});

test('Stop cannot run the successful chat persistence callback', async () => {
  const { input, finish } = await createInput();
  input.updateContext({ images: [] });
  const completed = vi.fn();
  input.onChatSuccess = completed;
  const sending = input.send('question');
  await vi.waitFor(() =>
    expect(input.runtime?.getSnapshot().status).toBe('loading')
  );
  await input.runtime!.dispatch({ type: 'stop' });
  finish();
  await sending;
  expect(completed).not.toHaveBeenCalled();
  input.runtime?.dispose();
});

test('scope reset during attachment preparation cannot send into the new account', async () => {
  const { input, dispatch, textarea, finish } = await createInput();
  const readers: FileReader[] = [];
  vi.spyOn(FileReader.prototype, 'readAsDataURL').mockImplementationOnce(
    function (this: FileReader) {
      readers.push(this);
    }
  );
  const sending = input['_onTextareaSend'](new MouseEvent('click'));
  await input.runtime!.dispatch({ type: 'initialize' });
  dispatch.mockClear();
  Object.defineProperty(readers[0], 'result', {
    value: 'data:image/png;base64,aW1hZ2U=',
  });
  readers[0].dispatchEvent(new ProgressEvent('load'));
  finish();
  await sending;
  expect(dispatch).not.toHaveBeenCalled();
  expect(textarea.value).toBe('pending question');
  input.runtime?.dispose();
});

test.each(['stop', 'dispose', 'disconnect'] as const)(
  '%s cancels pending attachment readers and releases preparation immediately',
  async reason => {
    const { input, dispatch } = await createInput();
    vi.spyOn(FileReader.prototype, 'readAsDataURL').mockImplementation(
      () => {}
    );
    const abort = vi.spyOn(FileReader.prototype, 'abort');
    const sending = input.send('question');
    if (reason === 'stop') await input.runtime!.dispatch({ type: 'stop' });
    else if (reason === 'dispose') input.runtime!.dispose();
    else input.disconnectedCallback();
    expect(abort).toHaveBeenCalledOnce();
    expect(input['isPreparing']).toBe(false);
    await sending;
    expect(dispatch.mock.calls.some(([action]) => action.type === 'send')).toBe(
      false
    );
    input.runtime?.dispose();
  }
);

test.each(['deferred', 'failed'] as const)(
  'preserves later edits and reports %s accepted-context persistence',
  async mode => {
    const {
      input,
      textarea,
      dispatch,
      finish,
      globalState,
      storage,
      settleDrafts,
    } = await createInput();
    const consoleError = vi
      .spyOn(console, 'error')
      .mockImplementation(() => undefined);
    const consoleWarning = vi
      .spyOn(console, 'warn')
      .mockImplementation(() => {});
    let release!: () => void;
    const held = new Promise<void>(resolve => {
      release = resolve;
    });
    const write = storage.write.bind(storage);
    vi.spyOn(storage, 'write').mockImplementationOnce(async (...args) => {
      if (mode === 'failed') throw new Error('storage unavailable');
      await held;
      return write(...args);
    });
    const completion = input['_onTextareaSend'](new MouseEvent('click'));
    await vi.waitFor(() => expect(dispatch).toHaveBeenCalledOnce());
    expect(textarea.value).toBe('');
    textarea.value = 'next persisted question';
    const edit = input['_handleInput']();
    release();
    await edit;
    if (mode === 'failed')
      await expect(settleDrafts()).rejects.toThrow('storage unavailable');
    else await settleDrafts();
    expect(consoleError).not.toHaveBeenCalled();
    if (mode === 'failed')
      expect(consoleWarning).toHaveBeenCalledExactlyOnceWith(
        'AI draft could not be saved.'
      );
    expect(await input.aiDraftService!.getDraft()).toMatchObject({
      input: 'next persisted question',
      images: mode === 'failed' ? [expect.any(File)] : [],
      quote: mode === 'failed' ? 'selected quote' : '',
      markdown: mode === 'failed' ? 'selected markdown' : '',
    });
    expect(globalState.get('AIDrafts')).toMatchObject({
      input: 'pending question',
      quote: 'selected quote',
      markdown: 'selected markdown',
    });
    finish();
    await completion;
  }
);

async function createHistoryToolbar(overrides: Partial<AIRequestService> = {}) {
  const request = {
    getSessions: vi.fn().mockResolvedValue([]),
    getRecentSessions: vi.fn().mockResolvedValue([]),
    cancelActiveEditorWork: vi.fn(),
    ...overrides,
  } as unknown as AIRequestService;
  const toolbar = new AIChatToolbar();
  toolbar.runtime = new AIChatRuntime({
    scope: { kind: 'doc', workspaceId: 'workspace-1', docId: 'doc-1' },
    request,
    strategy: new DocAIChatSessionStrategy(),
  });
  toolbar.runtimeSnapshot = toolbar.runtime.getSnapshot();
  document.body.append(toolbar);
  await toolbar.updateComplete;
  toolbar.historyButton.checkVisibility = () => true;
  return { toolbar, request };
}

function currentHistory() {
  return [...document.querySelectorAll('.blocksuite-portal')]
    .map(portal =>
      portal.shadowRoot?.querySelector<AISessionHistory>('ai-session-history')
    )
    .find(history => history);
}

test.each([
  'close',
  'disconnect',
  'dispose',
  'scope',
  'reset',
  'runtime',
  'back',
] as const)(
  'does not reopen chat history after %s while history is loading',
  async reason => {
    const pending = Promise.withResolvers<[]>();
    const { toolbar, request } = await createHistoryToolbar({
      getSessions: vi.fn().mockReturnValue(pending.promise),
    });
    const runtime = toolbar.runtime;
    const unregister = vi.fn();
    let back: (() => void) | undefined;
    toolbar.onHistoryOpen = close => {
      back = close;
      return unregister;
    };
    try {
      const completion = toolbar['toggleHistoryMenu']();
      const controller = toolbar['abortController'];
      expect(controller).not.toBeNull();
      const history = currentHistory()!;
      expect(history).toBeDefined();
      await history.updateComplete;
      expect(history.querySelector('[role="status"]')?.textContent).toContain(
        'loading history'
      );
      if (reason === 'close') toolbar.closeHistoryMenu();
      else if (reason === 'disconnect') toolbar.remove();
      else if (reason === 'dispose') runtime.dispose();
      else if (reason === 'back') back!();
      else if (reason === 'reset') {
        vi.mocked(request.getSessions).mockResolvedValue([]);
        await runtime.dispatch({ type: 'initialize' });
      } else if (reason === 'scope') {
        await runtime.dispatch({
          type: 'setScope',
          scope: { kind: 'workspace', workspaceId: 'workspace-2' },
        });
      } else {
        toolbar.runtime = new AIChatRuntime({
          scope: { kind: 'doc', workspaceId: 'workspace-2', docId: 'doc-2' },
          request,
          strategy: new DocAIChatSessionStrategy(),
        });
        await toolbar.updateComplete;
      }
      expect(controller?.signal.aborted).toBe(true);
      expect(vi.mocked(request.getSessions).mock.calls[0][3]?.aborted).toBe(
        true
      );
      expect(unregister).toHaveBeenCalledOnce();
      expect(history.isConnected).toBe(false);
      pending.resolve([]);
      await expect(completion).resolves.toBeUndefined();
      expect(currentHistory()).toBeUndefined();
      expect(toolbar['abortController']).toBeNull();
      expect(runtime['listeners'].size).toBe(0);
    } finally {
      pending.resolve([]);
      toolbar.remove();
      toolbar.runtime.dispose();
      runtime.dispose();
    }
  }
);

test.each(['failure', 'reset', 'disconnect'] as const)(
  'does not switch a pinned chat after unpin %s',
  async reason => {
    const confirmation = Promise.withResolvers<boolean>();
    const { toolbar, request } = await createHistoryToolbar({
      updateSession: vi.fn().mockRejectedValue(new Error('Update failed')),
    });
    const dispatch = vi.spyOn(toolbar.runtime, 'dispatch');
    toolbar.session = { pinned: true } as AIChatToolbar['session'];
    toolbar.notificationService = {
      confirm: vi.fn().mockReturnValue(confirmation.promise),
      toast: vi.fn(),
    } as unknown as AIChatToolbar['notificationService'];
    try {
      const completion = toolbar['onPlusClick']();
      if (reason === 'reset')
        await toolbar.runtime.dispatch({ type: 'initialize' });
      if (reason === 'disconnect') toolbar.remove();
      if (reason === 'failure') {
        dispatch.mockImplementationOnce(async () => {
          throw new Error('Update failed');
        });
      }
      confirmation.resolve(true);
      await completion;
      expect(dispatch).not.toHaveBeenCalledWith({ type: 'createNewSession' });
      if (reason !== 'failure') {
        expect(dispatch).not.toHaveBeenCalledWith({
          type: 'togglePinActiveSession',
        });
        expect(request.updateSession).not.toHaveBeenCalled();
      }
    } finally {
      confirmation.resolve(false);
      toolbar.remove();
      toolbar.runtime.dispose();
    }
  }
);

test('history failure is not empty success and retry updates the open popup', async () => {
  const { toolbar, request } = await createHistoryToolbar({
    getSessions: vi
      .fn()
      .mockRejectedValueOnce(new Error('private provider details'))
      .mockResolvedValue([]),
  });
  try {
    toolbar.historyButton.focus();
    await toolbar['toggleHistoryMenu']();
    const history = currentHistory()!;
    await history.updateComplete;
    expect(toolbar.historyButton.getAttribute('aria-expanded')).toBe('true');
    expect(
      history.querySelector('[role="dialog"]')?.getAttribute('aria-label')
    ).toBe('Chat history');
    expect(history.querySelector('[role="alert"]')?.textContent).toContain(
      'Chat history is unavailable'
    );
    expect(history.textContent).not.toContain('private provider details');
    expect(history.querySelector('.empty-container')).toBeNull();
    const retry = history.querySelector<HTMLButtonElement>(
      '.error-container button'
    )!;
    retry.focus();
    retry.click();
    await vi.waitFor(() =>
      expect(history.querySelector('.empty-container')).not.toBeNull()
    );
    expect(request.getRecentSessions).toHaveBeenCalledOnce();
    const dialog = history.querySelector<HTMLElement>('[role="dialog"]')!;
    expect((history.getRootNode() as ShadowRoot).activeElement === dialog).toBe(
      true
    );
    for (const options of [{ isComposing: true }, { repeat: true }]) {
      dialog.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Escape',
          bubbles: true,
          ...options,
        })
      );
      expect(history.isConnected).toBe(true);
    }
    dialog.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })
    );
    expect(history.isConnected).toBe(false);
    expect(document.activeElement).toBe(toolbar.historyButton);
    await toolbar.updateComplete;
    expect(toolbar.historyButton.getAttribute('aria-expanded')).toBe('false');
  } finally {
    toolbar.remove();
    toolbar.runtime.dispose();
  }
});

test('mobile Back dismisses popup history before the underlying chat', async () => {
  const { toolbar } = await createHistoryToolbar();
  const framework = new Framework();
  framework.service(MobileBackCoordinator);
  const coordinator = framework.provider().get(MobileBackCoordinator);
  const closeChat = vi.fn();
  const chatLayer = coordinator.registerVisual({ handle: closeChat });
  toolbar.onHistoryOpen = close =>
    coordinator.registerVisual({ handle: close }).dispose;
  try {
    await toolbar['toggleHistoryMenu']();
    expect(currentHistory()).toBeDefined();
    expect(coordinator.request('system-back')).toBe(true);
    expect(currentHistory()).toBeUndefined();
    expect(closeChat).not.toHaveBeenCalled();
    expect(coordinator.request('system-back')).toBe(true);
    expect(closeChat).toHaveBeenCalledOnce();
  } finally {
    toolbar.remove();
    toolbar.runtime.dispose();
    chatLayer.dispose();
  }
});

test('history rows and tabs use separate native selection, document and deletion buttons', async () => {
  const session: NonNullable<AIChatToolbar['session']> = {
    sessionId: 'chat-1',
    workspaceId: 'workspace-1',
    docId: 'doc-1',
    title: 'Synthetic chat',
    messages: [],
    parentSessionId: null,
    promptName: 'Chat With AFFiNE AI',
    action: null,
    pinned: false,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  const history = new AISessionHistory();
  history.currentDocSessions = [session];
  history.session = session;
  history.docDisplayConfig = {
    getIcon: () => '',
    getTitle: () => 'Synthetic document',
  } as unknown as AISessionHistory['docDisplayConfig'];
  history.onSessionClick = vi.fn();
  history.onDocClick = vi.fn();
  history.onSessionDelete = vi.fn();
  const tabs = new AIChatTabs();
  const dispatch = vi.fn().mockResolvedValue(undefined);
  tabs.runtime = { dispatch } as unknown as AIChatRuntime;
  tabs.runtimeSnapshot = {
    sessions: [session],
    tabs: [{ kind: 'session', sessionId: session.sessionId }],
    activeSessionId: null,
  } as AIChatTabs['runtimeSnapshot'];
  document.body.append(history, tabs);
  try {
    await Promise.all([history.updateComplete, tabs.updateComplete]);
    const select =
      history.querySelector<HTMLButtonElement>('.ai-session-title')!;
    expect(select.tagName).toBe('BUTTON');
    expect(select.getAttribute('aria-current')).toBe('true');
    select.click();
    expect(history.onDocClick).toHaveBeenCalledExactlyOnceWith(
      'doc-1',
      'chat-1'
    );
    history
      .querySelector<HTMLButtonElement>('.ai-session-item-delete')!
      .click();
    expect(history.onSessionDelete).toHaveBeenCalledExactlyOnceWith(session);
    expect(history.onDocClick).toHaveBeenCalledOnce();
    expect(history.querySelector('button button')).toBeNull();
    expect(
      history.querySelector('.ai-session-doc')?.getAttribute('aria-label')
    ).toBe('Open document: Synthetic document');
    tabs.querySelector<HTMLButtonElement>('.tab-select')!.click();
    expect(dispatch).toHaveBeenCalledExactlyOnceWith({
      type: 'openSession',
      sessionId: 'chat-1',
    });
    dispatch.mockClear();
    const close = tabs.querySelector<HTMLButtonElement>('.tab-close')!;
    expect(close.getAttribute('aria-label')).toBe(
      'Close chat tab: Synthetic chat'
    );
    close.click();
    expect(dispatch).toHaveBeenCalledExactlyOnceWith({
      type: 'closeTab',
      tabId: 'chat-1',
    });
    expect(tabs.querySelector('button button')).toBeNull();
  } finally {
    history.remove();
    tabs.remove();
  }
});

test('disconnecting chat releases its source and preference menus immediately', async () => {
  const context = new AIChatAddContext();
  context.searchMenuConfig = {
    addContextAvailable: true,
  } as AIChatAddContext['searchMenuConfig'];
  const chips = new ChatPanelChips();
  chips.chips = [];
  chips.docDisplayConfig = {
    getTags: () => ({ signal: signal([]), cleanup: vi.fn() }),
    getCollections: () => ({ signal: signal([]), cleanup: vi.fn() }),
  } as unknown as ChatPanelChips['docDisplayConfig'];
  const preference = new ChatInputPreference();
  preference.aiModelService = {
    models: signal([]),
    modelId: signal(undefined),
  } as unknown as ChatInputPreference['aiModelService'];
  document.body.append(context, chips, preference);
  await Promise.all([
    context.updateComplete,
    chips.updateComplete,
    preference.updateComplete,
  ]);
  const contextController = new AbortController();
  const chipsController = new AbortController();
  const closeMenu = vi.fn();
  context['abortController'] = contextController;
  chips['_abortController'] = chipsController;
  preference['preferenceMenu'] = {
    close: closeMenu,
  } as unknown as NonNullable<ChatInputPreference['preferenceMenu']>;
  context.remove();
  chips.remove();
  preference.remove();
  expect(contextController.signal.aborted).toBe(true);
  expect(chipsController.signal.aborted).toBe(true);
  expect(closeMenu).toHaveBeenCalledOnce();
  expect(preference['preferenceMenu']).toBeUndefined();
});
