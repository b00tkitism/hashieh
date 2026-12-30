import { describe, expect, test } from 'vitest';

import { pluginAIError, pluginTextStream } from './plugin-stream';

class Source extends EventTarget {
  readyState = 1;
  closed = 0;
  listeners = 0;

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
    this.closed++;
    this.readyState = 2;
  }

  send(type: string, value?: unknown) {
    this.dispatchEvent(
      new MessageEvent(type, {
        data: value === undefined ? undefined : JSON.stringify(value),
      })
    );
  }

  stream(signal = new AbortController().signal, limit = 100) {
    return pluginTextStream(this as unknown as EventSource, signal, limit);
  }
}

describe('plugin completion protocol', () => {
  test('drains queued text on explicit completion and excludes reasoning/tools/metadata', async () => {
    const source = new Source();
    const iterator = source.stream();
    const pending = iterator.next();
    source.send('message', {
      type: 'reasoning',
      textDelta: 'private analysis',
    });
    source.send('message', { type: 'tool-call', args: { secret: true } });
    source.send('message', { type: 'text-delta', textDelta: 'one' });
    source.send('message', { type: 'text-delta', textDelta: 'two' });
    source.send('complete', { version: 1 });
    expect(await pending).toEqual({ value: 'one', done: false });
    expect(await iterator.next()).toEqual({ value: 'two', done: false });
    expect(await iterator.next()).toEqual({ value: undefined, done: true });
    expect(source.listeners).toBe(0);
    expect(source.closed).toBeGreaterThan(0);
  });

  test('a ping is an empty text, unless text is waiting', async () => {
    const source = new Source();
    const iterator = source.stream();
    const pending = iterator.next();
    source.send('ping');
    expect(await pending).toEqual({ value: '', done: false });
    source.send('message', { type: 'text-delta', textDelta: 'one' });
    source.send('ping');
    source.send('complete', { version: 1 });
    expect(await iterator.next()).toEqual({ value: 'one', done: false });
    expect((await iterator.next()).done).toBe(true);
    expect(source.listeners).toBe(0);
  });

  test('an unexplained disconnect rejects partial output rather than completing', async () => {
    const source = new Source();
    const iterator = source.stream();
    const first = iterator.next();
    source.send('message', { type: 'text-delta', textDelta: 'partial' });
    expect((await first).value).toBe('partial');
    const last = iterator.next();
    source.send('error');
    await expect(last).rejects.toMatchObject({
      name: 'AIError',
      code: 'transport',
    });
    expect(source.listeners).toBe(0);
  });

  test('abort wakes a pending wait immediately and removes listeners', async () => {
    const controller = new AbortController();
    const source = new Source();
    const iterator = source.stream(controller.signal);
    const pending = iterator.next();
    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: 'cancelled' });
    expect(source.listeners).toBe(0);
    const aborted = new Source();
    await expect(
      aborted.stream(controller.signal).next()
    ).rejects.toMatchObject({ code: 'cancelled' });
    expect(aborted.listeners).toBe(0);
  });

  test('iterator close releases a paused stream', async () => {
    const source = new Source();
    const iterator = source.stream();
    const pending = iterator.next();
    source.send('message', { type: 'text-delta', textDelta: 'draft' });
    await pending;
    await iterator.return(undefined);
    expect(source.listeners).toBe(0);
    expect(source.readyState).toBe(2);
  });

  test('malformed, oversized and incompatible completion events fail closed', async () => {
    for (const [type, value, code] of [
      ['message', null, 'provider'],
      ['message', { type: 'text-delta', textDelta: 1 }, 'provider'],
      [
        'message',
        { type: 'text-delta', textDelta: 'x'.repeat(101) },
        'limit_exceeded',
      ],
      [
        'message',
        { type: 'reasoning', textDelta: 'x'.repeat(131_072) },
        'limit_exceeded',
      ],
      ['complete', { version: 2 }, 'provider'],
      ['complete', null, 'provider'],
      ['complete', { version: 1, data: 'a'.repeat(129) }, 'limit_exceeded'],
      ['error', { message: 'a'.repeat(131_072) }, 'limit_exceeded'],
    ] as const) {
      const source = new Source();
      const pending = source.stream().next();
      source.send(type, value);
      await expect(pending).rejects.toMatchObject({ code });
      expect(source.listeners).toBe(0);
    }
    const source = new Source();
    const pending = source.stream().next();
    source.dispatchEvent(new MessageEvent('message', { data: '{' }));
    await expect(pending).rejects.toMatchObject({ code: 'provider' });
  });

  test('only a whole answer completes, and older servers cannot tell', async () => {
    for (const [finishReason, code] of [
      ['stop', undefined],
      [undefined, undefined],
      ['length', 'limit_exceeded'],
      ['filtered', 'filtered'],
      ['interrupted', 'provider'],
      ['a later reason', 'provider'],
      [null, 'provider'],
    ] as const) {
      const source = new Source();
      const iterator = source.stream();
      const first = iterator.next();
      source.send('message', { type: 'text-delta', textDelta: 'half' });
      expect((await first).value).toBe('half');
      const last = iterator.next();
      source.send('complete', { version: 1, finishReason });
      if (code) await expect(last).rejects.toMatchObject({ code });
      else expect(await last).toEqual({ value: undefined, done: true });
      expect(source.listeners).toBe(0);
    }
  });

  test('an answer without text never completes', async () => {
    for (const [finishReason, code] of [
      ['stop', 'provider'],
      [undefined, 'provider'],
      ['filtered', 'filtered'],
    ] as const) {
      const source = new Source();
      const pending = source.stream().next();
      source.send('message', { type: 'reasoning', textDelta: 'thinking' });
      source.send('message', { type: 'text-delta', textDelta: '' });
      source.send('complete', { version: 1, finishReason });
      await expect(pending).rejects.toMatchObject({ code });
      expect(source.listeners).toBe(0);
    }
  });

  test('error events expose classified codes without provider content', async () => {
    for (const [status, code] of [
      [401, 'permission_denied'],
      [403, 'permission_denied'],
      [402, 'quota'],
      [429, 'rate_limited'],
      [404, 'unavailable'],
      [408, 'timeout'],
      [500, 'provider'],
    ] as const) {
      const source = new Source();
      const pending = source.stream().next();
      source.send('error', { status, message: 'secret provider content' });
      await expect(pending).rejects.toMatchObject({
        code,
        message: 'AI request could not be completed.',
      });
      expect(source.listeners).toBe(0);
    }
    expect(pluginAIError(new DOMException('secret', 'AbortError')).code).toBe(
      'cancelled'
    );
    expect(pluginAIError({ type: 'PaymentRequired' }).code).toBe('quota');
    expect(pluginAIError({ status: 504, type: 'NETWORK_ERROR' }).code).toBe(
      'transport'
    );
  });

  test('unconsumed queues and ignored-event floods are bounded', async () => {
    const source = new Source();
    const iterator = source.stream(undefined, 20_000);
    const pending = iterator.next();
    for (let count = 0; count <= 4096; count++) {
      source.send('message', { type: 'text-delta', textDelta: 'a' });
    }
    await expect(pending).rejects.toMatchObject({ code: 'limit_exceeded' });
    const ignored = new Source();
    const waiting = ignored.stream().next();
    for (let count = 0; count <= 10_000; count++) {
      ignored.send('message', { type: 'ignored' });
    }
    await expect(waiting).rejects.toMatchObject({ code: 'limit_exceeded' });
  });
});
