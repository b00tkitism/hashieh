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
      saved: retainPendingChatRequest(published),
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

afterEach(async () => {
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

test('reviewed send uses isolated sources and acknowledges only persisted messages', async () => {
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

test('a stream failure without persistence retains uncertainty and never automatically retries', async () => {
  const { publish, draft, request, input, mount } = await setup();
  vi.mocked(request.executeAction).mockRejectedValue(
    new Error('transport failed')
  );
  await mount();
  await publish().saved;
  button(await showReview(input), 'Send reviewed request').click();
  await vi.waitFor(() => expect(request.executeAction).toHaveBeenCalledOnce());
  await vi.waitFor(() =>
    expect(input.textContent).toContain('Delivery status is unknown')
  );
  expect(await draft.pending.list()).toMatchObject([
    { status: 'uncertain', revision: 2 },
  ]);
  input.remove();
  await mount();
  await vi.waitFor(() =>
    expect(input.textContent).toContain('Delivery status is unknown')
  );
  expect(request.executeAction).toHaveBeenCalledOnce();
  expect(input.textarea.value).toBe('unrelated typed draft');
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

test('an account transition aborts retention without notifying or writing into the next owner', async () => {
  const { source, publish, account, drafts, failure } = await setup();
  vi.spyOn(source.images[0], 'arrayBuffer').mockReturnValue(
    new Promise(() => {})
  );
  const retained = publish();
  account.next({ id: 'account-b' });
  AIAppEvents.userInfo.next({
    id: 'account-b',
    name: 'Other',
    email: 'other@example.invalid',
    avatarUrl: null,
  });
  await expect(retained.saved).rejects.toMatchObject({ name: 'AbortError' });
  expect(failure).not.toHaveBeenCalled();
  expect(
    await drafts.createDraft('workspace-a', 'doc-a').pending.list()
  ).toEqual([]);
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

test('a failed retention is not consumed and can be retried without changing the current draft', async () => {
  const { publish, draft, input, mount, storage, failure } = await setup();
  await mount();
  const writing = vi
    .spyOn(storage, 'enqueue')
    .mockRejectedValueOnce(new Error('storage unavailable'));
  const retained = publish();
  await expect(retained.saved).rejects.toThrow('storage unavailable');
  await vi.waitFor(() => expect(failure).toHaveBeenCalledOnce());
  expect(AIAppEvents.requestSendWithChat.value).toBe(retained.published);
  expect(await draft.pending.list()).toEqual([]);
  writing.mockRestore();
  await retainPendingChatRequest(retained.published);
  expect(await draft.pending.list()).toMatchObject([
    { id: retained.identity.id, input: 'retained request' },
  ]);
  expect(input.textarea.value).toBe('unrelated typed draft');
});

test('preparation concurrency is bounded before additional image bytes are read', async () => {
  const { source, publish } = await setup();
  const reading = vi
    .spyOn(source.images[0], 'arrayBuffer')
    .mockReturnValue(new Promise(() => {}));
  for (let index = 0; index < 16; index++)
    publish(`request-${index}`).saved.catch(() => {});
  await expect(publish('overflow').saved).rejects.toThrow('full');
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
