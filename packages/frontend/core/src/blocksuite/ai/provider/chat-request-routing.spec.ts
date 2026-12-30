/**
 * @vitest-environment happy-dom
 */
import type { EditorHost } from '@blocksuite/affine/std';
import { afterEach, expect, test, vi } from 'vitest';

import { setAIRequestService } from '../runtime/request/provider';
import type { AIRequestService } from '../runtime/request/service';
import { extractSelectedContent } from '../utils/extract';
import { AIAppEvents } from './ai-app-events';
import {
  bindChatRequestTarget,
  forwardChatRequests,
} from './chat-request-routing';

vi.mock('../utils/extract', () => ({ extractSelectedContent: vi.fn() }));

const cleanups: (() => void)[] = [];

function createHost(docId = 'doc-a', workspaceId = 'workspace-a') {
  const state = {
    isConnected: true,
    store: { id: docId, workspace: { id: workspaceId } },
  };
  return { host: state as unknown as EditorHost, state };
}

function setup() {
  setAIRequestService({} as AIRequestService, 'workspace-a');
  return createHost();
}

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  AIAppEvents.requestOpenWithChat.next(null);
  AIAppEvents.requestSendWithChat.next(null);
  AIAppEvents.userInfo.next(null);
  setAIRequestService(null);
  vi.restoreAllMocks();
  vi.mocked(extractSelectedContent).mockReset();
});

test.each(['open', 'send'] as const)(
  'only the exact editor receives a %s request',
  kind => {
    const { host } = setup();
    const unrelated = createHost('other-doc');
    const open = vi.fn();
    const wrong = vi.fn();
    cleanups.push(bindChatRequestTarget(() => unrelated.host, wrong));
    cleanups.push(bindChatRequestTarget(() => host, open));
    const channel =
      kind === 'open'
        ? AIAppEvents.requestOpenWithChat
        : AIAppEvents.requestSendWithChat;
    channel.next({ host, input: 'prompt' });
    expect(open).toHaveBeenCalledOnce();
    expect(wrong).not.toHaveBeenCalled();
    expect(channel.value?.input).toBe('prompt');
  }
);

test('a mounted composer consuming a draft first still reveals its exact active sidebar', async () => {
  const { host } = setup();
  const channel = AIAppEvents.requestOpenWithChat;
  const input = channel.subscribe(request => {
    if (!request || request.host !== host) return;
    const captured = channel.capture(request);
    if (captured && channel.consume(request)) channel.acknowledge(captured);
  });
  cleanups.push(() => input.unsubscribe());
  const open = vi.fn();
  const wrong = vi.fn();
  const ready = Promise.resolve();
  cleanups.push(bindChatRequestTarget(() => createHost('other').host, wrong));
  cleanups.push(bindChatRequestTarget(() => host, open, ready));
  const request = channel.publish({ host, context: {}, addToDraft: true });
  expect(request).toBeDefined();
  if (request) expect(await channel.received(request)).toBe(true);
  await ready;
  expect(channel.value).toBeNull();
  expect(open).toHaveBeenCalledOnce();
  expect(wrong).not.toHaveBeenCalled();
});

test('a withdrawn draft can never reveal the sidebar after an earlier handler cancels it', () => {
  const { host } = setup();
  const channel = AIAppEvents.requestOpenWithChat;
  const input = channel.subscribe(request => {
    if (request && channel.consume(request)) channel.withdraw(request);
  });
  cleanups.push(() => input.unsubscribe());
  const open = vi.fn();
  cleanups.push(bindChatRequestTarget(() => host, open));
  channel.publish({ host, context: {}, addToDraft: true });
  expect(open).not.toHaveBeenCalled();
});

test('editor readiness replays a queued request exactly once', async () => {
  const { host } = setup();
  let current: EditorHost | undefined;
  const ready = Promise.withResolvers<void>();
  const open = vi.fn();
  cleanups.push(bindChatRequestTarget(() => current, open, ready.promise));
  AIAppEvents.requestOpenWithChat.next({ host, input: 'prompt' });
  expect(open).not.toHaveBeenCalled();
  current = host;
  ready.resolve();
  await ready.promise;
  expect(open).toHaveBeenCalledOnce();
});

test('readiness cannot duplicate an already routed request or reopen a detached target', async () => {
  const { host } = setup();
  AIAppEvents.requestOpenWithChat.next({ host, input: 'prompt' });
  const ready = Promise.withResolvers<void>();
  const open = vi.fn();
  const cleanup = bindChatRequestTarget(() => host, open, ready.promise);
  cleanups.push(cleanup);
  expect(open).toHaveBeenCalledOnce();
  cleanup();
  ready.resolve();
  await ready.promise;
  expect(open).toHaveBeenCalledOnce();
});

test('host lookup follows a mode replacement without retaining the old editor', () => {
  const original = setup();
  let current = original.host;
  const open = vi.fn();
  cleanups.push(bindChatRequestTarget(() => current, open));
  original.state.isConnected = false;
  current = createHost().host;
  AIAppEvents.requestOpenWithChat.next({ host: current });
  expect(open).toHaveBeenCalledOnce();
});

test.each(['open', 'send'] as const)(
  'a preview %s transfers captured selection only to the same document and workspace',
  async kind => {
    const preview = setup();
    const destination = createHost();
    const wrongDocument = createHost('other-doc');
    const wrongWorkspace = createHost('doc-a', 'other-workspace');
    const context = { quote: 'original selection', docs: ['linked-doc'] };
    vi.mocked(extractSelectedContent).mockResolvedValue(context);
    const navigate = vi.fn(() => {
      preview.state.isConnected = false;
    });
    cleanups.push(forwardChatRequests(() => preview.host, navigate));
    const channel =
      kind === 'open'
        ? AIAppEvents.requestOpenWithChat
        : AIAppEvents.requestSendWithChat;
    channel.next({ host: preview.host, input: 'preserved prompt' });
    await vi.waitFor(() => expect(navigate).toHaveBeenCalledOnce());
    expect(channel.isTransferring(channel.value!)).toBe(true);
    expect(channel.consume(channel.value!)).toBe(false);
    expect(channel.value?.context).toEqual(context);
    const incorrectOpen = vi.fn();
    cleanups.push(
      bindChatRequestTarget(() => wrongDocument.host, incorrectOpen)
    );
    cleanups.push(
      bindChatRequestTarget(() => wrongWorkspace.host, incorrectOpen)
    );
    expect(incorrectOpen).not.toHaveBeenCalled();
    const open = vi.fn(() => {
      expect(channel.value?.host).toBe(destination.host);
      expect(channel.value?.input).toBe('preserved prompt');
      expect(channel.value?.context).toEqual(context);
      expect(channel.consume(channel.value!)).toBe(true);
    });
    cleanups.push(bindChatRequestTarget(() => destination.host, open));
    expect(open).toHaveBeenCalledOnce();
    expect(channel.value).toBeNull();
    expect(extractSelectedContent).toHaveBeenCalledExactlyOnceWith(
      preview.host,
      expect.any(AbortSignal)
    );
  }
);

test('explicit preview context is retained without re-extracting a different selection', async () => {
  const { host } = setup();
  const navigate = vi.fn();
  cleanups.push(forwardChatRequests(() => host, navigate));
  AIAppEvents.requestOpenWithChat.next({
    host,
    context: { quote: 'explicit' },
  });
  await vi.waitFor(() => expect(navigate).toHaveBeenCalledOnce());
  expect(extractSelectedContent).not.toHaveBeenCalled();
  expect(AIAppEvents.requestOpenWithChat.value?.context).toEqual({
    quote: 'explicit',
  });
});

test('empty answer context does not substitute the destination selection', async () => {
  const { host } = setup();
  const navigate = vi.fn();
  cleanups.push(forwardChatRequests(() => host, navigate));
  AIAppEvents.requestOpenWithChat.next({
    host,
    context: null,
    fromAnswer: true,
  });
  await vi.waitFor(() => expect(navigate).toHaveBeenCalledOnce());
  expect(extractSelectedContent).not.toHaveBeenCalled();
  expect(AIAppEvents.requestOpenWithChat.value?.context).toEqual({});
});

test.each(['disconnect', 'account', 'new-request'] as const)(
  'pending preview extraction cannot navigate after %s',
  async reason => {
    const { host } = setup();
    const extraction = Promise.withResolvers<{ quote: string }>();
    vi.mocked(extractSelectedContent).mockReturnValue(extraction.promise);
    const navigate = vi.fn();
    const cleanup = forwardChatRequests(() => host, navigate);
    cleanups.push(cleanup);
    AIAppEvents.requestOpenWithChat.next({ host });
    await vi.waitFor(() =>
      expect(extractSelectedContent).toHaveBeenCalledOnce()
    );
    if (reason === 'disconnect') cleanup();
    else if (reason === 'account')
      AIAppEvents.userInfo.next({
        id: 'another-account',
        name: 'Another',
        email: 'another@example.invalid',
        avatarUrl: null,
      });
    else
      AIAppEvents.requestOpenWithChat.next({
        host: createHost('other-doc').host,
        input: 'newer request',
      });
    extraction.resolve({ quote: 'obsolete selection' });
    await extraction.promise;
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(navigate).not.toHaveBeenCalled();
    if (reason === 'new-request')
      expect(AIAppEvents.requestOpenWithChat.value?.input).toBe(
        'newer request'
      );
    else expect(AIAppEvents.requestOpenWithChat.value).toBeNull();
  }
);

test('already consumed requests cannot navigate a preview', () => {
  const { host } = setup();
  const subscription = AIAppEvents.requestOpenWithChat.subscribe(request => {
    if (request) AIAppEvents.requestOpenWithChat.consume(request);
  });
  cleanups.push(() => subscription.unsubscribe());
  const navigate = vi.fn();
  cleanups.push(forwardChatRequests(() => host, navigate));
  AIAppEvents.requestOpenWithChat.next({ host, context: {} });
  expect(navigate).not.toHaveBeenCalled();
});

test('failed navigation cancels the exact handoff without exposing its diagnostic', async () => {
  const { host } = setup();
  const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
  cleanups.push(
    forwardChatRequests(
      () => host,
      () => {
        throw new Error('Private router error');
      }
    )
  );
  AIAppEvents.requestOpenWithChat.next({ host, context: {} });
  await vi.waitFor(() =>
    expect(warning).toHaveBeenCalledExactlyOnceWith(
      'AI chat could not be opened from this preview.'
    )
  );
  expect(AIAppEvents.requestOpenWithChat.value).toBeNull();
});
