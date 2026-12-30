/**
 * @vitest-environment happy-dom
 */
import type { CopilotChatHistoryFragment } from '@affine/graphql';
import { html } from 'lit';
import { afterEach, expect, test, vi } from 'vitest';

import { AIAppEvents } from '../../provider/ai-app-events';
import {
  type AIRequestService,
  setAIRequestService,
} from '../../runtime/request';
import { PlaygroundChat } from './chat';
import { PlaygroundContent } from './content';

vi.unstubAllGlobals();
customElements.define('playground-content-lifetime-test', PlaygroundContent);
customElements.define('playground-chat-lifetime-test', PlaygroundChat);

const session = {
  sessionId: 'root-session',
  workspaceId: 'workspace-1',
  docId: 'doc-1',
  parentSessionId: null,
  messages: [],
} as unknown as CopilotChatHistoryFragment;

function setup() {
  AIAppEvents.userInfo.next({
    id: 'account-1',
    name: 'First user',
    email: 'first@example.invalid',
    avatarUrl: null,
  });
  const request = {
    getSessions: vi.fn(),
    getSession: vi.fn().mockResolvedValue(session),
    createSessionWithHistory: vi.fn(),
    forkChat: vi.fn(),
    cancelActiveEditorWork: vi.fn(),
  } as unknown as AIRequestService;
  request.createScopedService = () =>
    ({
      ...request,
      cancelActiveEditorWork: vi.fn(),
    }) as unknown as AIRequestService;
  setAIRequestService(request, 'workspace-1');
  const view = new PlaygroundContent();
  view.doc = {
    id: 'doc-1',
    workspace: { id: 'workspace-1' },
  } as PlaygroundContent['doc'];
  view.host = {} as PlaygroundContent['host'];
  vi.spyOn(view, 'render').mockReturnValue(html``);
  const starts = vi.spyOn(
    view as unknown as { getSessions(): Promise<void> },
    'getSessions'
  );
  return { view, request, starts };
}

afterEach(() => {
  document.body.replaceChildren();
  setAIRequestService(null);
  AIAppEvents.userInfo.next(null);
  vi.restoreAllMocks();
});

test.each(['existing', 'created'] as const)(
  '%s roots still load a usable child through the owned request scope',
  async rootKind => {
    const { view, request, starts } = setup();
    const child = {
      ...session,
      sessionId: 'child-session',
      parentSessionId: session.sessionId,
    };
    vi.mocked(request.getSessions).mockResolvedValue(
      rootKind === 'existing' ? [session] : []
    );
    vi.mocked(request.createSessionWithHistory).mockResolvedValue(session);
    vi.mocked(request.forkChat).mockResolvedValue(child.sessionId);
    vi.mocked(request.getSession).mockResolvedValue(child);
    document.body.append(view);
    await starts.mock.results[0].value;
    expect(view.sessions).toEqual([child]);
    expect(request.forkChat).toHaveBeenCalledExactlyOnceWith(
      { workspaceId: 'workspace-1', docId: 'doc-1', sessionId: 'root-session' },
      expect.any(AbortSignal)
    );
    expect(request.createSessionWithHistory).toHaveBeenCalledTimes(
      rootKind === 'created' ? 1 : 0
    );
    expect(request.cancelActiveEditorWork).not.toHaveBeenCalled();
  }
);

test('pending add-chat is coalesced and cannot publish after detach', async () => {
  const { view, request, starts } = setup();
  const child = {
    ...session,
    sessionId: 'child-session',
    parentSessionId: session.sessionId,
  };
  vi.mocked(request.getSessions).mockResolvedValue([session, child]);
  const pending = Promise.withResolvers<string>();
  vi.mocked(request.forkChat).mockReturnValue(pending.promise);
  document.body.append(view);
  await starts.mock.results[0].value;
  const first = view['addChat']();
  const second = view['addChat']();
  expect(request.forkChat).toHaveBeenCalledOnce();
  const signal = vi.mocked(request.forkChat).mock.calls[0][1];
  view.remove();
  expect(signal?.aborted).toBe(true);
  pending.resolve('obsolete-child');
  await Promise.all([first, second]);
  expect(view.sessions).toEqual([]);
  expect(request.getSession).not.toHaveBeenCalled();
});

test.each(['disconnect', 'account', 'provider', 'document'] as const)(
  'playground history is aborted after %s without creating a root or fork',
  async reason => {
    const { view, request, starts } = setup();
    const pending = Promise.withResolvers<CopilotChatHistoryFragment[]>();
    vi.mocked(request.getSessions)
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValue([]);
    document.body.append(view);
    const signal = vi.mocked(request.getSessions).mock.calls[0][3];
    if (reason === 'disconnect') view.remove();
    else if (reason === 'provider') setAIRequestService(null);
    else if (reason === 'account') AIAppEvents.userInfo.next(null);
    else {
      view.doc = {
        id: 'doc-2',
        workspace: { id: 'workspace-1' },
      } as PlaygroundContent['doc'];
      await view.updateComplete;
    }
    expect(signal?.aborted).toBe(true);
    pending.resolve([session]);
    await starts.mock.results[0].value;
    expect(request.forkChat).not.toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: 'root-session' }),
      expect.anything()
    );
    expect(view.sessions).toEqual([]);
  }
);

test.each(['account', 'provider', 'disconnect'] as const)(
  'playground chat revokes an active runtime after %s',
  async reason => {
    const { view: parent } = setup();
    const view = new PlaygroundChat();
    view.doc = parent.doc;
    view.host = parent.host;
    view.session = session;
    vi.spyOn(view, 'render').mockReturnValue(html``);
    document.body.append(view);
    await view.updateComplete;
    await vi.waitFor(() => expect(view['runtime']).not.toBeNull());
    const runtime = view['runtime']!;
    view['updateContext']({ quote: 'Selected quote' });
    const captured = view['captureSendContext']()!;
    expect(runtime).not.toBeNull();
    const isCurrent = runtime.captureScope();
    if (reason === 'disconnect') view.remove();
    else if (reason === 'provider') setAIRequestService(null);
    else AIAppEvents.userInfo.next(null);
    expect(isCurrent()).toBe(false);
    expect(view['runtime']).toBeNull();
    expect(view.runtimeSnapshot).toBeNull();
    expect(view.chatContextValue.messages).toEqual([]);
    expect(captured.isCurrent()).toBe(false);
    expect(captured.consume()).toBe(false);
  }
);

test('playground selection cleanup survives runtime metadata changes without losing newer occurrences', async () => {
  const { view: parent } = setup();
  const view = new PlaygroundChat();
  view.doc = parent.doc;
  view.host = parent.host;
  view.session = session;
  vi.spyOn(view, 'render').mockReturnValue(html``);
  document.body.append(view);
  await vi.waitFor(() => expect(view['runtime']).not.toBeNull());
  const image = new File(['image'], 'image.png');
  view['updateContext']({
    quote: 'quote',
    markdown: 'markdown',
    images: [image],
    docs: ['removed', 'sent'],
  });
  const captured = view['captureSendContext']()!;
  view['updateContext']({ docs: ['sent'] }, 'remove');
  view['updateContext']({ quote: 'other' });
  view['updateContext']({ quote: 'quote' });
  view['updateImages']({ type: 'append', images: [image] });
  await view['runtime']!.dispatch({
    type: 'setComposerText',
    text: 'next input',
  });
  expect(captured.isCurrent()).toBe(true);
  expect(captured.consume()).toBe(true);
  expect(view.chatContextValue).toMatchObject({
    quote: 'quote',
    markdown: '',
    images: [image],
    docs: [],
  });
  expect(captured.consume()).toBe(false);
});
