import { afterEach, describe, expect, test, vi } from 'vitest';

import { handleError } from '../runtime/request/copilot-client';
import { GeneralNetworkError, RequestTimeoutError } from './error';
import { toTextStream } from './event-source';

vi.mock('../runtime/request/copilot-client', () => ({
  handleError: vi.fn(() => new GeneralNetworkError('AI request failed.')),
}));

class Source extends EventTarget {
  readyState = 1;
  listeners = 0;
  onClose?: () => void;

  override addEventListener(
    ...args: Parameters<EventTarget['addEventListener']>
  ) {
    this.listeners++;
    super.addEventListener(...args);
  }

  override removeEventListener(
    ...args: Parameters<EventTarget['removeEventListener']>
  ) {
    this.listeners--;
    super.removeEventListener(...args);
  }

  close() {
    this.readyState = 2;
    this.onClose?.();
  }

  send(type: string, data?: unknown) {
    this.dispatchEvent(new MessageEvent(type, { data }));
  }

  stream(options: Parameters<typeof toTextStream>[1] = {}) {
    return toTextStream(this as unknown as EventSource, options)[
      Symbol.asyncIterator
    ]();
  }
}

afterEach(() => {
  vi.clearAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('chat stream completion protocol', () => {
  test('drains queued messages and attachments before explicit completion', async () => {
    vi.stubGlobal('EventSource', { CLOSED: 2 });
    const source = new Source();
    const iterator = source.stream();
    const first = iterator.next();
    source.send('message', 'first');
    source.send('attachment', 'image');
    source.send('message', 'last');
    source.send('complete', JSON.stringify({ version: 1 }));
    source.send('error');
    expect(await first).toEqual({
      value: { type: 'message', data: 'first' },
      done: false,
    });
    expect(await iterator.next()).toEqual({
      value: { type: 'attachment', data: 'image' },
      done: false,
    });
    expect(await iterator.next()).toEqual({
      value: { type: 'message', data: 'last' },
      done: false,
    });
    expect(await iterator.next()).toEqual({ value: undefined, done: true });
    expect(source.listeners).toBe(0);
  });

  test.each(['empty', 'partial', 'already closed'])(
    '%s disconnect does not become a successful answer',
    async mode => {
      vi.stubGlobal('EventSource', { CLOSED: 2 });
      const source = new Source();
      const iterator = source.stream();
      if (mode === 'already closed') source.close();
      if (mode === 'partial') {
        const first = iterator.next();
        source.send('message', 'partial answer');
        expect((await first).value).toEqual({
          type: 'message',
          data: 'partial answer',
        });
      }
      const last = iterator.next();
      source.send('error');
      await expect(last).rejects.toBeInstanceOf(GeneralNetworkError);
      expect(source.listeners).toBe(0);
    }
  );

  test('abort wakes a pending wait without a network event or timeout', async () => {
    vi.stubGlobal('EventSource', { CLOSED: 2 });
    const controller = new AbortController();
    const source = new Source();
    const iterator = source.stream({ signal: controller.signal });
    const pending = iterator.next();
    controller.abort();
    const outcome = await Promise.race([
      pending,
      new Promise(resolve => setTimeout(() => resolve('stalled'), 50)),
    ]);
    source.send('error');
    await pending;
    expect(outcome).toEqual({ value: undefined, done: true });
    expect(source.listeners).toBe(0);
  });

  test('explicit empty completion owns reentrant and later terminal events', async () => {
    const source = new Source();
    source.onClose = () => source.send('error');
    const pending = source.stream().next();
    source.send('complete', JSON.stringify({ version: 1 }));
    source.send('complete', '{');
    source.send('message', 'late');
    expect(await pending).toEqual({ value: undefined, done: true });
    expect(source.listeners).toBe(0);
  });

  test('a server error while the consumer is paused cannot become successful completion', async () => {
    const source = new Source();
    const iterator = source.stream();
    const first = iterator.next();
    source.send('message', 'partial');
    await first;
    source.onClose = () =>
      source.send('complete', JSON.stringify({ version: 1 }));
    source.send('message', 'unconfirmed');
    source.send('error', JSON.stringify({ status: 402 }));
    await expect(iterator.next()).rejects.toThrow('AI request failed.');
    expect(handleError).toHaveBeenCalledExactlyOnceWith({ status: 402 });
    expect(source.listeners).toBe(0);
  });

  test.each([
    undefined,
    null,
    1,
    '',
    '{',
    'null',
    '{}',
    '{"version":2}',
    JSON.stringify({ version: 1, extra: 'a'.repeat(129) }),
  ])('invalid completion %j fails closed', async data => {
    const source = new Source();
    const pending = source.stream().next();
    source.send('complete', data);
    await expect(pending).rejects.toBeInstanceOf(GeneralNetworkError);
    expect(source.listeners).toBe(0);
  });

  test.each([undefined, null, 1, '{', 'a'.repeat(131_073)])(
    'malformed error payload cannot leave a pending iterator',
    async data => {
      const source = new Source();
      const pending = source.stream().next();
      source.send('error', data);
      await expect(pending).rejects.toThrow(
        'AI response was interrupted before completion.'
      );
      expect(handleError).not.toHaveBeenCalled();
      expect(source.listeners).toBe(0);
    }
  );

  test('error classification failure still terminates without leaking the payload', async () => {
    vi.mocked(handleError).mockImplementationOnce(() => {
      throw new Error('private provider response');
    });
    const source = new Source();
    const pending = source.stream().next();
    source.send('error', JSON.stringify({ status: 500 }));
    await expect(pending).rejects.toThrow(
      'AI response was interrupted before completion.'
    );
    expect(source.listeners).toBe(0);
  });

  test('an idle timeout releases its timer, stream and listeners', async () => {
    vi.useFakeTimers();
    const source = new Source();
    const pending = source.stream({ timeout: 50 }).next();
    const rejected =
      expect(pending).rejects.toBeInstanceOf(RequestTimeoutError);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(50);
    await rejected;
    expect(vi.getTimerCount()).toBe(0);
    expect(source.readyState).toBe(2);
    expect(source.listeners).toBe(0);
  });

  test('progress clears stale timers and completion removes the current one', async () => {
    vi.useFakeTimers();
    const source = new Source();
    const iterator = source.stream({ timeout: 50 });
    const first = iterator.next();
    await vi.advanceTimersByTimeAsync(40);
    source.send('message', 'progress');
    await first;
    expect(vi.getTimerCount()).toBe(0);
    const last = iterator.next();
    await vi.advanceTimersByTimeAsync(40);
    source.send('complete', JSON.stringify({ version: 1 }));
    expect(await last).toEqual({ value: undefined, done: true });
    expect(vi.getTimerCount()).toBe(0);
    expect(source.listeners).toBe(0);
  });

  test('already aborted and paused iterators discard queued data and release resources', async () => {
    for (const alreadyAborted of [true, false]) {
      const controller = new AbortController();
      const removed = vi.spyOn(controller.signal, 'removeEventListener');
      const source = new Source();
      if (alreadyAborted) controller.abort();
      const iterator = source.stream({ signal: controller.signal });
      if (!alreadyAborted) {
        const first = iterator.next();
        source.send('message', 'first');
        source.send('message', 'queued');
        await first;
        controller.abort();
      }
      expect(await iterator.next()).toEqual({ value: undefined, done: true });
      expect(source.listeners).toBe(0);
      expect(source.readyState).toBe(2);
      expect(removed).toHaveBeenCalledExactlyOnceWith(
        'abort',
        expect.any(Function)
      );
    }
  });

  test('consumer return releases the paused stream and abort listener', async () => {
    const controller = new AbortController();
    const removed = vi.spyOn(controller.signal, 'removeEventListener');
    const source = new Source();
    const iterator = source.stream({ signal: controller.signal });
    const first = iterator.next();
    source.send('message', 'first');
    await first;
    await iterator.return(undefined);
    expect(source.listeners).toBe(0);
    expect(source.readyState).toBe(2);
    expect(removed).toHaveBeenCalledExactlyOnceWith(
      'abort',
      expect.any(Function)
    );
  });

  test.each(['event count', 'buffer size', 'invalid data'])(
    '%s violations fail rather than retaining unbounded response data',
    async limit => {
      const source = new Source();
      const pending = source.stream().next();
      if (limit === 'event count') {
        for (let count = 0; count <= 4096; count++) source.send('message', 'a');
      } else {
        source.send(
          'message',
          limit === 'buffer size' ? 'a'.repeat(4 * 1024 * 1024 + 1) : 1
        );
      }
      await expect(pending).rejects.toBeInstanceOf(GeneralNetworkError);
      expect(source.listeners).toBe(0);
    }
  );
});
