/**
 * @vitest-environment happy-dom
 */
import type { CopilotChatHistoryFragment } from '@affine/graphql';
import { nothing } from 'lit';
import { Subject } from 'rxjs';
import { afterEach, expect, test, vi } from 'vitest';

import { AIAppEvents } from '../provider';
import { type AIRequestService, setAIRequestService } from '../runtime/request';
import { AIChatBlockPeekView } from './chat-block-peek-view';

vi.unstubAllGlobals();
customElements.define('ai-chat-block-peek-view-test', AIChatBlockPeekView);

const history = {
  sessionId: 'session-1',
  workspaceId: 'workspace-1',
  docId: 'doc-1',
  messages: [],
} as unknown as CopilotChatHistoryFragment;

function createView() {
  const request = {
    getSession: vi.fn().mockResolvedValue(history),
    cancelActiveEditorWork: vi.fn(),
    forkChat: vi.fn(),
    histories: { chats: vi.fn() },
  } as unknown as AIRequestService;
  const scopes: AIRequestService[] = [];
  request.createScopedService = () => {
    const scoped = {
      ...request,
      cancelActiveEditorWork: vi.fn(),
    } as unknown as AIRequestService;
    scopes.push(scoped);
    return scoped;
  };
  setAIRequestService(request, 'workspace-1');
  const view = new AIChatBlockPeekView();
  view.host = {
    std: { get: () => ({ get: () => [] }) },
  } as unknown as AIChatBlockPeekView['host'];
  view.blockModel = {
    id: 'block-1',
    isLocked: () => false,
    propsUpdated: new Subject(),
    props: {
      sessionId: 'session-1',
      rootWorkspaceId: 'workspace-1',
      rootDocId: 'doc-1',
      messages: '[]',
    },
  } as unknown as AIChatBlockPeekView['blockModel'];
  vi.spyOn(view, 'render').mockReturnValue(nothing);
  const starts = vi.spyOn(
    view as unknown as { initSession(): Promise<void> },
    'initSession'
  );
  return { view, request, starts, scopes };
}

const savedMessage = {
  id: 'saved-message',
  role: 'assistant' as const,
  content: 'Saved document text',
  createdAt: '2026-12-22T00:00:00.000Z',
  scopeSnapshot: null,
  streamObjects: [],
  attachments: [],
};

test.each(['current', 'account', 'provider', 'block', 'disconnect'] as const)(
  'peek context cleanup respects %s ownership and current image occurrences',
  async reason => {
    AIAppEvents.userInfo.next({
      id: 'owner',
      name: 'Owner',
      email: 'owner@example.invalid',
      avatarUrl: null,
    });
    const { view, starts } = createView();
    view.blockModel.props.messages = JSON.stringify([savedMessage]);
    document.body.append(view);
    await starts.mock.results[0].value;
    const runtime = view['runtime']!;
    expect(runtime).not.toBeNull();
    const image = new File(['image'], 'image.png');
    view.updateContext({
      quote: 'quote',
      markdown: 'markdown',
      images: [image],
      docs: ['removed', 'sent'],
    });
    const captured = view['captureSendContext']()!;
    view.updateContext({ docs: ['sent'] }, 'remove');
    view.updateContext({ quote: 'other' });
    view.updateContext({ quote: 'quote' });
    view['updateImages']({ type: 'append', images: [image] });
    await runtime.dispatch({ type: 'setComposerText', text: 'next input' });
    if (reason === 'account') AIAppEvents.userInfo.next(null);
    else if (reason === 'provider') setAIRequestService(null);
    else if (reason === 'block') {
      view.blockModel.props.sessionId = 'different-session';
      view.blockModel.propsUpdated.next({ key: 'sessionId' });
    } else if (reason === 'disconnect') view.remove();
    const current = view.chatContext;
    expect(captured.isCurrent()).toBe(reason === 'current');
    expect(captured.consume()).toBe(reason === 'current');
    if (reason === 'current') {
      expect(view.chatContext).toMatchObject({
        quote: 'quote',
        markdown: '',
        images: [image],
        docs: [],
      });
      expect(captured.consume()).toBe(false);
    } else expect(view.chatContext).toBe(current);
  }
);

test.each(['account', 'provider', 'block'] as const)(
  'loaded peek aborts its runtime and drops server metadata after %s changes',
  async reason => {
    const { view, request, starts } = createView();
    view.blockModel.props.messages = JSON.stringify([savedMessage]);
    vi.mocked(request.getSession)
      .mockResolvedValueOnce({
        ...history,
        messages: [
          { ...savedMessage, attachments: ['old-account-attachment'] },
        ],
      })
      .mockResolvedValue(null);
    const pending = Promise.withResolvers<string>();
    vi.mocked(request.forkChat).mockReturnValueOnce(pending.promise);
    document.body.append(view);
    await starts.mock.results[0].value;
    const runtime = view['runtime']!;
    expect(runtime).not.toBeNull();
    const creating = runtime.createSession();
    const signal = vi.mocked(request.forkChat).mock.calls[0][1];
    if (reason === 'provider') setAIRequestService(null);
    else if (reason === 'account')
      AIAppEvents.userInfo.next({
        id: 'other-user',
        name: 'Other user',
        email: 'other@example.invalid',
        avatarUrl: null,
      });
    else {
      view.blockModel.props.sessionId = 'different-session';
      view.blockModel.propsUpdated.next({ key: 'sessionId' });
    }
    expect(signal?.aborted).toBe(true);
    expect(view.session).toBeUndefined();
    expect(view.forkSession).toBeUndefined();
    expect(view.runtimeSnapshot).toBeNull();
    expect(view._historyMessages).toEqual([savedMessage]);
    pending.resolve('obsolete-fork');
    await creating;
    expect(view['runtime']).not.toBe(runtime);
    expect(view.blockModel.props.messages).toBe(JSON.stringify([savedMessage]));
  }
);

test.each([
  'disconnect',
  'account',
  'provider',
  'readonly',
  'replacement',
  'locked',
  'success',
] as const)('late branch history cannot write after %s', async reason => {
  const { view, request, starts } = createView();
  view.blockModel.props.messages = JSON.stringify([savedMessage]);
  const forkModel = {
    id: 'fork-block',
    flavour: 'affine:embed-ai-chat',
    isLocked: vi.fn().mockReturnValue(false),
  };
  const store = {
    readonly: false,
    getBlock: vi.fn().mockReturnValue({ model: forkModel }),
    updateBlock: vi.fn(),
  };
  Object.assign(view.host, { store });
  document.body.append(view);
  await starts.mock.results[0].value;
  view.forkSession = { ...history, sessionId: 'fork-session' };
  view['_forkBlockId'] = 'fork-block';
  const pending = Promise.withResolvers<BlockSuitePresets.AIHistory[]>();
  vi.mocked(request.histories.chats).mockReturnValueOnce(pending.promise);
  const writing = view.updateChatBlockMessages();
  expect(request.histories.chats).toHaveBeenCalledOnce();
  if (reason === 'disconnect') view.remove();
  else if (reason === 'provider') setAIRequestService(null);
  else if (reason === 'account')
    AIAppEvents.userInfo.next({
      id: 'other-user',
      name: 'Other user',
      email: 'other@example.invalid',
      avatarUrl: null,
    });
  else if (reason === 'readonly') store.readonly = true;
  else if (reason === 'replacement')
    store.getBlock.mockReturnValue({
      model: { ...forkModel, id: 'replacement-block' },
    });
  else if (reason === 'locked') forkModel.isLocked.mockReturnValue(true);
  pending.resolve([
    {
      sessionId: 'fork-session',
      action: null,
      createdAt: savedMessage.createdAt,
      messages: [savedMessage],
    },
  ] as BlockSuitePresets.AIHistory[]);
  await writing;
  if (reason === 'success')
    expect(store.updateBlock).toHaveBeenCalledExactlyOnceWith(forkModel, {
      messages: JSON.stringify([savedMessage]),
    });
  else expect(store.updateBlock).not.toHaveBeenCalled();
});

afterEach(() => {
  document.body.replaceChildren();
  setAIRequestService(null);
  AIAppEvents.userInfo.next(null);
  vi.restoreAllMocks();
});

test('one initial history read supplies metadata without cancelling another chat editor', async () => {
  const { view, request, starts } = createView();
  document.body.append(view);
  await starts.mock.results[0].value;
  expect(view.session).toBe(history);
  expect(request.getSession).toHaveBeenCalledExactlyOnceWith(
    'workspace-1',
    'session-1',
    expect.any(AbortSignal)
  );
  expect(request.cancelActiveEditorWork).not.toHaveBeenCalled();
});

test('one history response restores attachments without replacing the saved block text', async () => {
  const { view, request, starts, scopes } = createView();
  const saved = {
    id: 'message-1',
    role: 'assistant' as const,
    content: 'Saved block text',
    createdAt: '2026-12-22T00:00:00.000Z',
    scopeSnapshot: null,
    streamObjects: [],
    attachments: [],
  };
  view.blockModel.props.messages = JSON.stringify([saved]);
  vi.mocked(request.getSession).mockResolvedValueOnce({
    ...history,
    messages: [
      {
        ...saved,
        content: 'Server history text',
        attachments: ['attachment-1'],
      },
    ],
  });
  document.body.append(view);
  await starts.mock.results[0].value;
  await view.updateComplete;
  expect(view._historyMessages).toEqual([
    { ...saved, attachments: ['attachment-1'] },
  ]);
  expect(view['runtime']?.getSnapshot().scope).toEqual({
    kind: 'chat-block',
    workspaceId: 'workspace-1',
    docId: 'doc-1',
    blockId: 'block-1',
    parentSessionId: 'session-1',
    latestMessageId: 'message-1',
  });
  expect(request.getSession).toHaveBeenCalledOnce();
  expect(request.cancelActiveEditorWork).not.toHaveBeenCalled();
  view.remove();
  expect(scopes[0].cancelActiveEditorWork).toHaveBeenCalledOnce();
  expect(request.cancelActiveEditorWork).not.toHaveBeenCalled();
});

test('detaching the peek view aborts initial history and rejects a late response', async () => {
  const { view, request, starts } = createView();
  const pending = Promise.withResolvers<CopilotChatHistoryFragment>();
  vi.mocked(request.getSession).mockReturnValueOnce(pending.promise);
  document.body.append(view);
  const signal = vi.mocked(request.getSession).mock.calls[0][2];
  view.remove();
  expect(signal?.aborted).toBe(true);
  pending.resolve(history);
  await starts.mock.results[0].value;
  expect(view.session).toBeUndefined();
  expect(view['runtime']).toBeNull();
  expect(request.cancelActiveEditorWork).not.toHaveBeenCalled();
});

test('reconnecting the same element cannot publish the prior connection history', async () => {
  const { view, request, starts } = createView();
  const first = Promise.withResolvers<CopilotChatHistoryFragment>();
  const second = Promise.withResolvers<CopilotChatHistoryFragment>();
  vi.mocked(request.getSession)
    .mockReturnValueOnce(first.promise)
    .mockReturnValueOnce(second.promise);
  document.body.append(view);
  view.remove();
  document.body.append(view);
  const next = { ...history, title: 'Current history' };
  second.resolve(next);
  await starts.mock.results[1].value;
  expect(view.session).toBe(next);
  first.resolve(history);
  await starts.mock.results[0].value;
  expect(view.session).toBe(next);
  expect(request.cancelActiveEditorWork).not.toHaveBeenCalled();
});

test.each(['rootWorkspaceId', 'rootDocId', 'sessionId'] as const)(
  'a changed %s rejects old initial metadata',
  async key => {
    const { view, request, starts } = createView();
    const pending = Promise.withResolvers<CopilotChatHistoryFragment>();
    vi.mocked(request.getSession).mockReturnValueOnce(pending.promise);
    document.body.append(view);
    Object.assign(view.blockModel.props, { [key]: 'other-scope' });
    pending.resolve(history);
    await starts.mock.results[0].value;
    expect(view.session).toBeUndefined();
    expect(view['runtime']).toBeNull();
  }
);

test('initial errors are sanitized and cancellation stays silent', async () => {
  const { view, request, starts } = createView();
  const report = vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.mocked(request.getSession).mockRejectedValueOnce(
    new Error('Sensitive server detail')
  );
  document.body.append(view);
  await starts.mock.results[0].value;
  expect(report).toHaveBeenCalledExactlyOnceWith(
    'Failed to load chat block history'
  );
  view.remove();
  const pending = Promise.withResolvers<CopilotChatHistoryFragment>();
  vi.mocked(request.getSession).mockReturnValueOnce(pending.promise);
  document.body.append(view);
  view.remove();
  pending.reject(new Error('Cancelled transport detail'));
  await starts.mock.results[1].value;
  expect(report).toHaveBeenCalledOnce();
});

test.each(['provider', 'account'] as const)(
  '%s changes cancel metadata while retaining the connected scope monitor',
  async change => {
    const { view, request, starts } = createView();
    const pending = Promise.withResolvers<CopilotChatHistoryFragment>();
    vi.mocked(request.getSession).mockReturnValueOnce(pending.promise);
    vi.mocked(request.getSession).mockResolvedValue(null);
    const subscriptions = vi.spyOn(AIAppEvents.userInfo, 'subscribe');
    document.body.append(view);
    const signal = vi.mocked(request.getSession).mock.calls[0][2];
    if (change === 'provider') setAIRequestService(null);
    else
      AIAppEvents.userInfo.next({
        id: 'other-user',
        name: 'Other user',
        email: 'other@example.invalid',
        avatarUrl: '',
      });
    expect(signal?.aborted).toBe(true);
    expect(subscriptions.mock.results[0].value.closed).toBe(false);
    pending.resolve(history);
    await starts.mock.results[0].value;
    expect(view.session).toBeUndefined();
    expect(view['runtime']).toBeNull();
    view.remove();
    expect(subscriptions.mock.results[0].value.closed).toBe(true);
  }
);
