import { UserFriendlyError } from '@affine/error';

export type PluginAIErrorCode =
  | 'cancelled'
  | 'offline'
  | 'unavailable'
  | 'permission_denied'
  | 'quota'
  | 'rate_limited'
  | 'timeout'
  | 'transport'
  | 'provider'
  | 'filtered'
  | 'invalid_request'
  | 'limit_exceeded';

export class PluginAIError extends Error {
  override readonly name = 'AIError';

  constructor(
    readonly code: PluginAIErrorCode,
    readonly retryAfterMs?: number
  ) {
    super('AI request could not be completed.');
  }
}

/** Reads a `Retry-After` header: seconds or a date. */
function retryDelay(value: unknown) {
  if (typeof value !== 'string' || !value.trim()) return undefined;
  const delay = /^\s*\d+\s*$/.test(value)
    ? Number(value) * 1000
    : Date.parse(value) - Date.now();
  return Number.isFinite(delay) ? Math.max(0, Math.round(delay)) : undefined;
}

export function pluginAIError(error: unknown): PluginAIError {
  if (error instanceof PluginAIError) {
    return error;
  }
  if (!error || typeof error !== 'object') {
    return new PluginAIError('provider');
  }
  const record = error as Record<string, unknown>;
  // CopilotClient puts most failures into one general chat error.
  if (record.cause instanceof UserFriendlyError) {
    return pluginAIError(record.cause);
  }
  // Too many requests for the moment. Unlike a used-up quota, waiting helps.
  const { cause } = record;
  const response =
    cause && typeof cause === 'object' && 'status' in cause ? cause : undefined;
  if (record.status === 429 || response?.status === 429) {
    return new PluginAIError(
      'rate_limited',
      retryDelay(
        response && 'retryAfter' in response ? response.retryAfter : undefined
      )
    );
  }
  if (record.name === 'AbortError' || record.type === 'REQUEST_ABORTED') {
    return new PluginAIError('cancelled');
  }
  // FetchService gives a failed connection the status of a gateway timeout.
  if (record.type === 'NETWORK_ERROR') {
    return new PluginAIError(
      record.code === 'GATEWAY_TIMEOUT' ? 'timeout' : 'transport'
    );
  }
  if (
    record.status === 401 ||
    record.status === 403 ||
    record.type === 'Unauthorized'
  ) {
    return new PluginAIError('permission_denied');
  }
  if (record.status === 402 || record.type === 'PaymentRequired') {
    return new PluginAIError('quota');
  }
  if (
    record.status === 404 ||
    record.status === 501 ||
    record.name === 'COPILOT_NOT_ENABLED'
  ) {
    return new PluginAIError('unavailable');
  }
  if (
    record.status === 408 ||
    record.status === 504 ||
    record.type === 'RequestTimeout'
  ) {
    return new PluginAIError('timeout');
  }
  if (record.type === 'GeneralNetworkError' || record.name === 'TypeError') {
    return new PluginAIError('transport');
  }
  return new PluginAIError('provider');
}

/**
 * Servers that report `finishReason` send `stop` only for a whole answer. An
 * older server leaves it out, and its answer has to be taken as it is.
 */
export function completionError(
  completion: object,
  length: number
): PluginAIError | undefined {
  const reason =
    'finishReason' in completion ? completion.finishReason : undefined;
  switch (reason) {
    case 'stop':
    case undefined:
      return length ? undefined : new PluginAIError('provider');
    case 'length':
      return new PluginAIError('limit_exceeded');
    case 'filtered':
      return new PluginAIError('filtered');
    default:
      return new PluginAIError('provider');
  }
}

/**
 * Yields the text of one answer and rejects unless all of it has arrived. An
 * empty text only says that the server still works on it.
 */
export async function* pluginTextStream(
  source: EventSource,
  signal: AbortSignal,
  maxOutputChars: number
): AsyncGenerator<string, void> {
  const chunks: string[] = [];
  let length = 0;
  let wireLength = 0;
  let events = 0;
  let completed = false;
  let failure: PluginAIError | undefined;
  let wake: (() => void) | undefined;

  const fail = (error: PluginAIError) => {
    failure ??= error;
    source.close();
    wake?.();
  };
  const message = (event: Event) => {
    if (failure || completed) {
      return;
    }
    const data: unknown = (event as MessageEvent).data;
    if (typeof data !== 'string') {
      fail(new PluginAIError('provider'));
      return;
    }
    wireLength += data.length;
    events++;
    if (data.length > 131_072 || wireLength > 1_048_576 || events > 10_000) {
      fail(new PluginAIError('limit_exceeded'));
      return;
    }
    let value: unknown;
    try {
      value = JSON.parse(data);
    } catch {
      fail(new PluginAIError('provider'));
      return;
    }
    if (!value || typeof value !== 'object' || !('type' in value)) {
      fail(new PluginAIError('provider'));
      return;
    }
    if (value.type !== 'text-delta') {
      return;
    }
    if (!('textDelta' in value) || typeof value.textDelta !== 'string') {
      fail(new PluginAIError('provider'));
      return;
    }
    length += value.textDelta.length;
    if (length > maxOutputChars || chunks.length >= 4096) {
      fail(new PluginAIError('limit_exceeded'));
      return;
    }
    if (value.textDelta) {
      chunks.push(value.textDelta);
      wake?.();
    }
  };
  const ping = () => {
    if (failure || completed || chunks.length) return;
    chunks.push('');
    wake?.();
  };
  const complete = (event: Event) => {
    try {
      const data: unknown = (event as MessageEvent).data;
      if (typeof data !== 'string' || data.length > 128) {
        fail(new PluginAIError('limit_exceeded'));
        return;
      }
      const value: unknown = JSON.parse(data);
      if (
        !value ||
        typeof value !== 'object' ||
        !('version' in value) ||
        value.version !== 1
      ) {
        fail(new PluginAIError('provider'));
        return;
      }
      const incomplete = completionError(value, length);
      if (incomplete) {
        fail(incomplete);
        return;
      }
      completed = true;
      source.close();
      wake?.();
    } catch {
      fail(new PluginAIError('provider'));
    }
  };
  const error = (event: Event) => {
    if (completed) {
      return;
    }
    try {
      const data: unknown = (event as MessageEvent).data;
      if (typeof data === 'string' && data.length > 131_072) {
        fail(new PluginAIError('limit_exceeded'));
        return;
      }
      fail(
        typeof data === 'string' && data
          ? pluginAIError(JSON.parse(data))
          : new PluginAIError('transport')
      );
    } catch {
      fail(new PluginAIError('transport'));
    }
  };
  const abort = () => fail(new PluginAIError('cancelled'));

  source.addEventListener('message', message);
  source.addEventListener('ping', ping);
  source.addEventListener('complete', complete);
  source.addEventListener('error', error);
  signal.addEventListener('abort', abort, { once: true });
  if (signal.aborted) {
    abort();
  } else if (source.readyState === 2) {
    fail(new PluginAIError('transport'));
  }
  try {
    while (true) {
      if (failure) {
        throw failure;
      }
      const chunk = chunks.shift();
      if (chunk !== undefined) {
        yield chunk;
      } else if (completed) {
        return;
      } else {
        await new Promise<void>(resolve => {
          wake = resolve;
        });
        wake = undefined;
      }
    }
  } finally {
    source.removeEventListener('message', message);
    source.removeEventListener('ping', ping);
    source.removeEventListener('complete', complete);
    source.removeEventListener('error', error);
    signal.removeEventListener('abort', abort);
    chunks.length = 0;
    source.close();
  }
}
