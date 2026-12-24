/**
 * @vitest-environment happy-dom
 */
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { GeneralNetworkError } from '../../provider/error';
import type { AIRequestService } from '../request';
import { AIChatRuntime } from './runtime';
import { DocAIChatSessionStrategy } from './session-strategy';

vi.unstubAllGlobals();

const question = { id: 'm1', role: 'user', content: 'question' };
const answer = { id: 'm2', role: 'assistant', content: 'the whole answer' };

function open(messages: () => unknown[], executeAction?: unknown) {
  const session = () => ({
    sessionId: 'session-1',
    workspaceId: 'workspace-1',
    docId: 'doc-1',
    pinned: false,
    messages: messages(),
  });
  const request = {
    getSessions: vi.fn().mockResolvedValue([]),
    getRecentSessions: vi.fn().mockResolvedValue([]),
    getSession: vi.fn(async () => session()),
    createSessionWithHistory: vi.fn(async () => session()),
    getActiveEditorContext: vi.fn(),
    cancelActiveEditorWork: vi.fn(),
    waitForSelectedSources: vi.fn(),
    executeAction,
    histories: { ids: vi.fn().mockResolvedValue([]) },
  };
  const runtime = new AIChatRuntime({
    request: request as unknown as AIRequestService,
    scope: { kind: 'doc', workspaceId: 'workspace-1', docId: 'doc-1' },
    strategy: new DocAIChatSessionStrategy(),
  });
  const load = () =>
    runtime.dispatch({ type: 'openSession', sessionId: 'session-1' });
  return { runtime, request, load };
}

/** A page that asks, and is gone before the answer is complete. */
async function askAndLeave(end: 'reload' | 'lost' | 'stop' | 'failure') {
  const { runtime } = open(
    () => [],
    vi.fn(async (_action, options) => {
      options.onMessageCreated('m1');
      return (async function* () {
        yield 'the whole';
        if (end === 'failure') throw new Error('provider failed');
        // A browser breaks the connection before it leaves the page.
        if (end === 'lost') throw new GeneralNetworkError('lost', true);
        await new Promise(() => {});
      })();
    })
  );
  await runtime.dispatch({ type: 'initialize' });
  runtime.dispatch({ type: 'send', input: 'question' }).catch(() => {});
  await vi.waitFor(() =>
    expect(runtime.getSnapshot().status).toBe(
      end === 'failure' || end === 'lost' ? 'error' : 'transmitting'
    )
  );
  if (end === 'stop') await runtime.dispatch({ type: 'stop' });
  runtime.dispose();
}

beforeEach(() => {
  localStorage.clear();
  vi.useFakeTimers({ now: 1_800_000_000_000 });
});
afterEach(() => vi.useRealTimers());

test.each(['reload', 'lost'] as const)(
  'after a reload (%s) chat shows that it still answers, and then the answer',
  async end => {
    await askAndLeave(end);
    const messages: unknown[] = [question];
    const { runtime, request, load } = open(() => [...messages]);
    await load();
    expect(runtime.getSnapshot()).toMatchObject({
      status: 'loading',
      uiPolicy: { canSend: false },
      messages: [question, { role: 'assistant', content: '' }],
    });
    request.getSession.mockRejectedValueOnce(new Error('offline'));
    await vi.advanceTimersByTimeAsync(4_000);
    expect(runtime.getSnapshot().status).toBe('loading');
    messages.push(answer);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(runtime.getSnapshot()).toMatchObject({
      status: 'idle',
      messages: [question, answer],
    });
    expect(localStorage).toHaveLength(0);
    const asked = request.getSession.mock.calls.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(request.getSession).toHaveBeenCalledTimes(asked);
  }
);

test('an answer that never comes ends with an error, and Stop ends the waiting', async () => {
  await askAndLeave('reload');
  const first = open(() => [question]);
  await first.load();
  await vi.advanceTimersByTimeAsync(181_000);
  expect(first.runtime.getSnapshot()).toMatchObject({
    status: 'error',
    error: { type: 'RequestTimeout' },
  });
  localStorage.clear();
  await askAndLeave('reload');
  const second = open(() => [question]);
  await second.load();
  await second.runtime.dispatch({ type: 'stop' });
  const asked = second.request.getSession.mock.calls.length;
  await vi.advanceTimersByTimeAsync(10_000);
  expect(second.request.getSession).toHaveBeenCalledTimes(asked);
  expect(second.runtime.getSnapshot().uiPolicy.canSend).toBe(true);
});

test.each(['stop', 'failure'] as const)(
  'a question whose answer ended with %s does not wait after a reload',
  async end => {
    await askAndLeave(end);
    const { runtime, load } = open(() => [question]);
    await load();
    expect(runtime.getSnapshot().status).toBe('idle');
  }
);
