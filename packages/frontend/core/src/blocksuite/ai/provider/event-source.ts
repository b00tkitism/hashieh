import { handleError } from '../runtime/request/copilot-client';
import { GeneralNetworkError, RequestTimeoutError } from './error';

export function delay(ms: number) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

export type AffineTextEvent = {
  type: 'attachment' | 'message';
  data: string;
};

type toTextStreamOptions = {
  timeout?: number;
  signal?: AbortSignal;
};

const MAX_BUFFERED_EVENTS = 4096;
const MAX_BUFFERED_CHARACTERS = 4 * 1024 * 1024;

export async function* toTextStream(
  eventSource: EventSource,
  { timeout, signal }: toTextStreamOptions = {}
): AsyncGenerator<AffineTextEvent, void> {
  const messages: AffineTextEvent[] = [];
  let bufferedCharacters = 0;
  let terminated = false;
  let failure: Error | undefined;
  let wake: (() => void) | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const finish = (error?: Error) => {
    if (terminated) return;
    terminated = true;
    failure = error;
    eventSource.close();
    wake?.();
  };
  const message = (event: Event) => {
    if (terminated) return;
    const data: unknown = (event as MessageEvent).data;
    if (typeof data !== 'string') {
      finish(new GeneralNetworkError('AI response contained invalid data.'));
      return;
    }
    if (
      messages.length >= MAX_BUFFERED_EVENTS ||
      bufferedCharacters + data.length > MAX_BUFFERED_CHARACTERS
    ) {
      finish(
        new GeneralNetworkError('AI response exceeded the stream buffer limit.')
      );
      return;
    }
    messages.push({ type: event.type as AffineTextEvent['type'], data });
    bufferedCharacters += data.length;
    wake?.();
  };
  const complete = (event: Event) => {
    if (terminated) return;
    try {
      const data: unknown = (event as MessageEvent).data;
      const value: unknown =
        typeof data === 'string' && data.length <= 128
          ? JSON.parse(data)
          : undefined;
      if (
        !value ||
        typeof value !== 'object' ||
        !('version' in value) ||
        value.version !== 1
      ) {
        throw new Error('Invalid completion');
      }
      finish();
    } catch {
      finish(new GeneralNetworkError('AI response completion was invalid.'));
    }
  };
  const error = (event: Event) => {
    if (terminated) return;
    try {
      const data: unknown = (event as MessageEvent).data;
      if (typeof data === 'string' && data && data.length <= 131_072) {
        finish(handleError(JSON.parse(data)));
        return;
      }
    } catch {}
    finish(
      new GeneralNetworkError(
        'AI response was interrupted before completion.',
        true
      )
    );
  };
  const abort = () => {
    messages.length = 0;
    bufferedCharacters = 0;
    finish();
  };

  eventSource.addEventListener('message', message);
  eventSource.addEventListener('attachment', message);
  eventSource.addEventListener('complete', complete);
  eventSource.addEventListener('error', error);
  signal?.addEventListener('abort', abort, { once: true });

  try {
    if (signal?.aborted) {
      abort();
    } else if (eventSource.readyState === 2) {
      error(new Event('error'));
    }
    while (true) {
      if (failure) throw failure;
      const next = messages.shift();
      if (next) {
        bufferedCharacters -= next.data.length;
        yield next;
      } else if (terminated) {
        return;
      } else {
        try {
          await new Promise<void>(resolve => {
            wake = resolve;
            if (timeout) {
              timer = setTimeout(
                () => finish(new RequestTimeoutError()),
                timeout
              );
            }
          });
        } finally {
          clearTimeout(timer);
          timer = undefined;
          wake = undefined;
        }
      }
    }
  } finally {
    clearTimeout(timer);
    eventSource.removeEventListener('message', message);
    eventSource.removeEventListener('attachment', message);
    eventSource.removeEventListener('complete', complete);
    eventSource.removeEventListener('error', error);
    signal?.removeEventListener('abort', abort);
    messages.length = 0;
    eventSource.close();
  }
}
