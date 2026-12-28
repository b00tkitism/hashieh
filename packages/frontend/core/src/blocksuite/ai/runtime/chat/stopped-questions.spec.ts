/**
 * @vitest-environment happy-dom
 */
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { GeneralNetworkError } from '../../provider/error';
import type { AIRequestService } from '../request';
import type { AIKeepOutcome } from '../request/copilot-client';
import { AIChatRuntime } from './runtime';
import { DocAIChatSessionStrategy } from './session-strategy';
import { stoppedQuestions } from './stopped-questions';

type Send = {
  messageId?: string;
  answerId: string;
  retry?: boolean;
  signal: AbortSignal;
  input?: string;
  onMessageCreated?: (messageId: string) => void;
};

let servers = 0;
const offline = () => new GeneralNetworkError('offline', true);

/**
 * A server that holds a created message until it is asked for its answer, which
 * never happens for the first question here: Stop is faster.
 */
function openServer() {
  const chat: string[] = [];
  const held = new Map<string, string>();
  const asked: (string | undefined)[] = [];
  let created = 0;
  const prefix = `server-${++servers}-message`;
  const createSession = () => ({
    sessionId: 'session-1',
    workspaceId: 'workspace-1',
    docId: 'doc-1',
    pinned: false,
    messages: chat.map((content, index) => ({
      id: `${index}`,
      role: 'user',
      content,
    })),
  });
  const accept = (messageId: string) => {
    const content = held.get(messageId);
    if (content !== undefined) chat.push(content);
    held.delete(messageId);
    return content !== undefined;
  };
  const request = {
    getSessions: vi.fn(async () => [createSession()]),
    getRecentSessions: vi.fn().mockResolvedValue([]),
    getSession: vi.fn(async () => createSession()),
    createSessionWithHistory: vi.fn(async () => createSession()),
    updateSession: vi.fn(),
    getAnswer: vi.fn().mockResolvedValue({ state: 'stopped' }),
    stopAnswer: vi.fn().mockResolvedValue(undefined),
    withdrawMessage: vi.fn(),
    keepMessage: vi.fn(
      async ({ messageId }: { messageId: string }): Promise<AIKeepOutcome> =>
        accept(messageId) ? 'kept' : 'gone'
    ),
    executeAction: vi.fn(async (_action: string, options: Send) => {
      let { messageId } = options;
      if (!options.retry && !messageId) {
        messageId = `${prefix}-${++created}`;
        held.set(messageId, options.input ?? '');
        options.onMessageCreated?.(messageId);
      }
      const isFirst = created === 1 && !options.retry;
      return (async function* () {
        if (isFirst)
          await new Promise(resolve =>
            options.signal.addEventListener('abort', resolve)
          );
        if (options.signal.aborted) return;
        if (messageId) accept(messageId);
        asked.push(options.retry ? 'retry' : messageId);
        yield 'an answer';
      })();
    }),
    activateEditor: vi.fn(),
    waitForSelectedSources: vi.fn().mockResolvedValue(undefined),
    getActiveEditorContext: vi.fn(),
    cancelActiveEditorWork: vi.fn(),
    histories: { ids: vi.fn().mockResolvedValue([]) },
  };
  const openPage = async () => {
    const runtime = new AIChatRuntime({
      request: request as unknown as AIRequestService,
      scope: { kind: 'doc', workspaceId: 'workspace-1', docId: 'doc-1' },
      strategy: new DocAIChatSessionStrategy(),
    });
    await runtime.dispatch({ type: 'initialize' });
    const questions = () =>
      runtime
        .getSnapshot()
        .messages.flatMap(({ role, content }) =>
          role === 'user' ? [content] : []
        );
    const ask = (input: string) => runtime.dispatch({ type: 'send', input });
    const stop = () => runtime.dispatch({ type: 'stop' });
    return { runtime, questions, ask, stop };
  };
  const list = () => stoppedQuestions.list({});
  return { prefix, request, chat, held, asked, openPage, list };
}

/** Sends a question and stops it before its answer was asked for. */
async function openStopped(server: ReturnType<typeof openServer>) {
  const page = await server.openPage();
  void page.ask('first');
  await vi.waitFor(() => expect(server.held.size).toBe(1));
  await vi.advanceTimersByTimeAsync(0);
  void page.stop();
  return page;
}

beforeEach(() => {
  vi.useFakeTimers();
  stoppedQuestions.clear();
  localStorage.clear();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  stoppedQuestions.clear();
  localStorage.clear();
});

test('the chat gets the question that Stop overtook, and no answer', async () => {
  const server = openServer();
  const page = await openStopped(server);
  void page.stop();
  expect(server.list()).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(0);
  expect(server.chat).toEqual(['first']);
  expect(server.asked).toEqual([]);
  expect(server.list()).toEqual([]);
  expect(server.request.stopAnswer).toHaveBeenCalledOnce();
  expect(server.request.keepMessage).toHaveBeenCalledExactlyOnceWith({
    sessionId: 'session-1',
    messageId: `${server.prefix}-1`,
  });
  expect(page.questions()).toEqual(['first']);
  // Retry answers what the chat has, instead of taking it back.
  await page.runtime.dispatch({ type: 'retry', messageId: '' });
  expect(server.asked).toEqual(['retry']);
  expect(server.request.withdrawMessage).not.toHaveBeenCalled();
});

test('Retry right after Stop adds the question to the chat first', async () => {
  const server = openServer();
  const page = await openStopped(server);
  await page.runtime.dispatch({ type: 'retry', messageId: '' });
  expect(server.chat).toEqual(['first']);
  expect(server.asked).toEqual(['retry']);
  expect(server.request.withdrawMessage).not.toHaveBeenCalled();
});

test('the next question comes after the one that was stopped', async () => {
  const server = openServer();
  server.request.stopAnswer.mockReturnValue(new Promise(() => {}));
  const page = await openStopped(server);
  await page.ask('second');
  expect(server.chat).toEqual(['first', 'second']);
  expect(page.questions()).toEqual(['first', 'second']);
  expect(server.asked).toEqual([`${server.prefix}-2`]);
});

test('the next question does not overtake one that cannot be added now', async () => {
  const server = openServer();
  server.request.stopAnswer.mockRejectedValue(offline());
  server.request.keepMessage.mockRejectedValueOnce(offline());
  const page = await openStopped(server);
  await page.ask('second');
  expect(page.runtime.getSnapshot().status).toBe('error');
  expect(server.chat).toEqual([]);
  expect(page.questions()).toEqual(['first', 'second']);
  await page.runtime.dispatch({ type: 'retry', messageId: '' });
  expect(server.chat).toEqual(['first', 'second']);
});

test('without a connection it is asked again until the chat has the question', async () => {
  const server = openServer();
  server.request.stopAnswer
    .mockRejectedValueOnce(offline())
    .mockRejectedValueOnce(offline());
  server.request.keepMessage.mockRejectedValueOnce(offline());
  await openStopped(server);
  await vi.advanceTimersByTimeAsync(4_000);
  expect(server.chat).toEqual([]);
  await vi.advanceTimersByTimeAsync(2_000);
  expect(server.chat).toEqual(['first']);
  expect(server.list()).toEqual([]);
});

test('a page that is loaded right after Stop sends Stop and shows the question', async () => {
  const server = openServer();
  // The first page is gone before the server hears of it.
  server.request.stopAnswer.mockReturnValueOnce(new Promise(() => {}));
  await openStopped(server);
  const answerId = server.request.executeAction.mock.calls[0][1].answerId;
  expect(server.chat).toEqual([]);
  server.request.stopAnswer.mockResolvedValue(undefined);
  const page = await server.openPage();
  await vi.advanceTimersByTimeAsync(0);
  expect(server.request.stopAnswer).toHaveBeenLastCalledWith(
    'session-1',
    answerId
  );
  expect(page.questions()).toEqual(['first']);
  expect(server.asked).toEqual([]);
  await page.runtime.dispatch({ type: 'retry', messageId: '' });
  expect(server.asked).toEqual(['retry']);
  expect(server.list()).toEqual([]);
});

test('a chat opens although the question cannot be added', async () => {
  const server = openServer();
  server.request.stopAnswer.mockReturnValue(new Promise(() => {}));
  await openStopped(server);
  server.request.keepMessage.mockReturnValueOnce(new Promise(() => {}));
  const opening = server.openPage();
  await vi.advanceTimersByTimeAsync(10_000);
  expect((await opening).runtime.getSnapshot().readiness).toBe('ready');
  expect(server.list()).toHaveLength(1);
});

test('the question stays listed for its own user, and for a day', async () => {
  const server = openServer();
  server.request.keepMessage.mockResolvedValue('missing');
  await openStopped(server);
  await vi.advanceTimersByTimeAsync(0);
  expect(server.list()).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000);
  expect(server.list()).toEqual([]);
});

test('an older server without /keep withdraws and restores the question to input (live and after reload)', async () => {
  const server = openServer();
  server.request.keepMessage.mockResolvedValue('unsupported');
  server.request.withdrawMessage.mockResolvedValue('withdrawn');
  const page = await openStopped(server);
  await vi.advanceTimersByTimeAsync(0);
  expect(server.list()).toEqual([]);
  expect(server.request.withdrawMessage).toHaveBeenCalledOnce();
  expect(page.questions()).toEqual([]);
  expect(page.runtime.getSnapshot().restoredInput?.text).toBe('first');
  expect(page.runtime.getSnapshot().composer.text).toBe('first');

  // If withdrawMessage reports it was already accepted, keep it in chat without duplicating to input.
  const acceptedServer = openServer();
  acceptedServer.request.keepMessage.mockResolvedValue('unsupported');
  acceptedServer.request.withdrawMessage.mockResolvedValue('accepted');
  const acceptedPage = await openStopped(acceptedServer);
  await vi.advanceTimersByTimeAsync(0);
  expect(acceptedPage.questions()).toEqual(['first']);
  expect(acceptedPage.runtime.getSnapshot().restoredInput).toBeUndefined();

  // After a reload before /keep completed, older-server 404 still restores the question to input.
  const reloadServer = openServer();
  reloadServer.request.stopAnswer.mockReturnValueOnce(new Promise(() => {}));
  await openStopped(reloadServer);
  reloadServer.request.stopAnswer.mockResolvedValue(undefined);
  reloadServer.request.keepMessage.mockResolvedValue('unsupported');
  reloadServer.request.withdrawMessage.mockResolvedValue('withdrawn');
  const reloaded = await reloadServer.openPage();
  await vi.advanceTimersByTimeAsync(0);
  expect(reloaded.runtime.getSnapshot().restoredInput?.text).toBe('first');
  expect(reloaded.runtime.getSnapshot().composer.text).toBe('first');
});

test('a gone submission restores the question to input (live and after reload) and never bricks the next send', async () => {
  const server = openServer();
  server.request.keepMessage.mockResolvedValueOnce('gone');
  const page = await openStopped(server);
  await vi.advanceTimersByTimeAsync(0);
  expect(server.list()).toEqual([]);
  expect(page.questions()).toEqual([]);
  expect(page.runtime.getSnapshot().restoredInput?.text).toBe('first');
  expect(page.runtime.getSnapshot().composer.text).toBe('first');

  // Next send proceeds cleanly.
  await page.ask('second');
  expect(server.chat).toEqual(['second']);
  expect(page.questions()).toEqual(['second']);

  // Also after a reload when /keep returns gone.
  const reloadServer = openServer();
  reloadServer.request.stopAnswer.mockReturnValueOnce(new Promise(() => {}));
  await openStopped(reloadServer);
  reloadServer.request.stopAnswer.mockResolvedValue(undefined);
  reloadServer.request.keepMessage.mockResolvedValueOnce('gone');
  const reloaded = await reloadServer.openPage();
  await vi.advanceTimersByTimeAsync(0);
  expect(reloaded.runtime.getSnapshot().restoredInput?.text).toBe('first');
  expect(reloaded.runtime.getSnapshot().composer.text).toBe('first');
});

test('a message that is created while it is stopped stays in the input', async () => {
  const server = openServer();
  const onPersisted = vi.fn();
  let create = () => {};
  server.request.executeAction.mockImplementationOnce(
    async (_action, options) => {
      create = () => options.onMessageCreated?.(`${server.prefix}-1`);
      return (async function* () {})();
    }
  );
  const page = await server.openPage();
  void page.runtime.dispatch({
    type: 'send',
    input: 'first',
    onPersisted,
  });
  await vi.waitFor(() =>
    expect(server.request.executeAction).toHaveBeenCalledOnce()
  );
  void page.stop();
  create();
  await vi.advanceTimersByTimeAsync(0);
  expect(onPersisted).not.toHaveBeenCalled();
  expect(server.list()).toEqual([]);
});

test('a browser that stores nothing still keeps the question', async () => {
  vi.stubGlobal('localStorage', {
    getItem: () => {
      throw new Error('denied');
    },
    setItem: () => {
      throw new Error('denied');
    },
    removeItem: () => {
      throw new Error('denied');
    },
  });
  const server = openServer();
  await openStopped(server);
  await vi.advanceTimersByTimeAsync(0);
  expect(server.chat).toEqual(['first']);
  expect(server.list()).toEqual([]);

  // The in-memory fallback can also be reset cleanly.
  stoppedQuestions.add({
    workspaceId: 'workspace-1',
    sessionId: 'session-1',
    messageId: 'fallback-only',
  });
  expect(server.list()).toHaveLength(1);
  stoppedQuestions.clear();
  expect(server.list()).toEqual([]);
});

test('Stop during checkDelivery keeps the question in chat or restores it to input across reload', async () => {
  // Case 1: withdrawMessage did not withdraw before /keep -> persisted in chat across reload.
  const keptServer = openServer();
  keptServer.request.executeAction.mockImplementationOnce(
    async (_action, options) => {
      const id = `${keptServer.prefix}-1`;
      keptServer.held.set(id, options.input ?? '');
      options.onMessageCreated?.(id);
      throw offline();
    }
  );
  const withdrawGate = Promise.withResolvers<'withdrawn'>();
  keptServer.request.withdrawMessage.mockReturnValueOnce(withdrawGate.promise);

  const page1 = await keptServer.openPage();
  await page1.ask('first');
  expect(page1.runtime.getSnapshot().status).toBe('error');

  const retrying1 = page1.runtime.dispatch({ type: 'retry', messageId: '' });
  await vi.advanceTimersByTimeAsync(0);
  expect(keptServer.request.withdrawMessage).toHaveBeenCalledOnce();

  await page1.stop();
  await vi.advanceTimersByTimeAsync(0);
  expect(keptServer.request.keepMessage).toHaveBeenCalledOnce();
  expect(keptServer.chat).toEqual(['first']);
  withdrawGate.resolve('withdrawn');
  await retrying1;

  const reloaded1 = await keptServer.openPage();
  await vi.advanceTimersByTimeAsync(0);
  expect(reloaded1.questions()).toEqual(['first']);

  // Case 2: withdrawMessage already withdrew before /keep -> /keep returns gone and input is restored.
  const goneServer = openServer();
  goneServer.request.executeAction.mockImplementationOnce(
    async (_action, options) => {
      const id = `${goneServer.prefix}-1`;
      goneServer.held.set(id, options.input ?? '');
      options.onMessageCreated?.(id);
      throw offline();
    }
  );
  const withdrawGate2 = Promise.withResolvers<'withdrawn'>();
  goneServer.request.withdrawMessage.mockImplementationOnce(
    async ({ messageId }) => {
      goneServer.held.delete(messageId);
      return withdrawGate2.promise;
    }
  );

  const page2 = await goneServer.openPage();
  await page2.ask('second');
  const retrying2 = page2.runtime.dispatch({ type: 'retry', messageId: '' });
  await vi.advanceTimersByTimeAsync(0);
  await page2.stop();
  await vi.advanceTimersByTimeAsync(0);
  expect(goneServer.chat).toEqual([]);
  expect(page2.questions()).toEqual([]);
  expect(page2.runtime.getSnapshot().restoredInput?.text).toBe('second');
  expect(page2.runtime.getSnapshot().composer.text).toBe('second');
  withdrawGate2.resolve('withdrawn');
  await retrying2;
});

test('dispose cancels pending retry loops and keepEarlier clears its timer when done early', async () => {
  const server = openServer();
  server.request.stopAnswer.mockRejectedValue(offline());
  const page = await openStopped(server);
  expect(server.request.stopAnswer).toHaveBeenCalledTimes(1);

  page.runtime.dispose();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(server.request.stopAnswer).toHaveBeenCalledTimes(1);
  expect(server.request.keepMessage).not.toHaveBeenCalled();

  // Opening a fresh page resolves keepEarlier immediately and leaves no dangling KEEP_WAIT timer.
  server.request.stopAnswer.mockResolvedValue(undefined);
  const next = await server.openPage();
  await vi.advanceTimersByTimeAsync(0);
  expect(server.chat).toEqual(['first']);
  expect(vi.getTimerCount()).toBe(0);
  next.runtime.dispose();
});

test('unconsumed restoredInput survives dispose and scope switch until consumed', async () => {
  const server = openServer();
  server.request.keepMessage.mockResolvedValue('gone');
  const page = await openStopped(server);
  await vi.advanceTimersByTimeAsync(0);
  expect(page.runtime.getSnapshot().restoredInput?.text).toBe('first');

  // Switch away to doc-2 before the input component consumes restoredInput.
  await page.runtime.dispatch({
    type: 'setScope',
    scope: { kind: 'doc', workspaceId: 'workspace-1', docId: 'doc-2' },
  });
  expect(page.runtime.getSnapshot().restoredInput).toBeUndefined();

  // Switching back to doc-1 restores it again.
  await page.runtime.dispatch({
    type: 'setScope',
    scope: { kind: 'doc', workspaceId: 'workspace-1', docId: 'doc-1' },
  });
  expect(page.runtime.getSnapshot().restoredInput?.text).toBe('first');

  // Disposing before consumption persists it for the next page load.
  page.runtime.dispose();
  const next = await server.openPage();
  await vi.advanceTimersByTimeAsync(0);
  expect(next.runtime.getSnapshot().restoredInput?.text).toBe('first');
  expect(next.runtime.getSnapshot().composer.text).toBe('first');
  next.runtime.dispose();
});
