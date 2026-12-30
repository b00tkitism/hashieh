/** @vitest-environment happy-dom */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  APP_LEAVE_EVENT,
  type AppLeaveEventDetail,
  navigateApp,
  reloadApp,
} from './app-leave';
import { reloadWithoutWorker } from './lost-worker';

describe('reloadWithoutWorker & app-leave', () => {
  let reloadSpy: ReturnType<typeof vi.fn<() => void>>;

  beforeEach(() => {
    vi.useFakeTimers();
    sessionStorage.clear();
    reloadSpy = vi.fn<() => void>();
    vi.spyOn(location, 'reload').mockImplementation(reloadSpy);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: true, blob: async () => new Blob() }))
    );
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('reloads at epoch-0 and waits for affine:app-leave waitUntil before location.reload', async () => {
    vi.setSystemTime(5_000);
    const order: string[] = [];
    let releaseFlush!: () => void;
    const onLeave = (event: Event) => {
      order.push('app-leave');
      const detail = (event as CustomEvent<AppLeaveEventDetail>).detail;
      detail.waitUntil(
        new Promise<void>(resolve => {
          releaseFlush = () => {
            order.push('flush-done');
            resolve();
          };
        })
      );
    };
    reloadSpy.mockImplementation(() => {
      order.push('reload');
    });
    globalThis.addEventListener(APP_LEAVE_EVENT, onLeave);
    try {
      const worker = new EventTarget();
      reloadWithoutWorker(worker as Worker, '/worker.js');
      worker.dispatchEvent(new Event('error'));
      await vi.advanceTimersByTimeAsync(1_000);
      expect(order).toEqual(['app-leave']);
      expect(reloadSpy).not.toHaveBeenCalled();
      releaseFlush();
      await vi.advanceTimersByTimeAsync(0);
      expect(order).toEqual(['app-leave', 'flush-done', 'reload']);
    } finally {
      globalThis.removeEventListener(APP_LEAVE_EVENT, onLeave);
    }
  });

  it('does not reload again within 60s on a forward clock, but recovers after a backward clock jump', async () => {
    vi.setSystemTime(1_000_000);
    const failed = vi.fn();
    window.addEventListener('app-start-failed', failed);
    try {
      const worker = new EventTarget();
      reloadWithoutWorker(worker as Worker, '/worker.js');

      // First loss reloads and records reloadedAt = 1_001_000.
      worker.dispatchEvent(new Event('error'));
      await vi.advanceTimersByTimeAsync(1_000);
      expect(reloadSpy).toHaveBeenCalledTimes(1);
      expect(failed).not.toHaveBeenCalled();

      // Second loss 30s later is throttled.
      vi.setSystemTime(1_031_000);
      worker.dispatchEvent(new Event('error'));
      await vi.advanceTimersByTimeAsync(1_000);
      expect(reloadSpy).toHaveBeenCalledTimes(1);
      expect(failed).toHaveBeenCalledTimes(1);

      // Clock jumps backward below reloadedAt -> elapsed < 0 must NOT block recovery.
      vi.setSystemTime(900_000);
      worker.dispatchEvent(new Event('error'));
      await vi.advanceTimersByTimeAsync(1_000);
      expect(reloadSpy).toHaveBeenCalledTimes(2);
      expect(failed).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener('app-start-failed', failed);
    }
  });

  it('reloadApp and navigateApp run synchronously with no listeners and await waitUntil when registered', async () => {
    const go = vi.fn();
    const cases: [() => void, ReturnType<typeof vi.fn>][] = [
      [() => reloadApp(), reloadSpy],
      [() => navigateApp(go), go],
    ];
    for (const [trigger, spy] of cases) {
      trigger();
      expect(spy).toHaveBeenCalledTimes(1);

      let finish!: () => void;
      const onLeave = (event: Event) => {
        const detail = (event as CustomEvent<AppLeaveEventDetail>).detail;
        detail.waitUntil(new Promise<void>(resolve => (finish = resolve)));
        // A rejected promise must never prevent reload or navigation.
        detail.waitUntil(Promise.reject(new Error('ignore')));
      };
      globalThis.addEventListener(APP_LEAVE_EVENT, onLeave);
      try {
        trigger();
        expect(spy).toHaveBeenCalledTimes(1);
        finish();
        await vi.advanceTimersByTimeAsync(0);
        expect(spy).toHaveBeenCalledTimes(2);
      } finally {
        globalThis.removeEventListener(APP_LEAVE_EVENT, onLeave);
      }
    }
  });
});
