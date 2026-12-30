import { effect } from '@preact/signals-core';
import { Framework } from '@toeverything/infra';
import { BehaviorSubject, EMPTY, Subject } from 'rxjs';
import { afterEach, describe, expect, test, vi } from 'vitest';

import { AIModelService } from './models';

const services = new Set<AIModelService>();
const storedKey = (workspaceId: string, routeId: string) =>
  `AIManagedRouteTarget:v2:${JSON.stringify([null, null, 'account-1', workspaceId, routeId])}`;
const account = () =>
  new BehaviorSubject<{ id: string } | null>({ id: 'account-1' });
const response = (id = 'model-a') => ({
  currentUser: {
    copilot: {
      routeOptions: {
        choices: [{ id, displayName: 'Model A', available: true }],
      },
    },
  },
});

function setup(
  server: { id?: string; baseUrl?: string } = {},
  values = new Map<string, unknown>()
) {
  const account$ = account();
  const subscriptions = new Subject<void>();
  const gql = vi.fn();
  const framework = new Framework();
  framework.service(
    AIModelService,
    () =>
      new AIModelService(
        {
          globalState: {
            get: (key: string) => values.get(key),
            set: (key: string, value: unknown) => values.set(key, value),
          },
        } as never,
        { gql } as never,
        { subscription: { ai$: subscriptions } } as never,
        { server: { ...server, account$ } } as never
      )
  );
  const service = framework.provider().get(AIModelService);
  services.add(service);
  return { service, account$, subscriptions, gql, values };
}

afterEach(() => {
  for (const service of services) service.dispose();
  services.clear();
  vi.restoreAllMocks();
});

describe('AIModelService', () => {
  test.each(['id', 'endpoint'] as const)(
    'saved choices do not cross server %s boundaries',
    async boundary => {
      const values = new Map<string, unknown>();
      const first = setup(
        { id: 'server-a', baseUrl: 'https://a.example.invalid' },
        values
      );
      const second = setup(
        {
          id: boundary === 'id' ? 'server-b' : 'server-a',
          baseUrl:
            boundary === 'endpoint'
              ? 'https://b.example.invalid'
              : 'https://a.example.invalid',
        },
        values
      );
      first.gql.mockResolvedValue(response());
      second.gql.mockResolvedValue(response());
      first.service.setScope('workspace-1', 'route-1');
      await vi.waitFor(() =>
        expect(first.service.loadState.value).toBe('ready')
      );
      first.service.setModel('model-a');
      second.service.setScope('workspace-1', 'route-1');
      await vi.waitFor(() =>
        expect(second.service.loadState.value).toBe('ready')
      );
      expect(second.service.modelId.value).toBeUndefined();
      second.service.resetModel();
      expect(first.service.getModel('workspace-1', 'route-1')).toBe('model-a');
    }
  );

  test('saved choices are account-owned and unattributed legacy choices stay untouched', async () => {
    const { service, account$, gql, values } = setup();
    gql.mockResolvedValue(response());
    values.set('AIManagedRouteTarget:workspace-1:route-1', 'legacy-model');
    service.setScope('workspace-1', 'route-1');
    await vi.waitFor(() => expect(service.loadState.value).toBe('ready'));
    expect(service.modelId.value).toBeUndefined();
    service.setModel('model-a');
    account$.next({ id: 'account-2' });
    await vi.waitFor(() => expect(service.loadState.value).toBe('ready'));
    expect(service.getModel('workspace-1', 'route-1')).toBeUndefined();
    expect(service.modelId.value).toBeUndefined();
    account$.next(null);
    service.resetModel();
    expect(service.getModel('workspace-1', 'route-1')).toBeUndefined();
    account$.next({ id: 'account-1' });
    await vi.waitFor(() => expect(service.modelId.value).toBe('model-a'));
    expect(values.get('AIManagedRouteTarget:workspace-1:route-1')).toBe(
      'legacy-model'
    );
  });

  test('same-account metadata retains choices while a failed load remains explicitly retryable', async () => {
    const { service, account$, gql, values } = setup();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    gql
      .mockRejectedValueOnce(new Error('Unavailable'))
      .mockResolvedValue(response());
    values.set(storedKey('workspace-1', 'route-1'), 'model-a');
    service.setScope('workspace-1', 'route-1');
    await vi.waitFor(() => expect(service.loadState.value).toBe('error'));
    expect(values.get(storedKey('workspace-1', 'route-1'))).toBe('model-a');
    service.revalidate();
    await vi.waitFor(() => expect(service.loadState.value).toBe('ready'));
    expect(service.modelId.value).toBe('model-a');
    const captured = service.captureScope();
    account$.next({ id: 'account-1' });
    expect(captured()).toBe(true);
    expect(gql).toHaveBeenCalledTimes(2);
  });

  test('an abort listener cannot start work that the superseded load later clears', async () => {
    const { service, gql } = setup();
    const pending = Promise.withResolvers<ReturnType<typeof response>>();
    gql.mockReturnValue(pending.promise);
    service.setScope('workspace-1', 'route-1');
    (gql.mock.calls[0][0].signal as AbortSignal).addEventListener(
      'abort',
      () => service.setScope('workspace-3', 'route-3'),
      { once: true }
    );
    service.setScope('workspace-2', 'route-2');
    expect(
      gql.mock.calls.map(([options]) => options.variables.promptName)
    ).toEqual(['route-1', 'route-3']);
    pending.resolve(response());
    await vi.waitFor(() => expect(service.loadState.value).toBe('ready'));
  });

  test('a model subscriber changing scope prevents stale preference cleanup', async () => {
    const { service, gql, values } = setup();
    const pending = Promise.withResolvers<ReturnType<typeof response>>();
    gql.mockResolvedValueOnce(response()).mockReturnValueOnce(pending.promise);
    values.set(storedKey('workspace-1', 'route-1'), 'unavailable-model');
    const cleanup = effect(() => {
      if (service.models.value[0]?.id === 'model-a')
        service.setScope('workspace-2', 'route-2');
    });
    service.setScope('workspace-1', 'route-1');
    await vi.waitFor(() => expect(gql).toHaveBeenCalledTimes(2));
    expect(values.get(storedKey('workspace-1', 'route-1'))).toBe(
      'unavailable-model'
    );
    expect(service.models.value).toEqual([]);
    cleanup();
    service.dispose();
    pending.resolve(response());
  });

  test.each([
    'scope',
    'subscription',
    'account',
    'signout',
    'dispose',
  ] as const)(
    '%s invalidation aborts old model transport and rejects a late response',
    async reason => {
      const { service, account$, subscriptions, gql } = setup();
      const first = Promise.withResolvers<ReturnType<typeof response>>();
      const next = Promise.withResolvers<ReturnType<typeof response>>();
      gql.mockReturnValueOnce(first.promise).mockReturnValue(next.promise);
      service.setScope('workspace-1', 'route-1');
      const signal = gql.mock.calls[0][0].signal as AbortSignal | undefined;
      if (reason === 'scope') service.setScope('workspace-2', 'route-2');
      else if (reason === 'subscription') subscriptions.next();
      else if (reason === 'account') account$.next({ id: 'account-2' });
      else if (reason === 'signout') account$.next(null);
      else service.dispose();
      expect(signal?.aborted).toBe(true);
      first.resolve(response('obsolete-model'));
      await first.promise;
      await Promise.resolve();
      expect(service.models.value).toEqual([]);
      if (reason === 'signout' || reason === 'dispose') {
        expect(gql).toHaveBeenCalledOnce();
        expect(subscriptions.observers.length).toBe(
          reason === 'dispose' ? 0 : 1
        );
      } else {
        next.resolve(response('current-model'));
        await vi.waitFor(() =>
          expect(service.models.value[0]?.id).toBe('current-model')
        );
      }
    }
  );

  test('subscription refresh immediately removes stale choices and prevents selecting them', async () => {
    const { service, subscriptions, gql, values } = setup();
    const pending = Promise.withResolvers<ReturnType<typeof response>>();
    gql.mockResolvedValueOnce(response()).mockReturnValueOnce(pending.promise);
    service.setScope('workspace-1', 'route-1');
    await vi.waitFor(() => expect(service.models.value).toHaveLength(1));
    service.setModel('model-a');
    subscriptions.next();
    expect(service.models.value).toEqual([]);
    expect(service.modelId.value).toBeUndefined();
    service.setModel('model-a');
    expect(values.get(storedKey('workspace-1', 'route-1'))).toBe('model-a');
    service.dispose();
    pending.resolve(response());
  });

  test('disposed services cannot restart requests or change saved choices', async () => {
    const { service, gql, values } = setup();
    gql.mockResolvedValue(response());
    service.setScope('workspace-1', 'route-1');
    await vi.waitFor(() => expect(service.models.value).toHaveLength(1));
    service.dispose();
    const count = gql.mock.calls.length;
    service.setScope('workspace-2', 'route-2');
    service.setModel('model-a');
    service.resetModel();
    expect(gql).toHaveBeenCalledTimes(count);
    expect(values.size).toBe(0);
    expect(service.models.value).toEqual([]);
  });

  test('model-load diagnostics never include provider payloads', async () => {
    const { service, gql } = setup();
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    gql.mockRejectedValue(new Error('Private provider payload'));
    service.setScope('workspace-1', 'route-1');
    await vi.waitFor(() =>
      expect(
        error.mock.calls.length + warning.mock.calls.length
      ).toBeGreaterThan(0)
    );
    expect(error).not.toHaveBeenCalled();
    expect(warning).toHaveBeenCalledExactlyOnceWith(
      'AI model options could not be loaded.'
    );
  });

  test('clears the previous model while a new scope is loading', async () => {
    let resolveSecond: ((value: unknown) => void) | undefined;
    const gql = vi
      .fn()
      .mockResolvedValueOnce({
        currentUser: {
          copilot: {
            routeOptions: {
              choices: [
                {
                  id: 'model-a',
                  displayName: 'Model A',
                  available: true,
                },
              ],
            },
          },
        },
      })
      .mockImplementationOnce(
        () =>
          new Promise(resolve => {
            resolveSecond = resolve;
          })
      );
    const stored = new Map<string, unknown>();
    const framework = new Framework();
    framework.service(
      AIModelService,
      () =>
        new AIModelService(
          {
            globalState: {
              get: (key: string) => stored.get(key),
              set: (key: string, value: unknown) => stored.set(key, value),
            },
          } as never,
          { gql } as never,
          {
            subscription: { ai$: EMPTY },
          } as never,
          { server: { account$: account() } } as never
        )
    );
    const service = framework.provider().get(AIModelService);
    services.add(service);

    service.setScope('workspace-a', 'route-a');
    await vi.waitFor(() => expect(service.models.value).toHaveLength(1));
    service.setModel('model-a');

    service.setScope('workspace-b', 'route-b');
    expect(service.models.value).toEqual([]);
    expect(service.modelId.value).toBeUndefined();
    service.setModel('model-a');
    expect(stored.has(storedKey('workspace-b', 'route-b'))).toBe(false);

    resolveSecond?.({
      currentUser: { copilot: { routeOptions: { choices: [] } } },
    });
  });

  test('splits brand category and version across space and hyphen delimiters', async () => {
    const cases = [
      { displayName: 'GPT-6 Luna', category: 'GPT', version: '6 Luna' },
      { displayName: 'GPT-6.1 Terra', category: 'GPT', version: '6.1 Terra' },
      { displayName: 'GPT-5', category: 'GPT', version: '5' },
      {
        displayName: 'Claude Haiku 5.5',
        category: 'Claude',
        version: 'Haiku 5.5',
      },
      {
        displayName: 'Claude Sonnet 5.5',
        category: 'Claude',
        version: 'Sonnet 5.5',
      },
      {
        displayName: 'Gemini 4 Hydrogen',
        category: 'Gemini',
        version: '4 Hydrogen',
      },
      { displayName: 'Auto', category: 'Auto', version: '' },
    ];
    const gql = vi.fn().mockResolvedValueOnce({
      currentUser: {
        copilot: {
          routeOptions: {
            choices: cases.map((item, idx) => ({
              id: `model-${idx}`,
              displayName: item.displayName,
              available: true,
            })),
          },
        },
      },
    });
    const framework = new Framework();
    framework.service(
      AIModelService,
      () =>
        new AIModelService(
          {
            globalState: {
              get: () => undefined,
              set: () => {},
            },
          } as never,
          { gql } as never,
          {
            subscription: { ai$: EMPTY },
          } as never,
          { server: { account$: account() } } as never
        )
    );
    const service = framework.provider().get(AIModelService);
    services.add(service);

    service.setScope('workspace-a', 'route-a');
    await vi.waitFor(() =>
      expect(service.models.value).toHaveLength(cases.length)
    );

    expect(
      service.models.value.map(({ name, category, version }) => ({
        name,
        category,
        version,
      }))
    ).toEqual(
      cases.map(({ displayName, category, version }) => ({
        name: displayName,
        category,
        version,
      }))
    );
  });
});
