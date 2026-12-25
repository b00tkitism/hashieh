/**
 * @vitest-environment happy-dom
 */
import { render } from 'lit';
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  onTestFinished,
  test,
  vi,
} from 'vitest';

import { ChatMessageUser } from '../../chat-panel/message/user';
import { AIChatErrorRenderer, AIErrorWrapper } from '../../messages/error';
import { AIAppEvents, aiRole } from '../../provider/ai-app-events';
import {
  type AIError,
  AIProviderFailedError,
  AIUnavailableError,
  GeneralNetworkError,
  NoAccessError,
  NoAnswerYetError,
  QuestionMovedError,
  RequestTimeoutError,
  SelectedSourcesLimitExceededError,
  SelectedSourcesProcessingError,
  SentSourcesChangedError,
} from '../../provider/error';
import { ChatContentStreamObjects } from '../ai-message-content/stream-objects';
import { ToolFailedCard } from '../ai-tools/tool-failed-card';
import { ToolResultCard } from '../ai-tools/tool-result-card';
import { AIChatMessages } from './ai-chat-messages';

vi.unstubAllGlobals();

describe('AIChatMessages scrolling', () => {
  test.each([
    { name: 'network failure', ErrorType: GeneralNetworkError },
    { name: 'timeout', ErrorType: RequestTimeoutError },
  ])(
    '$name offers a native retry action without exposing provider diagnostics',
    async ({ ErrorType }) => {
      if (!customElements.get('ai-error-wrapper'))
        customElements.define('ai-error-wrapper', AIErrorWrapper);
      const target = document.createElement('div');
      document.body.append(target);
      const retry = vi.fn();
      try {
        render(
          AIChatErrorRenderer(
            new ErrorType('Private provider payload'),
            undefined,
            retry
          ),
          target
        );
        const wrapper =
          target.querySelector<AIErrorWrapper>('ai-error-wrapper')!;
        await wrapper.updateComplete;
        expect(wrapper.errorMessage).toBe('');
        expect(wrapper.showDetailPanel).toBe(false);
        const action = wrapper.shadowRoot!.querySelector<HTMLButtonElement>(
          '[data-testid="ai-error-action-button"]'
        )!;
        expect(action.type).toBe('button');
        expect(action.textContent?.trim()).toBe('Retry');
        action.click();
        expect(retry).toHaveBeenCalledOnce();
        expect(wrapper.shadowRoot!.textContent).not.toContain(
          'Private provider payload'
        );
      } finally {
        target.remove();
      }
    }
  );

  describe('a failure says what a person can do', () => {
    const show = async (error: AIError, role: typeof aiRole.value) => {
      if (!customElements.get('ai-error-wrapper'))
        customElements.define('ai-error-wrapper', AIErrorWrapper);
      const target = document.createElement('div');
      document.body.append(target);
      onTestFinished(() => {
        aiRole.value = 'member';
        target.remove();
      });
      aiRole.value = role;
      const retry = vi.fn();
      render(AIChatErrorRenderer(error, undefined, retry), target);
      const wrapper = target.querySelector<AIErrorWrapper>('ai-error-wrapper')!;
      await wrapper.updateComplete;
      const buttons = [...wrapper.shadowRoot!.querySelectorAll('button')];
      return {
        retry,
        text: wrapper.shadowRoot!.querySelector('[role=alert]')!.textContent,
        buttons: Object.fromEntries(
          buttons.map(button => [button.textContent!.trim(), button])
        ),
      };
    };

    test.each([
      [new AIUnavailableError('no-provider', 'private'), 'manager', 'Settings'],
      [new AIProviderFailedError('key'), 'manager', 'Check the key'],
      [new AIProviderFailedError('model'), 'manager', 'name of the model'],
    ] as const)(
      'who can add a key gets to the right place and can try again',
      async (error, role, expected) => {
        const opened = vi.fn();
        const subscription = AIAppEvents.requestAISettings.subscribe(opened);
        onTestFinished(() => subscription.unsubscribe());
        const { text, buttons, retry } = await show(error, role);
        expect(text).toContain(expected);
        expect(text).not.toMatch(/admin panel|private/);
        buttons['Open AI settings'].click();
        expect(opened).toHaveBeenCalledExactlyOnceWith({ reason: 'provider' });
        expect(retry).not.toHaveBeenCalled();
        buttons.Retry.click();
        expect(retry).toHaveBeenCalledOnce();
      }
    );

    test('a question that was refused for an unknown reason blames no model', async () => {
      const error = new AIProviderFailedError('request');
      const { text, buttons } = await show(error, 'manager');
      expect(text).toContain('new chat');
      expect(text).not.toMatch(/model|Settings/);
      expect(Object.keys(buttons)).toEqual(['Retry']);
    });

    test.each([
      [new AIProviderFailedError('pictures'), 'cannot look at pictures'],
      [new QuestionMovedError(), 'in another tab'],
    ] as const)(
      'nobody can repeat what would fail again: %o',
      async (error, expected) => {
        for (const role of ['manager', 'member'] as const) {
          const { text, buttons } = await show(error, role);
          expect(text).toContain(expected);
          expect(buttons).toEqual({});
        }
      }
    );

    test.each([
      [new AIUnavailableError('no-provider', 'private'), 'Ask the owner'],
      [new AIProviderFailedError('key'), 'Ask the owner'],
      [new AIProviderFailedError('credit'), 'Ask the owner'],
      [new AIProviderFailedError('model'), 'Ask the owner'],
      [new AIProviderFailedError('request'), 'tell the owner'],
      [new NoAnswerYetError(), 'no answer yet'],
      [new AIProviderFailedError('unreachable'), 'tell the owner'],
      [new AIProviderFailedError('limit'), 'Wait a minute'],
      [new AIProviderFailedError('unavailable'), 'Wait a few minutes'],
      [new GeneralNetworkError('private', true), 'internet connection'],
      [new NoAccessError(), 'ask the owner'],
    ] as const)(
      'a member is not sent to settings: %o',
      async (error, expected) => {
        const { text, buttons, retry } = await show(error, 'member');
        expect(text).toContain(expected);
        expect(text).not.toContain('Settings');
        expect(Object.keys(buttons)).toEqual(['Retry']);
        buttons.Retry.click();
        expect(retry).toHaveBeenCalledOnce();
      }
    );

    test('nobody can add a key to a workspace on this device', async () => {
      const { text } = await show(
        new AIUnavailableError('no-provider', 'private'),
        'local'
      );
      expect(text).toContain('only on this device');
    });

    test('AI that is off opens the settings of the server', async () => {
      const opened = vi.fn();
      const subscription = AIAppEvents.requestAISettings.subscribe(opened);
      onTestFinished(() => subscription.unsubscribe());
      const { text, buttons } = await show(
        new AIUnavailableError('off', 'private'),
        'member'
      );
      expect(text).toContain('turned off on this server');
      buttons['Open AI settings'].click();
      expect(opened).toHaveBeenCalledExactlyOnceWith({ reason: 'off' });
    });
  });

  test('a question whose sources changed on the server is offered as a new message', async () => {
    if (!customElements.get('ai-error-wrapper'))
      customElements.define('ai-error-wrapper', AIErrorWrapper);
    const target = document.createElement('div');
    document.body.append(target);
    const retry = vi.fn();
    try {
      render(
        AIChatErrorRenderer(
          new SentSourcesChangedError('Private detail'),
          undefined,
          retry
        ),
        target
      );
      const wrapper = target.querySelector<AIErrorWrapper>('ai-error-wrapper')!;
      await wrapper.updateComplete;
      const text = wrapper.shadowRoot!.textContent;
      expect(text).toContain('as a new message');
      expect(text).not.toContain('then retry');
      expect(text).not.toContain('Private detail');
      const action = wrapper.shadowRoot!.querySelector<HTMLButtonElement>(
        '[data-testid="ai-error-action-button"]'
      )!;
      expect(action.textContent?.trim()).toBe('Send as new message');
      action.click();
      expect(retry).toHaveBeenCalledExactlyOnceWith(true);
    } finally {
      target.remove();
    }
  });

  test('only an explicit choice sends the question again as a new message', async () => {
    const dispatch = vi.fn().mockResolvedValue(undefined);
    if (!customElements.get('ai-chat-messages'))
      customElements.define('ai-chat-messages', AIChatMessages);
    const element = new AIChatMessages();
    element.runtime = { dispatch } as unknown as AIChatMessages['runtime'];
    element.messages = [];
    await element.retry();
    await element.retry(true);
    expect(dispatch.mock.calls.map(([action]) => action)).toEqual([
      { type: 'retry', messageId: '', asNew: false },
      { type: 'retry', messageId: '', asNew: true },
    ]);
  });

  test('empty failed history offers keyboard-accessible retry without provider details', async () => {
    const dispatch = vi.fn().mockResolvedValue(undefined);
    const target = document.createElement('div');
    const state = {
      chatStatus: 'error',
      chatError: new GeneralNetworkError('private provider response'),
      isHistoryLoading: false,
      messages: [],
      canScrollDown: false,
      independentMode: true,
      runtime: { dispatch },
    } as unknown as AIChatMessages;
    render(AIChatMessages.prototype['render'].call(state), target);
    expect(target.querySelector('[role="alert"]')).not.toBeNull();
    expect(target.textContent).not.toContain('private provider response');
    expect(
      target.querySelector('[data-testid="chat-panel-loading-state"]')
    ).toBeNull();
    const retry = target.querySelector('button');
    expect(retry?.type).toBe('button');
    retry?.click();
    expect(dispatch).toHaveBeenCalledWith({ type: 'initialize' });
  });

  beforeEach(() => {
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      cb(0);
      return 1;
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  test('scrollToEnd scrolls the host element', () => {
    const scrollTo = vi.fn();
    const element = {
      scrollTo,
    } as unknown as AIChatMessages;

    Object.defineProperty(element, 'scrollHeight', {
      configurable: true,
      value: 480,
    });

    AIChatMessages.prototype.scrollToEnd.call(element);

    expect(scrollTo).toHaveBeenCalledWith({
      top: 480,
      behavior: 'smooth',
    });
  });

  test('scrollToPos scrolls the host element', () => {
    const scrollTo = vi.fn();
    const element = {
      scrollTo,
    } as unknown as AIChatMessages;

    AIChatMessages.prototype.scrollToPos.call(element, 128);

    expect(scrollTo).toHaveBeenCalledWith({ top: 128 });
  });

  test('pauses auto scroll when user scrolls away from the bottom', () => {
    const element = {
      canScrollDown: false,
      scrollTop: 120,
      _autoScrollEnabled: true,
      _lastObservedScrollTop: 300,
      _getDistanceFromBottom: vi.fn(() => 260),
    } as unknown as AIChatMessages;

    (AIChatMessages.prototype as any)._onScroll.call(element);

    expect(element.canScrollDown).toBe(true);
    expect((element as any)._autoScrollEnabled).toBe(false);
    expect((element as any)._lastObservedScrollTop).toBe(120);
  });

  test('resumes auto scroll when user returns to the bottom', () => {
    const element = {
      canScrollDown: true,
      scrollTop: 420,
      _autoScrollEnabled: false,
      _lastObservedScrollTop: 120,
      _getDistanceFromBottom: vi.fn(() => 8),
    } as unknown as AIChatMessages;

    (AIChatMessages.prototype as any)._onScroll.call(element);

    expect(element.canScrollDown).toBe(false);
    expect((element as any)._autoScrollEnabled).toBe(true);
  });

  test('restores auto scroll when clicking the down indicator', () => {
    const scrollToEnd = vi.fn();
    const element = {
      canScrollDown: true,
      _autoScrollEnabled: false,
      scrollToEnd,
    } as unknown as AIChatMessages;

    (AIChatMessages.prototype as any)._onDownIndicatorClick.call(element);

    expect((element as any)._autoScrollEnabled).toBe(true);
    expect(element.canScrollDown).toBe(false);
    expect(scrollToEnd).toHaveBeenCalled();
  });

  test('message keys, scope receipts, and live reads render for the active chat', async () => {
    const element = {} as AIChatMessages;
    const message = {
      id: 'message-1',
      role: 'assistant',
      content: 'reply',
      createdAt: new Date().toISOString(),
    };

    element.runtimeSnapshot = {
      activeTabId: 'session-1',
    } as AIChatMessages['runtimeSnapshot'];
    const firstKey = (AIChatMessages.prototype as any)._getMessageKey.call(
      element,
      message,
      0
    );

    element.runtimeSnapshot = {
      activeTabId: 'session-2',
    } as AIChatMessages['runtimeSnapshot'];
    const secondKey = (AIChatMessages.prototype as any)._getMessageKey.call(
      element,
      message,
      0
    );

    expect(firstKey).toBe('session-1:message-1');
    expect(secondKey).toBe('session-2:message-1');

    if (!customElements.get('chat-message-user')) {
      customElements.define('chat-message-user', ChatMessageUser);
    }
    const userMessage = document.createElement('chat-message-user');
    userMessage.item = {
      id: 'user-message-1',
      role: 'user',
      content: 'question',
      createdAt: new Date().toISOString(),
      scopeSnapshot: {
        resolvedAt: '2026-08-08T10:00:00.000Z',
        selectors: [
          { kind: 'document', id: 'doc-1', name: 'Product notes' },
          { kind: 'artifact', id: 'artifact-1', name: 'brief.pdf' },
        ],
        requiredDocIds: ['doc-1'],
        requiredArtifactIds: ['artifact-1'],
      },
    };
    document.body.append(userMessage);
    await userMessage.updateComplete;
    expect(
      userMessage
        .querySelector('[data-testid="chat-scope-receipt"]')
        ?.textContent?.replace(/\s+/g, ' ')
    ).toContain('Product notes, brief.pdf · 2 sources');
    userMessage.remove();

    const userMessageWithoutReceipt =
      document.createElement('chat-message-user');
    userMessageWithoutReceipt.item = {
      id: 'user-message-2',
      role: 'user',
      content: 'new question',
      createdAt: new Date().toISOString(),
      scopeSnapshot: {
        resolvedAt: '2026-08-08T10:00:00.000Z',
        selectors: [],
        requiredDocIds: [],
        requiredArtifactIds: [],
      },
    };
    document.body.append(userMessageWithoutReceipt);
    await userMessageWithoutReceipt.updateComplete;
    expect(
      userMessageWithoutReceipt.querySelector('.scope-receipt')
    ).toBeNull();
    userMessageWithoutReceipt.remove();

    if (!customElements.get('tool-result-card')) {
      customElements.define('tool-result-card', ToolResultCard);
    }
    if (!customElements.get('tool-call-failed')) {
      customElements.define('tool-call-failed', ToolFailedCard);
    }
    if (!customElements.get('chat-content-stream-objects')) {
      customElements.define(
        'chat-content-stream-objects',
        ChatContentStreamObjects
      );
    }
    const liveRead = document.createElement(
      'chat-content-stream-objects'
    ) as ChatContentStreamObjects;
    liveRead.host = {
      std: { store: { meta: { title: 'Getting Started' } } },
    } as never;
    liveRead.answer = [
      {
        type: 'tool-result',
        toolCallId: 'call_provider_1',
        toolName: 'frontend_snapshot_document',
        args: { view: 'outline' },
        result: {
          editor_state_id: 'state-1',
          mode: 'page',
          outline: [
            {
              id: 'block-1',
              flavour: 'affine:paragraph',
              text: { content: 'Welcome to AFFiNE', truncated: false },
            },
          ],
          truncated: false,
        },
      },
      {
        type: 'tool-result',
        toolCallId: 'call_provider_2',
        toolName: 'frontend_snapshot_document',
        args: { view: 'outline' },
        result: {
          error: {
            code: 'VIEW_NOT_AVAILABLE',
            message: 'The requested live editor view is not available.',
            retryable: false,
          },
        },
      },
      {
        type: 'tool-result',
        toolCallId: 'call_provider_3',
        toolName: 'doc_canvas_read',
        args: { doc_id: 'doc-1', target: { kind: 'overview' } },
        result: {
          doc_id: 'doc-1',
          source: {
            type: 'document',
            workspace_id: 'workspace-1',
            doc_id: 'doc-1',
            title: 'Getting Started',
            visibility: 'edgeless',
          },
          counts: { blocks: 12, elements: 8 },
          blocks: [],
          elements: [],
        },
      },
      {
        type: 'tool-result',
        toolCallId: 'call_provider_2',
        toolName: 'frontend_snapshot_document',
        args: { view: 'outline' },
        result: {
          error: {
            code: 'VIEW_NOT_AVAILABLE',
            message: 'The requested live editor view is not available.',
            retryable: false,
          },
        },
      },
    ];
    document.body.append(liveRead);
    await liveRead.updateComplete;
    const resultCard =
      liveRead.querySelector<ToolResultCard>('tool-result-card');
    expect(resultCard?.name).toBe('Read outline of "Getting Started"');
    expect(resultCard?.results).toEqual([
      expect.objectContaining({
        title: 'Getting Started',
        content: 'Welcome to AFFiNE',
      }),
    ]);
    expect(
      liveRead.querySelector<ToolFailedCard>('tool-call-failed')?.name
    ).toBe('This view is not available in the current editor mode');
    expect(
      [...liveRead.querySelectorAll<ToolResultCard>('tool-result-card')].map(
        card => card.name
      )
    ).toContain('Read canvas of "Getting Started"');
    expect(
      liveRead.querySelector<HTMLDetailsElement>('.tool-group')?.open
    ).toBe(true);
    expect(
      liveRead.querySelector('.tool-group-summary')?.textContent
    ).toContain('3 actions · 1 failed');
    liveRead.remove();

    if (!customElements.get('ai-error-wrapper')) {
      customElements.define('ai-error-wrapper', AIErrorWrapper);
    }
    const retry = vi.fn();
    const errorContainer = document.createElement('div');
    document.body.append(errorContainer);
    render(
      AIChatErrorRenderer(
        new SelectedSourcesProcessingError('processing'),
        null,
        retry
      ),
      errorContainer
    );
    const error =
      errorContainer.querySelector<AIErrorWrapper>('ai-error-wrapper');
    await error?.updateComplete;
    expect(error?.text).toContain('still processing');
    expect(error?.actionTooltip).toBe('');
    error?.shadowRoot
      ?.querySelector<HTMLElement>('[data-testid="ai-error-action-button"]')
      ?.click();
    expect(retry).toHaveBeenCalledOnce();

    render(
      AIChatErrorRenderer(new SelectedSourcesProcessingError('processing')),
      errorContainer
    );
    const processingWithoutRetry =
      errorContainer.querySelector<AIErrorWrapper>('ai-error-wrapper');
    await processingWithoutRetry?.updateComplete;
    expect(processingWithoutRetry?.showAction).toBe(false);

    render(
      AIChatErrorRenderer(new SelectedSourcesLimitExceededError('limit')),
      errorContainer
    );
    const limitError =
      errorContainer.querySelector<AIErrorWrapper>('ai-error-wrapper');
    await limitError?.updateComplete;
    expect(limitError?.showAction).toBe(false);
    errorContainer.remove();
  });
});
