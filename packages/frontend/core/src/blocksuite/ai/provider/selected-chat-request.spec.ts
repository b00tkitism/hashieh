/**
 * @vitest-environment happy-dom
 */
import type { EditorHost } from '@blocksuite/affine/std';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { setAIRequestService } from '../runtime/request/provider';
import type { AIRequestService } from '../runtime/request/service';
import { extractSelectedContent, getSelectedWords } from '../utils/extract';
import { AIAppEvents } from './ai-app-events';
import { continuePanelInChat } from './continue-in-chat';
import { AIErrorType } from './error';
import { keepQuestion } from './pending-chat-requests';
import { askAboutSelection, openSelectedChat } from './selected-chat-request';

vi.mock('../utils/extract', () => ({
  extractSelectedContent: vi.fn(),
  getSelectedWords: vi.fn(),
}));
vi.mock('./pending-chat-requests', () => ({ keepQuestion: vi.fn() }));

type Extracted = Awaited<ReturnType<typeof extractSelectedContent>>;

const steps: string[] = [];
const question = {
  fill: vi.fn(() => void steps.push('fill')),
  send: vi.fn(() => void steps.push('send')),
  leave: vi.fn(() => void steps.push('leave')),
  discard: vi.fn(() => void steps.push('discard')),
};

beforeEach(() => {
  steps.length = 0;
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.mocked(getSelectedWords).mockReturnValue('the selected words');
  vi.mocked(keepQuestion)
    .mockReset()
    .mockImplementation(() => {
      steps.push('keep');
      return question;
    });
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

test('opening the chat publishes only the original input and the completed context', async () => {
  const { params } = setup();
  const pending = Promise.withResolvers<Extracted>();
  vi.mocked(extractSelectedContent).mockReturnValueOnce(pending.promise);
  const opening = openSelectedChat(params);
  expect(AIAppEvents.requestOpenWithChat.value).toBeNull();
  params.input = 'later input';
  pending.resolve({ quote: 'explicit quote' });
  await opening;
  expect(AIAppEvents.requestOpenWithChat.value).toMatchObject({
    input: 'original',
    context: { quote: 'explicit quote' },
  });
});

test('null extraction becomes explicit empty context without a later implicit re-extraction', async () => {
  const { params } = setup();
  vi.mocked(extractSelectedContent).mockResolvedValueOnce(null);
  await openSelectedChat(params);
  expect(AIAppEvents.requestOpenWithChat.value?.context).toEqual({});
});

test('an invalid source cannot cancel an existing request or begin extraction', async () => {
  const { params } = setup();
  const channel = AIAppEvents.requestOpenWithChat;
  channel.next(params);
  const current = channel.value!;
  const scope = channel.capture(current)!;
  for (const reason of ['detached', 'different-workspace'] as const) {
    const host = {
      isConnected: reason !== 'detached',
      store: {
        id: 'other-doc',
        workspace: {
          id: reason === 'different-workspace' ? 'workspace-b' : 'workspace-a',
        },
      },
    } as unknown as EditorHost;
    await openSelectedChat({ ...params, host });
    expect(channel.value).toBe(current);
    expect(scope.signal.aborted).toBe(false);
    expect(extractSelectedContent).not.toHaveBeenCalled();
  }
});

test.each(['newer', 'account', 'timeout'] as const)(
  'a never-finishing exporter releases the chat after %s cancellation',
  async reason => {
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
    const { params } = setup();
    const pending = Promise.withResolvers<Extracted>();
    vi.mocked(extractSelectedContent).mockReturnValueOnce(pending.promise);
    const opening = openSelectedChat(params);
    const signal = vi.mocked(extractSelectedContent).mock.calls[0][1]!;
    const channel = AIAppEvents.requestOpenWithChat;
    if (reason === 'newer') channel.next({ ...params, input: 'newer' });
    else if (reason === 'account')
      AIAppEvents.userInfo.next({
        id: 'other',
        email: 'other@example.invalid',
        name: 'Other',
        avatarUrl: null,
      });
    else await vi.advanceTimersByTimeAsync(30_001);
    await opening;
    expect(signal.aborted).toBe(true);
    if (reason === 'newer') expect(channel.value?.input).toBe('newer');
    else {
      expect(channel.value).toBeNull();
      expect(vi.getTimerCount()).toBe(0);
    }
    pending.reject(new Error('late private exporter failure'));
    await Promise.resolve();
  }
);

test('a question is stored with its words before its selection is read, and sent once that is ready', async () => {
  const { params, host } = setup();
  const pending = Promise.withResolvers<Extracted>();
  vi.mocked(extractSelectedContent).mockImplementationOnce(() => {
    steps.push('extract');
    return pending.promise;
  });
  const panel = { hide: vi.fn() };
  const finish = vi.fn();
  continuePanelInChat(panel, 'send', params, finish);
  // All of that happens at once, so the panel can close.
  expect(steps).toEqual(['keep', 'extract']);
  expect(keepQuestion).toHaveBeenCalledExactlyOnceWith(
    host,
    'original',
    'the selected words'
  );
  expect(finish).toHaveBeenCalledExactlyOnceWith('success');
  expect(panel.hide).toHaveBeenCalledOnce();
  expect(AIAppEvents.requestSendWithChat.value).toMatchObject({
    input: 'original',
  });
  pending.resolve({ quote: 'quote' });
  await vi.waitFor(() =>
    expect(steps).toEqual(['keep', 'extract', 'fill', 'send'])
  );
  expect(question.fill).toHaveBeenCalledWith({ quote: 'quote' });
});

test.each(['fails', 'hangs'] as const)(
  'a question whose selection %s stays in the chat',
  async reason => {
    const { params } = setup();
    const limit = new AbortController();
    vi.spyOn(AbortSignal, 'timeout').mockReturnValue(limit.signal);
    vi.mocked(extractSelectedContent).mockReturnValueOnce(
      reason === 'fails'
        ? Promise.reject(new Error('exporter failed'))
        : new Promise(() => {})
    );
    const asking = askAboutSelection('send', params);
    limit.abort();
    await asking;
    expect(steps).toEqual(['keep', 'leave']);
  }
);

test('a question that cannot be stored stays in its panel with its words', () => {
  const { params } = setup();
  vi.mocked(keepQuestion).mockImplementationOnce(() => {
    throw new Error('memory is full');
  });
  const panel = { hide: vi.fn() };
  const finish = vi.fn();
  continuePanelInChat(panel, 'send', params, finish);
  expect(panel.hide).not.toHaveBeenCalled();
  expect(finish).toHaveBeenCalledExactlyOnceWith(
    'error',
    expect.objectContaining({
      type: AIErrorType.RequestNotKept,
      words: 'original',
    })
  );
  expect(extractSelectedContent).not.toHaveBeenCalled();
  expect(AIAppEvents.requestSendWithChat.value).toBeNull();
});

test('auto mode sends what needs no review', async () => {
  const { params } = setup();
  vi.mocked(extractSelectedContent).mockResolvedValueOnce({ quote: 'quote' });
  await askAboutSelection('auto', params);
  expect(steps).toEqual(['keep', 'fill', 'send']);
  expect(AIAppEvents.requestSendWithChat.value).not.toBeNull();
});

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
    const asking = askAboutSelection('auto', params);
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
    await asking;
    expect(steps).toEqual(['keep', 'fill', 'discard']);
  }
);

test('a question for review stays stored if no chat took it', async () => {
  vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
  const { params } = setup();
  vi.mocked(extractSelectedContent).mockResolvedValueOnce({ docs: ['doc'] });
  const channel = AIAppEvents.requestOpenWithChat;
  const asking = askAboutSelection('auto', params);
  await vi.waitFor(() => expect(channel.value).not.toBeNull());
  await vi.advanceTimersByTimeAsync(30_001);
  await asking;
  expect(steps).toEqual(['keep', 'fill', 'leave']);
  expect(channel.value).toBeNull();
});
