/**
 * @vitest-environment happy-dom
 */
import { act, renderHook, waitFor } from '@testing-library/react';
import { StrictMode } from 'react';
import { afterEach, expect, test, vi } from 'vitest';

import { AIAppEvents } from '../../provider/ai-app-events';
import type { AIRequestService } from '../request';
import { AIChatRuntime } from './runtime';
import {
  DocAIChatSessionStrategy,
  WorkspaceAIChatSessionStrategy,
} from './session-strategy';
import { useAIChatRuntime } from './use-runtime';

function userInfo(id: string, name = id) {
  return { id, name, email: `${id}@example.invalid`, avatarUrl: null };
}

afterEach(() => AIAppEvents.userInfo.next(null));

test.each(['doc', 'workspace'] as const)(
  '%s account changes cancel work, clear private state and invalidate confirmation scope',
  async kind => {
    AIAppEvents.userInfo.next(userInfo('account-1'));
    const pending = Promise.withResolvers<null>();
    const operations: ReturnType<AIChatRuntime['createSession']>[] = [];
    const request = {
      getSessions: vi.fn().mockResolvedValue([]),
      getRecentSessions: vi.fn().mockResolvedValue([]),
      createSessionWithHistory: vi.fn().mockReturnValue(pending.promise),
      cancelActiveEditorWork: vi.fn(),
    } as unknown as AIRequestService;
    const runtime = new AIChatRuntime({
      request,
      scope:
        kind === 'doc'
          ? { kind, workspaceId: 'workspace-1', docId: 'doc-1' }
          : { kind, workspaceId: 'workspace-1' },
      strategy:
        kind === 'doc'
          ? new DocAIChatSessionStrategy()
          : new WorkspaceAIChatSessionStrategy(),
    });
    const observerCount = AIAppEvents.userInfo.observers.length;
    const { result, unmount } = renderHook(() => useAIChatRuntime(runtime));
    await waitFor(() => expect(result.current?.readiness).toBe('ready'));
    for (const account of [
      userInfo('account-2'),
      null,
      userInfo('account-3'),
    ]) {
      await act(() =>
        runtime.dispatch({ type: 'setComposerText', text: 'Private draft' })
      );
      await act(async () => {
        operations.push(runtime.createSession());
      });
      const signal = vi
        .mocked(request.createSessionWithHistory)
        .mock.calls.at(-1)?.[1];
      const isScopeCurrent = runtime.captureScope();
      await act(async () => AIAppEvents.userInfo.next(account));
      expect(signal?.aborted).toBe(true);
      expect(isScopeCurrent()).toBe(false);
      expect(result.current?.composer.text).toBe('');
      expect(result.current?.messages).toEqual([]);
      await waitFor(() => expect(result.current?.readiness).toBe('ready'));
    }
    await act(async () => {
      pending.resolve(null);
      await Promise.all(operations);
    });
    const currentScope = runtime.captureScope();
    await act(async () =>
      AIAppEvents.userInfo.next(userInfo('account-3', 'Updated name'))
    );
    expect(currentScope()).toBe(true);
    unmount();
    expect(AIAppEvents.userInfo.observers).toHaveLength(observerCount);
    const snapshot = runtime.getSnapshot();
    AIAppEvents.userInfo.next(userInfo('detached-account'));
    expect(runtime.getSnapshot()).toBe(snapshot);
  }
);

test('Strict Mode reattaches the owned runtime without retaining the first request', async () => {
  const pending = Promise.withResolvers<never[]>();
  const getSessions = vi
    .fn()
    .mockReturnValueOnce(pending.promise)
    .mockResolvedValue([]);
  const request = {
    getSessions,
    cancelActiveEditorWork: vi.fn(),
  } as unknown as AIRequestService;
  const runtime = new AIChatRuntime({
    request,
    scope: { kind: 'doc', workspaceId: 'workspace-1', docId: 'doc-1' },
    strategy: new DocAIChatSessionStrategy(),
  });
  const { result, unmount } = renderHook(() => useAIChatRuntime(runtime), {
    wrapper: StrictMode,
  });
  await waitFor(() => expect(result.current?.readiness).toBe('ready'));
  expect(getSessions.mock.calls[0][3].aborted).toBe(true);
  expect(getSessions.mock.calls.at(-1)?.[3].aborted).toBe(false);
  await act(() =>
    runtime.dispatch({ type: 'setComposerText', text: 'Mounted' })
  );
  expect(result.current?.composer.text).toBe('Mounted');
  await act(async () => pending.resolve([]));
  expect(result.current?.composer.text).toBe('Mounted');
  expect(result.current?.readiness).toBe('ready');
  const isCurrent = runtime.captureScope();
  unmount();
  expect(isCurrent()).toBe(false);
  const snapshot = runtime.getSnapshot();
  const calls = getSessions.mock.calls.length;
  await runtime.dispatch({ type: 'initialize' });
  await runtime.dispatch({ type: 'setComposerText', text: 'Detached' });
  expect(runtime.getSnapshot()).toBe(snapshot);
  expect(getSessions).toHaveBeenCalledTimes(calls);
});

test('runtime replacement cancels initialization and releases the previous account observer', async () => {
  const pending = Promise.withResolvers<never[]>();
  const getSessions = vi.fn().mockReturnValue(pending.promise);
  const previous = new AIChatRuntime({
    request: {
      getSessions,
      cancelActiveEditorWork: vi.fn(),
    } as unknown as AIRequestService,
    scope: { kind: 'doc', workspaceId: 'workspace-1', docId: 'doc-1' },
    strategy: new DocAIChatSessionStrategy(),
  });
  const replacement = new AIChatRuntime({
    request: {
      getSessions: vi.fn().mockResolvedValue([]),
      cancelActiveEditorWork: vi.fn(),
    } as unknown as AIRequestService,
    scope: { kind: 'doc', workspaceId: 'workspace-1', docId: 'doc-2' },
    strategy: new DocAIChatSessionStrategy(),
  });
  const observers = AIAppEvents.userInfo.observers.length;
  const { result, rerender, unmount } = renderHook(
    ({ runtime }: { runtime: AIChatRuntime | null }) =>
      useAIChatRuntime(runtime),
    { initialProps: { runtime: previous as AIChatRuntime | null } }
  );
  const previousScope = previous.captureScope();
  expect(result.current?.readiness).toBe('initializing');
  expect(AIAppEvents.userInfo.observers).toHaveLength(observers + 1);
  rerender({ runtime: replacement });
  await waitFor(() => expect(result.current?.readiness).toBe('ready'));
  expect(getSessions.mock.calls[0][3].aborted).toBe(true);
  expect(previousScope()).toBe(false);
  expect(AIAppEvents.userInfo.observers).toHaveLength(observers + 1);
  await act(() =>
    replacement.dispatch({ type: 'setComposerText', text: 'Replacement' })
  );
  await act(async () => pending.resolve([]));
  expect(result.current?.composer.text).toBe('Replacement');
  expect(result.current?.scope).toEqual({
    kind: 'doc',
    workspaceId: 'workspace-1',
    docId: 'doc-2',
  });
  const replacementScope = replacement.captureScope();
  rerender({ runtime: null });
  expect(result.current).toBeNull();
  expect(replacementScope()).toBe(false);
  expect(AIAppEvents.userInfo.observers).toHaveLength(observers);
  unmount();
});
