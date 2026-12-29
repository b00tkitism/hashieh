/**
 * @vitest-environment happy-dom
 */
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import {
  AIErrorType,
  AIProviderFailedError,
  GeneralNetworkError,
  UnauthorizedError,
} from '../../provider/error';
import type { AIRequestService } from '../request';
import type { AIAnswerState } from '../request/copilot-client';
import { AIChatRuntime } from './runtime';
import { DocAIChatSessionStrategy } from './session-strategy';

vi.unstubAllGlobals();

const question = { id: 'm1', role: 'user', content: 'question' };
const answer = { id: 'm2', role: 'assistant', content: 'the whole answer' };

/** A page that opens a chat, and the server that knows how its answer goes. */
function open(...states: (AIAnswerState | undefined | Error)[]) {
  const messages: unknown[] = [question];
  const request = {
    getSessions: vi.fn().mockResolvedValue([]),
    getRecentSessions: vi.fn().mockResolvedValue([]),
    getSession: vi.fn(async () => ({
      sessionId: 'session-1',
      workspaceId: 'workspace-1',
      docId: 'doc-1',
      pinned: false,
      messages: [...messages],
    })),
    getAnswer: vi.fn(async () => {
      const state = states.length > 1 ? states.shift() : states[0];
      if (state instanceof Error) throw state;
      return state;
    }),
    stopAnswer: vi.fn().mockResolvedValue(undefined),
    keepMessage: vi.fn().mockResolvedValue('kept'),
    executeAction:
      vi.fn<
        (
          action: string,
          options: { answerId: string; signal: AbortSignal }
        ) => Promise<AsyncIterable<string>>
      >(),
    activateEditor: vi.fn(),
    waitForSelectedSources: vi.fn().mockResolvedValue(undefined),
    getActiveEditorContext: vi.fn(),
    cancelActiveEditorWork: vi.fn(),
    histories: { ids: vi.fn().mockResolvedValue([]) },
  };
  const runtime = new AIChatRuntime({
    request: request as unknown as AIRequestService,
    scope: { kind: 'doc', workspaceId: 'workspace-1', docId: 'doc-1' },
    strategy: new DocAIChatSessionStrategy(),
  });
  const load = () =>
    runtime.dispatch({ type: 'openSession', sessionId: 'session-1' });
  return { runtime, request, messages, load };
}

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
});
afterEach(() => {
  vi.useRealTimers();
  localStorage.clear();
});

test('the chat shows that the server still answers, and then the answer', async () => {
  const { runtime, request, messages, load } = open(
    { state: 'running' },
    new Error('offline'),
    { state: 'running' },
    { state: 'answered' }
  );
  await load();
  await vi.advanceTimersByTimeAsync(0);
  expect(runtime.getSnapshot()).toMatchObject({
    status: 'loading',
    uiPolicy: { canSend: false },
    messages: [question, { role: 'assistant', content: '' }],
  });
  await vi.advanceTimersByTimeAsync(4_000);
  expect(runtime.getSnapshot().status).toBe('loading');
  messages.push(answer);
  await vi.advanceTimersByTimeAsync(2_000);
  expect(runtime.getSnapshot()).toMatchObject({
    status: 'idle',
    messages: [question, answer],
  });
  const asked = request.getAnswer.mock.calls.length;
  await vi.advanceTimersByTimeAsync(60_000);
  expect(request.getAnswer).toHaveBeenCalledTimes(asked);
});

test('an answer that failed meanwhile shows the same reason as without a reload', async () => {
  const error = new AIProviderFailedError('unavailable');
  const { runtime, load } = open(
    { state: 'running' },
    { state: 'failed', error }
  );
  await load();
  await vi.advanceTimersByTimeAsync(2_000);
  expect(runtime.getSnapshot()).toMatchObject({
    status: 'error',
    error,
    messages: [question, { role: 'assistant', content: '' }],
  });
});

test.each([{}, { state: 'failed' }] as AIAnswerState[])(
  'a question that nobody answers any more says so (%j)',
  async state => {
    const { runtime, load } = open(state);
    await load();
    await vi.advanceTimersByTimeAsync(0);
    expect(runtime.getSnapshot()).toMatchObject({
      status: 'error',
      error: { type: AIErrorType.NoAnswerYet },
    });
  }
);

test('an answer that the person stopped is no error, in this tab or another', async () => {
  const { runtime, load } = open({ state: 'running' }, { state: 'stopped' });
  await load();
  await vi.advanceTimersByTimeAsync(2_000);
  expect(runtime.getSnapshot()).toMatchObject({
    status: 'success',
    error: null,
    uiPolicy: { canSend: true },
    messages: [question, { role: 'assistant', content: '' }],
  });
});

test('Stop after a reload ends the answer at the server, once it can be reached', async () => {
  const { runtime, request, load } = open({ state: 'running', answerId: 'a1' });
  await load();
  await vi.advanceTimersByTimeAsync(0);
  request.stopAnswer
    .mockRejectedValueOnce(new GeneralNetworkError('offline', true))
    .mockRejectedValueOnce(new GeneralNetworkError('offline', true));
  const stop = () => runtime.dispatch({ type: 'stop' });
  await stop();
  expect(runtime.getSnapshot()).toMatchObject({
    status: 'success',
    error: null,
  });
  await vi.advanceTimersByTimeAsync(60_000);
  expect(request.stopAnswer).toHaveBeenCalledTimes(3);
  expect(request.stopAnswer).toHaveBeenLastCalledWith('session-1', 'a1');
  // There is nothing left to stop.
  await stop();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(request.stopAnswer).toHaveBeenCalledTimes(3);
});

const unheard = { type: 'notice', notice: 'stop-unheard' };

test('a Stop that the server does not take is repeated with growing pauses', async () => {
  const { runtime, request, load } = open({ state: 'running', answerId: 'a1' });
  await load();
  await vi.advanceTimersByTimeAsync(0);
  request.stopAnswer
    .mockRejectedValueOnce(new GeneralNetworkError('timeout'))
    .mockRejectedValueOnce(new GeneralNetworkError('502'));
  await runtime.dispatch({ type: 'stop' });
  await vi.advanceTimersByTimeAsync(1_000);
  expect(request.stopAnswer).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(request.stopAnswer).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(request.stopAnswer).toHaveBeenCalledTimes(3);
  expect(runtime.getSnapshot().messages.at(-1)?.streamObjects).toBeUndefined();
});

test('a Stop that never arrives says so under its answer, also when the chat went on', async () => {
  const { runtime, request, load } = open(undefined);
  await load();
  await vi.advanceTimersByTimeAsync(0);
  request.stopAnswer.mockRejectedValue(new GeneralNetworkError('502'));
  request.executeAction.mockImplementation(async (_action, { signal }) =>
    (async function* () {
      yield 'until then';
      await new Promise(resolve => signal.addEventListener('abort', resolve));
    })()
  );
  void runtime.dispatch({ type: 'send', input: 'first' });
  await vi.advanceTimersByTimeAsync(0);
  await runtime.dispatch({ type: 'stop' });
  void runtime.dispatch({ type: 'send', input: 'second' });
  await vi.advanceTimersByTimeAsync(600_000);
  expect(request.stopAnswer).toHaveBeenCalledTimes(6);
  expect(
    runtime.getSnapshot().messages.map(message => message.streamObjects)
  ).toEqual([
    undefined,
    undefined,
    [{ type: 'text-delta', textDelta: 'until then' }, unheard],
    undefined,
    undefined,
  ]);
  expect(runtime.getSnapshot().status).toBe('transmitting');
});

test('Stop after the session has ended offers to sign in', async () => {
  const { runtime, request, load } = open({ state: 'running', answerId: 'a1' });
  await load();
  await vi.advanceTimersByTimeAsync(0);
  const error = new UnauthorizedError();
  request.stopAnswer.mockRejectedValue(error);
  await runtime.dispatch({ type: 'stop' });
  await vi.advanceTimersByTimeAsync(60_000);
  expect(request.stopAnswer).toHaveBeenCalledOnce();
  expect(runtime.getSnapshot()).toMatchObject({ status: 'error', error });
});

test('Stop names the answer that this page asked for, and Retry asks for another', async () => {
  const { runtime, request, load } = open(undefined);
  await load();
  await vi.advanceTimersByTimeAsync(0);
  request.executeAction.mockImplementation(async (_action, { signal }) =>
    (async function* () {
      yield 'until then';
      await new Promise(resolve => signal.addEventListener('abort', resolve));
      yield ' and later';
    })()
  );
  const ids: string[] = [];
  for (const type of ['send', 'retry'] as const) {
    void runtime.dispatch({ type, input: 'next', messageId: '' });
    await vi.advanceTimersByTimeAsync(0);
    await runtime.dispatch({ type: 'stop' });
    await vi.advanceTimersByTimeAsync(0);
    expect(runtime.getSnapshot()).toMatchObject({ status: 'success' });
    expect(runtime.getSnapshot().messages.at(-1)?.content).toBe('until then');
    const { answerId } = request.executeAction.mock.lastCall![1];
    expect(request.stopAnswer).toHaveBeenLastCalledWith('session-1', answerId);
    ids.push(answerId);
  }
  expect(new Set(ids).size).toBe(2);
});

test('an older server, an answered chat and Stop end the questions to the server', async () => {
  const old = open(undefined);
  await old.load();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(old.request.getAnswer).toHaveBeenCalledOnce();
  expect(old.runtime.getSnapshot().status).toBe('idle');

  const answered = open({ state: 'answered' });
  answered.messages.push(answer);
  await answered.load();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(answered.request.getAnswer).not.toHaveBeenCalled();

  const stopped = open({ state: 'running' });
  await stopped.load();
  await vi.advanceTimersByTimeAsync(0);
  await stopped.runtime.dispatch({ type: 'stop' });
  const asked = stopped.request.getAnswer.mock.calls.length;
  await vi.advanceTimersByTimeAsync(60_000);
  expect(stopped.request.getAnswer).toHaveBeenCalledTimes(asked);
  expect(stopped.runtime.getSnapshot().uiPolicy.canSend).toBe(true);
});

test('without a connection it goes on asking', async () => {
  const { runtime, request, load } = open(new GeneralNetworkError('offline'));
  await load();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(request.getAnswer.mock.calls.length).toBeGreaterThan(3);
  expect(runtime.getSnapshot().status).toBe('idle');
});
