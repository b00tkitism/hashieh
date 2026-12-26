/**
 * @vitest-environment happy-dom
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { UserFriendlyError } from '@affine/error';
import type { EditorHost } from '@blocksuite/affine/std';
import type { GfxModel } from '@blocksuite/affine/std/gfx';
import { BehaviorSubject, Subject } from 'rxjs';
import { beforeEach, describe, expect, test, vi } from 'vitest';

import { DelegatedEditorHost } from '../frontend/delegated-editor-host';
import { readNodes } from '../frontend/live-projection';
import { CopilotClient, Endpoint } from './copilot-client';
import { textToText, toImage } from './message-transport';
import { AIRequestService } from './service';

Object.defineProperty(globalThis, 'EventSource', {
  configurable: true,
  value: {
    CLOSED: 2,
  },
});

const electronApis = vi.hoisted(() => ({
  byokStorage: undefined as
    | {
        isSupported: () => Promise<boolean>;
        getWorkspaceLeaseProviders: (workspaceId: string) => Promise<
          Array<{
            provider: string;
            name: string;
            credential: string;
            definition: {
              version: number;
              endpoint: { kind: string; url?: string | null };
              models: unknown[];
            };
            description?: string | null;
            sortOrder?: number | null;
            enabled?: boolean | null;
          }>
        >;
      }
    | undefined,
}));

const createWorkspaceByokLocalLeaseMutation = vi.hoisted(() =>
  Symbol('createWorkspaceByokLocalLeaseMutation')
);

vi.mock('@affine/electron-api', () => ({
  apis: electronApis,
}));

vi.mock('@affine/graphql', () => ({
  ByokProvider: {
    openai: 'openai',
    anthropic: 'anthropic',
    gemini: 'gemini',
    fal: 'fal',
  },
  ContextCategories: {
    Tag: 'tag',
    Collection: 'collection',
  },
  createCopilotMessageMutation: Symbol('createCopilotMessageMutation'),
  withdrawCopilotMessageMutation: Symbol('withdrawCopilotMessageMutation'),
  createWorkspaceByokLocalLeaseMutation,
}));

function createCompletedEventSource(): EventSource {
  const source = Object.assign(new EventTarget(), {
    readyState: 1,
    close: vi.fn(() => {
      source.readyState = EventSource.CLOSED;
    }),
  });
  queueMicrotask(() => {
    source.dispatchEvent(
      new MessageEvent('complete', { data: JSON.stringify({ version: 1 }) })
    );
  });
  return source as unknown as EventSource;
}

function createClient(
  overrides: Partial<
    Pick<
      CopilotClient,
      | 'gql'
      | 'createSession'
      | 'createSessionWithHistory'
      | 'createMessage'
      | 'cleanupSessions'
      | 'getSessions'
      | 'getHistories'
      | 'chatTextStream'
      | 'imagesStream'
    >
  > = {}
) {
  return {
    gql: vi.fn().mockResolvedValue({
      createWorkspaceByokLocalLease: { leaseId: 'lease-1' },
    }),
    createSession: vi.fn().mockImplementation(async options => {
      return `session:${options.promptName}`;
    }),
    createMessage: vi.fn().mockResolvedValue('message-1'),
    cleanupSessions: vi.fn().mockResolvedValue([]),
    getSessions: vi.fn().mockResolvedValue([]),
    getHistories: vi.fn().mockResolvedValue([]),
    chatTextStream: vi.fn(() => createCompletedEventSource()),
    imagesStream: vi.fn(() => createCompletedEventSource()),
    ...overrides,
  } as unknown as CopilotClient;
}

async function drain(stream: AsyncIterable<unknown>) {
  for await (const chunk of stream) {
    void chunk;
  }
}

async function drainActionResult(
  stream: string | AsyncIterable<unknown> | undefined
) {
  expect(stream).toBeDefined();
  expect(typeof stream).not.toBe('string');
  await drain(stream as AsyncIterable<unknown>);
}

describe('runtime request transport preparation and cancellation', () => {
  test.each(['streamed', 'collected', 'image'] as const)(
    '%s transport requires completion and preserves queued final output',
    async mode => {
      for (const completed of [true, false]) {
        const source = Object.assign(new EventTarget(), {
          readyState: 1,
          close: vi.fn(() => {
            source.readyState = EventSource.CLOSED;
          }),
        });
        const open = vi.fn(() => source as unknown as EventSource);
        const client = createClient({
          chatTextStream: open,
          imagesStream: open,
        });
        const options = { client, sessionId: 'session', content: 'question' };
        const collect = async (stream: AsyncIterable<unknown>) => {
          const output = [];
          for await (const chunk of stream) output.push(chunk);
          return output;
        };
        const output =
          mode === 'image'
            ? collect(toImage(options))
            : mode === 'streamed'
              ? collect(
                  textToText({
                    ...options,
                    stream: true,
                  }) as AsyncIterable<unknown>
                )
              : textToText({ ...options, stream: false });
        await vi.waitFor(() => expect(open).toHaveBeenCalledOnce());
        for (const data of ['first', 'last']) {
          source.dispatchEvent(
            new MessageEvent(mode === 'image' ? 'attachment' : 'message', {
              data,
            })
          );
        }
        if (completed) {
          source.dispatchEvent(
            new MessageEvent('complete', {
              data: JSON.stringify({ version: 1 }),
            })
          );
        }
        source.dispatchEvent(new Event('error'));
        if (completed) {
          expect(await output).toEqual(
            mode === 'collected' ? 'firstlast' : ['first', 'last']
          );
        } else {
          await expect(output).rejects.toMatchObject({
            type: 'GeneralNetworkError',
          });
        }
        expect(source.readyState).toBe(EventSource.CLOSED);
      }
    }
  );

  test.each(['streamed', 'collected', 'image', 'plugin'] as const)(
    '%s generation rejects malformed message acknowledgements before starting transport',
    async mode => {
      for (const acknowledgement of [undefined, null, '', ' \n ', 1, {}, []]) {
        const persistence = new CopilotClient(
          vi.fn().mockResolvedValue({ createCopilotMessage: acknowledgement }),
          vi.fn()
        );
        const client = createClient({
          createMessage: persistence.createMessage.bind(persistence),
        });
        const persisted = vi.fn();
        const options = {
          client,
          sessionId: 'session-1',
          workspaceId: 'workspace-1',
          content: 'Keep my question',
          onMessageCreated: persisted,
        };
        const result =
          mode === 'plugin'
            ? drain(
                new AIRequestService(client).generatePluginText({
                  workspaceId: 'workspace-1',
                  content: 'Keep my question',
                  signal: new AbortController().signal,
                  maxOutputChars: 100,
                })
              )
            : mode === 'image'
              ? drain(toImage(options))
              : mode === 'streamed'
                ? drain(
                    textToText({
                      ...options,
                      stream: true,
                    }) as AsyncIterable<unknown>
                  )
                : textToText({ ...options, stream: false });
        await expect(result).rejects.toMatchObject(
          mode === 'plugin'
            ? {
                code: 'transport',
                message: 'AI request could not be completed.',
              }
            : {
                type: 'GeneralNetworkError',
                message: 'AI message could not be saved.',
              }
        );
        expect(persisted).not.toHaveBeenCalled();
        expect(client.gql).not.toHaveBeenCalled();
        expect(client.chatTextStream).not.toHaveBeenCalled();
        expect(client.imagesStream).not.toHaveBeenCalled();
        if (mode === 'plugin')
          expect(client.cleanupSessions).toHaveBeenCalledOnce();
      }
    }
  );

  test('a message acknowledgement can cancel before transport starts, and callback errors stay private', async () => {
    const client = createClient();
    const service = new AIRequestService(client);
    const controller = new AbortController();
    await drainActionResult(
      await service.executeAction('chat', {
        workspaceId: 'workspace-1',
        input: 'question',
        stream: true,
        signal: controller.signal,
        onMessageCreated: () => controller.abort(),
      })
    );
    expect(client.createMessage).toHaveBeenCalledOnce();
    expect(client.chatTextStream).not.toHaveBeenCalled();
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await drainActionResult(
        await service.executeAction('chat', {
          workspaceId: 'workspace-1',
          input: 'second question',
          stream: true,
          onMessageCreated: () => {
            throw new Error('Private callback payload');
          },
        })
      );
      expect(client.chatTextStream).toHaveBeenCalledOnce();
      expect(warning).toHaveBeenCalledExactlyOnceWith(
        'AI chat message acknowledgement failed.'
      );
    } finally {
      warning.mockRestore();
    }
  });

  test('an answer is requested only after its message was recorded', async () => {
    const client = createClient();
    const service = new AIRequestService(client);
    const recording = Promise.withResolvers<void>();
    const beforeStream = vi.fn(() => recording.promise);
    const answer = drainActionResult(
      await service.executeAction('chat', {
        workspaceId: 'workspace-1',
        sessionId: 'session-1',
        input: 'question',
        stream: true,
        onBeforeStream: beforeStream,
      })
    );
    await vi.waitFor(() =>
      expect(beforeStream).toHaveBeenCalledExactlyOnceWith({
        sessionId: 'session-1',
        messageId: 'message-1',
      })
    );
    expect(client.chatTextStream).not.toHaveBeenCalled();
    recording.resolve();
    await answer;
    expect(client.chatTextStream).toHaveBeenCalledOnce();

    const refused = await service.executeAction('chat', {
      workspaceId: 'workspace-1',
      input: 'question',
      stream: true,
      onBeforeStream: async () => {
        throw new Error('Taken over by another tab');
      },
    });
    await expect(drainActionResult(refused)).rejects.toThrow('Taken over');
    expect(client.chatTextStream).toHaveBeenCalledOnce();
    expect(
      service['actionHistory'].at(-1)?.options.onBeforeStream
    ).toBeUndefined();
  });

  test('a known message is answered without being created again', async () => {
    const client = createClient();
    await drainActionResult(
      await new AIRequestService(client).executeAction('chat', {
        workspaceId: 'workspace-1',
        sessionId: 'session-1',
        input: 'question',
        stream: true,
        messageId: 'message-0',
      })
    );
    expect(client.createMessage).not.toHaveBeenCalled();
    expect(client.chatTextStream).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ messageId: 'message-0', retry: false }),
      expect.anything()
    );
  });

  test('the caller names the answer, and can stop it by that name', async () => {
    const client = createClient();
    const stopAnswer = vi.fn().mockResolvedValue(undefined);
    Object.assign(client, { stopAnswer });
    const service = new AIRequestService(client);
    await drainActionResult(
      await service.executeAction('chat', {
        workspaceId: 'workspace-1',
        sessionId: 'session-1',
        input: 'question',
        stream: true,
        answerId: 'answer-1',
      })
    );
    expect(client.chatTextStream).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ answerId: 'answer-1' }),
      Endpoint.StreamObject
    );
    // An action that is repeated is another answer.
    expect(service['actionHistory'].at(-1)?.options.answerId).toBeUndefined();
    await service.stopAnswer('session-1', 'answer-1');
    expect(stopAnswer).toHaveBeenCalledExactlyOnceWith('session-1', 'answer-1');
  });

  test('keepMessage delegates to the copilot client', async () => {
    const client = createClient();
    const keepMessage = vi.fn().mockResolvedValue('kept');
    Object.assign(client, { keepMessage });
    const service = new AIRequestService(client);
    const message = { sessionId: 'session-1', messageId: 'message-1' };
    await expect(service.keepMessage(message)).resolves.toBe('kept');
    expect(keepMessage).toHaveBeenCalledExactlyOnceWith(message);
  });

  test('message creation is acknowledged before generation and never on failed persistence', async () => {
    const client = createClient();
    const service = new AIRequestService(client);
    const accepted = vi.fn();
    await drainActionResult(
      await service.executeAction('chat', {
        workspaceId: 'workspace-1',
        input: 'question',
        stream: true,
        onMessageCreated: accepted,
      })
    );
    expect(accepted).toHaveBeenCalledOnce();
    expect(
      service['actionHistory'].at(-1)?.options.onMessageCreated
    ).toBeUndefined();
    expect(accepted.mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(client.chatTextStream).mock.invocationCallOrder[0]
    );
    accepted.mockClear();
    vi.mocked(client.createMessage).mockRejectedValueOnce(
      new Error('Persistence unavailable')
    );
    const rejected = await service.executeAction('chat', {
      workspaceId: 'workspace-1',
      input: 'second question',
      stream: true,
      onMessageCreated: accepted,
    });
    await expect(drainActionResult(rejected)).rejects.toThrow(
      'Persistence unavailable'
    );
    expect(accepted).not.toHaveBeenCalled();
  });

  test('chat transports explicitly selected context with the original user request', async () => {
    const client = createClient();
    const service = new AIRequestService(client);
    const contexts = {
      docs: [],
      files: [],
      selectedMarkdown: '**Selected markdown**',
      selectedSnapshot: '{"selected":"canvas"}',
      html: '<p>Selected HTML</p>',
    };
    await drainActionResult(
      await service.executeAction('chat', {
        workspaceId: 'workspace-1',
        input: 'Explain my selection',
        contexts,
        stream: true,
      })
    );
    expect(client.createMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        content: 'Explain my selection',
        params: expect.objectContaining(contexts),
      }),
      expect.any(Object)
    );
  });

  test('scoped services share transport and tracking but not editor or retry state', async () => {
    const client = createClient();
    const synchronize = vi.fn().mockResolvedValue(undefined);
    const provider = new AIRequestService(client, synchronize);
    const host = {
      start: vi.fn().mockResolvedValue(undefined),
      sync: vi.fn(),
      dispose: vi.fn(),
      context: () => 'provider-editor',
    };
    provider.setActiveEditorFactory(() => host);
    await provider.activateEditor('provider-session');
    const scoped = provider.createScopedService();
    expect(scoped.client).toBe(client);
    expect(scoped.actionEvents$).toBe(provider.actionEvents$);
    expect(scoped.getActiveEditorContext()).toBeUndefined();
    scoped.cancelActiveEditorWork();
    expect(host.dispose).not.toHaveBeenCalled();
    expect(provider.getActiveEditorContext()).toBe('provider-editor');
    expect(scoped['actionHistory']).not.toBe(provider['actionHistory']);
    await scoped.waitForSelectedSources(['selected-doc']);
    expect(synchronize).toHaveBeenCalledWith(
      ['selected-doc'],
      expect.any(AbortSignal)
    );
    provider.cancelActiveEditorWork();
  });

  test('branch-history reads forward cancellation and reject late results', async () => {
    const pending = Promise.withResolvers<never[]>();
    const client = createClient({
      getHistories: vi.fn().mockReturnValue(pending.promise),
    });
    const service = new AIRequestService(client);
    const controller = new AbortController();
    const reading = service.histories.chats(
      'workspace',
      'session',
      'doc',
      controller.signal
    );
    const rejected = expect(reading).rejects.toBeDefined();
    expect(client.getHistories).toHaveBeenCalledWith(
      'workspace',
      {},
      'doc',
      { sessionId: 'session', withMessages: true },
      controller.signal
    );
    controller.abort();
    pending.resolve([]);
    await rejected;
    await expect(
      service.histories.chats('workspace', 'session', 'doc', controller.signal)
    ).rejects.toBeDefined();
    expect(client.getHistories).toHaveBeenCalledOnce();
  });

  beforeEach(() => {
    vi.stubGlobal('BUILD_CONFIG', { isElectron: true });
    electronApis.byokStorage = {
      isSupported: vi.fn().mockResolvedValue(true),
      getWorkspaceLeaseProviders: vi.fn().mockResolvedValue([
        {
          provider: 'openai',
          name: 'OpenAI',
          credential: 'sk-local',
          definition: {
            endpoint: { kind: 'provider_default' },
            models: [{ modelId: 'model-1', capabilities: [] }],
          },
        },
      ]),
    };
  });

  test.each([
    { failure: 'local BYOK lease', image: false },
    { failure: 'image decoding', image: true },
  ])('does not generate when $failure fails', async ({ image }) => {
    const client = createClient({
      gql: vi.fn().mockRejectedValue(new Error('mutation failed')),
    });
    const originalImage = globalThis.Image;
    const objectUrl = image
      ? vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:invalid-image')
      : undefined;
    const revokeUrl = image ? vi.spyOn(URL, 'revokeObjectURL') : undefined;
    if (image) {
      vi.stubGlobal(
        'Image',
        class {
          onerror?: () => void;
          set src(_value: string) {
            this.onerror?.();
          }
        }
      );
    }
    try {
      const result = textToText({
        client,
        sessionId: 'session-1',
        workspaceId: 'workspace-1',
        content: 'hello',
        attachments: image
          ? [new File(['broken'], 'invalid.webp', { type: 'image/webp' })]
          : undefined,
      }) as Promise<string>;
      await expect(result).rejects.toThrow(
        image ? 'Unable to load image attachment.' : 'mutation failed'
      );
      if (image) {
        expect(client.createMessage).not.toHaveBeenCalled();
        expect(client.gql).not.toHaveBeenCalled();
        expect(revokeUrl).toHaveBeenCalledWith('blob:invalid-image');
      } else {
        await expect(result).rejects.toBeInstanceOf(UserFriendlyError);
      }
      expect(client.chatTextStream).not.toHaveBeenCalled();
    } finally {
      if (image) vi.stubGlobal('Image', originalImage);
      objectUrl?.mockRestore();
      revokeUrl?.mockRestore();
    }
  });

  test('does not create stream local BYOK lease after cancellation', async () => {
    const controller = new AbortController();
    const client = createClient({
      createMessage: vi.fn().mockImplementation(async () => {
        controller.abort();
        return 'message-1';
      }),
    });

    await drain(
      textToText({
        client,
        sessionId: 'session-1',
        workspaceId: 'workspace-1',
        content: 'hello',
        stream: true,
        signal: controller.signal,
      }) as AsyncIterable<string>
    );

    expect(client.gql).not.toHaveBeenCalled();
    expect(client.chatTextStream).not.toHaveBeenCalled();
  });

  test('does not create image stream when cancelled while creating local BYOK lease', async () => {
    const controller = new AbortController();
    const client = createClient({
      gql: vi.fn().mockImplementation(async () => {
        controller.abort();
        return { createWorkspaceByokLocalLease: { leaseId: 'lease-1' } };
      }),
    });

    await drain(
      toImage({
        client,
        sessionId: 'session-1',
        workspaceId: 'workspace-1',
        content: 'image',
        endpoint: Endpoint.Images,
        signal: controller.signal,
      }) as AsyncIterable<string>
    );

    expect(client.gql).toHaveBeenCalled();
    expect(client.imagesStream).not.toHaveBeenCalled();
  });
});

describe('AIRequestService action definitions', () => {
  beforeEach(() => {
    vi.stubGlobal('BUILD_CONFIG', { isElectron: false });
    electronApis.byokStorage = undefined;
  });

  test.each(['abort', 'timeout'] as const)(
    'selected-source synchronization releases its %s transport and timer',
    async reason => {
      vi.useFakeTimers();
      const pending = Promise.withResolvers<void>();
      const synchronize = vi
        .fn<(docIds: string[], signal?: AbortSignal) => Promise<void>>()
        .mockReturnValue(pending.promise);
      const service = new AIRequestService(createClient(), synchronize);
      const controller = new AbortController();
      try {
        const completion = service.waitForSelectedSources(
          ['doc-1'],
          controller.signal
        );
        const rejected = expect(completion).rejects.toBeDefined();
        const signal = synchronize.mock.calls[0][1];
        expect(signal?.aborted).toBe(false);
        if (reason === 'abort') controller.abort();
        else await vi.advanceTimersByTimeAsync(15000);
        await rejected;
        expect(signal?.aborted).toBe(true);
        expect(vi.getTimerCount()).toBe(0);
        pending.resolve();
        await Promise.resolve();
      } finally {
        pending.resolve();
        vi.useRealTimers();
      }
    }
  );

  test('already canceled source synchronization never starts', async () => {
    const synchronize = vi.fn().mockResolvedValue(undefined);
    const service = new AIRequestService(createClient(), synchronize);
    await expect(
      service.waitForSelectedSources(['doc-1'], AbortSignal.abort())
    ).rejects.toBeDefined();
    expect(synchronize).not.toHaveBeenCalled();
  });

  test('canceling an editor activation releases its host without blocking or replacing the next host', async () => {
    const pending = Promise.withResolvers<void>();
    const oldHost = {
      start: vi.fn().mockReturnValue(pending.promise),
      sync: vi.fn().mockResolvedValue(undefined),
      dispose: vi.fn(),
      context: () => 'old',
    };
    const newHost = {
      start: vi.fn().mockResolvedValue(undefined),
      sync: vi.fn().mockResolvedValue(undefined),
      dispose: vi.fn(),
      context: () => 'new',
    };
    const service = new AIRequestService(createClient());
    const factory = vi
      .fn()
      .mockReturnValueOnce(oldHost)
      .mockReturnValueOnce(newHost);
    service.setActiveEditorFactory(factory);
    const controller = new AbortController();
    const completion = service.activateEditor('old-session', controller.signal);
    const rejected = expect(completion).rejects.toBeDefined();
    await vi.waitFor(() => expect(oldHost.start).toHaveBeenCalledOnce());
    controller.abort();
    await rejected;
    expect(oldHost.dispose).toHaveBeenCalledOnce();
    expect(service.getActiveEditorContext()).toBeUndefined();
    await service.activateEditor('new-session');
    expect(service.getActiveEditorContext()).toBe('new');
    pending.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(service.getActiveEditorContext()).toBe('new');
    expect(oldHost.dispose).toHaveBeenCalledOnce();
    service.cancelActiveEditorWork();
    expect(newHost.dispose).toHaveBeenCalledOnce();
    expect(service.getActiveEditorContext()).toBeUndefined();
  });

  test('canceling queued editor work prevents its factory from being called', async () => {
    const service = new AIRequestService(createClient());
    const factory = vi.fn();
    service.setActiveEditorFactory(factory);
    const queued = service.activateEditor('old-session');
    service.cancelActiveEditorWork();
    await queued;
    expect(factory).not.toHaveBeenCalled();
  });

  test('canceled session creation cannot start generation or replace the retry session', async () => {
    const pending = Promise.withResolvers<string>();
    const client = createClient({
      createSession: vi.fn().mockReturnValue(pending.promise),
    });
    const service = new AIRequestService(client);
    const controller = new AbortController();
    const completion = service.executeAction('chat', {
      workspaceId: 'workspace-1',
      input: 'question',
      signal: controller.signal,
    });
    const rejected = expect(completion).rejects.toBeDefined();
    expect(vi.mocked(client.createSession).mock.calls[0][1]?.signal).toBe(
      controller.signal
    );
    controller.abort();
    pending.resolve('canceled-session');
    await rejected;
    expect(client.chatTextStream).not.toHaveBeenCalled();
    expect(
      await service.createSession({
        workspaceId: 'workspace-1',
        promptName: 'Chat With AFFiNE AI',
        retry: true,
      })
    ).toBe('');
  });

  test('create-with-history forwards cancellation and refuses a late response', async () => {
    const pending = Promise.withResolvers<unknown>();
    const client = createClient({
      createSessionWithHistory: vi.fn().mockReturnValue(pending.promise),
    });
    const service = new AIRequestService(client);
    const controller = new AbortController();
    const completion = service.createSessionWithHistory(
      { workspaceId: 'workspace-1', promptName: 'Chat With AFFiNE AI' },
      controller.signal
    );
    const rejected = expect(completion).rejects.toBeDefined();
    expect(vi.mocked(client.createSessionWithHistory).mock.calls[0][1]).toBe(
      controller.signal
    );
    controller.abort();
    pending.resolve({ sessionId: 'canceled-session' });
    await rejected;
    expect(client.getHistories).not.toHaveBeenCalled();
  });

  test('recreates a failed delegated editor on the next activation attempt', async () => {
    const service = new AIRequestService(createClient());
    const dispose = vi.fn();
    const factory = vi.fn(() => ({
      start: vi.fn().mockResolvedValue(undefined),
      sync: vi.fn().mockRejectedValue(new Error('Connection unavailable')),
      dispose,
      context: () => 'synthetic context',
    }));
    service.setActiveEditorFactory(factory);
    await service.activateEditor('session-1');
    await expect(service.activateEditor('session-1')).rejects.toThrow(
      'Connection unavailable'
    );
    expect(service.getActiveEditorContext()).toBeUndefined();
    expect(dispose).toHaveBeenCalledOnce();
    await service.activateEditor('session-1');
    expect(factory).toHaveBeenCalledTimes(2);
    expect(service.getActiveEditorContext()).toBe('synthetic context');
    service.setActiveEditorFactory(undefined);
    expect(dispose).toHaveBeenCalledTimes(2);
  });

  test('manages the active delegated editor and its live projection contract', async () => {
    const service = new AIRequestService(createClient());
    const started: string[] = [];
    const synced: string[] = [];
    const disposed: string[] = [];
    service.setActiveEditorFactory(sessionId => ({
      start: async () => {
        started.push(sessionId);
      },
      sync: async () => {
        synced.push(sessionId);
      },
      dispose: () => {
        disposed.push(sessionId);
      },
      context: () => JSON.stringify({ session_id: sessionId }),
    }));

    await service.activateEditor('session-1');
    await service.activateEditor('session-1');
    await service.activateEditor('session-2');
    expect(service.getActiveEditorContext()).toBe(
      JSON.stringify({ session_id: 'session-2' })
    );
    service.setActiveEditorFactory(undefined);

    expect(started).toEqual(['session-1', 'session-2']);
    expect(synced).toEqual(['session-1']);
    expect(disposed).toEqual(['session-1', 'session-2']);

    vi.useFakeTimers();
    try {
      const blockUpdated$ = new Subject<void>();
      const selectionChanged$ = new Subject<void>();
      const viewportUpdated$ = new Subject<void>();
      const viewportSizeUpdated$ = new Subject<void>();
      const toolRequests$ = new Subject<never>();
      const selectedElements: Array<{ id: string }> = [];
      const requests: Array<{ op: string; input: Record<string, unknown> }> =
        [];
      let holdNextUpsert = false;
      let resolveHeldUpsert: (() => void) | undefined;
      const realtime = {
        subscribe: vi.fn(() => toolRequests$),
        request: vi.fn(async (op: string, input: Record<string, unknown>) => {
          requests.push({ op, input });
          if (holdNextUpsert && op.endsWith('.upsert')) {
            await new Promise<void>(resolve => {
              resolveHeldUpsert = resolve;
            });
          }
          return { ok: true };
        }),
      };
      const delegatedHost = new DelegatedEditorHost({
        realtime: realtime as never,
        host: {
          store: {
            readonly$: new BehaviorSubject(false),
            slots: Object.fromEntries([['blockUpdated', blockUpdated$]]),
          },
          selection: {
            find: () => undefined,
            slots: Object.fromEntries([['changed', selectionChanged$]]),
          },
          std: {
            get: () => ({
              getEditorMode: () => 'edgeless',
              selection: { selectedElements },
              viewport: Object.fromEntries([
                ['viewportUpdated', viewportUpdated$],
                ['sizeUpdated', viewportSizeUpdated$],
              ]),
            }),
          },
        } as unknown as EditorHost,
        sessionId: 'session-1',
        workspaceId: 'workspace-1',
        docId: 'doc-1',
      });

      await delegatedHost.start();
      selectionChanged$.next();
      await vi.advanceTimersByTimeAsync(150);
      expect(requests.filter(item => item.op.endsWith('.upsert'))).toHaveLength(
        1
      );

      selectedElements.push({ id: 'element-1' });
      selectionChanged$.next();
      selectionChanged$.next();
      await vi.advanceTimersByTimeAsync(150);
      const selectionUpserts = requests.filter(item =>
        item.op.endsWith('.upsert')
      );
      expect(selectionUpserts).toHaveLength(2);
      expect(selectionUpserts[1].input.editorStateId).not.toBe(
        selectionUpserts[0].input.editorStateId
      );

      blockUpdated$.next();
      blockUpdated$.next();
      blockUpdated$.next();
      await vi.advanceTimersByTimeAsync(150);
      expect(requests.filter(item => item.op.endsWith('.upsert'))).toHaveLength(
        3
      );

      holdNextUpsert = true;
      blockUpdated$.next();
      await vi.advanceTimersByTimeAsync(150);
      blockUpdated$.next();
      const sync = delegatedHost.sync();
      holdNextUpsert = false;
      resolveHeldUpsert?.();
      await sync;
      const synchronizedUpserts = requests.filter(item =>
        item.op.endsWith('.upsert')
      );
      expect(synchronizedUpserts).toHaveLength(5);
      expect(synchronizedUpserts[4].input.editorStateId).not.toBe(
        synchronizedUpserts[3].input.editorStateId
      );
      delegatedHost.dispose();
    } finally {
      vi.useRealTimers();
    }

    const fixture = JSON.parse(
      readFileSync(
        join(
          process.cwd(),
          'packages/frontend/core/src/blocksuite/ai/runtime/request/__fixtures__/live-projection-contract.json'
        ),
        'utf8'
      )
    );
    const document = fixture.documents[0];
    const expectation = fixture.expectations[0];
    const frameSource = document.pageBlocks.find(
      (block: { id: string }) => block.id === expectation.frame.id
    );
    const frame = {
      id: frameSource.id,
      flavour: `affine:${frameSource.type}`,
      xywh: JSON.stringify([
        frameSource.bounds.x,
        frameSource.bounds.y,
        frameSource.bounds.width,
        frameSource.bounds.height,
      ]),
      props: {
        title: frameSource.title,
        childElementIds: frameSource.childIds,
      },
      group: null,
      groups: [],
    } as unknown as GfxModel;
    const elements = document.surfaceElements.map(
      (source: Record<string, unknown>) =>
        ({
          id: source.id,
          flavour: source.type,
          xywh: JSON.stringify([
            (source.bounds as { x: number }).x,
            (source.bounds as { y: number }).y,
            (source.bounds as { width: number }).width,
            (source.bounds as { height: number }).height,
          ]),
          props: {
            ...source,
            source: source.sourceId ? { id: source.sourceId } : undefined,
            target: source.targetId ? { id: source.targetId } : undefined,
          },
          group: source.id === expectation.connector.id ? frame : null,
          groups: source.id === expectation.connector.id ? [frame] : [],
        }) as unknown as GfxModel
    );
    const mindmapRoot = elements.find(
      (element: GfxModel) => element.id === 'mindmap-01'
    );
    const mindmapLeaf = elements.find(
      (element: GfxModel) => element.id === 'mindmap-02'
    );
    if (!mindmapRoot || !mindmapLeaf) {
      throw new Error('Anonymous contract fixture is missing mindmap nodes');
    }
    (
      mindmapRoot as unknown as { props: Record<string, unknown> }
    ).props.children = {
      [mindmapLeaf.id]: {
        parent: mindmapRoot.id,
        index: document.surfaceElements.find(
          (element: { id: string }) => element.id === mindmapLeaf.id
        ).index,
      },
    };
    (mindmapLeaf as unknown as { group: GfxModel }).group = mindmapRoot;
    (mindmapLeaf as unknown as { groups: GfxModel[] }).groups = [mindmapRoot];
    const models = new Map(
      [frame, ...elements].map(model => [model.id, model])
    );
    const projection = readNodes(
      {
        store: { getBlock: () => undefined },
        std: {
          get: () => ({ getElementById: (id: string) => models.get(id) }),
        },
      } as unknown as EditorHost,
      'editor-state-1',
      { element_ids: [...models.keys()] }
    );
    const values = projection.items.map(item =>
      'value' in item && item.value && 'type' in item.value
        ? item.value
        : undefined
    );
    const frameValue = values.find(value => value?.id === expectation.frame.id);
    const connectorValue = values.find(
      value => value?.id === expectation.connector.id
    );
    const mindmapRootValue = values.find(value => value?.id === 'mindmap-01');
    const mindmapLeafValue = values.find(value => value?.id === 'mindmap-02');
    const brushValue = values.find(value => value?.id === 'brush-01');
    const unknownValue = values.find(value => value?.id === 'unknown-01');

    expect(frameValue).toMatchObject({
      type: 'frame',
      child_ids: expectation.frame.childIds,
    });
    expect(connectorValue).toMatchObject({
      type: 'connector',
      frame_id: expectation.frame.id,
      source_id: expectation.connector.sourceId,
      target_id: expectation.connector.targetId,
    });
    expect(mindmapRootValue).toMatchObject({ child_ids: ['mindmap-02'] });
    expect(mindmapLeafValue).toMatchObject({
      parent_id: 'mindmap-01',
      index: '0',
    });
    expect(brushValue).toMatchObject({ type: 'brush', point_count: 4 });
    expect(unknownValue).toMatchObject({ type: 'fixture-unknown' });
    expect(values.slice(1).map(value => value?.type)).toEqual(
      document.surfaceElements.map((element: { type: string }) => element.type)
    );
  });

  test('routes action-stream requests through action endpoint', async () => {
    const client = createClient();
    const service = new AIRequestService(client);

    await drainActionResult(
      (await service.executeAction('brainstormMindmap', {
        workspaceId: 'workspace-1',
        input: 'make a map',
        stream: true,
      })) as AsyncIterable<unknown>
    );
    await drainActionResult(
      (await service.executeAction('createSlides', {
        workspaceId: 'workspace-1',
        input: 'make slides',
        stream: true,
      })) as AsyncIterable<unknown>
    );
    await drainActionResult(
      (await service.executeAction('filterImage', {
        workspaceId: 'workspace-1',
        input: 'convert',
        attachments: ['blob-1'],
        style: 'Sketch style',
      })) as AsyncIterable<unknown>
    );

    expect(client.createSession).toHaveBeenCalledWith(
      expect.objectContaining({ promptName: 'mindmap.generate' }),
      { signal: undefined }
    );
    expect(client.createSession).toHaveBeenCalledWith(
      expect.objectContaining({ promptName: 'slides.outline' }),
      { signal: undefined }
    );
    expect(client.createSession).toHaveBeenCalledWith(
      expect.objectContaining({ promptName: 'image.filter.sketch' }),
      { signal: undefined }
    );
    expect(client.chatTextStream).toHaveBeenCalledWith(
      expect.objectContaining({ actionId: 'mindmap.generate' }),
      Endpoint.Action
    );
    expect(client.chatTextStream).toHaveBeenCalledWith(
      expect.objectContaining({ actionId: 'slides.outline' }),
      Endpoint.Action
    );
    expect(client.chatTextStream).toHaveBeenCalledWith(
      expect.objectContaining({ actionId: 'image.filter.sketch' }),
      Endpoint.Action
    );
    expect(client.imagesStream).not.toHaveBeenCalled();
  });

  test('reuses the last action session for retry', async () => {
    const client = createClient();
    const service = new AIRequestService(client);

    await drainActionResult(
      (await service.executeAction('summary', {
        workspaceId: 'workspace-1',
        input: 'summarize',
        stream: true,
      })) as AsyncIterable<unknown>
    );
    await drainActionResult(
      (await service.executeAction('summary', {
        workspaceId: 'workspace-1',
        input: 'summarize again',
        retry: true,
        stream: true,
      })) as AsyncIterable<unknown>
    );

    expect(client.createSession).toHaveBeenCalledTimes(1);
    expect(client.createMessage).toHaveBeenCalledTimes(1);
    expect(client.chatTextStream).toHaveBeenLastCalledWith(
      expect.objectContaining({
        sessionId: 'session:Summary',
        retry: true,
      }),
      Endpoint.StreamObject
    );
  });

  test('reports action result against the matching host action', async () => {
    const client = createClient();
    const service = new AIRequestService(client);
    const events: string[] = [];
    const hostOne = {} as NonNullable<
      BlockSuitePresets.AITextActionOptions['host']
    >;
    const hostTwo = {} as NonNullable<
      BlockSuitePresets.AITextActionOptions['host']
    >;
    const subscription = service.actionEvents$.subscribe(event => {
      events.push(
        `${event.options.host === hostOne ? 'one' : 'two'}:${event.event}`
      );
    });

    await drainActionResult(
      (await service.executeAction('summary', {
        workspaceId: 'workspace-1',
        input: 'first',
        host: hostOne,
        stream: true,
      })) as AsyncIterable<unknown>
    );
    await drainActionResult(
      (await service.executeAction('translate', {
        workspaceId: 'workspace-1',
        input: 'second',
        lang: 'French',
        host: hostTwo,
        stream: true,
      })) as AsyncIterable<unknown>
    );

    service.reportLastAction('result:insert', hostOne);
    subscription.unsubscribe();

    expect(events).toContain('one:result:insert');
  });

  test('loads sessions through history query with messages', async () => {
    const history = {
      sessionId: 'session-1',
      workspaceId: 'workspace-1',
      docId: 'doc-1',
      messages: [{ id: 'message-1', role: 'user', content: 'hello' }],
    };
    const client = createClient({
      getHistories: vi.fn().mockResolvedValue([history]),
    });
    const service = new AIRequestService(client);

    const controller = new AbortController();
    const session = await service.getSession(
      'workspace-1',
      'session-1',
      controller.signal
    );

    expect(client.getHistories).toHaveBeenCalledWith(
      'workspace-1',
      {},
      undefined,
      expect.objectContaining({
        sessionId: 'session-1',
        withMessages: true,
      }),
      controller.signal
    );
    expect(session?.messages).toEqual(history.messages);
  });

  test('loads chat history lists with messages for title derivation', async () => {
    const client = createClient();
    const service = new AIRequestService(client);
    const controller = new AbortController();

    await service.getSessions(
      'workspace-1',
      'doc-1',
      {
        action: false,
        fork: false,
      },
      controller.signal
    );
    await service.getRecentSessions('workspace-1', 10, 20, controller.signal);

    expect(client.getSessions).toHaveBeenCalledWith(
      'workspace-1',
      {},
      'doc-1',
      expect.objectContaining({
        action: false,
        fork: false,
        withMessages: true,
      }),
      controller.signal
    );
    expect(client.getHistories).toHaveBeenCalledWith(
      'workspace-1',
      { first: 10, offset: 20 },
      undefined,
      expect.objectContaining({
        action: false,
        fork: false,
        sessionOrder: 'desc',
        withMessages: true,
      }),
      controller.signal
    );
  });
});
