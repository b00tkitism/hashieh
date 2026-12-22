/**
 * @vitest-environment happy-dom
 */
import type { CopilotChatHistoryFragment } from '@affine/graphql';
import { afterEach, expect, test, vi } from 'vitest';

import { AIChatRuntime, DocAIChatSessionStrategy } from '../../runtime/chat';
import type { AIRequestService } from '../../runtime/request';
import { AIHistoryClear } from './ai-history-clear';

vi.unstubAllGlobals();
customElements.define('ai-history-clear-lifetime-test', AIHistoryClear);

function setup() {
  const control = new AIHistoryClear();
  const runtime = new AIChatRuntime({
    request: {
      cancelActiveEditorWork: vi.fn(),
      getSessions: vi.fn().mockResolvedValue([]),
    } as unknown as AIRequestService,
    scope: { kind: 'doc', workspaceId: 'workspace-1', docId: 'doc-1' },
    strategy: new DocAIChatSessionStrategy(),
  });
  control.runtime = runtime;
  control.doc = { id: 'doc-1' } as AIHistoryClear['doc'];
  control.session = { sessionId: 'session-1' } as CopilotChatHistoryFragment;
  control.chatContextValue = {
    status: 'idle',
    messages: [{ role: 'user', content: 'question' }],
  } as AIHistoryClear['chatContextValue'];
  const confirmation = Promise.withResolvers<boolean>();
  const confirm = vi.fn().mockReturnValue(confirmation.promise);
  const toast = vi.fn();
  control.notificationService = {
    confirm,
    toast,
  } as unknown as AIHistoryClear['notificationService'];
  const remove = vi.fn().mockResolvedValue(undefined);
  const cleared = vi.fn();
  control.onClearHistory = remove;
  control.onHistoryCleared = cleared;
  document.body.append(control);
  return { control, runtime, confirmation, confirm, toast, remove, cleared };
}

afterEach(() => {
  document.body.replaceChildren();
});

test.each([
  'scope',
  'runtime',
  'document',
  'session',
  'messages',
  'disconnect',
] as const)(
  'a stale %s confirmation cannot clear history or report success',
  async reason => {
    const { control, runtime, confirmation, toast, remove, cleared } = setup();
    const completion = control['_cleanupHistories']();
    if (reason === 'scope') await runtime.dispatch({ type: 'initialize' });
    else if (reason === 'runtime') control.runtime = null;
    else if (reason === 'document')
      control.doc = { id: 'other-doc' } as AIHistoryClear['doc'];
    else if (reason === 'session')
      control.session = {
        sessionId: 'other-session',
      } as CopilotChatHistoryFragment;
    else if (reason === 'messages')
      control.chatContextValue = { ...control.chatContextValue, messages: [] };
    else control.remove();
    confirmation.resolve(true);
    await completion;
    expect(remove).not.toHaveBeenCalled();
    expect(cleared).not.toHaveBeenCalled();
    expect(toast).not.toHaveBeenCalled();
    runtime.dispose();
  }
);

test('one keyboard-capable confirmation clears only its captured session once', async () => {
  const { control, runtime, confirmation, confirm, toast, remove, cleared } =
    setup();
  await control.updateComplete;
  const button = control.querySelector<HTMLButtonElement>('button')!;
  expect(button.getAttribute('aria-label')).toBe('Clear chat history');
  expect(button.disabled).toBe(false);
  const completion = control['_cleanupHistories']();
  await control['_cleanupHistories']();
  await control.updateComplete;
  expect(button.disabled).toBe(true);
  expect(confirm).toHaveBeenCalledOnce();
  confirmation.resolve(true);
  await completion;
  expect(remove).toHaveBeenCalledExactlyOnceWith(['session-1']);
  expect(cleared).toHaveBeenCalledOnce();
  expect(toast).toHaveBeenCalledExactlyOnceWith('History cleared');
  runtime.dispose();
});

test('an accepted deletion cannot mutate the UI after its runtime is disposed', async () => {
  const { control, runtime, confirmation, toast, remove, cleared } = setup();
  const pending = Promise.withResolvers<void>();
  remove.mockReturnValue(pending.promise);
  const completion = control['_cleanupHistories']();
  confirmation.resolve(true);
  await vi.waitFor(() => expect(remove).toHaveBeenCalledOnce());
  runtime.dispose();
  pending.resolve();
  await completion;
  expect(cleared).not.toHaveBeenCalled();
  expect(toast).not.toHaveBeenCalled();
});
