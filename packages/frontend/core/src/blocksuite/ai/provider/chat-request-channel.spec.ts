/**
 * @vitest-environment happy-dom
 */
import { BehaviorSubject } from 'rxjs';
import { afterEach, expect, test, vi } from 'vitest';

import { setAIRequestService } from '../runtime/request/provider';
import type { AIRequestService } from '../runtime/request/service';
import type { AIChatParams, AIUserInfo } from './ai-provider';
import { AIChatRequestChannel } from './chat-request-channel';

const channels = new Set<AIChatRequestChannel<AIChatParams>>();

function setup() {
  const account = new BehaviorSubject<AIUserInfo | null>({
    id: 'account-a',
    email: 'account@example.invalid',
    name: 'Account',
    avatarUrl: null,
  });
  const provider = {} as AIRequestService;
  setAIRequestService(provider, 'workspace-a');
  const channel = new AIChatRequestChannel<AIChatParams>(account);
  channels.add(channel);
  const host = {
    isConnected: true,
    store: { id: 'doc-a', workspace: { id: 'workspace-a' } },
  };
  const params = {
    host: host as unknown as AIChatParams['host'],
    input: 'original',
  };
  channel.next(params);
  const request = channel.value!;
  const scope = channel.capture(request)!;
  return { channel, account, provider, host, params, request, scope };
}

afterEach(() => {
  for (const channel of channels) {
    if (!channel.closed) channel.complete();
  }
  channels.clear();
  setAIRequestService(null);
  vi.useRealTimers();
});

test.each(['complete', 'error', 'unsubscribe'] as const)(
  '%s owns termination even when cleanup reenters another terminal method',
  action => {
    vi.useFakeTimers();
    for (const phase of ['abort', 'notification'] as const) {
      for (const nested of ['complete', 'error', 'unsubscribe'] as const) {
        const { channel, account, scope } = setup();
        const completed = vi.fn();
        const failed = vi.fn();
        const failure = new Error('Original terminal error');
        let reentered = false;
        let nullNotifications = 0;
        const reenter = () => {
          if (reentered) return;
          reentered = true;
          if (nested === 'error') channel.error(new Error('Nested error'));
          else channel[nested]();
        };
        channel.subscribe({
          next: value => {
            if (value !== null) return;
            nullNotifications++;
            if (phase === 'notification') reenter();
          },
          complete: completed,
          error: failed,
        });
        if (phase === 'abort')
          scope.signal.addEventListener('abort', reenter, { once: true });
        expect(() => {
          if (action === 'error') channel.error(failure);
          else channel[action]();
        }).not.toThrow();
        expect(reentered).toBe(true);
        expect(nullNotifications).toBe(1);
        expect(completed).toHaveBeenCalledTimes(action === 'complete' ? 1 : 0);
        expect(failed).toHaveBeenCalledTimes(action === 'error' ? 1 : 0);
        if (action === 'error') expect(failed).toHaveBeenCalledWith(failure);
        expect(channel.closed).toBe(action === 'unsubscribe');
        expect(scope.signal.aborted).toBe(true);
        expect(scope.isCurrent()).toBe(false);
        expect(account.observers).toHaveLength(0);
        expect(vi.getTimerCount()).toBe(0);
        channel.unsubscribe();
        expect(channel.closed).toBe(true);
      }
    }
  }
);

test('one target consumes replay without invalidating the in-flight delivery scope', () => {
  const { channel, request, scope } = setup();
  const delivered: (AIChatParams | null)[] = [];
  const subscriber = channel.subscribe(value => delivered.push(value));
  expect(channel.consume({ ...request })).toBe(false);
  expect(channel.value).toBe(request);
  expect(channel.consume(request)).toBe(true);
  expect(channel.consume(request)).toBe(false);
  expect(channel.value).toBeNull();
  expect(scope.isCurrent()).toBe(true);
  expect(scope.signal.aborted).toBe(false);
  expect(delivered).toEqual([request, null]);
  subscriber.unsubscribe();
});

test('request identity is immutable and survives transfer and adoption', () => {
  const { channel, request, host, params } = setup();
  const identity = request.pendingRequest;
  expect(identity?.id).toBeTypeOf('string');
  expect(Object.isFrozen(identity)).toBe(true);
  expect(channel.transfer(request, {})).toBe(true);
  expect(channel.value?.pendingRequest).toBe(identity);
  expect(channel.adopt(channel.value!, { ...host } as never)).toBe(true);
  expect(channel.value?.pendingRequest).toBe(identity);
  channel.next(params);
  expect(channel.value?.pendingRequest?.id).not.toBe(identity?.id);
});

test('preparation revokes the old request without exposing incomplete context', () => {
  const { channel, params, scope, account } = setup();
  const delivered: (AIChatParams | null)[] = [];
  const subscription = channel.subscribe(value => delivered.push(value));
  delivered.length = 0;
  const prepared = channel.prepare({ ...params, input: 'preparing' })!;
  expect(scope.signal.aborted).toBe(true);
  expect(channel.value).toBeNull();
  expect(delivered).toEqual([null]);
  expect(prepared.isCurrent()).toBe(true);
  expect(channel.consume(prepared.request)).toBe(false);
  prepared.cancel();
  expect(prepared.signal.aborted).toBe(true);
  expect(account.observers).toHaveLength(0);
  subscription.unsubscribe();
});

test.each(['prepare', 'next'] as const)(
  '%s refuses invalid sources without cancelling an existing valid request',
  action => {
    const { channel, params, request, scope, account } = setup();
    const delivered: (AIChatParams | null)[] = [];
    const subscription = channel.subscribe(value => delivered.push(value));
    delivered.length = 0;
    for (const reason of ['detached', 'different-workspace'] as const) {
      const host = {
        isConnected: reason !== 'detached',
        store: {
          id: 'other-doc',
          workspace: {
            id:
              reason === 'different-workspace' ? 'workspace-b' : 'workspace-a',
          },
        },
      } as unknown as AIChatParams['host'];
      expect(channel[action]({ ...params, host })).toBeUndefined();
      expect(channel.value).toBe(request);
      expect(channel.capture(request)).toBe(scope);
      expect(scope.signal.aborted).toBe(false);
      expect(delivered).toEqual([]);
      expect(account.observers).toHaveLength(1);
    }
    subscription.unsubscribe();
  }
);

test('a newer request published during preparation reset wins without retaining stale monitors', () => {
  const { channel, params, account } = setup();
  let reentered = false;
  const subscription = channel.subscribe(value => {
    if (value !== null || reentered) return;
    reentered = true;
    channel.next({ ...params, input: 'newest' });
  });
  expect(channel.prepare({ ...params, input: 'obsolete' })).toBeUndefined();
  expect(channel.value?.input).toBe('newest');
  expect(account.observers).toHaveLength(1);
  subscription.unsubscribe();
});

test('request values and host identity are captured before old cancellation callbacks run', () => {
  const { channel, params, scope } = setup();
  const replacement = {
    ...params,
    input: 'original',
    context: { docs: ['original-doc'] },
  };
  scope.signal.addEventListener('abort', () => {
    replacement.input = 'mutated';
    replacement.context.docs.push('later-doc');
  });
  channel.next(replacement);
  expect(channel.value).toMatchObject({
    input: 'original',
    context: { docs: ['original-doc'] },
  });
  const current = channel.capture(channel.value!)!;
  current.signal.addEventListener('abort', () => {
    (params.host.store as { id: string }).id = 'different-doc';
  });
  expect(channel.prepare(params)).toBeUndefined();
  expect(channel.value).toBeNull();
});

test.each([
  'account',
  'account-aba',
  'provider',
  'provider-aba',
  'workspace',
  'clear',
  'supersede',
  'complete',
  'unsubscribe',
] as const)(
  '%s cancels the exact request and releases its owner monitor',
  reason => {
    const { channel, account, provider, params, request, scope } = setup();
    if (reason === 'account' || reason === 'account-aba') {
      const previous = account.value;
      account.next({ ...previous!, id: 'account-b' });
      if (reason === 'account-aba') account.next(previous);
    } else if (reason === 'provider' || reason === 'provider-aba') {
      setAIRequestService({} as AIRequestService, 'workspace-a');
      if (reason === 'provider-aba')
        setAIRequestService(provider, 'workspace-a');
    } else if (reason === 'workspace')
      setAIRequestService(provider, 'workspace-b');
    else if (reason === 'clear') channel.next(null);
    else if (reason === 'supersede')
      channel.next({ ...params, input: 'newer' });
    else if (reason === 'complete') channel.complete();
    else channel.unsubscribe();
    expect(scope.signal.aborted).toBe(true);
    expect(scope.isCurrent()).toBe(false);
    expect(channel.capture(request)).toBeUndefined();
    expect(account.observers).toHaveLength(reason === 'supersede' ? 1 : 0);
    if (reason === 'supersede') expect(channel.value?.input).toBe('newer');
    else if (reason !== 'unsubscribe') expect(channel.value).toBeNull();
  }
);

test.each(['detach', 'document', 'store', 'workspace'] as const)(
  'source %s changes cannot reuse a retained request',
  reason => {
    const { channel, request, scope, host } = setup();
    if (reason === 'detach') host.isConnected = false;
    else if (reason === 'document') host.store.id = 'doc-b';
    else if (reason === 'store') host.store = { ...host.store };
    else host.store.workspace.id = 'workspace-b';
    expect(channel.capture(request)).toBeUndefined();
    expect(scope.signal.aborted).toBe(true);
    expect(channel.value).toBeNull();
  }
);

test('same-account profile and same-provider notifications retain the request', () => {
  const { channel, request, account, provider, scope } = setup();
  account.next({ ...account.value!, name: 'Updated profile' });
  setAIRequestService(provider, 'workspace-a');
  expect(channel.capture(request)).toBe(scope);
  expect(scope.signal.aborted).toBe(false);
});

test('queued content is copied before a publisher can mutate its input arrays', () => {
  const { channel, params } = setup();
  const context = {
    docs: ['selected-doc'],
    images: [new File(['image'], 'selected.png')],
    attachments: [{ sourceId: 'original', name: 'file.txt' }],
    quote: 'original quote',
  };
  channel.next({ ...params, context });
  context.docs.push('later-doc');
  context.images.length = 0;
  context.attachments[0].sourceId = 'different';
  context.quote = 'changed quote';
  expect(channel.value?.context).toMatchObject({
    docs: ['selected-doc'],
    attachments: [{ sourceId: 'original', name: 'file.txt' }],
    quote: 'original quote',
  });
  expect(channel.value?.context?.images).toHaveLength(1);
});

test('expiration uses elapsed time and releases both queued and consumed requests', () => {
  vi.useFakeTimers({
    toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'],
  });
  for (const consumed of [false, true]) {
    const { channel, request, account, scope } = setup();
    if (consumed) channel.consume(request);
    vi.setSystemTime(Date.now() + 86_400_000);
    expect(channel.capture(request)).toBe(scope);
    vi.advanceTimersByTime(29_999);
    expect(scope.isCurrent()).toBe(true);
    vi.advanceTimersByTime(1);
    expect(scope.signal.aborted).toBe(true);
    expect(channel.value).toBeNull();
    expect(account.observers).toHaveLength(0);
  }
});

test('a request from a detached or different-workspace source is not published', () => {
  const { channel, params, host } = setup();
  const listener = vi.fn();
  channel.next(null);
  channel.subscribe(listener);
  host.isConnected = false;
  channel.next(params);
  host.isConnected = true;
  host.store.workspace.id = 'workspace-b';
  channel.next(params);
  expect(listener.mock.calls.every(([request]) => request === null)).toBe(true);
  expect(channel.value).toBeNull();
});

test('reentrant cancellation cannot overwrite a newer request', () => {
  const { channel, params, scope } = setup();
  scope.signal.addEventListener(
    'abort',
    () => channel.next({ ...params, input: 'newest' }),
    { once: true }
  );
  channel.next({ ...params, input: 'obsolete replacement' });
  expect(channel.value?.input).toBe('newest');
  expect(channel.capture(channel.value!)?.isCurrent()).toBe(true);
});

test('a superseded callback cannot consume a newer queued request', () => {
  const { channel, params, request } = setup();
  channel.next({ ...params, input: 'newer' });
  expect(channel.consume(request)).toBe(false);
  expect(channel.value?.input).toBe('newer');
});

test('cancellation that changes the account cannot retag incoming content for the new owner', () => {
  const { channel, params, account, scope } = setup();
  scope.signal.addEventListener(
    'abort',
    () => account.next({ ...account.value!, id: 'account-b' }),
    { once: true }
  );
  channel.next({ ...params, input: 'belongs to account-a' });
  expect(channel.value).toBeNull();
  expect(account.observers).toHaveLength(0);
});

test.each(['complete', 'unsubscribe', 'error'] as const)(
  '%s refuses reentrant publication and releases all request resources',
  action => {
    vi.useFakeTimers();
    const { channel, params, account, scope } = setup();
    channel.subscribe({ error: vi.fn() });
    scope.signal.addEventListener('abort', () => channel.next(params), {
      once: true,
    });
    if (action === 'error') channel.error(new Error('Closed'));
    else channel[action]();
    expect(account.observers).toHaveLength(0);
    expect(scope.signal.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  }
);

test('handoff does not extend expiry or permit a second transfer', () => {
  vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
  const { channel, request, params, host, scope } = setup();
  vi.advanceTimersByTime(29_000);
  expect(channel.transfer(request, { quote: 'source' })).toBe(true);
  host.isConnected = false;
  const target = {
    ...host,
    isConnected: true,
  } as unknown as AIChatParams['host'];
  expect(channel.adopt(channel.value!, target)).toBe(true);
  expect(channel.transfer(channel.value!, {})).toBe(false);
  expect(channel.value?.host).not.toBe(params.host);
  vi.advanceTimersByTime(1_000);
  expect(scope.signal.aborted).toBe(true);
  expect(channel.value).toBeNull();
});
