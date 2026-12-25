/**
 * @vitest-environment happy-dom
 */
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import {
  AIErrorType,
  AIProviderFailedError,
  GeneralNetworkError,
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

beforeEach(() => void vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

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

test.each([{}, { state: 'stopped' }] as AIAnswerState[])(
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
