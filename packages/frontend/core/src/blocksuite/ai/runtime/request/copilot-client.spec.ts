/**
 * @vitest-environment happy-dom
 */
import { describe, expect, test, vi } from 'vitest';

import {
  SelectedSourcesFailedError,
  SelectedSourcesLimitExceededError,
  SelectedSourcesProcessingError,
  SelectedSourcesUnavailableError,
} from '../../provider/error';
import { CopilotClient, Endpoint, resolveError } from './copilot-client';

describe('CopilotClient action streams', () => {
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
  });
});
