/**
 * @vitest-environment happy-dom
 */
import type { EditorHost } from '@blocksuite/affine/std';
import { afterEach, expect, test, vi } from 'vitest';

import { setAIRequestService } from '../runtime/request/provider';
import type { AIRequestService } from '../runtime/request/service';
import { extractSelectedContent } from '../utils/extract';
import { AIAppEvents } from './ai-app-events';
import { requestSelectedChat } from './selected-chat-request';

vi.mock('../utils/extract', () => ({ extractSelectedContent: vi.fn() }));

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
    await requestSelectedChat({ kind: 'auto', params });
    expect(AIAppEvents.requestSendWithChat.value).toBeNull();
    expect(AIAppEvents.requestOpenWithChat.value).toMatchObject({
      input: 'original',
      autoSelect: true,
      context,
    });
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
