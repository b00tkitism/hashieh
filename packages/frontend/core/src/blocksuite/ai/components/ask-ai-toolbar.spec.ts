/**
 * @vitest-environment happy-dom
 */
import type { EditorHost } from '@blocksuite/affine/std';
import { afterEach, expect, test, vi } from 'vitest';

import { AIAppEvents } from '../provider/ai-app-events';
import { keepQuestion } from '../provider/pending-chat-requests';
import { setAIRequestService } from '../runtime/request/provider';
import type { AIRequestService } from '../runtime/request/service';
import { getAIPanelWidget } from '../utils/ai-widgets';
import { extractSelectedContent } from '../utils/extract';
import { AskAIToolbarButton } from './ask-ai-toolbar';

vi.mock('../utils/ai-widgets', () => ({ getAIPanelWidget: vi.fn() }));
vi.mock('../utils/extract', () => ({
  extractSelectedContent: vi.fn(),
  getSelectedWords: () => 'selected words',
}));
vi.mock('../provider/pending-chat-requests', () => ({ keepQuestion: vi.fn() }));
vi.unstubAllGlobals();
customElements.define('selection-owner-toolbar', AskAIToolbarButton);

const question = {
  fill: vi.fn(),
  send: vi.fn(),
  leave: vi.fn(),
  discard: vi.fn(),
};

function setup() {
  setAIRequestService({} as AIRequestService, 'workspace-a');
  const host = {
    isConnected: true,
    store: { id: 'doc-a', workspace: { id: 'workspace-a' } },
  } as unknown as EditorHost;
  const button = new AskAIToolbarButton();
  button.host = host;
  const hide = vi.fn();
  vi.mocked(getAIPanelWidget).mockReturnValue({ hide } as never);
  vi.mocked(keepQuestion).mockReturnValue(question);
  const pending =
    Promise.withResolvers<Awaited<ReturnType<typeof extractSelectedContent>>>();
  vi.mocked(extractSelectedContent).mockReturnValue(pending.promise);
  const finish = vi.fn();
  button['_generateAnswer']!({
    input: 'original prompt',
    finish,
    update: vi.fn(),
    signal: new AbortController().signal,
  });
  return { button, host, hide, pending, finish };
}

afterEach(() => {
  AIAppEvents.requestSendWithChat.next(null);
  setAIRequestService(null);
  vi.restoreAllMocks();
  for (const mock of Object.values(question)) mock.mockClear();
});

test('the question belongs to the note it was asked in, whatever the toolbar shows later', async () => {
  const { button, host, hide, pending, finish } = setup();
  expect(keepQuestion).toHaveBeenCalledExactlyOnceWith(
    host,
    'original prompt',
    'selected words'
  );
  expect(finish).toHaveBeenCalledExactlyOnceWith('success');
  expect(hide).toHaveBeenCalledOnce();
  button.host = {
    isConnected: true,
    store: { id: 'doc-b', workspace: { id: 'workspace-a' } },
  } as unknown as EditorHost;
  pending.resolve({ quote: 'original selected text' });
  await vi.waitFor(() => expect(question.send).toHaveBeenCalledOnce());
  expect(question.fill).toHaveBeenCalledWith({
    quote: 'original selected text',
  });
  expect(AIAppEvents.requestSendWithChat.value).toMatchObject({ host });
});

test('extraction errors do not expose raw source diagnostics', async () => {
  const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  const { pending } = setup();
  pending.reject(new Error('private selected content'));
  await vi.waitFor(() => expect(question.leave).toHaveBeenCalledOnce());
  expect(error).not.toHaveBeenCalled();
  expect(warning).toHaveBeenCalledExactlyOnceWith(
    'AI chat selection could not be prepared.'
  );
});
