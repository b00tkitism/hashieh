/**
 * @vitest-environment happy-dom
 */
import type { CopilotChatHistoryFragment } from '@affine/graphql';
import { beforeEach, expect, test, vi } from 'vitest';

import { AIChatContent } from '../../components/ai-chat-content/ai-chat-content';
import { usableChatArea } from '../../provider/conversation-surfaces';
import type { AIRequestService } from '../request';
import { AIChatRuntime } from './runtime';
import { DocAIChatSessionStrategy } from './session-strategy';

vi.unstubAllGlobals();
beforeEach(() => localStorage.clear());

function saved(sessionId: string, last: 'user' | 'assistant' = 'assistant') {
  const now = new Date().toISOString();
  return {
    sessionId,
    workspaceId: 'workspace',
    docId: 'note',
    title: 'Question',
    pinned: false,
    createdAt: now,
    updatedAt: now,
    parentSessionId: null,
    action: null,
    promptName: 'Chat With AFFiNE AI',
    messages: [
      { id: 'one', role: last, content: 'Reviewed text', createdAt: now },
    ],
  } as CopilotChatHistoryFragment;
}
function create() {
  const initial = saved('current');
  const request = {
    getSessions: vi.fn().mockResolvedValue([initial]),
    getSession: vi.fn().mockResolvedValue(initial),
    cancelActiveEditorWork: vi.fn(),
    executeAction: vi.fn(),
    stopAnswer: vi.fn(),
    getActiveEditorContext: vi.fn(),
  };
  const runtime = new AIChatRuntime({
    request: request as unknown as AIRequestService,
    scope: { kind: 'doc', workspaceId: 'workspace', docId: 'note' },
    strategy: new DocAIChatSessionStrategy(),
  });
  return { runtime, request };
}

test('reopens only the reviewed, finished session without fetching, sending or cancelling unrelated editor work', async () => {
  const { runtime, request } = create();
  expect(runtime.revealSavedSession(saved('chosen'))).toBe(false);
  await runtime.dispatch({ type: 'initialize' });
  expect(runtime.getSnapshot().activeSessionId).toBe('current');
  vi.clearAllMocks();
  expect(
    runtime.revealSavedSession({ ...saved('wrong-note'), docId: 'other' })
  ).toBe(false);
  expect(
    runtime.revealSavedSession({
      ...saved('wrong-workspace'),
      workspaceId: 'other',
    })
  ).toBe(false);
  expect(runtime.revealSavedSession(saved('pending', 'user'))).toBe(false);
  expect(runtime.revealSavedSession(saved('chosen'))).toBe(true);
  expect(runtime.getSnapshot().activeSessionId).toBe('chosen');
  expect(runtime.getSnapshot().messages[0]?.content).toBe('Reviewed text');
  expect(request.cancelActiveEditorWork).not.toHaveBeenCalled();
  expect(request.executeAction).not.toHaveBeenCalled();
  expect(request.stopAnswer).not.toHaveBeenCalled();
  expect(request.getSession).not.toHaveBeenCalled();
  runtime.dispose();
  expect(runtime.revealSavedSession(saved('current'))).toBe(false);
});

test('same-session focus preserves drafts and moving to another tab cannot take them along', async () => {
  const { runtime } = create();
  await runtime.dispatch({ type: 'initialize' });
  await runtime.dispatch({ type: 'setComposerText', text: 'Draft' });
  const before = runtime.getSnapshot();
  expect(runtime.revealSavedSession(saved('current'))).toBe(true);
  expect(runtime.revealSavedSession(saved('chosen'))).toBe(false);
  expect(runtime.getSnapshot()).toBe(before);
  await runtime.dispatch({ type: 'setComposerText', text: '' });
  await runtime.dispatch({
    type: 'addScopeSelector',
    item: { kind: 'doc', docId: 'context' },
  });
  expect(runtime.revealSavedSession(saved('chosen'))).toBe(false);
  runtime.dispose();
});

test('switch guards wait for both restored drafts and reject late source changes', async () => {
  const restoring = Promise.withResolvers<void>();
  const typing = Promise.withResolvers<void>();
  const read = vi.fn(async () => {
    await typing.promise;
    return () => true;
  });
  const input = { captureEmptyComposer: read };
  const context: Record<string, unknown> = { images: [] };
  const surface = {
    isConnected: true,
    updateComplete: Promise.resolve(true),
    draftRestored: restoring.promise,
    chatContextValue: context,
    querySelector: () => input,
  };
  const pending = AIChatContent.prototype.captureEmptyChatDraft.call(
    surface as unknown as AIChatContent
  );
  await Promise.resolve();
  expect(read).not.toHaveBeenCalled();
  restoring.resolve();
  await Promise.resolve();
  expect(read).toHaveBeenCalledOnce();
  context.snapshot = 'canvas';
  typing.resolve();
  const empty = await pending;
  expect(empty()).toBe(false);
  for (const key of [
    'snapshot',
    'combinedElementsMarkdown',
    'html',
    'markdown',
    'quote',
    'images',
    'docs',
    'attachments',
  ]) {
    context[key] = ['images', 'docs', 'attachments'].includes(key)
      ? ['source']
      : 'selection';
    expect(empty()).toBe(false);
    context[key] = key === 'images' ? [] : undefined;
    expect(empty()).toBe(true);
  }
  surface.isConnected = false;
  expect(empty()).toBe(false);
});

test('closed or inactive sidebar and offscreen slivers never count as a visible chat', () => {
  const area = (x: number, open: boolean, tab = 'chat') =>
    usableChatArea(new DOMRect(x, 96, 320, 720), 1366, 840, { open, tab });
  expect(area(1046, true)).toBe(true);
  expect(area(1046, false)).toBe(false);
  expect(area(1046, true, 'outline')).toBe(false);
  expect(area(1360, true)).toBe(false);
  expect(area(-314, true)).toBe(false);
  expect(usableChatArea(new DOMRect(0, 20, 360, 600), 360, 640)).toBe(true);
});
