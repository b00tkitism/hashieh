import { describe, expect, test, vi } from 'vitest';

import {
  type PluginChatEvent,
  type PluginChatRequest,
  streamPluginChat,
} from './plugin-chat';

const request: PluginChatRequest = {
  workspaceId: 'workspace',
  messages: [{ role: 'user', text: 'secret question' }],
};
const line = (event: string, data: unknown) =>
  `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
const complete = (extra = {}) =>
  line('complete', { version: 1, finishReason: 'stop', ...extra });

/** Answers with these pieces, and tells whether the connection was closed. */
function connect(pieces: (string | Uint8Array)[], keepOpen = false) {
  const cancel = vi.fn();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const piece of pieces) {
        controller.enqueue(
          typeof piece === 'string' ? new TextEncoder().encode(piece) : piece
        );
      }
      if (!keepOpen) controller.close();
    },
    cancel,
  });
  const fetch = vi.fn(async () => new Response(body));
  return { fetch, cancel };
}

async function read(
  pieces: (string | Uint8Array)[],
  signal = new AbortController().signal
) {
  const events: PluginChatEvent[] = [];
  const { fetch } = connect(pieces);
  for await (const event of streamPluginChat(fetch, request, signal)) {
    events.push(event);
  }
  return events;
}

describe('plugin chat requests', () => {
  test('reads every event, however the connection cuts it', async () => {
    const text =
      ': comment\n\n' +
      line('message', { type: 'text-delta', textDelta: 'dräft 🙂' }) +
      line('ping', {}) +
      line('message', { type: 'activity' }) +
      line('message', {
        type: 'tool-call',
        id: 'c1',
        name: 'find',
        input: { a: 1 },
      }) +
      line('message', { type: 'tool-call', id: 'c2', name: 'find' }) +
      line('message', { type: 'later-addition' }) +
      complete({
        finishReason: 'tool-calls',
        usage: { inputTokens: 5, outputTokens: 2, cachedInputTokens: 1 },
      });
    const expected = [
      { type: 'text', text: 'dräft 🙂' },
      { type: 'activity' },
      { type: 'activity' },
      { type: 'tool-call', id: 'c1', name: 'find', input: { a: 1 } },
      { type: 'tool-call', id: 'c2', name: 'find' },
      { type: 'activity' },
      {
        type: 'complete',
        reason: 'tool-calls',
        usage: { inputTokens: 5, outputTokens: 2, cachedInputTokens: 1 },
      },
    ];
    expect(await read([text])).toEqual(expected);
    for (const source of [text, text.replaceAll('\n', '\r\n')]) {
      const bytes = new TextEncoder().encode(source);
      const single = Array.from(bytes, byte => Uint8Array.of(byte));
      expect(await read(single)).toEqual(expected);
    }
  });

  test('a ping of the server is a sign of life', async () => {
    // Exactly as the server writes it while a model thinks or calls a tool.
    const ping = 'event: ping\nid: 1\ndata: \n\n';
    const { fetch } = connect(['\n' + ping], true);
    const { signal } = new AbortController();
    const events = streamPluginChat(fetch, request, signal);
    expect(await events.next()).toEqual({
      value: { type: 'activity' },
      done: false,
    });
    await events.return();
  });

  test('sends one request with everything in its body', async () => {
    const { fetch, cancel } = connect([complete()], true);
    const { signal } = new AbortController();
    for await (const _ of streamPluginChat(fetch, request, signal));
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, options] = fetch.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect(url).toBe('/api/copilot/plugins/generate');
    expect(options).toMatchObject({ method: 'POST', signal, timeout: 0 });
    expect(JSON.parse(options.body as string)).toEqual(request);
    // The end of the answer frees the connection.
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  test.each([
    [
      'a cut-off connection',
      [line('message', { type: 'activity' })],
      'transport',
    ],
    ['no answer', [], 'transport'],
    [
      'a server without the reason',
      [line('complete', { version: 1 })],
      'provider',
    ],
    ['a newer version', [line('complete', { version: 2 })], 'provider'],
    [
      'a cut-off answer',
      [complete({ finishReason: 'length' })],
      'limit_exceeded',
    ],
    [
      'an interruption',
      [complete({ finishReason: 'interrupted' })],
      'provider',
    ],
    ['a refused answer', [complete({ finishReason: 'filtered' })], 'filtered'],
    ['a busy provider', [line('error', { status: 429 })], 'rate_limited'],
    ['a used-up quota', [line('error', { status: 402 })], 'quota'],
    ['text that is not JSON', ['data: {\n\n'], 'provider'],
    [
      'a call without an ID',
      [line('message', { type: 'tool-call' })],
      'provider',
    ],
    ['an endless line', ['data: ' + 'x'.repeat(1_100_000)], 'limit_exceeded'],
  ])('%s', async (_, pieces, code) => {
    await expect(read(pieces)).rejects.toMatchObject({
      name: 'AIError',
      code,
      message: 'AI request could not be completed.',
    });
  });

  test('stopping early closes the connection', async () => {
    const { fetch, cancel } = connect(
      [line('message', { type: 'text-delta', textDelta: 'a' })],
      true
    );
    const { signal } = new AbortController();
    const events = streamPluginChat(fetch, request, signal);
    await events.next();
    await events.return();
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  test.each([
    [400, 'invalid_request'],
    [413, 'limit_exceeded'],
    [403, 'permission_denied'],
  ])('a refusal with status %s', async (status, code) => {
    const fetch = async () => {
      throw Object.assign(new Error('secret'), { status });
    };
    const { signal } = new AbortController();
    await expect(
      streamPluginChat(fetch, request, signal).next()
    ).rejects.toMatchObject({ code });
  });
});
