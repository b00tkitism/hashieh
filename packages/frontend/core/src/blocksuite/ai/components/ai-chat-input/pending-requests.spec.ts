/**
 * @vitest-environment happy-dom
 */
import 'fake-indexeddb/auto';

import { signal } from '@preact/signals-core';
import { Framework, MemoryMemento } from '@toeverything/infra';
import { deleteDB } from 'idb';
import { html } from 'lit';
import { BehaviorSubject } from 'rxjs';
import { afterEach, expect, test, vi } from 'vitest';

import { AIDraftService } from '../../../../modules/ai-button/services/ai-draft';
import { emptyDraftContext } from '../../../../modules/ai-button/services/ai-draft-context';
import { AIDraftStorage } from '../../../../modules/ai-button/services/ai-draft-storage';
import { AIPendingStorage } from '../../../../modules/ai-button/services/ai-pending-storage';
import { AIAppEvents } from '../../provider/ai-app-events';
import { pendingActivity } from '../../provider/pending-activity';
import {
  bindPendingChatRequests,
  keepQuestion,
} from '../../provider/pending-chat-requests';
import { AIChatRuntime, DocAIChatSessionStrategy } from '../../runtime/chat';
import { setAIRequestService } from '../../runtime/request/provider';
import type { AIRequestService } from '../../runtime/request/service';
import { AIChatInput } from './ai-chat-input';

vi.unstubAllGlobals();

class PendingInput extends AIChatInput {
  override render() {
    return html`${this['pendingRequests'].render()}<textarea></textarea>`;
  }
}
customElements.define('pending-request-input-test', PendingInput);

const cleanups: (() => void)[] = [];
const databases = new Set<string>();

async function setup() {
  const account = new BehaviorSubject<{ id: string } | null>({
    id: 'account-a',
  });
  const database = `pending-ui-${crypto.randomUUID()}`;
  databases.add(database);
  databases.add(`${database}-draft`);
  const framework = new Framework();
  framework.service(AIPendingStorage, () => new AIPendingStorage(database));
  framework.service(
    AIDraftStorage,
    () => new AIDraftStorage(`${database}-draft`)
  );
  const server = {
    id: 'server-a',
    baseUrl: 'https://pending.example.invalid',
    account$: account,
  };
  framework.service(
    AIDraftService,
    container =>
      new AIDraftService(
        container.get(AIDraftStorage),
        { server } as never,
        { globalState: new MemoryMemento() } as never,
        { get: async () => undefined } as never,
        container.get(AIPendingStorage)
      )
  );
  const provider = framework.provider();
  const drafts = provider.get(AIDraftService);
  const storage = provider.get(AIPendingStorage);
  const draft = drafts.createDraft('workspace-a', 'doc-a');
  await draft.setDraft({
    ...emptyDraftContext(),
    input: 'unrelated typed draft',
    quote: 'unrelated quote',
    markdown: '',
    docs: ['unrelated-doc'],
    images: [],
  });
  await draft.getDraft();
  const host = {
    isConnected: true,
    store: { id: 'doc-a', workspace: { id: 'workspace-a' } },
  };
  const request = {
    getSessions: vi.fn().mockResolvedValue([]),
    getRecentSessions: vi.fn().mockResolvedValue([]),
    getSession: vi.fn().mockResolvedValue(null),
    createSessionWithHistory: vi.fn().mockResolvedValue({
      sessionId: 'session-a',
      workspaceId: 'workspace-a',
      docId: 'doc-a',
      messages: [],
    }),
    getActiveEditorContext: vi.fn(() => 'open editor'),
    activateEditor: vi.fn(),
    cancelActiveEditorWork: vi.fn(),
    waitForSelectedSources: vi.fn().mockResolvedValue(undefined),
    executeAction: vi.fn(async (_action, options) => {
      options.onMessageCreated?.('saved-message');
      return (async function* () {
        yield 'answer';
      })();
    }),
    histories: { ids: vi.fn().mockResolvedValue([]) },
    getAnswer: vi.fn().mockResolvedValue(undefined),
    stopAnswer: vi.fn().mockResolvedValue(undefined),
    keepMessage: vi.fn().mockResolvedValue('kept'),
  } as unknown as AIRequestService;
  setAIRequestService(request, 'workspace-a');
  AIAppEvents.userInfo.next({
    id: 'account-a',
    name: 'Test',
    email: 'test@example.invalid',
    avatarUrl: null,
  });
  const unbind = bindPendingChatRequests(drafts, 'workspace-a', request);
  const runtime = new AIChatRuntime({
    request,
    scope: { kind: 'doc', workspaceId: 'workspace-a', docId: 'doc-a' },
    strategy: new DocAIChatSessionStrategy(),
  });
  await runtime.dispatch({ type: 'initialize' });
  await runtime.dispatch({
    type: 'setComposerText',
    text: 'unrelated runtime draft',
  });
  await runtime.dispatch({
    type: 'addAttachment',
    attachment: 'unrelated-blob',
  });
  await runtime.dispatch({
    type: 'addScopeSelector',
    item: { kind: 'doc', docId: 'unrelated-doc' },
  });
  const input = new PendingInput();
  input.host = host as never;
  input.workspaceId = 'workspace-a';
  input.docId = 'doc-a';
  input.runtime = runtime;
  input.serverService = { server } as never;
  input.aiDraftService = draft;
  input.chatContextValue = {
    ...emptyDraftContext(),
    images: [],
    quote: 'unrelated quote',
    markdown: '',
    docs: ['unrelated-doc'],
    messages: [],
    status: 'idle',
    error: null,
    abortController: null,
  };
  input.aiModelService = {
    setScope: vi.fn(),
    modelId: signal(undefined),
  } as never;
  input.reasoningConfig = { enabled: signal(false), setEnabled: vi.fn() };
  input.aiToolsConfigService = { config: signal({}) } as never;
  input.docDisplayConfig = {
    getDocMeta: () => undefined,
    getTitle: (docId: string) => docId,
    getTagTitle: () => '',
    isSourceAvailable: async () => true,
    findSource: () => undefined,
  } as never;
  input.captureSendContext = vi.fn();
  input.updateContext = vi.fn();
  input.onChatSuccess = vi.fn();
  const confirm = vi.fn(async () => true);
  input.notificationService = { confirm, toast: vi.fn() } as never;
  const source = {
    quote: 'selected quote',
    markdown: '**selected**',
    docs: ['selected-doc'],
    attachments: [{ sourceId: 'selected-blob', name: 'selected.pdf' }],
    html: '<script>not executable</script>',
    images: [
      new File(['image'], 'selected.png', {
        type: 'image/png',
        lastModified: 1,
      }),
    ],
  };
  const keep = (text: string) => {
    const known = new Set(draft.pending.retained().map(({ id }) => id));
    const question = keepQuestion(host as never, text, source.quote);
    const { id, createdAt } = draft.pending
      .retained()
      .find(item => !known.has(item.id))!;
    /** Rejects if it is only in memory. */
    const saved = async () => {
      for (;;) {
        const item = draft.pending.retained().find(item => item.id === id);
        if (!item) return;
        if (!item.saving) throw new Error('not saved');
        await new Promise(resolve => setTimeout(resolve, 1));
      }
    };
    return { ...question, identity: { id, createdAt }, saved };
  };
  const publish = (text = 'retained request') => {
    const question = keep(text);
    question.fill(source);
    question.send();
    return question;
  };
  const mount = async () => {
    document.body.append(input);
    await input.updateComplete;
    await vi.waitFor(() =>
      expect(input.textarea.value).toBe('unrelated typed draft')
    );
  };
  /** What a new page finds: the storage, and nothing of what this one did. */
  const reload = async () => {
    input.remove();
    AIAppEvents.requestSendWithChat.next(null);
    for (const { id } of [
      ...draft.pending.retained(),
      ...(await draft.pending.list()),
    ])
      pendingActivity.end(id);
    await runtime.dispatch({ type: 'initialize' });
    await mount();
  };
  cleanups.push(() => {
    unbind();
    runtime.dispose();
    drafts.dispose();
    storage.dispose();
    provider.get(AIDraftStorage).dispose();
  });
  return {
    input,
    draft,
    drafts,
    request,
    runtime,
    account,
    host,
    source,
    keep,
    publish,
    mount,
    reload,
    confirm,
    storage,
    unbind,
  };
}

function button(container: ParentNode, text: string) {
  const found = [...container.querySelectorAll('button')].find(
    button => button.textContent?.trim() === text
  );
  expect(found, text).toBeDefined();
  return found!;
}

/** The question, once the person has to do something about it. */
async function undelivered(input: PendingInput) {
  await vi.waitFor(() => {
    expect(input.querySelector('[data-testid=pending-send]')).not.toBeNull();
    expect(button(input, 'Send again').disabled).toBe(false);
  });
  return input.querySelector<HTMLElement>('[data-pending-id]')!;
}

const isIdle = (input: PendingInput) => !input['pendingRequests']['isSending'];

/** Fails at the IndexedDB boundary, leaving the typed draft's database usable. */
function breakStorage(storage: AIPendingStorage) {
  const open = indexedDB.open.bind(indexedDB);
  let broken = true;
  vi.spyOn(indexedDB, 'open').mockImplementation((name, version) => {
    if (broken && !name.endsWith('-draft'))
      throw new DOMException('storage is full', 'QuotaExceededError');
    return open(name, version);
  });
  storage['database'] = undefined;
  return () => {
    broken = false;
  };
}

const unloadIsBlocked = () =>
  !window.dispatchEvent(new Event('beforeunload', { cancelable: true }));

afterEach(async () => {
  vi.useRealTimers();
  localStorage.clear();
  document.body.replaceChildren();
  for (const cleanup of cleanups.splice(0)) cleanup();
  AIAppEvents.requestSendWithChat.next(null);
  AIAppEvents.requestOpenWithChat.next(null);
  setAIRequestService(null);
  AIAppEvents.userInfo.next(null);
  vi.restoreAllMocks();
  await Promise.all([...databases].map(name => deleteDB(name)));
  databases.clear();
});

test('questions asked before the chat opens are stored, then sent once each and in order', async () => {
  const { publish, draft, request, input, mount } = await setup();
  const first = publish('first request');
  const second = publish('second request');
  await Promise.all([first.saved(), second.saved()]);
  expect((await draft.pending.list()).map(item => item.input).sort()).toEqual([
    'first request',
    'second request',
  ]);
  expect(request.executeAction).not.toHaveBeenCalled();
  await mount();
  await vi.waitFor(async () => expect(await draft.pending.list()).toEqual([]));
  expect(
    vi.mocked(request.executeAction).mock.calls.map(([, options]) => {
      return (options as { input: string }).input;
    })
  ).toEqual(['first request', 'second request']);
  expect(await draft.getDraft()).toMatchObject({
    input: 'unrelated typed draft',
    docs: ['unrelated-doc'],
  });
  expect(input.querySelector('[data-pending-id]')).toBeNull();
  expect(input.updateContext).not.toHaveBeenCalled();
});

test('a question goes out at once with its own sources, and nothing of the draft', async () => {
  const { publish, draft, request, runtime, input, mount, source } =
    await setup();
  await mount();
  const composer = runtime.getSnapshot().composer;
  const seen: string[] = [];
  const observer = new MutationObserver(() =>
    seen.push(input.querySelector('.chat-pending')!.textContent!.trim())
  );
  observer.observe(input, { childList: true, subtree: true });
  publish();
  await vi.waitFor(async () => {
    expect(request.executeAction).toHaveBeenCalledOnce();
    expect(await draft.pending.list()).toEqual([]);
    expect(isIdle(input)).toBe(true);
  });
  observer.disconnect();
  // The person only ever sees the chat.
  expect(seen.filter(text => text)).toEqual([]);
  expect(request.executeAction).toHaveBeenCalledWith(
    'chat',
    expect.objectContaining({
      input: 'retained request',
      scopeSelectors: [{ kind: 'document', id: 'selected-doc' }],
      focusSelectors: [],
      attachments: [source.images[0], 'selected-blob'],
      contexts: expect.objectContaining({
        selectedMarkdown: '**selected**',
        html: source.html,
      }),
      liveEditorContext: 'open editor',
    })
  );
  expect(input.captureSendContext).not.toHaveBeenCalled();
  expect(input.onChatSuccess).not.toHaveBeenCalled();
  expect(runtime.getSnapshot().composer).toEqual(composer);
  expect(await draft.getDraft()).toMatchObject({
    input: 'unrelated typed draft',
    docs: ['unrelated-doc'],
  });
  expect(input.textarea.value).toBe('unrelated typed draft');
});

test('a question asked during an answer waits for its end, however long that takes', async () => {
  const { publish, draft, request, input, mount, runtime } = await setup();
  await mount();
  const answering = Promise.withResolvers<void>();
  vi.mocked(request.executeAction).mockImplementationOnce((async () =>
    (async function* () {
      yield 'long';
      await answering.promise;
    })()) as never);
  const first = runtime.dispatch({ type: 'send', input: 'typed question' });
  await vi.waitFor(() =>
    expect(runtime.getSnapshot().status).toBe('transmitting')
  );
  vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
  publish();
  await vi.advanceTimersByTimeAsync(60_000);
  vi.useRealTimers();
  await vi.waitFor(() =>
    expect(input.textContent).toContain('will be sent after the current answer')
  );
  expect(request.executeAction).toHaveBeenCalledOnce();
  answering.resolve();
  await first;
  // The runtime tells the chat, which renders again.
  input.requestUpdate();
  await vi.waitFor(async () => expect(await draft.pending.list()).toEqual([]));
  expect(request.executeAction).toHaveBeenCalledTimes(2);
});

test('after a reload the question waits for the person, with their words and what it was about', async () => {
  const { publish, draft, request, input, reload, source } = await setup();
  await publish().saved();
  await reload();
  const item = await undelivered(input);
  expect(item.textContent).toContain('This question did not get an answer.');
  expect(item.querySelector('.chat-pending-words')!.textContent).toBe(
    'retained request'
  );
  expect(actions(input)).toEqual(['Send again', 'Delete', 'Save as a file']);
  expect(item.querySelector('details')!.open).toBe(false);
  expect(request.executeAction).not.toHaveBeenCalled();
  item.querySelector('details')!.dispatchEvent(new Event('toggle'));
  await vi.waitFor(() => expect(item.textContent).toContain(source.quote));
  expect(item.querySelector('script')).toBeNull();
  expect(item.textContent).not.toMatch(/selected-doc|account-a|workspace-a/);
  button(input, 'Send again').click();
  await vi.waitFor(async () => expect(await draft.pending.list()).toEqual([]));
  expect(request.executeAction).toHaveBeenCalledOnce();
  // It is asked now, so the AI works with the note that is open now.
  expect(request.executeAction).toHaveBeenCalledWith(
    'chat',
    expect.objectContaining({
      liveEditorContext: 'open editor',
      contexts: expect.objectContaining({ selectedMarkdown: '**selected**' }),
    })
  );
});

test('another tab does not offer a question that is on its way', async () => {
  const held = 'affine-ai-question:fresh';
  vi.stubGlobal('navigator', {
    locks: {
      request: async (
        name: string,
        options: { ifAvailable?: boolean },
        run: (lock: object | null) => unknown
      ) => {
        if (name === held && !options.ifAvailable) await new Promise(() => {});
        return run(name === held ? null : {});
      },
    },
  });
  cleanups.push(() => vi.unstubAllGlobals());
  const { draft, input, mount } = await setup();
  const enqueue = (id: string, age: number) =>
    draft.pending.enqueue(
      { id, createdAt: Date.now() - age },
      {
        ...emptyDraftContext(),
        input: id,
        quote: '',
        markdown: '',
        images: [],
      }
    );
  await enqueue('fresh', 1_000);
  await enqueue('old', 500);
  await mount();
  await undelivered(input);
  expect(
    [...input.querySelectorAll('[data-pending-id]')].map(
      item => (item as HTMLElement).dataset.pendingId
    )
  ).toEqual(['old']);
});

type Loss =
  | 'the request'
  | 'the created message'
  | 'the question'
  | 'the first answer';

/**
 * Behaves like the real transport and server. A message only joins the chat
 * when the server is asked to answer it, and never after it was withdrawn.
 */
function serveMessages(request: AIRequestService, ...losses: Loss[]) {
  const server = {
    chat: [] as string[],
    answers: 0,
    regenerated: 0,
    check: undefined as (() => Promise<'unsupported' | void>) | undefined,
  };
  const withdrawn = new Set<string>();
  let created = 0;
  vi.mocked(request.executeAction).mockImplementation((async (
    _action: string,
    options: any
  ) => {
    const lost = losses.shift();
    return (async function* () {
      if (options.retry) {
        server.regenerated++;
        yield 'answer';
        return;
      }
      let messageId = options.messageId;
      if (!messageId) {
        if (lost === 'the request') throw new Error('connection lost');
        messageId = `message-${++created}`;
        if (lost === 'the created message') throw new Error('connection lost');
        options.onMessageCreated?.(messageId);
      }
      await options.onBeforeStream?.({ sessionId: 'session-a', messageId });
      if (lost === 'the question') throw new Error('connection lost');
      if (withdrawn.has(messageId)) throw new Error('message not found');
      if (!server.chat.includes(messageId)) server.chat.push(messageId);
      server.answers++;
      if (lost === 'the first answer') throw new Error('connection lost');
      yield 'answer';
    })();
  }) as never);
  request.getAnswer = vi.fn(async (_sessionId, messageId) => {
    if (await server.check?.()) return;
    return { accepted: server.chat.includes(messageId!) };
  });
  request.withdrawMessage = vi.fn(async ({ messageId }) => {
    const unsupported = await server.check?.();
    if (unsupported) return unsupported;
    if (server.chat.includes(messageId)) return 'accepted';
    withdrawn.add(messageId);
    return 'withdrawn';
  });
  return server;
}

const actions = (input: PendingInput) =>
  [...input.querySelectorAll('[data-pending-id] button')].map(item =>
    item.textContent?.trim()
  );

test.each(['the request', 'the created message', 'the question'] as const)(
  'after losing %s, chat offers Retry, and a reload offers the question once more',
  async loss => {
    const { publish, draft, request, input, mount, reload } = await setup();
    const server = serveMessages(request, loss);
    await mount();
    publish();
    await vi.waitFor(async () => {
      expect(request.executeAction).toHaveBeenCalledOnce();
      expect(await draft.pending.list()).toMatchObject([{ status: 'pending' }]);
      expect(isIdle(input)).toBe(true);
    });
    expect(server.chat).toEqual([]);
    // Chat shows the failed question itself.
    expect(input.querySelector('[data-pending-id]')).toBeNull();
    await reload();
    await undelivered(input);
    button(input, 'Send again').click();
    await vi.waitFor(async () =>
      expect(await draft.pending.list()).toEqual([])
    );
    expect(server).toMatchObject({ answers: 1, regenerated: 0 });
    expect(server.chat).toHaveLength(1);
  }
);

test('a question whose chat is gone is sent in a new one', async () => {
  const { publish, draft, request, input, mount, reload, runtime } =
    await setup();
  const server = serveMessages(request, 'the question');
  server.check = async () => {
    throw new Error('offline');
  };
  await mount();
  publish();
  await vi.waitFor(async () => {
    expect(await draft.pending.list()).toMatchObject([{ status: 'uncertain' }]);
    expect(isIdle(input)).toBe(true);
  });
  await reload();
  await undelivered(input);
  // This page still shows the chat that was deleted in another one.
  vi.mocked(request.getSession).mockResolvedValue({
    sessionId: 'session-a',
    workspaceId: 'workspace-a',
    docId: 'doc-a',
    messages: [{ id: 'old', role: 'user', content: 'an old question' }],
  } as never);
  await runtime.dispatch({ type: 'openSession', sessionId: 'session-a' });
  vi.mocked(request.createSessionWithHistory).mockResolvedValue({
    sessionId: 'session-b',
    workspaceId: 'workspace-a',
    docId: 'doc-a',
    messages: [],
  } as never);
  request.withdrawMessage = vi.fn(async () => 'missing' as const);
  button(input, 'Send again').click();
  await vi.waitFor(async () => expect(await draft.pending.list()).toEqual([]));
  expect(input.textContent).not.toContain('That did not work');
  expect(request.executeAction).toHaveBeenLastCalledWith(
    'chat',
    expect.objectContaining({
      input: 'retained request',
      sessionId: 'session-b',
    })
  );
  expect(runtime.getSnapshot().tabs.map(({ id }) => id)).not.toContain(
    'session-a'
  );
});

test('a question whose selection takes long is shown as being prepared', async () => {
  const { keep, input, mount, source, request } = await setup();
  await mount();
  const { fill, send } = keep('about this shape');
  const notice = () => input.querySelector('[data-pending-id]');
  await new Promise(resolve => setTimeout(resolve, 100));
  expect(notice()).toBeNull();
  await vi.waitFor(() => expect(notice()).not.toBeNull());
  expect(notice()!.textContent).toContain('is being prepared');
  expect(notice()!.textContent).toContain('about this shape');
  expect(notice()!.querySelector('button')).toBeNull();
  fill(source);
  send();
  await vi.waitFor(() => expect(notice()).toBeNull());
  expect(request.executeAction).toHaveBeenCalledOnce();
});

test('losing the first answer leaves the question to chat, which regenerates it in place', async () => {
  const { publish, draft, request, input, mount, runtime } = await setup();
  const server = serveMessages(request, 'the first answer');
  await mount();
  publish();
  await vi.waitFor(async () => {
    expect(request.withdrawMessage).toHaveBeenCalledOnce();
    expect(await draft.pending.list()).toEqual([]);
    expect(isIdle(input)).toBe(true);
  });
  expect(input.querySelector('.chat-pending')!.textContent!.trim()).toBe('');
  await runtime.dispatch({ type: 'retry', messageId: '' });
  expect(server).toMatchObject({
    chat: ['message-1'],
    answers: 1,
    regenerated: 1,
  });
});

test.each([
  ['the question', 'sent once', 2],
  ['the first answer', 'shown in its chat', 1],
] as const)(
  'after losing %s offline, sending again asks the server first, and the question is %s',
  async (loss, result, requests) => {
    const { publish, draft, request, input, mount, reload } = await setup();
    const server = serveMessages(request, loss);
    const offline = async () => {
      throw new Error('offline');
    };
    server.check = offline;
    await mount();
    publish();
    await vi.waitFor(async () => {
      expect(await draft.pending.list()).toMatchObject([
        {
          status: 'uncertain',
          delivery: { sessionId: 'session-a', messageId: 'message-1' },
        },
      ]);
      expect(isIdle(input)).toBe(true);
    });
    await reload();
    expect((await undelivered(input)).textContent).toContain(
      'may already have been answered'
    );
    button(input, 'Send again').click();
    await vi.waitFor(() =>
      expect(input.textContent).toContain('That did not work')
    );
    expect(request.executeAction).toHaveBeenCalledOnce();
    server.check = undefined;
    await undelivered(input);
    button(input, 'Send again').click();
    await vi.waitFor(async () =>
      expect(await draft.pending.list()).toEqual([])
    );
    expect(request.executeAction).toHaveBeenCalledTimes(requests);
    expect(server.chat).toHaveLength(1);
    if (result === 'shown in its chat') {
      expect(input.textContent).toContain('had already arrived');
      expect(request.getSession).toHaveBeenCalledWith(
        'workspace-a',
        'session-a',
        expect.anything()
      );
    }
  }
);

test('an older server never causes a second send, and the question can still be deleted', async () => {
  const { publish, draft, request, input, mount, reload, confirm } =
    await setup();
  const server = serveMessages(request, 'the first answer');
  server.check = async () => 'unsupported';
  await mount();
  publish();
  await vi.waitFor(() => {
    expect(request.withdrawMessage).toHaveBeenCalledOnce();
    expect(isIdle(input)).toBe(true);
  });
  await reload();
  await undelivered(input);
  button(input, 'Send again').click();
  await vi.waitFor(() =>
    expect(input.textContent).toContain(
      'It is not known whether this question arrived'
    )
  );
  await undelivered(input);
  confirm.mockResolvedValueOnce(false);
  button(input, 'Delete').click();
  await vi.waitFor(() => expect(confirm).toHaveBeenCalledOnce());
  expect(await draft.pending.list()).toHaveLength(1);
  await undelivered(input);
  button(input, 'Delete').click();
  await vi.waitFor(async () => expect(await draft.pending.list()).toEqual([]));
  expect(server.chat).toEqual(['message-1']);
  expect(request.executeAction).toHaveBeenCalledOnce();
  expect(document.activeElement).toBe(input.textarea);
  expect(await draft.getDraft()).toMatchObject({
    input: 'unrelated typed draft',
  });
});

test('a finished send never offers the question again from an outdated list', async () => {
  const { publish, draft, request, input, mount } = await setup();
  await mount();
  const { list } = draft.pending;
  vi.spyOn(draft.pending, 'list').mockImplementation(async signal => {
    const items = await list.call(draft.pending, signal);
    await new Promise(resolve => setTimeout(resolve, 40));
    return items;
  });
  const offered: boolean[] = [];
  const observer = new MutationObserver(() =>
    offered.push(actions(input).includes('Send again'))
  );
  observer.observe(input, { childList: true, subtree: true });
  publish();
  await vi.waitFor(() => {
    expect(request.executeAction).toHaveBeenCalledOnce();
    expect(input['pendingRequests']['items']).toEqual([]);
    expect(isIdle(input)).toBe(true);
  });
  observer.disconnect();
  expect(offered).not.toContain(true);
});

test('retrying from chat sends the request that went back to the inbox once', async () => {
  const { publish, draft, request, input, mount, runtime } = await setup();
  const server = serveMessages(request, 'the question');
  await mount();
  publish();
  await vi.waitFor(async () => {
    expect(request.executeAction).toHaveBeenCalledOnce();
    expect(await draft.pending.list()).toMatchObject([{ status: 'pending' }]);
    expect(isIdle(input)).toBe(true);
  });
  await runtime.dispatch({ type: 'retry', messageId: '' });
  await vi.waitFor(async () => expect(await draft.pending.list()).toEqual([]));
  expect(server).toMatchObject({ chat: ['message-2'], answers: 1 });
});

test.each(['discarded', 'sent'] as const)(
  'chat cannot retry a request that was %s from the inbox meanwhile',
  async outcome => {
    const { publish, draft, request, input, mount, runtime } = await setup();
    const server = serveMessages(request, 'the question');
    await mount();
    publish();
    await vi.waitFor(async () => {
      expect(request.executeAction).toHaveBeenCalledOnce();
      expect(await draft.pending.list()).toMatchObject([{ status: 'pending' }]);
      expect(isIdle(input)).toBe(true);
    });
    const [item] = await draft.pending.list();
    if (outcome === 'discarded')
      await draft.pending.discard(item.id, item.revision);
    else {
      const claim = await draft.pending.claim(item.id, item.revision);
      const message = { sessionId: 'session-a', messageId: 'other-tab' };
      await draft.pending.handOver(claim, message);
      server.chat.push(message.messageId);
      await draft.pending.settle(item.id, message, 'accepted');
    }
    await runtime.dispatch({ type: 'retry', messageId: '' });
    expect(runtime.getSnapshot().status).toBe('error');
    expect(server.answers).toBe(0);
    expect(server.chat).toEqual(outcome === 'sent' ? ['other-tab'] : []);
  }
);

test('another tab can take over an interrupted attempt, and only its message reaches the chat', async () => {
  const { publish, draft, request, input, mount, storage } = await setup();
  const server = serveMessages(request);
  const answer = vi.mocked(request.executeAction).getMockImplementation()!;
  const creating = Promise.withResolvers<void>();
  vi.mocked(request.executeAction).mockImplementation((async (
    ...values: Parameters<typeof answer>
  ) => {
    await creating.promise;
    return answer(...values);
  }) as never);
  await mount();
  const { identity, saved } = publish();
  await vi.waitFor(() => expect(request.executeAction).toHaveBeenCalledOnce());
  await saved();
  const { owner } = draft.pending;
  const { signal: lifetime } = new AbortController();
  const [{ revision }] = await draft.pending.list();
  const other = await storage.claim(owner, identity.id, revision, lifetime);
  const message = { sessionId: 'session-b', messageId: 'other-tab' };
  await storage.handOver(owner, other, message, lifetime);
  server.chat.push(message.messageId);
  creating.resolve();
  await vi.waitFor(() => expect(isIdle(input)).toBe(true));
  expect(server).toMatchObject({ chat: ['other-tab'], answers: 0 });
  await vi.waitFor(async () => expect(await draft.pending.list()).toEqual([]));
});

test('stopping before the answer starts returns the request to the inbox', async () => {
  const { publish, draft, request, mount, runtime } = await setup();
  serveMessages(request);
  const reached = Promise.withResolvers<void>();
  vi.mocked(request.executeAction).mockImplementation((async (
    _action: string,
    options: any
  ) =>
    (async function* () {
      options.onMessageCreated?.('message-1');
      await options.onBeforeStream?.({
        sessionId: 'session-a',
        messageId: 'message-1',
      });
      reached.resolve();
      await new Promise<void>(resolve =>
        options.signal.addEventListener('abort', () => resolve())
      );
      yield* [];
    })()) as never);
  await mount();
  publish();
  await reached.promise;
  // The message is recorded before the server can act on it.
  expect(await draft.pending.list()).toMatchObject([
    { status: 'uncertain', delivery: { messageId: 'message-1' } },
  ]);
  await runtime.dispatch({ type: 'stop' });
  await vi.waitFor(async () =>
    expect(await draft.pending.list()).toMatchObject([{ status: 'pending' }])
  );
  expect(request.withdrawMessage).toHaveBeenCalledOnce();
});

test('closing the chat before it could send leaves the question for the next one', async () => {
  const { publish, draft, request, input, mount } = await setup();
  await mount();
  input['isPreparing'] = true;
  await publish().saved();
  await input.updateComplete;
  expect(request.executeAction).not.toHaveBeenCalled();
  input.remove();
  input['isPreparing'] = false;
  await mount();
  await vi.waitFor(async () => expect(await draft.pending.list()).toEqual([]));
  expect(request.executeAction).toHaveBeenCalledOnce();
});

test('a question that no chat took is not sent by itself later', async () => {
  const { publish, request, input, mount } = await setup();
  vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
  const late = publish('late');
  await vi.advanceTimersByTimeAsync(30_001);
  vi.useRealTimers();
  expect(pendingActivity.state(late.identity.id)).toBeUndefined();
  await late.saved();
  await mount();
  await vi.waitFor(() => expect(input.textContent).toContain('late'));
  expect(
    vi
      .mocked(request.executeAction)
      .mock.calls.map(([, options]) => (options as { input: string }).input)
  ).not.toContain('late');
});

test('an account transition keeps a question for its original owner only', async () => {
  const { source, publish, account, drafts } = await setup();
  const reading = vi
    .spyOn(source.images[0], 'arrayBuffer')
    .mockReturnValue(new Promise(() => {}));
  const { identity } = publish();
  const { id } = identity;
  const switchAccount = (id: string) => {
    account.next({ id });
    AIAppEvents.userInfo.next({
      id,
      name: 'Other',
      email: 'other@example.invalid',
      avatarUrl: null,
    });
  };
  switchAccount('account-b');
  const other = drafts.createDraft('workspace-a', 'doc-a').pending;
  expect(await other.list()).toEqual([]);
  expect(other.retained()).toEqual([]);
  expect(other.retainedElsewhere()).toBe(0);
  await other.save(id);
  expect(await other.list()).toEqual([]);
  switchAccount('account-a');
  reading.mockRestore();
  const original = drafts.createDraft('workspace-a', 'doc-a').pending;
  expect(original.retained()).toMatchObject([identity]);
  await original.save(id);
  expect(original.retained()).toEqual([]);
  expect(await original.list()).toMatchObject([identity]);
});

test('questions survive provider handoff within the same account', async () => {
  const { source, publish, unbind, draft } = await setup();
  const image = Promise.withResolvers<ArrayBuffer>();
  vi.spyOn(source.images[0], 'arrayBuffer').mockReturnValue(image.promise);
  const { saved, identity } = publish();
  unbind();
  setAIRequestService({} as AIRequestService, 'other-workspace');
  image.resolve(new TextEncoder().encode('image').buffer);
  await saved();
  expect(await draft.pending.list()).toMatchObject([
    { id: identity.id, input: 'retained request' },
  ]);
});

test('a question that could not be saved stays in this page, and the person is told so', async () => {
  const { publish, draft, input, mount, request, storage, source } =
    await setup();
  const repair = breakStorage(storage);
  const original = publish('original request');
  await expect(original.saved()).rejects.toThrow('not saved');
  pendingActivity.end(original.identity.id);
  await mount();
  expect((await undelivered(input)).textContent).toContain(
    'Do not close this page before it is sent'
  );
  expect(unloadIsBlocked()).toBe(true);
  repair();
  await draft.pending.save(original.identity.id);
  await vi.waitFor(() =>
    expect(input.textContent).not.toContain('Do not close this page')
  );
  expect(unloadIsBlocked()).toBe(false);
  const saved = await draft.pending.read(original.identity.id);
  expect(await saved!.payload.images[0].text()).toBe('image');
  expect(saved!.payload).toMatchObject({
    input: 'original request',
    quote: source.quote,
    docs: source.docs,
    attachments: source.attachments,
    html: source.html,
  });
  expect(request.executeAction).not.toHaveBeenCalled();
});

test('a question is sent once while storage is unavailable', async () => {
  const { publish, draft, request, mount, storage, source } = await setup();
  await mount();
  const repair = breakStorage(storage);
  const original = publish();
  await expect(original.saved()).rejects.toThrow('not saved');
  await vi.waitFor(() => expect(request.executeAction).toHaveBeenCalledOnce());
  expect(request.executeAction).toHaveBeenCalledWith(
    'chat',
    expect.objectContaining({
      input: 'retained request',
      attachments: [expect.any(File), 'selected-blob'],
    })
  );
  const sent = vi.mocked(request.executeAction).mock.calls[0][1] as any;
  expect(await sent.attachments[0].text()).toBe('image');
  expect(sent.attachments[0].name).toBe(source.images[0].name);
  await vi.waitFor(() => expect(draft.pending.retained()).toEqual([]));
  expect(unloadIsBlocked()).toBe(false);
  repair();
  // The same event can be delivered again by a view that mounts later.
  await draft.pending.retain(original.identity, {
    ...emptyDraftContext(),
    input: 'retained request',
    quote: '',
    markdown: '',
    images: [],
  });
  expect(draft.pending.retained()).toEqual([]);
  expect(await draft.pending.list()).toEqual([]);
  expect(request.executeAction).toHaveBeenCalledOnce();
});

test('an unknown delivery held in memory is only sent again after the server was asked', async () => {
  const { publish, draft, request, input, mount, storage, runtime } =
    await setup();
  const server = serveMessages(request, 'the question');
  server.check = async () => {
    throw new Error('offline');
  };
  await mount();
  breakStorage(storage);
  const original = publish();
  await expect(original.saved()).rejects.toThrow('not saved');
  await vi.waitFor(() => {
    expect(draft.pending.retained()).toMatchObject([
      { ...original.identity, status: 'uncertain', saved: false },
    ]);
    expect(isIdle(input)).toBe(true);
  });
  expect(unloadIsBlocked()).toBe(true);
  // Another conversation, so that chat no longer shows the question.
  await runtime.dispatch({ type: 'initialize' });
  input.requestUpdate();
  expect((await undelivered(input)).textContent).toContain(
    'may already have been answered'
  );
  server.check = undefined;
  button(input, 'Send again').click();
  await vi.waitFor(() => expect(draft.pending.retained()).toEqual([]));
  expect(request.withdrawMessage).toHaveBeenCalledTimes(2);
  expect(server.chat).toEqual(['message-2']);
  expect(server.answers).toBe(1);
  expect(unloadIsBlocked()).toBe(false);
});

test('a copy saved while it is being sent is still acknowledged exactly once', async () => {
  const { publish, draft, request, input, mount, storage } = await setup();
  const sending = Promise.withResolvers<void>();
  vi.mocked(request.executeAction).mockImplementation((async (
    _action: string,
    options: any
  ) => {
    await sending.promise;
    options.onMessageCreated?.('saved-message');
    return (async function* () {
      yield 'answer';
    })();
  }) as never);
  await mount();
  const repair = breakStorage(storage);
  const original = publish();
  await expect(original.saved()).rejects.toThrow('not saved');
  await vi.waitFor(() => expect(request.executeAction).toHaveBeenCalledOnce());
  expect(input.querySelector('[data-pending-id]')).toBeNull();
  repair();
  await draft.pending.save(original.identity.id);
  expect(await draft.pending.list()).toMatchObject([{ status: 'uncertain' }]);
  sending.resolve();
  await vi.waitFor(async () => expect(await draft.pending.list()).toEqual([]));
  expect(request.executeAction).toHaveBeenCalledOnce();
});

test('without storage, not even in memory, a question is refused at once', async () => {
  const { keep, unbind, draft, drafts, request, source } = await setup();
  const reading = vi
    .spyOn(source.images[0], 'arrayBuffer')
    .mockReturnValue(new Promise(() => {}));
  for (let index = 0; index < 16; index++)
    keep(`request-${index}`).fill(source);
  expect(() => keep('overflow')).toThrow('full');
  unbind();
  expect(() => keep('unbound')).toThrow('unavailable');
  // A new provider has the same memory.
  cleanups.push(bindPendingChatRequests(drafts, 'workspace-a', request));
  expect(() => keep('overflow after replacement')).toThrow('full');
  expect(draft.pending.retained()).toHaveLength(16);
  await vi.waitFor(() => expect(reading).toHaveBeenCalledTimes(16));
});

test('a reload while the selection is prepared still has the words', async () => {
  const { keep, draft, input, request, reload, source } = await setup();
  const { saved, fill } = keep('asked in a hurry');
  await saved();
  await reload();
  const item = await undelivered(input);
  expect(item.textContent).toContain('asked in a hurry');
  expect(item.textContent).toContain('only the text of what you selected');
  button(input, 'Send again').click();
  await vi.waitFor(async () => expect(await draft.pending.list()).toEqual([]));
  expect(request.executeAction).toHaveBeenCalledWith(
    'chat',
    expect.objectContaining({
      input: 'asked in a hurry',
      contexts: expect.objectContaining({ selectedMarkdown: source.quote }),
    })
  );
  // Nothing brings back what was sent.
  fill(source);
  await vi.waitFor(async () => {
    expect(draft.pending.retained()).toEqual([]);
    expect(await draft.pending.list()).toEqual([]);
  });
});

test.each(['answered', 'running'] as const)(
  'after a reload the notice of a question that arrived goes by itself (%s)',
  async state => {
    const { publish, draft, request, input, mount, reload } = await setup();
    const server = serveMessages(request, 'the question');
    server.check = async () => {
      throw new Error('offline');
    };
    await mount();
    publish();
    await vi.waitFor(async () => {
      expect(await draft.pending.list()).toMatchObject([
        { status: 'uncertain' },
      ]);
      expect(isIdle(input)).toBe(true);
    });
    server.check = undefined;
    const answer = vi.mocked(request.getAnswer);
    if (state === 'answered') server.chat.push('message-1');
    else
      answer.mockResolvedValue({
        accepted: false,
        messageId: 'message-1',
        state: 'running',
      });
    await reload();
    await vi.waitFor(() => expect(answer).toHaveBeenCalled());
    if (state === 'running') {
      await input.updateComplete;
      expect(actions(input)).toEqual([]);
      expect(await draft.pending.list()).toHaveLength(1);
      return;
    }
    await vi.waitFor(async () =>
      expect(await draft.pending.list()).toEqual([])
    );
    expect(actions(input)).toEqual([]);
    expect(request.executeAction).toHaveBeenCalledOnce();
  }
);

test('a question is answered without a word about storage that refuses', async () => {
  const { publish, draft, input, mount, request, storage } = await setup();
  breakStorage(storage);
  await mount();
  publish();
  await vi.waitFor(() => {
    expect(request.executeAction).toHaveBeenCalledOnce();
    expect(draft.pending.retained()).toEqual([]);
    expect(isIdle(input)).toBe(true);
  });
  expect(input.querySelector('.chat-pending')!.textContent!.trim()).toBe('');
});
