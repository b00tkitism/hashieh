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
import {
  bindPendingChatRequests,
  retainPendingChatRequest,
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
    getActiveEditorContext: vi.fn(),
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
  } as unknown as AIRequestService;
  setAIRequestService(request, 'workspace-a');
  AIAppEvents.userInfo.next({
    id: 'account-a',
    name: 'Test',
    email: 'test@example.invalid',
    avatarUrl: null,
  });
  const failure = vi.fn();
  const unbind = bindPendingChatRequests(
    drafts,
    'workspace-a',
    request,
    failure
  );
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
  const publish = (text = 'retained request') => {
    AIAppEvents.requestSendWithChat.next({
      host: host as never,
      input: text,
      context: source,
    });
    const published = AIAppEvents.requestSendWithChat.value!;
    return {
      published,
      identity: published.pendingRequest!,
      ...retainPendingChatRequest(published),
    };
  };
  const mount = async () => {
    document.body.append(input);
    await input.updateComplete;
    await vi.waitFor(() =>
      expect(input.textarea.value).toBe('unrelated typed draft')
    );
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
    publish,
    mount,
    failure,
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

async function showReview(input: PendingInput) {
  await vi.waitFor(() =>
    expect(input.querySelector('[data-pending-id]')).not.toBeNull()
  );
  input.querySelector('details')!.open = true;
  button(input, 'Review request').click();
  await vi.waitFor(() =>
    expect(document.querySelector('dialog')).not.toBeNull()
  );
  return document.querySelector('dialog')!;
}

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

test('rapid external requests persist before the chat input mounts without sending or replacing the draft', async () => {
  const { publish, draft, request, input, mount } = await setup();
  const first = publish('first request');
  const second = publish('second request');
  await Promise.all([first.saved, second.saved]);
  expect((await draft.pending.list()).map(item => item.input).sort()).toEqual([
    'first request',
    'second request',
  ]);
  expect(await draft.getDraft()).toMatchObject({
    input: 'unrelated typed draft',
    docs: ['unrelated-doc'],
  });
  await mount();
  await vi.waitFor(() =>
    expect(input.querySelectorAll('[data-pending-id]')).toHaveLength(2)
  );
  expect(request.executeAction).not.toHaveBeenCalled();
  expect(input.updateContext).not.toHaveBeenCalled();
});

test('review cancellation is inert and shows every retained source as non-executable content', async () => {
  const { publish, draft, request, input, mount, source } = await setup();
  await mount();
  await publish().saved;
  const dialog = await showReview(input);
  expect(dialog.querySelector('script,iframe')).toBeNull();
  expect(
    [...dialog.querySelectorAll('textarea')].map(field => field.value)
  ).toEqual(
    expect.arrayContaining([
      'retained request',
      source.quote,
      source.markdown,
      source.html,
      JSON.stringify(source.docs, null, 2),
      JSON.stringify(source.attachments, null, 2),
    ])
  );
  expect(dialog.querySelectorAll('img')).toHaveLength(1);
  button(dialog, 'Cancel').click();
  await vi.waitFor(() => expect(document.querySelector('dialog')).toBeNull());
  expect(await draft.pending.list()).toMatchObject([
    { status: 'pending', revision: 1 },
  ]);
  expect(request.executeAction).not.toHaveBeenCalled();
  expect(input.textarea.value).toBe('unrelated typed draft');
});

test('reviewed send uses isolated sources and acknowledges only answered messages', async () => {
  const { publish, draft, request, runtime, input, mount, source } =
    await setup();
  await mount();
  const composer = runtime.getSnapshot().composer;
  await publish().saved;
  const dialog = await showReview(input);
  button(dialog, 'Send reviewed request').click();
  await vi.waitFor(async () => expect(await draft.pending.list()).toEqual([]));
  expect(request.executeAction).toHaveBeenCalledOnce();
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
      liveEditorContext: undefined,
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
  'losing %s returns the request to the inbox, and sending it again adds one message',
  async loss => {
    const { publish, draft, request, input, mount } = await setup();
    const server = serveMessages(request, loss);
    await mount();
    await publish().saved;
    button(await showReview(input), 'Send reviewed request').click();
    await vi.waitFor(async () => {
      expect(request.executeAction).toHaveBeenCalledOnce();
      expect(await draft.pending.list()).toMatchObject([{ status: 'pending' }]);
      expect(input['pendingRequests']['busy']).toBe(false);
    });
    expect(server.chat).toEqual([]);
    expect(input.textarea.value).toBe('unrelated typed draft');
    await vi.waitFor(() => expect(actions(input)).toContain('Review request'));
    button(await showReview(input), 'Send reviewed request').click();
    await vi.waitFor(async () =>
      expect(await draft.pending.list()).toEqual([])
    );
    expect(server).toMatchObject({ answers: 1, regenerated: 0 });
    expect(server.chat).toHaveLength(1);
  }
);

test('losing the first answer removes the request, and chat regenerates it in place', async () => {
  const { publish, draft, request, input, mount, runtime } = await setup();
  const server = serveMessages(request, 'the first answer');
  await mount();
  await publish().saved;
  button(await showReview(input), 'Send reviewed request').click();
  await vi.waitFor(() =>
    expect(input.textContent).toContain('had already reached the chat')
  );
  expect(await draft.pending.list()).toEqual([]);
  await runtime.dispatch({ type: 'retry', messageId: '' });
  expect(server).toMatchObject({
    chat: ['message-1'],
    answers: 1,
    regenerated: 1,
  });
});

test.each([
  ['the question', 'pending', 0],
  ['the first answer', 'removed', 1],
] as const)(
  'after losing %s offline, a reload sends nothing and an explicit check leaves it %s',
  async (loss, result, messages) => {
    const { publish, draft, request, input, mount } = await setup();
    const server = serveMessages(request, loss);
    server.check = async () => {
      throw new Error('offline');
    };
    await mount();
    await publish().saved;
    button(await showReview(input), 'Send reviewed request').click();
    await vi.waitFor(() =>
      expect(input.textContent).toContain('may already be in the chat')
    );
    input.remove();
    await mount();
    await vi.waitFor(() =>
      expect(actions(input)).toEqual([
        'Check delivery',
        'Discard request',
        'Export request',
      ])
    );
    expect(await draft.pending.list()).toMatchObject([
      {
        status: 'uncertain',
        delivery: { sessionId: 'session-a', messageId: 'message-1' },
      },
    ]);
    button(input, 'Check delivery').click();
    await vi.waitFor(() =>
      expect(input.textContent).toContain('could not be completed')
    );
    server.check = undefined;
    await vi.waitFor(() =>
      expect(button(input, 'Check delivery').hasAttribute('disabled')).toBe(
        false
      )
    );
    button(input, 'Check delivery').click();
    await vi.waitFor(async () =>
      expect(await draft.pending.list()).toMatchObject(
        result === 'pending' ? [{ status: 'pending' }] : []
      )
    );
    expect(request.executeAction).toHaveBeenCalledOnce();
    expect(server.chat).toHaveLength(messages);
  }
);

test('an older server never causes a second send, and the copy can still be removed', async () => {
  const { publish, draft, request, input, mount } = await setup();
  const server = serveMessages(request, 'the first answer');
  server.check = async () => 'unsupported';
  await mount();
  await publish().saved;
  button(await showReview(input), 'Send reviewed request').click();
  await vi.waitFor(() =>
    expect(input.textContent).toContain('This server cannot confirm')
  );
  await vi.waitFor(() =>
    expect(button(input, 'Discard request').hasAttribute('disabled')).toBe(
      false
    )
  );
  expect(actions(input)).not.toContain('Review request');
  button(input, 'Discard request').click();
  await vi.waitFor(() =>
    expect(document.querySelector('dialog')).not.toBeNull()
  );
  button(document.querySelector('dialog')!, 'Discard request').click();
  await vi.waitFor(async () => expect(await draft.pending.list()).toEqual([]));
  expect(server.chat).toEqual(['message-1']);
  expect(request.executeAction).toHaveBeenCalledOnce();
});

test('a finished send never offers the request again from an outdated list', async () => {
  const { publish, draft, request, input, mount } = await setup();
  const server = serveMessages(request, 'the first answer');
  server.check = async () => 'unsupported';
  await mount();
  await publish().saved;
  const review = await showReview(input);
  const { list } = draft.pending;
  vi.spyOn(draft.pending, 'list').mockImplementation(async signal => {
    const items = await list.call(draft.pending, signal);
    await new Promise(resolve => setTimeout(resolve, 40));
    return items;
  });
  const offered: boolean[] = [];
  const observer = new MutationObserver(() =>
    offered.push(
      !!input.textContent?.includes('This server cannot confirm') &&
        actions(input).includes('Review request')
    )
  );
  observer.observe(input, { childList: true, subtree: true });
  button(review, 'Send reviewed request').click();
  await vi.waitFor(() => {
    expect(input.textContent).toContain('This server cannot confirm');
    expect(button(input, 'Check delivery').hasAttribute('disabled')).toBe(
      false
    );
  });
  observer.disconnect();
  expect(offered.length).toBeGreaterThan(0);
  expect(offered).not.toContain(true);
});

test('retrying from chat sends the request that went back to the inbox once', async () => {
  const { publish, draft, request, input, mount, runtime } = await setup();
  const server = serveMessages(request, 'the question');
  await mount();
  await publish().saved;
  button(await showReview(input), 'Send reviewed request').click();
  await vi.waitFor(async () => {
    expect(request.executeAction).toHaveBeenCalledOnce();
    expect(await draft.pending.list()).toMatchObject([{ status: 'pending' }]);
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
    await publish().saved;
    button(await showReview(input), 'Send reviewed request').click();
    await vi.waitFor(async () => {
      expect(request.executeAction).toHaveBeenCalledOnce();
      expect(await draft.pending.list()).toMatchObject([{ status: 'pending' }]);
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
  const { identity } = publish();
  await vi.waitFor(async () =>
    expect(await draft.pending.list()).toHaveLength(1)
  );
  button(await showReview(input), 'Send reviewed request').click();
  await vi.waitFor(() => expect(request.executeAction).toHaveBeenCalledOnce());
  const { owner } = draft.pending;
  const { signal: lifetime } = new AbortController();
  const other = await storage.claim(owner, identity.id, 2, lifetime);
  const message = { sessionId: 'session-b', messageId: 'other-tab' };
  const claim = await storage.handOver(owner, other, message, lifetime);
  server.chat.push(message.messageId);
  creating.resolve();
  await vi.waitFor(() => expect(input['pendingRequests']['busy']).toBe(false));
  expect(server).toMatchObject({ chat: ['other-tab'], answers: 0 });
  await storage.acknowledge(owner, claim, lifetime);
  expect(await draft.pending.list()).toEqual([]);
});

test('stopping before the answer starts returns the request to the inbox', async () => {
  const { publish, draft, request, input, mount, runtime } = await setup();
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
  await publish().saved;
  button(await showReview(input), 'Send reviewed request').click();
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

test('a busy input releases an unaccepted claim and retains the original request', async () => {
  const { publish, draft, request, input, mount } = await setup();
  await mount();
  await publish().saved;
  const dialog = await showReview(input);
  input['isPreparing'] = true;
  button(dialog, 'Send reviewed request').click();
  await vi.waitFor(async () =>
    expect(await draft.pending.list()).toMatchObject([
      { status: 'pending', revision: 3 },
    ])
  );
  expect(request.executeAction).not.toHaveBeenCalled();
  expect(input.textContent).toContain('The request could not be completed');
});

test('disconnecting during review cancels it and leaves the unclaimed request intact', async () => {
  const { publish, draft, request, input, mount } = await setup();
  await mount();
  await publish().saved;
  await showReview(input);
  input.remove();
  await vi.waitFor(() => expect(document.querySelector('dialog')).toBeNull());
  expect(await draft.pending.list()).toMatchObject([
    { status: 'pending', revision: 1 },
  ]);
  expect(request.executeAction).not.toHaveBeenCalled();
});

test('discard requires separate review and keeps the current draft unchanged', async () => {
  const { publish, draft, request, input, mount } = await setup();
  await mount();
  const retained = publish();
  await retained.saved;
  await vi.waitFor(() =>
    expect(input.querySelector('[data-pending-id]')).not.toBeNull()
  );
  button(input, 'Discard request').click();
  await vi.waitFor(() =>
    expect(document.querySelector('dialog')).not.toBeNull()
  );
  button(document.querySelector('dialog')!, 'Discard request').click();
  await vi.waitFor(async () => expect(await draft.pending.list()).toEqual([]));
  expect(request.executeAction).not.toHaveBeenCalled();
  expect(await draft.getDraft()).toMatchObject({
    input: 'unrelated typed draft',
  });
});

test('an account transition keeps a captured request for its original owner only', async () => {
  const { source, publish, account, drafts, failure } = await setup();
  const reading = vi
    .spyOn(source.images[0], 'arrayBuffer')
    .mockReturnValue(new Promise(() => {}));
  const retained = publish();
  const switchAccount = (id: string) => {
    account.next({ id });
    AIAppEvents.userInfo.next({
      id,
      name: 'Other',
      email: 'other@example.invalid',
      avatarUrl: null,
    });
  };
  await retained.captured;
  switchAccount('account-b');
  await expect(retained.saved).rejects.toMatchObject({ name: 'AbortError' });
  expect(failure).not.toHaveBeenCalled();
  const other = drafts.createDraft('workspace-a', 'doc-a').pending;
  expect(await other.list()).toEqual([]);
  expect(other.retained()).toEqual([]);
  expect(other.retainedElsewhere()).toBe(0);
  await other.save(retained.identity.id);
  expect(await other.list()).toEqual([]);
  switchAccount('account-a');
  reading.mockRestore();
  const original = drafts.createDraft('workspace-a', 'doc-a').pending;
  expect(original.retained()).toMatchObject([retained.identity]);
  await original.save(retained.identity.id);
  expect(original.retained()).toEqual([]);
  expect(await original.list()).toMatchObject([retained.identity]);
});

test('captured requests survive provider handoff within the same account', async () => {
  const { source, publish, unbind, draft } = await setup();
  const image = Promise.withResolvers<ArrayBuffer>();
  vi.spyOn(source.images[0], 'arrayBuffer').mockReturnValue(image.promise);
  const retained = publish();
  unbind();
  setAIRequestService({} as AIRequestService, 'other-workspace');
  image.resolve(new TextEncoder().encode('image').buffer);
  await expect(retained.saved).resolves.toEqual(retained.identity);
  expect(await draft.pending.list()).toMatchObject([
    { id: retained.identity.id, input: 'retained request' },
  ]);
});

test.each(['30 seconds', 'a newer request', 'closing the chat'] as const)(
  'a failed first save is still recoverable after %s',
  async reason => {
    const {
      publish,
      draft,
      input,
      mount,
      source,
      request,
      storage,
      failure,
      runtime,
    } = await setup();
    await mount();
    const composer = runtime.getSnapshot().composer;
    const repair = breakStorage(storage);
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
    const original = publish('original request');
    await expect(original.saved).rejects.toThrow('storage is full');
    await original.captured;
    expect(failure).toHaveBeenCalledWith('unsaved');
    if (reason === '30 seconds') await vi.advanceTimersByTimeAsync(30_001);
    else if (reason === 'a newer request')
      await expect(publish('newer request').saved).rejects.toThrow();
    vi.useRealTimers();
    if (reason === 'closing the chat') {
      input.remove();
      await mount();
    }
    expect(AIAppEvents.requestSendWithChat.value).not.toBe(original.published);
    await vi.waitFor(() =>
      expect(input.textContent).toContain('Only this tab has this request')
    );
    expect(unloadIsBlocked()).toBe(true);
    repair();
    button(input, 'Try again').click();
    await vi.waitFor(async () =>
      expect(
        (await draft.pending.list()).filter(
          item => item.id === original.identity.id
        )
      ).toMatchObject([
        { ...original.identity, revision: 1, saved: true, status: 'pending' },
      ])
    );
    await vi.waitFor(() => expect(draft.pending.retained()).toEqual([]));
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
    expect(runtime.getSnapshot().composer).toEqual(composer);
    expect(input.textarea.value).toBe('unrelated typed draft');
    expect(await draft.getDraft()).toMatchObject({
      input: 'unrelated typed draft',
      docs: ['unrelated-doc'],
    });
  }
);

test('an unsaved request can be reviewed and sent once while storage is unavailable', async () => {
  const { publish, draft, request, input, mount, storage, source } =
    await setup();
  await mount();
  const repair = breakStorage(storage);
  const original = publish();
  await expect(original.saved).rejects.toThrow('storage is full');
  const dialog = await showReview(input);
  button(dialog, 'Send reviewed request').click();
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

test('an unknown delivery held in memory is never sent again, and can be saved and checked', async () => {
  const { publish, draft, request, input, mount, storage } = await setup();
  const server = serveMessages(request, 'the question');
  server.check = async () => {
    throw new Error('offline');
  };
  await mount();
  const repair = breakStorage(storage);
  const original = publish();
  await expect(original.saved).rejects.toThrow('storage is full');
  button(await showReview(input), 'Send reviewed request').click();
  await vi.waitFor(() =>
    expect(input.textContent).toContain('may already be in the chat')
  );
  expect(draft.pending.retained()).toMatchObject([
    { ...original.identity, status: 'uncertain', saved: false },
  ]);
  expect(actions(input)).toEqual([
    'Check delivery',
    'Discard request',
    'Export request',
  ]);
  expect(unloadIsBlocked()).toBe(true);
  repair();
  await vi.waitFor(() =>
    expect(button(input, 'Try again').hasAttribute('disabled')).toBe(false)
  );
  button(input, 'Try again').click();
  await vi.waitFor(async () =>
    expect(await draft.pending.list()).toMatchObject([
      { ...original.identity, status: 'uncertain', saved: true },
    ])
  );
  await vi.waitFor(() => expect(draft.pending.retained()).toEqual([]));
  server.check = undefined;
  await vi.waitFor(() =>
    expect(button(input, 'Check delivery').hasAttribute('disabled')).toBe(false)
  );
  button(input, 'Check delivery').click();
  await vi.waitFor(async () =>
    expect(await draft.pending.list()).toMatchObject([{ status: 'pending' }])
  );
  expect(request.executeAction).toHaveBeenCalledOnce();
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
  await expect(original.saved).rejects.toThrow('storage is full');
  button(await showReview(input), 'Send reviewed request').click();
  await vi.waitFor(() => expect(request.executeAction).toHaveBeenCalledOnce());
  expect(input.textContent).toContain('Sending request');
  repair();
  await draft.pending.save(original.identity.id);
  expect(await draft.pending.list()).toMatchObject([{ status: 'uncertain' }]);
  sending.resolve();
  await vi.waitFor(async () => expect(await draft.pending.list()).toEqual([]));
  expect(request.executeAction).toHaveBeenCalledOnce();
});

test('an unavailable binding refuses the request and tells its producer', async () => {
  const { publish, unbind, draft, failure } = await setup();
  unbind();
  const retained = publish();
  await expect(retained.captured).rejects.toThrow('unavailable');
  await expect(retained.saved).rejects.toThrow('unavailable');
  expect(draft.pending.retained()).toEqual([]);
  expect(unloadIsBlocked()).toBe(false);
  expect(failure).not.toHaveBeenCalled();
});

test('preparation concurrency is bounded before additional image bytes are read', async () => {
  const { source, publish } = await setup();
  const reading = vi
    .spyOn(source.images[0], 'arrayBuffer')
    .mockReturnValue(new Promise(() => {}));
  for (let index = 0; index < 16; index++)
    publish(`request-${index}`).saved.catch(() => {});
  const overflow = publish('overflow');
  await expect(overflow.captured).rejects.toThrow('full');
  await expect(overflow.saved).rejects.toThrow('full');
  expect(reading).toHaveBeenCalledTimes(16);
});

test('provider replacement cannot bypass the shared preparation limit', async () => {
  const { source, publish, unbind, drafts, request } = await setup();
  const reading = vi
    .spyOn(source.images[0], 'arrayBuffer')
    .mockReturnValue(new Promise(() => {}));
  for (let index = 0; index < 16; index++)
    publish(`request-${index}`).saved.catch(() => {});
  unbind();
  const stop = bindPendingChatRequests(
    drafts,
    'workspace-a',
    request,
    () => {}
  );
  cleanups.push(stop);
  await expect(publish('overflow-after-replacement').saved).rejects.toThrow(
    'full'
  );
  expect(reading).toHaveBeenCalledTimes(16);
});

test('an image preview failure releases earlier object URLs and leaves the request pending', async () => {
  const { source, publish, input, mount, draft, request } = await setup();
  source.images.push(
    new File(['other'], 'other.png', { type: 'image/png', lastModified: 1 })
  );
  await mount();
  await publish().saved;
  const create = URL.createObjectURL.bind(URL);
  vi.spyOn(URL, 'createObjectURL')
    .mockImplementationOnce(create)
    .mockImplementationOnce(() => {
      throw new Error('preview unavailable');
    });
  const revoke = vi.spyOn(URL, 'revokeObjectURL');
  await vi.waitFor(() =>
    expect(input.querySelector('[data-pending-id]')).not.toBeNull()
  );
  button(input, 'Review request').click();
  await vi.waitFor(() =>
    expect(input.textContent).toContain('The request could not be completed')
  );
  expect(revoke).toHaveBeenCalledOnce();
  expect(document.querySelector('dialog')).toBeNull();
  expect(await draft.pending.list()).toMatchObject([
    { status: 'pending', revision: 1 },
  ]);
  expect(request.executeAction).not.toHaveBeenCalled();
});
