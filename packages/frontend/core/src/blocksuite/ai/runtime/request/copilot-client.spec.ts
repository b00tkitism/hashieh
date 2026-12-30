/**
 * @vitest-environment happy-dom
 */
import { UserFriendlyError } from '@affine/error';
import { gqlFetcherFactory } from '@affine/graphql';
import { describe, expect, test, vi } from 'vitest';

import {
  SelectedSourcesFailedError,
  SelectedSourcesLimitExceededError,
  SelectedSourcesProcessingError,
  SelectedSourcesUnavailableError,
} from '../../provider/error';
import { CopilotClient, Endpoint, resolveError } from './copilot-client';

describe('CopilotClient action streams', () => {
  test.each([
    ['server', 'key', 'key'],
    ['server', 'credit', 'credit'],
    ['affine_cloud', 'key', 'unavailable'],
    ['affine_cloud', 'limit', 'limit'],
  ])(
    'a failed provider of the %s with %s is told as %s',
    (provider, kind, reason) => {
      expect(
        resolveError({
          status: 500,
          type: 'INTERNAL_SERVER_ERROR',
          name: 'COPILOT_PROVIDER_SIDE_ERROR',
          message: 'private',
          data: { provider, kind, message: 'status 401' },
        })
      ).toMatchObject({ type: 'ProviderFailed', reason });
    }
  );

  test('a request without a connection is told apart from other failures', () => {
    const failed = (name: string) =>
      resolveError({ status: 504, type: name, name, message: 'failed' });
    expect(failed('NETWORK_ERROR')).toMatchObject({ disconnected: true });
    expect(failed('INTERNAL_SERVER_ERROR')).toMatchObject({
      disconnected: false,
    });
  });

  test('missing message responses fail without exposing response data', async () => {
    for (const response of [
      undefined,
      null,
      {},
      { private: 'response detail' },
    ]) {
      const client = new CopilotClient(
        vi.fn().mockResolvedValue(response),
        vi.fn()
      );
      await expect(
        client.createMessage({ sessionId: 'session', content: 'question' })
      ).rejects.toMatchObject({
        type: 'GeneralNetworkError',
        message: 'AI message could not be saved.',
      });
    }
  });

  const respond = (status: number, body: unknown) =>
    new CopilotClient(
      gqlFetcherFactory(
        '/graphql',
        vi.fn(async () => Response.json(body, { status }))
      ),
      vi.fn()
    );
  const message = { sessionId: 'session', messageId: 'message' };

  test.each([
    [true, 'withdrawn'],
    [false, 'accepted'],
  ] as const)('a withdrawal result of %s means %s', async (value, outcome) => {
    const gql = vi.fn().mockResolvedValue({ withdrawCopilotMessage: value });
    const signal = new AbortController().signal;
    await expect(
      new CopilotClient(gql, vi.fn()).withdrawMessage(message, signal)
    ).resolves.toBe(outcome);
    expect(gql).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ variables: message, signal })
    );
  });

  test('a server without the mutation and a chat that is gone are told from failures', async () => {
    // Captured from the server. See `message-withdrawal.e2e.ts`.
    const failure = (name: string, detail: string) => ({
      errors: [
        {
          message: detail,
          extensions: {
            status: 400,
            code: 'Bad Request',
            type: 'BAD_REQUEST',
            name,
            message: `GraphQL bad request, code: GRAPHQL_VALIDATION_FAILED, ${detail}`,
          },
        },
      ],
    });
    await expect(
      respond(
        400,
        failure(
          'GRAPHQL_BAD_REQUEST',
          'Cannot query field "withdrawCopilotMessage" on type "Mutation". Did you mean "createCopilotMessage"?'
        )
      ).withdrawMessage(message)
    ).resolves.toBe('unsupported');
    await expect(
      respond(
        404,
        failure('COPILOT_SESSION_NOT_FOUND', 'Session not found')
      ).withdrawMessage(message)
    ).resolves.toBe('missing');
    for (const client of [
      respond(400, failure('GRAPHQL_BAD_REQUEST', 'Syntax Error')),
      respond(502, 'Bad gateway'),
      respond(200, { data: { withdrawCopilotMessage: null } }),
      respond(200, { data: {} }),
    ])
      await expect(client.withdrawMessage(message)).rejects.toThrow();
  });

  test('valid message identity is preserved with request cancellation and timeout', async () => {
    const gql = vi
      .fn()
      .mockResolvedValue({ createCopilotMessage: 'message-identity' });
    const client = new CopilotClient(gql, vi.fn());
    const signal = new AbortController().signal;
    await expect(
      client.createMessage(
        { sessionId: 'session', content: 'question' },
        { signal, timeout: 1234 }
      )
    ).resolves.toBe('message-identity');
    expect(gql).toHaveBeenCalledWith(
      expect.objectContaining({ signal, timeout: 1234 })
    );
  });

  test.each([
    {
      name: 'create',
      run: (client: CopilotClient, signal: AbortSignal) =>
        client.createSession(
          { workspaceId: 'workspace-1', promptName: 'Chat With AFFiNE AI' },
          { signal }
        ),
    },
    {
      name: 'create with history',
      run: (client: CopilotClient, signal: AbortSignal) =>
        client.createSessionWithHistory(
          { workspaceId: 'workspace-1', promptName: 'Chat With AFFiNE AI' },
          signal
        ),
    },
    {
      name: 'fork',
      run: (client: CopilotClient, signal: AbortSignal) =>
        client.forkSession(
          {
            workspaceId: 'workspace-1',
            docId: 'doc-1',
            sessionId: 'session-1',
          },
          signal
        ),
    },
    {
      name: 'update',
      run: (client: CopilotClient, signal: AbortSignal) =>
        client.updateSession({ sessionId: 'session-1', pinned: true }, signal),
    },
    {
      name: 'cleanup',
      run: (client: CopilotClient, signal: AbortSignal) =>
        client.cleanupSessions(
          {
            workspaceId: 'workspace-1',
            docId: 'doc-1',
            sessionIds: ['session-1'],
          },
          { signal }
        ),
    },
  ])('$name passes cancellation to the GraphQL transport', async ({ run }) => {
    const gql = vi.fn().mockImplementation(
      options =>
        new Promise((_resolve, reject) => {
          const signal = options.signal as AbortSignal;
          signal.addEventListener('abort', () => reject(signal.reason), {
            once: true,
          });
        })
    );
    const client = new CopilotClient(gql, vi.fn());
    const controller = new AbortController();
    const completion = run(client, controller.signal);
    const rejected = expect(completion).rejects.toBeDefined();
    expect(gql.mock.calls[0][0].signal).toBe(controller.signal);
    controller.abort();
    await rejected;
  });

  test.each(['getSessions', 'getHistories', 'getHistoryIds'] as const)(
    '%s does not turn a transport timeout into empty history',
    async method => {
      const gql = vi
        .fn()
        .mockRejectedValue(new Error('Request aborted by transport timeout'));
      const client = new CopilotClient(gql, vi.fn());
      const controller = new AbortController();
      await expect(
        client[method](
          'workspace-1',
          {},
          undefined,
          undefined,
          controller.signal
        )
      ).rejects.toBeDefined();
      controller.abort();
      await expect(
        client[method](
          'workspace-1',
          {},
          undefined,
          undefined,
          controller.signal
        )
      ).resolves.toEqual([]);
    }
  );

  test('forwards history cancellation to GraphQL', async () => {
    const gql = vi.fn().mockResolvedValue({
      currentUser: { copilot: { chats: { edges: [] } } },
    });
    const client = new CopilotClient(gql, vi.fn());
    const controller = new AbortController();
    await client.getHistories(
      'workspace-1',
      {},
      undefined,
      undefined,
      controller.signal
    );
    expect(gql).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ signal: controller.signal })
    );
    controller.abort();
    expect(gql.mock.calls[0][0].signal.aborted).toBe(true);
  });

  test('routes action endpoint outside the deprecated workflow path', () => {
    const eventSource = vi.fn(
      () =>
        ({
          close: vi.fn(),
        }) as unknown as EventSource
    );
    const client = new CopilotClient(vi.fn(), eventSource);

    client.chatTextStream(
      {
        sessionId: 'session-1',
        messageId: 'message-1',
        actionId: 'mindmap.generate',
        actionVersion: 'v1',
        retry: true,
        runId: 'run-1',
      },
      Endpoint.Action
    );

    expect(eventSource).toHaveBeenCalledWith(
      '/api/copilot/actions/session-1/stream?messageId=message-1&actionId=mindmap.generate&actionVersion=v1&runId=run-1&retry=true'
    );
  });

  test('Stop is asked again soon, and leaves a server alone that does not know it', async () => {
    const fetch = vi.fn().mockResolvedValue(new Response(null));
    const client = new CopilotClient(vi.fn(), vi.fn(), undefined, fetch);
    await client.stopAnswer('session-1', 'answer-1');
    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      '/api/copilot/chat/session-1/stop?answerId=answer-1',
      { method: 'POST', timeout: 5_000 }
    );
    const failWith = (status: number) =>
      fetch.mockRejectedValueOnce(
        new UserFriendlyError({
          status,
          code: 'any',
          type: 'INTERNAL_SERVER_ERROR',
          name: 'INTERNAL_SERVER_ERROR',
          message: 'any',
        })
      );
    failWith(404);
    await client.stopAnswer('session-1', 'answer-1');
    failWith(502);
    await expect(client.stopAnswer('session-1', 'answer-1')).rejects.toThrow();

    // Without a fetch transport, markStopped returns false cleanly.
    const noFetch = new CopilotClient(vi.fn(), vi.fn());
    await expect(noFetch.stopAnswer('session-1', 'answer-1')).resolves.toBe(
      undefined
    );
  });

  describe('a question that was stopped before its chat had it', () => {
    const message = { sessionId: 'session-1', messageId: 'message-1' };
    const chat = '/api/copilot/chat/session-1';
    const failure = (status: number, causeStatus?: number) => {
      const error = new UserFriendlyError({
        status,
        code: 'any',
        type: 'INTERNAL_SERVER_ERROR',
        name: 'INTERNAL_SERVER_ERROR',
        message: 'any',
      });
      if (causeStatus !== undefined) error.cause = { status: causeStatus };
      return error;
    };
    const keep = (reply: object | Response | Error) => {
      const fetch = vi.fn(
        async (_url: string, _init?: RequestInit & { timeout?: number }) => {
          if (reply instanceof Error) throw reply;
          if (reply instanceof Response) return reply;
          return Response.json(reply);
        }
      );
      const client = new CopilotClient(vi.fn(), vi.fn(), undefined, fetch);
      return {
        kept: client.keepMessage(message),
        fetch,
        urls: () => fetch.mock.calls.map(([url]) => url),
      };
    };

    test('calls the dedicated keep endpoint and never stream-object', async () => {
      const { kept, fetch, urls } = keep({ status: 'kept' });
      await expect(kept).resolves.toBe('kept');
      expect(urls()).toEqual([`${chat}/keep?messageId=message-1`]);
      expect(fetch).toHaveBeenCalledExactlyOnceWith(
        `${chat}/keep?messageId=message-1`,
        expect.objectContaining({
          method: 'POST',
          timeout: 20_000,
          signal: expect.any(AbortSignal),
        })
      );
    });

    test('reports missing and gone statuses from the server', async () => {
      await expect(keep({ status: 'missing' }).kept).resolves.toBe('missing');
      await expect(keep({ status: 'gone' }).kept).resolves.toBe('gone');
      for (const status of [400, 402, 403, 413, 422]) {
        await expect(keep(failure(status)).kept).resolves.toBe('gone');
      }
    });

    test('treats HTTP 404 as unsupported for older servers without /keep', async () => {
      const direct = keep(failure(404));
      await expect(direct.kept).resolves.toBe('unsupported');
      expect(direct.urls()).toEqual([`${chat}/keep?messageId=message-1`]);

      // FetchService wraps plain-text or NestJS 404s with cause.status = 404.
      const proxied = keep(failure(500, 404));
      await expect(proxied.kept).resolves.toBe('unsupported');

      const noFetch = new CopilotClient(vi.fn(), vi.fn());
      await expect(noFetch.keepMessage(message)).resolves.toBe('unsupported');
    });

    test('getAnswer treats FetchService-wrapped 404s as undefined', async () => {
      const fetch = vi.fn().mockRejectedValueOnce(failure(500, 404));
      const client = new CopilotClient(vi.fn(), vi.fn(), undefined, fetch);
      await expect(client.getAnswer('session-1', 'message-1')).resolves.toBe(
        undefined
      );
    });

    test('rejects on transient failures and lost connections so callers retry', async () => {
      await expect(keep(failure(502)).kept).rejects.toThrow();
      await expect(keep(failure(429)).kept).rejects.toThrow();
      await expect(
        keep(
          new UserFriendlyError({
            status: 504,
            code: 'NETWORK_ERROR',
            type: 'NETWORK_ERROR',
            name: 'NETWORK_ERROR',
            message: 'offline',
          })
        ).kept
      ).rejects.toMatchObject({ disconnected: true });
      await expect(keep({}).kept).rejects.toThrow();
    });
  });

  test('loads embedding status through realtime request', async () => {
    const gql = vi.fn();
    const request = vi.fn().mockResolvedValue({ total: 4, embedded: 2 });
    const client = new CopilotClient(gql, vi.fn(), { request });

    await expect(client.getEmbeddingStatus('workspace-1')).resolves.toEqual({
      total: 4,
      embedded: 2,
    });

    expect(gql).not.toHaveBeenCalled();
    expect(request).toHaveBeenCalledWith(
      'workspace.embedding.progress.get',
      { workspaceId: 'workspace-1' },
      { timeoutMs: 10000 }
    );

    expect(
      resolveError({
        name: 'COPILOT_SELECTED_SOURCES_PROCESSING',
        type: 'BAD_REQUEST',
        message: 'processing',
      })
    ).toBeInstanceOf(SelectedSourcesProcessingError);
    for (const [name, expected] of [
      ['COPILOT_SELECTED_SOURCES_FAILED', SelectedSourcesFailedError],
      ['COPILOT_SELECTED_SOURCES_UNAVAILABLE', SelectedSourcesUnavailableError],
      [
        'COPILOT_SELECTED_SOURCES_LIMIT_EXCEEDED',
        SelectedSourcesLimitExceededError,
      ],
    ] as const) {
      expect(
        resolveError({
          name,
          type: 'INTERNAL_SERVER_ERROR',
          message: 'unavailable',
        })
      ).toBeInstanceOf(expected);
    }
    expect(
      resolveError({
        name: 'NO_COPILOT_PROVIDER_AVAILABLE',
        type: 'INTERNAL_SERVER_ERROR',
        status: 500,
        message: 'No copilot provider available: auto',
      })
    ).toMatchObject({ type: 'AIUnavailable', reason: 'no-provider' });
    const forbidden = (message: string) =>
      resolveError({
        name: 'ACTION_FORBIDDEN',
        type: 'ACTION_FORBIDDEN',
        status: 403,
        message,
      });
    expect(forbidden('Copilot is disabled.')).toMatchObject({
      type: 'AIUnavailable',
      reason: 'off',
    });
    expect(forbidden('Something else.').type).toBe('NoAccess');
  });
});
