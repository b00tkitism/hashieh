/**
 * @vitest-environment happy-dom
 */
import { I18n } from '@affine/i18n';
import type { PluginAIBridge } from '@affine-ext/host/ai';
import { ImageProxyService } from '@blocksuite/affine/shared/adapters';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { PluginToolDisplay } from '../../ai-message-content/plugin-display';
import { ChatContentStreamObjects } from '../../ai-message-content/stream-objects';
import { ToolResultCard } from '../tool-result-card';
import { WebCrawlTool } from '../web-crawl';
import { WebSearchTool } from '../web-search';

const plugins = vi.hoisted(() => {
  // What the host gives to chat if no plugin can run.
  const none: PluginAIBridge = {
    accountId: () => 'nobody',
    list: () => [],
    invoke: async () => ({}),
    subscribe: () => () => {},
    proposal: id => ({ id, status: 'unknown' }),
    outcomes: () => [],
    review() {},
    endSession() {},
    renderMarkdown(element, markdown) {
      element.textContent = markdown;
      return { dispose: () => element.replaceChildren() };
    },
    openDoc() {},
  };
  return { none, bridge: none };
});
vi.mock('@affine-ext/host/ai', () => ({ getPluginAI: () => plugins.bridge }));

function defineOnce(name: string, ctor: CustomElementConstructor) {
  if (!customElements.get(name)) {
    customElements.define(name, ctor);
  }
}

describe('AI tool result image proxy', () => {
  beforeEach(() => {
    plugins.bridge = plugins.none;
    vi.unstubAllGlobals();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  test('uses the editor ImageProxyService URL and anonymous CORS on web tool favicons', async () => {
    defineOnce('tool-result-card', ToolResultCard);
    defineOnce('web-search-tool', WebSearchTool);
    defineOnce('web-crawl-tool', WebCrawlTool);
    defineOnce('chat-content-stream-objects', ChatContentStreamObjects);

    const imageProxyService = new ImageProxyService({} as never);
    imageProxyService.setImageProxyURL(
      'https://selfhosted.example/api/worker/image-proxy'
    );

    const stream = document.createElement(
      'chat-content-stream-objects'
    ) as ChatContentStreamObjects;
    stream.host = {
      std: {
        getOptional: (token: unknown) =>
          token === ImageProxyService ? imageProxyService : undefined,
      },
    } as never;
    stream.answer = [
      {
        type: 'tool-result',
        toolCallId: 'call_search_1',
        toolName: 'web_search_exa',
        args: { query: 'affine' },
        result: [
          {
            title: 'Example',
            url: 'https://example.com',
            content: 'Snippet',
            favicon: 'https://example.com/favicon.png',
            publishedDate: '2026-01-01',
            author: 'Author',
          },
        ],
      },
      {
        type: 'tool-result',
        toolCallId: 'call_crawl_1',
        toolName: 'web_crawl_exa',
        args: { url: 'https://example.com' },
        result: [
          {
            title: 'Example Page',
            url: 'https://example.com',
            content: 'Body',
            favicon: 'https://example.com/crawl-icon.png',
            publishedDate: '2026-01-01',
            author: 'Author',
          },
        ],
      },
    ];

    document.body.append(stream);
    await stream.updateComplete;
    const webSearch = stream.querySelector<WebSearchTool>('web-search-tool');
    const webCrawl = stream.querySelector<WebCrawlTool>('web-crawl-tool');
    expect(webSearch).toBeTruthy();
    expect(webCrawl).toBeTruthy();
    await webSearch!.updateComplete;
    await webCrawl!.updateComplete;

    const searchCard =
      webSearch!.querySelector<ToolResultCard>('tool-result-card');
    const crawlCard =
      webCrawl!.querySelector<ToolResultCard>('tool-result-card');
    expect(searchCard).toBeTruthy();
    expect(crawlCard).toBeTruthy();
    await Promise.all([searchCard!.updateComplete, crawlCard!.updateComplete]);

    const searchImgs = [...searchCard!.querySelectorAll('img')];
    const crawlImgs = [...crawlCard!.querySelectorAll('img')];
    expect(searchImgs.length).toBeGreaterThanOrEqual(1);
    expect(crawlImgs.length).toBeGreaterThanOrEqual(1);

    for (const img of searchImgs) {
      expect(img.getAttribute('src')).toBe(
        'https://selfhosted.example/api/worker/image-proxy?url=https%3A%2F%2Fexample.com%2Ffavicon.png'
      );
      expect(img.getAttribute('crossorigin')).toBe('anonymous');
    }
    for (const img of crawlImgs) {
      expect(img.getAttribute('src')).toBe(
        'https://selfhosted.example/api/worker/image-proxy?url=https%3A%2F%2Fexample.com%2Fcrawl-icon.png'
      );
      expect(img.getAttribute('crossorigin')).toBe('anonymous');
    }

    const searchImg = searchImgs[0];
    const searchFallback = searchImg.nextElementSibling as HTMLDivElement;
    searchImg.dispatchEvent(new Event('error'));
    expect(searchImg.style.display).toBe('none');
    expect(searchFallback.style.display).toBe('block');

    imageProxyService.setImageProxyURL(
      'https://updated-selfhosted.example/api/worker/image-proxy'
    );
    await stream.updateComplete;
    await Promise.all([webSearch!.updateComplete, webCrawl!.updateComplete]);
    await Promise.all([searchCard!.updateComplete, crawlCard!.updateComplete]);

    expect(searchImg.getAttribute('src')).toBe(
      'https://updated-selfhosted.example/api/worker/image-proxy?url=https%3A%2F%2Fexample.com%2Ffavicon.png'
    );
    expect(crawlImgs[0].getAttribute('src')).toBe(
      'https://updated-selfhosted.example/api/worker/image-proxy?url=https%3A%2F%2Fexample.com%2Fcrawl-icon.png'
    );

    searchImg.dispatchEvent(new Event('load'));
    expect(searchImg.style.display).toBe('');
    expect(searchFallback.style.display).toBe('none');

    stream.remove();
  });

  test('plugin result cards render bounded untrusted text without interpreting markup', async () => {
    defineOnce('tool-result-card', ToolResultCard);
    defineOnce('chat-content-stream-objects', ChatContentStreamObjects);
    const stream = document.createElement(
      'chat-content-stream-objects'
    ) as ChatContentStreamObjects;
    const payload = '<img src=x onerror=alert(1)>';
    stream.answer = [
      {
        type: 'tool-result',
        toolCallId: 'discover',
        toolName: 'frontend_list_plugin_tools',
        args: {},
        result: {
          tools: Array.from({ length: 10 }, (_, index) => ({
            id: `example.plugin:tool-${index}`,
            description: payload + 'x'.repeat(500),
          })),
        },
      },
      {
        type: 'tool-result',
        toolCallId: 'invoke',
        toolName: 'frontend_invoke_plugin_tool',
        args: {},
        result: {
          tool_id: 'example.plugin:tool-0',
          result: { text: payload + 'x'.repeat(4000) },
        },
      },
    ];
    document.body.append(stream);
    try {
      await stream.updateComplete;
      const cards = [
        ...stream.querySelectorAll<ToolResultCard>('tool-result-card'),
      ];
      await Promise.all(cards.map(card => card.updateComplete));
      expect(cards).toHaveLength(2);
      expect(cards[0].name).toBe(
        I18n['com.affine.ai.chat-panel.tool.plugin.discovered']({ count: '10' })
      );
      expect(cards[0].results).toHaveLength(4);
      // What each one does, in words. Its ID says nothing to a person.
      expect(cards[0].results[0].title).toHaveLength(400);
      expect(cards[1].name).toBe(
        I18n['com.affine.ai.chat-panel.tool.plugin.returned']()
      );
      expect(cards[1].results[0].content).toHaveLength(2000);
      expect(stream.textContent).toContain(payload);
      expect(stream.textContent).not.toContain('example.plugin:');
      expect(stream.querySelector('img')).toBeNull();
      expect(
        stream.querySelectorAll('[role="status"][aria-live="polite"]')
      ).toHaveLength(2);
    } finally {
      stream.remove();
    }
  });

  test('plugin failures never display raw transport or handler errors', async () => {
    defineOnce('chat-content-stream-objects', ChatContentStreamObjects);
    const stream = document.createElement(
      'chat-content-stream-objects'
    ) as ChatContentStreamObjects;
    stream.answer = [
      {
        type: 'tool-result',
        toolCallId: 'invoke',
        toolName: 'frontend_invoke_plugin_tool',
        args: {},
        result: {
          error: { code: 'FAILED', message: 'private server response' },
        },
      },
    ];
    document.body.append(stream);
    try {
      await stream.updateComplete;
      expect(stream.querySelector('tool-call-failed')).toHaveProperty(
        'name',
        I18n['com.affine.ai.chat-panel.tool.plugin.failed']()
      );
      expect(stream.innerHTML).not.toContain('private server response');
      expect(stream.querySelector('tool-result-card')).toBeNull();
    } finally {
      stream.remove();
    }
  });

  test('the host draws what a plugin wants to show, and links open notes', async () => {
    defineOnce('chat-content-stream-objects', ChatContentStreamObjects);
    defineOnce('plugin-tool-display', PluginToolDisplay);
    const openDoc = vi.fn();
    const dispose = vi.fn();
    const renderMarkdown = vi.fn((element: Element, markdown: string) => {
      element.textContent = markdown;
      return { dispose };
    });
    plugins.bridge = { ...plugins.none, openDoc, renderMarkdown };
    const stream = document.createElement(
      'chat-content-stream-objects'
    ) as ChatContentStreamObjects;
    const answer = (display: unknown) => [
      {
        type: 'tool-result' as const,
        toolCallId: 'invoke',
        toolName: 'frontend_invoke_plugin_tool',
        args: {},
        result: { tool_id: 'a.b:cards', result: { count: 3 }, display },
      },
    ];
    const hostile = '<img src=x onerror=alert(1)>';
    stream.answer = answer({
      title: hostile,
      markdown: `**Due** ${hostile}`,
      links: [
        { docId: 'note', blockId: 'block', label: `Go ${hostile}` },
        { docId: '', label: 'nowhere' },
        { docId: 7, label: 'nowhere' },
        null,
      ],
    });
    document.body.append(stream);
    try {
      await stream.updateComplete;
      const shown = stream.querySelector(
        'plugin-tool-display'
      ) as PluginToolDisplay;
      await shown.updateComplete;
      expect(stream.querySelector('img')).toBeNull();
      expect(shown.querySelector('.plugin-display-title')?.textContent).toBe(
        hostile
      );
      expect(renderMarkdown).toHaveBeenCalledOnce();
      expect(renderMarkdown.mock.calls[0][1]).toBe(`**Due** ${hostile}`);
      expect(stream.querySelector('tool-result-card')).toBeNull();
      const buttons = shown.querySelectorAll('button');
      expect([...buttons].map(item => item.textContent?.trim())).toEqual([
        `Go ${hostile}`,
      ]);
      buttons[0].click();
      expect(openDoc).toHaveBeenCalledWith('note', 'block');

      // What did not change stays, and with it what the user has selected.
      shown.requestUpdate();
      await shown.updateComplete;
      expect(renderMarkdown).toHaveBeenCalledOnce();
      shown.display = { markdown: 'Other' };
      await shown.updateComplete;
      expect(dispose).toHaveBeenCalledOnce();
      expect(shown.textContent).toContain('Other');
      expect(shown.querySelector('button')).toBeNull();

      // Without anything to show, the result looks as before.
      stream.answer = answer({ links: 'nowhere' });
      await stream.updateComplete;
      expect(stream.querySelector('plugin-tool-display')).toBeNull();
      expect(stream.querySelector('tool-result-card')).not.toBeNull();
      expect(dispose).toHaveBeenCalledTimes(2);
    } finally {
      stream.remove();
    }
  });

  test('looking up the plugins shows no raw data', async () => {
    defineOnce('chat-content-stream-objects', ChatContentStreamObjects);
    defineOnce('tool-result-card', ToolResultCard);
    const stream = document.createElement(
      'chat-content-stream-objects'
    ) as ChatContentStreamObjects;
    stream.answer = [
      {
        type: 'tool-result',
        toolCallId: 'invoke',
        toolName: 'frontend_invoke_plugin_tool',
        args: {},
        result: {
          tool_id: 'affine:plugins',
          result: { plugins: [{ id: 'a.b', name: 'Raw' }] },
        },
      },
    ];
    document.body.append(stream);
    try {
      await stream.updateComplete;
      const card = stream.querySelector('tool-result-card');
      expect(card).toHaveProperty(
        'name',
        I18n['com.affine.ai.chat-panel.tool.plugin.listed']()
      );
      expect(card).toHaveProperty('results', []);
    } finally {
      stream.remove();
    }
  });

  test('proposal cards use live host state, never a provider claim of approval', async () => {
    defineOnce('chat-content-stream-objects', ChatContentStreamObjects);
    let update: (() => void) | undefined;
    let status: 'pending' | 'applied' | 'unknown' = 'pending';
    const unsubscribe = vi.fn();
    const review = vi.fn();
    plugins.bridge = {
      ...plugins.none,
      accountId: () => 'account',
      list: () => [],
      invoke: async () => ({}),
      subscribe: listener => {
        update = listener;
        return unsubscribe;
      },
      proposal: () => ({
        id: 'proposal',
        status,
        owner: { id: 'plugin', name: 'Plugin', version: '1.0.0' },
        summary: 'Change',
        document: { id: 'doc', title: 'Document' },
        expiresAt: Date.now() + 5000,
      }),
      review,
      outcomes: () => [],
      endSession: vi.fn(),
    };
    const stream = document.createElement(
      'chat-content-stream-objects'
    ) as ChatContentStreamObjects;
    stream.answer = [
      {
        type: 'tool-result',
        toolCallId: 'invoke',
        toolName: 'frontend_invoke_plugin_tool',
        args: {},
        result: {
          result: {
            type: 'proposal',
            proposalId: 'proposal',
            status: 'applied',
          },
        },
      },
    ];
    document.body.append(stream);
    try {
      await stream.updateComplete;
      expect(stream.textContent).toContain(
        I18n['com.affine.plugins.ai.status.pending']()
      );
      expect(stream.textContent).not.toContain(
        I18n['com.affine.plugins.ai.status.applied']()
      );
      stream.querySelector('button')!.click();
      expect(review).toHaveBeenCalledWith('proposal');
      status = 'applied';
      update!();
      await stream.updateComplete;
      expect(stream.textContent).toContain(
        I18n['com.affine.plugins.ai.status.applied']()
      );
      expect(stream.querySelector('button')).toBeNull();
      // Another device made it, so nobody here knows how it ended.
      status = 'unknown';
      update!();
      await stream.updateComplete;
      expect(stream.textContent).toContain(
        I18n['com.affine.plugins.ai.status.unknown']()
      );
      expect(stream.textContent).not.toContain(
        I18n['com.affine.plugins.ai.status.expired']()
      );
    } finally {
      stream.remove();
    }
    expect(unsubscribe).toHaveBeenCalledOnce();
  });

  test.each([
    ['pictures-left-out', 'cannot look at pictures'],
    ['stop-unheard', 'may still finish it'],
  ])('a note under the answer: %s', async (notice, expected) => {
    defineOnce('chat-content-stream-objects', ChatContentStreamObjects);
    const stream = new ChatContentStreamObjects();
    stream.answer = [
      { type: 'notice', notice },
      // A newer server can say more than this page understands.
      { type: 'notice', notice: 'something-new' },
    ];
    document.body.append(stream);
    try {
      await stream.updateComplete;
      expect(stream.textContent!.trim()).toContain(expected);
      expect(stream.querySelectorAll('[role=note]')).toHaveLength(1);
    } finally {
      stream.remove();
    }
  });

  test('a proposal follows the answer, outside a closed group of tools', async () => {
    defineOnce('chat-content-stream-objects', ChatContentStreamObjects);
    plugins.bridge = {
      ...plugins.none,
      proposal: id => ({ id, status: 'pending' }),
    } as PluginAIBridge;
    const call = (toolCallId: string, result: unknown) => ({
      type: 'tool-result' as const,
      toolCallId,
      toolName: 'frontend_invoke_plugin_tool' as const,
      args: {},
      result: { result },
    });
    const stream = document.createElement(
      'chat-content-stream-objects'
    ) as ChatContentStreamObjects;
    stream.host = {} as never;
    stream.state = 'finished';
    stream.answer = [
      call('first', {}),
      call('second', { type: 'proposal', proposalId: 'proposal' }),
      call('third', {}),
      call('fourth', {}),
      { type: 'text-delta', textDelta: 'A long answer' },
    ] as never;
    document.body.append(stream);
    try {
      await stream.updateComplete;
      const proposal = stream.querySelector('.plugin-proposal')!;
      expect(proposal.closest('details')).toBeNull();
      expect(stream.querySelector('details')).not.toBeNull();
      expect(proposal.nextElementSibling).toBeNull();
      expect(stream.querySelectorAll('.plugin-proposal')).toHaveLength(1);
    } finally {
      stream.remove();
    }
  });
});
