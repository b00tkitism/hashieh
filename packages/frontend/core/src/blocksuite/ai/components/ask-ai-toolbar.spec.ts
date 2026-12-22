/**
 * @vitest-environment happy-dom
 */
import type { EditorHost } from '@blocksuite/affine/std';
import { afterEach, expect, test, vi } from 'vitest';

import { AIAppEvents } from '../provider/ai-app-events';
import type { AIChatParams } from '../provider/ai-provider';
import { setAIRequestService } from '../runtime/request/provider';
import type { AIRequestService } from '../runtime/request/service';
import { getAIPanelWidget } from '../utils/ai-widgets';
import { extractSelectedContent } from '../utils/extract';
import { AskAIToolbarButton } from './ask-ai-toolbar';

vi.mock('../utils/ai-widgets', () => ({ getAIPanelWidget: vi.fn() }));
vi.mock('../utils/extract', () => ({ extractSelectedContent: vi.fn() }));
vi.unstubAllGlobals();
customElements.define('selection-owner-toolbar', AskAIToolbarButton);

function setup() {
  const provider = {} as AIRequestService;
  setAIRequestService(provider, 'workspace-a');
  const account = {
    id: 'account-a',
    name: 'Owner',
    email: 'owner@example.invalid',
    avatarUrl: null,
  };
  AIAppEvents.userInfo.next(account);
  const host = {
    isConnected: true,
    store: { id: 'doc-a', workspace: { id: 'workspace-a' } },
  };
  const button = new AskAIToolbarButton();
  button.host = host as unknown as EditorHost;
  vi.mocked(getAIPanelWidget).mockReturnValue({ hide: vi.fn() } as never);
  const pending = Promise.withResolvers<AIChatParams['context']>();
  vi.mocked(extractSelectedContent).mockReturnValue(
    pending.promise as ReturnType<typeof extractSelectedContent>
  );
  const finish = vi.fn();
  const begin = () =>
    button['_generateAnswer']!({
      input: 'original prompt',
      finish,
      update: vi.fn(),
      signal: new AbortController().signal,
    });
  const settle = async () => {
    pending.resolve({ quote: 'original selected text' });
    await pending.promise;
    await new Promise(resolve => setTimeout(resolve, 0));
  };
  return { button, host, provider, account, pending, finish, begin, settle };
}

afterEach(() => {
  AIAppEvents.requestOpenWithChat.next(null);
  AIAppEvents.requestSendWithChat.next(null);
  AIAppEvents.userInfo.next(null);
  setAIRequestService(null);
  vi.restoreAllMocks();
  vi.mocked(extractSelectedContent).mockReset();
  vi.mocked(getAIPanelWidget).mockReset();
});

test.each([
  'account',
  'account-aba',
  'provider',
  'provider-aba',
  'host',
  'document',
  'detach',
] as const)(
  'delayed toolbar extraction cannot publish after %s replacement',
  async reason => {
    const { button, host, provider, account, begin, settle } = setup();
    begin();
    if (reason === 'account' || reason === 'account-aba') {
      AIAppEvents.userInfo.next(null);
      if (reason === 'account-aba') AIAppEvents.userInfo.next(account);
    } else if (reason === 'provider' || reason === 'provider-aba') {
      setAIRequestService({} as AIRequestService, 'workspace-a');
      if (reason === 'provider-aba')
        setAIRequestService(provider, 'workspace-a');
    } else if (reason === 'host')
      button.host = {
        isConnected: true,
        store: { ...host.store, id: 'doc-b' },
      } as unknown as EditorHost;
    else if (reason === 'document') host.store.id = 'doc-b';
    else host.isConnected = false;
    await settle();
    expect(AIAppEvents.requestSendWithChat.value).toBeNull();
    expect(AIAppEvents.requestOpenWithChat.value).toBeNull();
  }
);

test.each(['during-extraction', 'finish-callback'] as const)(
  'a newer request survives an older extraction finishing: %s',
  async phase => {
    const { button, finish, begin, settle } = setup();
    const newer = () =>
      AIAppEvents.requestSendWithChat.next({
        host: button.host,
        input: 'newer prompt',
        context: { quote: 'newer selection' },
      });
    if (phase === 'finish-callback') finish.mockImplementation(newer);
    begin();
    if (phase === 'during-extraction') newer();
    await settle();
    expect(AIAppEvents.requestSendWithChat.value).toMatchObject({
      input: 'newer prompt',
      context: { quote: 'newer selection' },
    });
  }
);

test('the panel is released only after its original selection was published', async () => {
  const { button, finish, begin, settle } = setup();
  const original = button.host;
  const order: string[] = [];
  finish.mockImplementation(() => order.push('finish'));
  const subscription = AIAppEvents.requestSendWithChat.subscribe(request => {
    if (request) order.push(request.host === original ? 'original' : 'other');
  });
  try {
    begin();
    expect(vi.mocked(extractSelectedContent).mock.calls[0][0]).toBe(original);
    expect(finish).not.toHaveBeenCalled();
    await settle();
    expect(order).toEqual(['original', 'finish']);
  } finally {
    subscription.unsubscribe();
  }
});

test('current extracted content is published once without replaying an incomplete request', async () => {
  const { button, begin, settle } = setup();
  const delivered: AIChatParams[] = [];
  const subscription = AIAppEvents.requestSendWithChat.subscribe(request => {
    if (request) delivered.push(request);
  });
  try {
    begin();
    expect(delivered).toEqual([]);
    await settle();
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toMatchObject({
      host: button.host,
      input: 'original prompt',
      context: { quote: 'original selected text' },
    });
  } finally {
    subscription.unsubscribe();
  }
});

test('extraction errors do not expose raw source diagnostics', async () => {
  const { begin, pending } = setup();
  const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  begin();
  pending.reject(new Error('private selected content'));
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(error).not.toHaveBeenCalled();
  expect(warning).toHaveBeenCalledExactlyOnceWith(
    'AI chat selection could not be prepared.'
  );
  expect(AIAppEvents.requestSendWithChat.value).toBeNull();
});
