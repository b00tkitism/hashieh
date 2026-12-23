import type { FetchService } from '@affine/core/modules/cloud';

import { completionError, PluginAIError, pluginAIError } from './plugin-stream';

type Fetch = FetchService['fetch'];

/** The body of `/api/copilot/plugins/generate`. The server checks it. */
export type PluginChatRequest = {
  workspaceId: string;
  byokLeaseId?: string;
  routeTargetId?: string;
  instructions?: string;
  messages: (
    | {
        role: 'user';
        text: string;
        files?: { mimeType: string; data: string }[];
      }
    | {
        role: 'assistant';
        text: string;
        toolCalls?: { id: string; name: string; input: unknown }[];
      }
    | { role: 'tool'; toolCallId: string; text: string; isError?: boolean }
  )[];
  tools?: { name: string; description: string; parameters: unknown }[];
  responseSchema?: unknown;
};

export type PluginChatUsage = {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens?: number;
};

export type PluginChatEvent =
  | { type: 'text'; text: string }
  /** The server works, but has no text for the plugin yet. */
  | { type: 'activity' }
  /** `input` and `value` are absent if the model did not write valid JSON. */
  | { type: 'tool-call'; id: string; name: string; input?: unknown }
  | { type: 'object'; value?: unknown }
  | {
      type: 'complete';
      reason: 'stop' | 'tool-calls';
      usage?: PluginChatUsage;
    };

const maxEvent = 1_048_576;
const maxStream = 8_388_608;

type Message = { event: string; data: string };

/** Reads server-sent events. `EventSource` cannot send a request body. */
async function* messages(body: ReadableStream<Uint8Array>) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let total = 0;
  let event = 'message';
  let data: string[] = [];
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return;
      total += value.byteLength;
      buffer += decoder.decode(value, { stream: true });
      // The end of a chunk can separate the two characters of a line break.
      const lines = buffer.split(/\r\n|\n|\r(?!$)/);
      buffer = lines.pop() ?? '';
      if (buffer.length > maxEvent || total > maxStream) {
        throw new PluginAIError('limit_exceeded');
      }
      for (const line of lines) {
        if (!line) {
          if (data.length) {
            yield { event, data: data.join('\n') } satisfies Message;
          }
          event = 'message';
          data = [];
          continue;
        }
        const colon = line.indexOf(':');
        const field = colon < 0 ? line : line.slice(0, colon);
        const content =
          colon < 0 ? '' : line.slice(colon + 1).replace(/^ /, '');
        if (field === 'event') event = content;
        else if (field === 'data') data.push(content);
      }
    }
  } finally {
    // Closes the connection, which stops the model.
    void reader.cancel().catch(() => {});
  }
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function parse(data: string) {
  let value: unknown;
  try {
    value = JSON.parse(data);
  } catch {
    // Reported below.
  }
  if (!record(value)) throw new PluginAIError('provider');
  return value;
}

function count(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function readUsage(value: unknown): PluginChatUsage | undefined {
  if (
    !record(value) ||
    !count(value.inputTokens) ||
    !count(value.outputTokens)
  ) {
    return undefined;
  }
  const { inputTokens, outputTokens, cachedInputTokens } = value;
  return {
    inputTokens,
    outputTokens,
    ...(count(cachedInputTokens) ? { cachedInputTokens } : {}),
  };
}

function readChunk(value: Record<string, unknown>): PluginChatEvent {
  switch (value.type) {
    case 'text-delta':
      if (typeof value.textDelta === 'string') {
        return { type: 'text', text: value.textDelta };
      }
      break;
    case 'tool-call': {
      const { id, name } = value;
      if (typeof id === 'string' && id && typeof name === 'string') {
        return {
          type: 'tool-call',
          id,
          name,
          ...('input' in value ? { input: value.input } : {}),
        };
      }
      break;
    }
    case 'object':
      return {
        type: 'object',
        ...('value' in value ? { value: value.value } : {}),
      };
    default:
      // A newer server can report more. It is a sign of life in any case.
      return { type: 'activity' };
  }
  throw new PluginAIError('provider');
}

async function open(
  fetch: Fetch,
  request: PluginChatRequest,
  signal: AbortSignal
) {
  try {
    return await fetch('/api/copilot/plugins/generate', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
      },
      body: JSON.stringify(request),
      signal,
      // The caller limits the time, because only it knows about pauses.
      timeout: 0,
    });
  } catch (error) {
    if (signal.aborted) throw new PluginAIError('cancelled');
    const status = record(error) ? error.status : undefined;
    if (status === 400) throw new PluginAIError('invalid_request');
    if (status === 413) throw new PluginAIError('limit_exceeded');
    throw pluginAIError(error);
  }
}

/**
 * Sends one round of a plugin's chat. It ends with `complete`, or it rejects,
 * and then what came before must not be used.
 */
export async function* streamPluginChat(
  fetch: Fetch,
  request: PluginChatRequest,
  signal: AbortSignal
): AsyncGenerator<PluginChatEvent, void> {
  signal.throwIfAborted();
  const { body } = await open(fetch, request, signal);
  if (!body) throw new PluginAIError('transport');
  try {
    for await (const { event, data } of messages(body)) {
      if (event === 'message') {
        yield readChunk(parse(data));
      } else if (event === 'ping') {
        // The only sign of life while a model thinks or writes a tool call.
        yield { type: 'activity' };
      } else if (event === 'error') {
        throw pluginAIError(parse(data));
      } else if (event === 'complete') {
        const completion = parse(data);
        if (completion.version !== 1) throw new PluginAIError('provider');
        const { finishReason } = completion;
        if (finishReason !== 'tool-calls') {
          // Unlike older endpoints, this one always knows the reason.
          const incomplete = completionError(
            { finishReason: null, ...completion },
            1
          );
          if (incomplete) throw incomplete;
        }
        const usage = readUsage(completion.usage);
        yield {
          type: 'complete',
          reason: finishReason === 'tool-calls' ? 'tool-calls' : 'stop',
          ...(usage ? { usage } : {}),
        };
        return;
      }
    }
  } catch (error) {
    if (error instanceof PluginAIError) throw error;
    throw new PluginAIError(signal.aborted ? 'cancelled' : 'transport');
  }
  throw new PluginAIError('transport');
}
