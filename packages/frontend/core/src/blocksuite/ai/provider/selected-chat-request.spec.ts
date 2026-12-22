/**
 * @vitest-environment happy-dom
 */
import type { EditorHost } from '@blocksuite/affine/std';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { setAIRequestService } from '../runtime/request/provider';
import type { AIRequestService } from '../runtime/request/service';
import { extractSelectedContent } from '../utils/extract';
import { AIAppEvents } from './ai-app-events';
import { continuePanelInChat } from './continue-in-chat';
import { AIErrorType } from './error';
import { retainPendingChatRequest } from './pending-chat-requests';
import { requestSelectedChat } from './selected-chat-request';

vi.mock('../utils/extract', () => ({ extractSelectedContent: vi.fn() }));
vi.mock('./pending-chat-requests', () => ({
  retainPendingChatRequest: vi.fn(),
}));

const retention = (captured: Promise<void>) => {
  captured.catch(() => {});
  return { captured, saved: new Promise<never>(() => {}) };
};

beforeEach(() => {
  vi.mocked(retainPendingChatRequest)
    .mockReset()
    .mockImplementation(() => retention(Promise.resolve()));
});

function setup() {
  setAIRequestService({} as AIRequestService, 'workspace-a');
  const host = {
    isConnected: true,
    store: { id: 'doc-a', workspace: { id: 'workspace-a' } },
  } as unknown as EditorHost;
  return { host, params: { host, input: 'original' } };
}

afterEach(() => {
  AIAppEvents.requestOpenWithChat.next(null);
  AIAppEvents.requestSendWithChat.next(null);
  AIAppEvents.userInfo.next(null);
  setAIRequestService(null);
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.mocked(extractSelectedContent).mockReset();
});

test.each(['open', 'send', 'auto'] as const)(
  'a %s request publishes only its original input and completed context',
  async kind => {
    const { params } = setup();
    const pending =
      Promise.withResolvers<
        Awaited<ReturnType<typeof extractSelectedContent>>
      >();
    vi.mocked(extractSelectedContent).mockReturnValueOnce(pending.promise);
    const requesting = requestSelectedChat({ kind, params });
    expect(AIAppEvents.requestOpenWithChat.value).toBeNull();
    expect(AIAppEvents.requestSendWithChat.value).toBeNull();
    params.input = 'later input';
    pending.resolve({ quote: 'explicit quote' });
    await requesting;
    const channel =
      kind === 'open'
        ? AIAppEvents.requestOpenWithChat
        : AIAppEvents.requestSendWithChat;
    expect(channel.value).toMatchObject({
      input: 'original',
      context: { quote: 'explicit quote' },
    });
  }
);

test.each(['docs', 'attachments'] as const)(
  'auto mode opens review rather than sending when %s need preparation',
  async field => {
    const { params } = setup();
    const context =
      field === 'docs'
        ? { docs: ['linked-doc'] }
        : { attachments: [{ sourceId: 'blob', name: 'file.txt' }] };
    vi.mocked(extractSelectedContent).mockResolvedValueOnce(context);
    const channel = AIAppEvents.requestOpenWithChat;
    const requesting = requestSelectedChat({ kind: 'auto', params });
    await vi.waitFor(() => expect(channel.value).not.toBeNull());
    expect(AIAppEvents.requestSendWithChat.value).toBeNull();
    const request = channel.value!;
    expect(request).toMatchObject({
      input: 'original',
      autoSelect: true,
      context,
    });
    const scope = channel.capture(request)!;
    channel.consume(request);
    channel.acknowledge(scope);
    await expect(requesting).resolves.toBe(true);
  }
);

test.each(['never opened', 'closed again'] as const)(
  'a question for review stays in its panel when chat was %s',
  async reason => {
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
    const { params } = setup();
    vi.mocked(extractSelectedContent).mockResolvedValueOnce({ docs: ['doc'] });
    const channel = AIAppEvents.requestOpenWithChat;
    const panel = { hide: vi.fn() };
    const finish = vi.fn();
    const continuing = continuePanelInChat(panel, 'auto', params, {
      finish,
      signal: new AbortController().signal,
    });
    await vi.waitFor(() => expect(channel.value).not.toBeNull());
    if (reason === 'closed again') channel.consume(channel.value!);
    await vi.advanceTimersByTimeAsync(29_000);
    expect(finish).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    await continuing;
    expect(panel.hide).not.toHaveBeenCalled();
    expect(finish).toHaveBeenCalledExactlyOnceWith(
      'error',
      expect.objectContaining({ type: AIErrorType.RequestNotKept })
    );
    // Opening chat later must not add a question the user still has.
    expect(channel.value).toBeNull();
  }
);

test('null extraction becomes explicit empty context without a later implicit re-extraction', async () => {
  const { params } = setup();
  vi.mocked(extractSelectedContent).mockResolvedValueOnce(null);
  await requestSelectedChat({ kind: 'send', params });
  expect(AIAppEvents.requestSendWithChat.value?.context).toEqual({});
});

test.each(['open', 'send', 'auto'] as const)(
  'an invalid %s source cannot cancel an existing send or begin extraction',
  async kind => {
    const { params } = setup();
    const channel = AIAppEvents.requestSendWithChat;
    channel.next(params);
    const current = channel.value!;
    const scope = channel.capture(current)!;
    for (const reason of ['detached', 'different-workspace'] as const) {
      const host = {
        isConnected: reason !== 'detached',
        store: {
          id: 'other-doc',
          workspace: {
            id:
              reason === 'different-workspace' ? 'workspace-b' : 'workspace-a',
          },
        },
      } as unknown as EditorHost;
      await requestSelectedChat({ kind, params: { ...params, host } });
      expect(channel.value).toBe(current);
      expect(channel.capture(current)).toBe(scope);
      expect(scope.signal.aborted).toBe(false);
      expect(extractSelectedContent).not.toHaveBeenCalled();
    }
  }
);

test.each(['newer', 'account', 'timeout'] as const)(
  'a never-finishing exporter releases the producer after %s cancellation',
  async reason => {
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
    const { params } = setup();
    const pending =
      Promise.withResolvers<
        Awaited<ReturnType<typeof extractSelectedContent>>
      >();
    vi.mocked(extractSelectedContent).mockReturnValueOnce(pending.promise);
    const requesting = requestSelectedChat({ kind: 'send', params });
    const signal = vi.mocked(extractSelectedContent).mock.calls[0][1]!;
    if (reason === 'newer')
      AIAppEvents.requestSendWithChat.next({ ...params, input: 'newer' });
    else if (reason === 'account')
      AIAppEvents.userInfo.next({
        id: 'other',
        email: 'other@example.invalid',
        name: 'Other',
        avatarUrl: null,
      });
    else await vi.advanceTimersByTimeAsync(30_001);
    await requesting;
    expect(signal.aborted).toBe(true);
    expect(AIAppEvents.requestOpenWithChat.value).toBeNull();
    if (reason === 'newer')
      expect(AIAppEvents.requestSendWithChat.value?.input).toBe('newer');
    else {
      expect(AIAppEvents.requestSendWithChat.value).toBeNull();
      expect(vi.getTimerCount()).toBe(0);
    }
    pending.reject(new Error('late private exporter failure'));
    await Promise.resolve();
  }
);

test('a replaced publisher cannot start or finish extraction', async () => {
  const { params } = setup();
  await requestSelectedChat({ kind: 'send', params }, () => false);
  expect(extractSelectedContent).not.toHaveBeenCalled();
  let current = true;
  const pending =
    Promise.withResolvers<Awaited<ReturnType<typeof extractSelectedContent>>>();
  vi.mocked(extractSelectedContent).mockReturnValueOnce(pending.promise);
  const requesting = requestSelectedChat(
    { kind: 'send', params },
    () => current
  );
  current = false;
  pending.resolve({ quote: 'obsolete' });
  await requesting;
  expect(AIAppEvents.requestSendWithChat.value).toBeNull();
  expect(AIAppEvents.requestOpenWithChat.value).toBeNull();
});

test('a send reports success as soon as it is captured, without waiting to be saved', async () => {
  const { params } = setup();
  vi.mocked(extractSelectedContent).mockResolvedValueOnce({ quote: 'quote' });
  await expect(requestSelectedChat({ kind: 'send', params })).resolves.toBe(
    true
  );
  expect(retainPendingChatRequest).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      input: 'original',
      context: { quote: 'quote' },
      pendingRequest: expect.objectContaining({ id: expect.any(String) }),
    })
  );
});

test.each(['refused capture', 'failed extraction', 'edited source'] as const)(
  'a %s keeps the typed text in its panel and can be retried',
  async reason => {
    const { params } = setup();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    if (reason === 'refused capture') {
      vi.mocked(extractSelectedContent).mockResolvedValueOnce({});
      vi.mocked(retainPendingChatRequest).mockReturnValueOnce(
        retention(Promise.reject(new Error('memory is full')))
      );
    } else
      vi.mocked(extractSelectedContent).mockRejectedValueOnce(
        reason === 'edited source'
          ? new DOMException('selection changed', 'AbortError')
          : new Error('exporter failed')
      );
    const panel = { hide: vi.fn() };
    const finish = vi.fn();
    const generation = { finish, signal: new AbortController().signal };
    await continuePanelInChat(panel, 'send', params, generation);
    expect(panel.hide).not.toHaveBeenCalled();
    expect(finish).toHaveBeenCalledExactlyOnceWith(
      'error',
      expect.objectContaining({ type: AIErrorType.RequestNotKept })
    );
    // A chat view that mounts later must not keep a copy the user will retry.
    expect(AIAppEvents.requestSendWithChat.value).toBeNull();
    vi.mocked(extractSelectedContent).mockResolvedValueOnce({});
    await continuePanelInChat(panel, 'send', params, generation);
    expect(finish).toHaveBeenLastCalledWith('success');
    expect(panel.hide).toHaveBeenCalledOnce();
  }
);

test('stopping a panel cancels its request without reporting into a later generation', async () => {
  const { params } = setup();
  const pending =
    Promise.withResolvers<Awaited<ReturnType<typeof extractSelectedContent>>>();
  vi.mocked(extractSelectedContent).mockReturnValueOnce(pending.promise);
  const panel = { hide: vi.fn() };
  const finish = vi.fn();
  const controller = new AbortController();
  const continuing = continuePanelInChat(panel, 'send', params, {
    finish,
    signal: controller.signal,
  });
  controller.abort();
  pending.resolve({});
  await continuing;
  expect(retainPendingChatRequest).not.toHaveBeenCalled();
  expect(finish).not.toHaveBeenCalled();
  expect(panel.hide).not.toHaveBeenCalled();
});
