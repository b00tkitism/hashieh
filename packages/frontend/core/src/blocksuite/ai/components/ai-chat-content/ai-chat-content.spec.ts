/**
 * @vitest-environment happy-dom
 */
import { html } from 'lit';
import { ref } from 'lit/directives/ref.js';
import { describe, expect, test, vi } from 'vitest';

import { AIChatContent } from './ai-chat-content';

vi.unstubAllGlobals();

class ScrollMessages extends HTMLElement {
  readonly updateComplete = Promise.resolve(true);
}

class ScrollContent extends AIChatContent {
  override render() {
    return html`<ai-chat-scroll-messages
      ${ref(this['chatMessagesRef'])}
    ></ai-chat-scroll-messages>`;
  }
}

customElements.define('ai-chat-scroll-messages', ScrollMessages);
customElements.define('ai-chat-scroll-content', ScrollContent);

describe('AIChatContent pinned scroll tracking', () => {
  test('records scroll position from the chat messages host', async () => {
    const content = new ScrollContent();
    content.subscriptionService = {
      subscription: { revalidate: vi.fn() },
    } as unknown as AIChatContent['subscriptionService'];
    document.body.append(content);
    try {
      await content.updateComplete;
      const messages = content.querySelector<ScrollMessages>(
        'ai-chat-scroll-messages'
      )!;
      await messages.updateComplete;
      messages.scrollTop = 256;
      messages.dispatchEvent(new Event('scrollend'));
      expect(content['lastScrollTop']).toBe(256);
      content.remove();
      messages.scrollTop = 512;
      messages.dispatchEvent(new Event('scrollend'));
      expect(content['lastScrollTop']).toBe(256);
    } finally {
      content.remove();
    }
  });
});

describe('AIChatContent runtime snapshot sync', () => {
  test('derives messages and loading state from runtime snapshot', () => {
    const runtimeMessage = {
      id: 'message-1',
      role: 'user',
      content: 'hello',
      createdAt: '2026-01-01T00:00:00.000Z',
    };
    const content = Object.create(AIChatContent.prototype) as AIChatContent;
    Object.defineProperty(content, 'runtimeSnapshot', {
      configurable: true,
      value: {
        messages: [runtimeMessage],
        status: 'loading',
        error: null,
        readiness: 'initializing',
        history: { loading: false },
      },
    });
    Object.defineProperty(content, 'chatContextValue', {
      configurable: true,
      value: {
        messages: [],
        status: 'idle',
        error: null,
        abortController: null,
      },
    });
    Object.defineProperty(content, '_initializeScrollListeners', {
      configurable: true,
      value: vi.fn(),
    });

    content['updated'](new Map([['runtimeSnapshot', null]]));

    expect(content.messages).toEqual([runtimeMessage]);
    expect(content.isHistoryLoading).toBe(true);
    expect(content.chatContextValue.messages).toEqual([]);
    expect(content.chatContextValue.status).toBe('idle');
  });
});
