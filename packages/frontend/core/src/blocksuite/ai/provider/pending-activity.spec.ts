/**
 * @vitest-environment happy-dom
 */
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

vi.unstubAllGlobals();

type Waiting = { isShared: boolean; run: (lock: object) => void };

/** The part of the browser's Web Locks that tabs of one browser share. */
class Locks {
  private readonly held = new Map<string, number>();
  private readonly waiting = new Map<string, Waiting[]>();

  request(
    name: string,
    ...values: [unknown] | [{ mode?: string; ifAvailable?: boolean }, unknown]
  ) {
    const callback = values.at(-1) as (lock: object | null) => unknown;
    const options = (values.length > 1 ? values[0] : {}) as {
      mode?: string;
      ifAvailable?: boolean;
    };
    const isShared = options.mode === 'shared';
    const { promise, resolve, reject } = Promise.withResolvers<unknown>();
    const run = async (lock: object | null) => {
      try {
        resolve(await callback(lock));
      } catch (error) {
        reject(error);
      }
      if (lock) this.release(name);
    };
    const count = this.held.get(name) ?? 0;
    if (count === 0 || (isShared && count < 0)) {
      this.held.set(name, isShared ? count - 1 : 1);
      void Promise.resolve({}).then(run);
    } else if (options.ifAvailable) void run(null);
    else
      this.waiting.set(name, [
        ...(this.waiting.get(name) ?? []),
        { isShared, run },
      ]);
    return promise;
  }

  release(name: string) {
    const count = this.held.get(name) ?? 0;
    this.held.set(name, count > 0 ? 0 : count + 1);
    const next = this.held.get(name) === 0 && this.waiting.get(name)?.shift();
    if (!next) return;
    this.held.set(name, next.isShared ? -1 : 1);
    next.run({});
  }
}

const host = {};
const holder = {};

/** A module of its own, as another tab has. */
async function tab() {
  vi.resetModules();
  return (await import('./pending-activity')).pendingActivity;
}

let locks: Locks;
beforeEach(() => {
  locks = new Locks();
  vi.stubGlobal('navigator', { locks });
});
afterEach(() => vi.unstubAllGlobals());

test('another tab knows about a question until it is sent, and at once when the tab is gone', async () => {
  const [first, second] = [await tab(), await tab()];
  first.prepare('question', host);
  expect(first.isElsewhere('question')).toBe(false);
  // Not known yet, so nothing is offered.
  expect(second.isElsewhere('question')).toBe(true);
  await new Promise(resolve => setTimeout(resolve));
  expect(second.isElsewhere('question')).toBe(true);
  first.announce('question', host);
  expect(first.hold('question', holder, host)).toBe(true);
  expect(first.start('question', holder)).toBe(true);
  await new Promise(resolve => setTimeout(resolve));
  expect(second.isElsewhere('question')).toBe(true);
  const changed = vi.fn();
  second.watch(changed);
  // The browser does the same when a tab crashes.
  first.end('question');
  await vi.waitFor(() => expect(changed).toHaveBeenCalled());
  expect(second.isElsewhere('question')).toBe(false);
});

test('a duplicated tab leaves a failed question to the chat that shows it', async () => {
  const [original, copy] = [await tab(), await tab()];
  let isShown = true;
  original.prepare('question', host);
  original.announce('question', host);
  original.hold('question', holder, host);
  original.start('question', holder);
  original.show('question', () => isShown);
  original.end('question');
  expect(original.isShown('question')).toBe(true);
  copy.isElsewhere('question');
  await new Promise(resolve => setTimeout(resolve));
  expect(copy.isElsewhere('question')).toBe(true);
  isShown = false;
  expect(original.isShown('question')).toBe(false);
  await vi.waitFor(() => expect(copy.isElsewhere('question')).toBe(false));
});

test('a question that another tab sends later is noticed with the next change', async () => {
  const [first, second] = [await tab(), await tab()];
  second.isElsewhere('question');
  await vi.waitFor(() => expect(second.isElsewhere('question')).toBe(false));
  first.announce('question', host);
  second.recheck(['question']);
  await vi.waitFor(() => expect(second.isElsewhere('question')).toBe(true));
  second.recheck([]);
  first.end('question');
});

test('without locks a question is shown', async () => {
  vi.stubGlobal('navigator', {});
  const activity = await tab();
  expect(activity.isElsewhere('question')).toBe(false);
});
