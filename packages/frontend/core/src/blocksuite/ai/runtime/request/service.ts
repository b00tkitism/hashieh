import type { NbstoreService } from '@affine/core/modules/storage';
import {
  type CopilotChatHistoryFragment,
  type getCopilotHistoriesQuery,
  getCopilotRouteOptionsQuery,
  type GraphQLQuery,
  type QueryChatSessionsInput,
  type QueryOptions,
  type QueryResponse,
  type RequestOptions,
  type UpdateChatSessionInput,
} from '@affine/graphql';
import { Subject } from 'rxjs';

import type { ActionEventType } from '../../provider';
import {
  type AIActionId,
  type AIActionOptions,
  getActionDefinition,
  resolveDefinitionValue,
} from './action-definitions';
import { createWorkspaceByokLocalLease } from './byok-local-lease';
import {
  type AICreatedMessage,
  CopilotClient,
  type CopilotClient as CopilotClientType,
  Endpoint,
} from './copilot-client';
import { textToText, toImage } from './message-transport';
import { pluginAIError, pluginTextStream } from './plugin-stream';

type CreateSessionOptions = BlockSuitePresets.AICreateSessionOptions;

export type AIRequestActionEvent = {
  action: AIActionId;
  options: AIActionOptions;
  event: ActionEventType;
};

function withAbort<T>(
  signal: AbortSignal | undefined,
  run: () => Promise<T>
): Promise<T> {
  if (signal?.aborted) return Promise.reject(signal.reason);
  if (!signal) return run();
  return new Promise<T>((resolve, reject) => {
    const cleanup = () => signal.removeEventListener('abort', abort);
    const abort = () => {
      cleanup();
      reject(signal.reason);
    };
    signal.addEventListener('abort', abort, { once: true });
    try {
      run().then(
        value => {
          cleanup();
          resolve(value);
        },
        error => {
          cleanup();
          reject(error);
        }
      );
    } catch (error) {
      cleanup();
      reject(error);
    }
  });
}

export class AIRequestService {
  private activeEditorFactory?: (sessionId: string) => {
    start(): Promise<void>;
    sync(): Promise<void>;
    dispose(): void;
    context(): string;
    cancelWork?(): void;
  };
  private activeEditor?: {
    sessionId: string;
    sync(): Promise<void>;
    dispose(): void;
    context(): string;
    cancelWork?(): void;
  };
  private activeEditorGeneration = 0;
  private pendingEditor?: { dispose(): void };
  private activeEditorActivation = Promise.resolve();
  private lastActionSessionId = '';
  private readonly actionHistory: {
    action: AIActionId;
    options: AIActionOptions;
  }[] = [];

  constructor(
    readonly client: CopilotClientType,
    private readonly syncSelectedSources?: (
      docIds: string[],
      signal?: AbortSignal
    ) => Promise<void>,
    readonly actionEvents$ = new Subject<AIRequestActionEvent>()
  ) {}

  createScopedService() {
    return new AIRequestService(
      this.client,
      this.syncSelectedSources,
      this.actionEvents$
    );
  }

  async waitForSelectedSources(docIds: string[], signal?: AbortSignal) {
    signal?.throwIfAborted();
    const synchronize = this.syncSelectedSources;
    if (!synchronize) {
      throw new Error('Selected sources cannot be synchronized');
    }
    const controller = new AbortController();
    const abort = () => controller.abort(signal?.reason);
    signal?.addEventListener('abort', abort, { once: true });
    const timeout = setTimeout(
      () =>
        controller.abort(
          new Error('Selected source synchronization timed out')
        ),
      15000
    );
    try {
      await withAbort(controller.signal, () =>
        synchronize(docIds, controller.signal)
      );
    } finally {
      clearTimeout(timeout);
      signal?.removeEventListener('abort', abort);
      controller.abort();
    }
  }

  setActiveEditorFactory(
    factory:
      | ((sessionId: string) => {
          start(): Promise<void>;
          sync(): Promise<void>;
          dispose(): void;
          context(): string;
          cancelWork?(): void;
        })
      | undefined
  ) {
    this.cancelActiveEditorWork();
    this.activeEditorFactory = factory;
  }

  activateEditor(sessionId: string, signal?: AbortSignal) {
    if (signal?.aborted) return Promise.reject(signal.reason);
    const generation = this.activeEditorGeneration;
    const abort = () => {
      if (generation === this.activeEditorGeneration)
        this.cancelActiveEditorWork();
    };
    signal?.addEventListener('abort', abort, { once: true });
    const previous = this.activeEditorActivation;
    const activation = withAbort(signal, () =>
      previous.then(() => {
        if (generation !== this.activeEditorGeneration) return;
        return this.activateEditorNow(sessionId, generation);
      })
    );
    this.activeEditorActivation = activation.catch(() => {});
    return activation.finally(() =>
      signal?.removeEventListener('abort', abort)
    );
  }

  getActiveEditorContext() {
    return this.activeEditor?.context();
  }

  cancelActiveEditorWork() {
    this.activeEditorGeneration++;
    const active = this.activeEditor;
    const pending = this.pendingEditor;
    this.activeEditor = undefined;
    this.pendingEditor = undefined;
    this.activeEditorActivation = Promise.resolve();
    active?.dispose();
    pending?.dispose();
  }

  private async activateEditorNow(sessionId: string, generation: number) {
    if (this.activeEditor?.sessionId === sessionId) {
      const active = this.activeEditor;
      try {
        await active.sync();
      } catch (error) {
        if (this.activeEditor === active) {
          this.activeEditor = undefined;
          active.dispose();
        }
        throw error;
      }
      return;
    }
    this.activeEditor?.dispose();
    this.activeEditor = undefined;
    const host = this.activeEditorFactory?.(sessionId);
    if (!host) {
      return;
    }
    this.pendingEditor = host;
    try {
      await host.start();
    } catch (error) {
      if (this.pendingEditor === host) {
        this.pendingEditor = undefined;
        host.dispose();
      }
      throw error;
    }
    if (generation !== this.activeEditorGeneration) {
      return;
    }
    this.pendingEditor = undefined;
    this.activeEditor = {
      sessionId,
      sync: () => host.sync(),
      dispose: () => host.dispose(),
      context: () => host.context(),
      cancelWork: () => host.cancelWork?.(),
    };
  }

  isReady() {
    return true;
  }

  async getPluginRoutes(signal: AbortSignal) {
    const result = await this.client.gql({
      query: getCopilotRouteOptionsQuery,
      variables: { promptName: 'Chat With AFFiNE AI' },
      signal,
    });
    return result.currentUser?.copilot?.routeOptions;
  }

  async *generatePluginText(options: {
    workspaceId: string;
    content: string;
    signal: AbortSignal;
    maxOutputChars: number;
    routeTargetId?: string;
    /** Only for servers that announce it. Others refuse the unknown option. */
    ephemeral?: boolean;
  }) {
    const {
      workspaceId,
      content,
      signal,
      maxOutputChars,
      routeTargetId,
      ephemeral,
    } = options;
    let sessionId: string | undefined;
    try {
      signal.throwIfAborted();
      sessionId = await this.client.createSession(
        {
          workspaceId,
          promptName: 'Chat With AFFiNE AI',
          pinned: false,
          reuseLatestChat: false,
          ...(ephemeral ? { ephemeral } : {}),
        },
        { signal }
      );
      signal.throwIfAborted();
      const messageId = await this.client.createMessage(
        { sessionId, content },
        { signal }
      );
      signal.throwIfAborted();
      const byokLeaseId = await createWorkspaceByokLocalLease(
        this.client,
        workspaceId,
        signal
      );
      signal.throwIfAborted();
      const source = this.client.chatTextStream(
        {
          sessionId,
          messageId,
          byokLeaseId,
          routeTargetId,
          reasoning: false,
        },
        Endpoint.PluginText
      );
      yield* pluginTextStream(source, signal, maxOutputChars);
    } catch (error) {
      throw pluginAIError(error);
    } finally {
      if (sessionId) {
        void this.client
          .cleanupSessions(
            { workspaceId, docId: undefined, sessionIds: [sessionId] },
            { timeout: 2000 }
          )
          .catch(() => {});
      }
    }
  }

  async createSession(options: CreateSessionOptions, signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (options.sessionId) return options.sessionId;
    if (options.retry) return this.lastActionSessionId;
    const sessionId = await this.client.createSession(
      {
        workspaceId: options.workspaceId,
        docId: options.docId,
        promptName: options.promptName,
        pinned: options.pinned,
        reuseLatestChat: options.reuseLatestChat,
      },
      { signal }
    );
    signal?.throwIfAborted();
    return sessionId;
  }

  async createSessionWithHistory(
    options: CreateSessionOptions,
    signal?: AbortSignal
  ) {
    signal?.throwIfAborted();
    if (!options.sessionId && !options.retry) {
      const session = await this.client.createSessionWithHistory(
        {
          workspaceId: options.workspaceId,
          docId: options.docId,
          promptName: options.promptName,
          pinned: options.pinned,
          reuseLatestChat: options.reuseLatestChat,
        },
        signal
      );
      signal?.throwIfAborted();
      return session;
    }

    const sessionId = await this.createSession(options, signal);
    signal?.throwIfAborted();
    if (!sessionId) return undefined;
    return this.getSession(options.workspaceId, sessionId, signal);
  }

  getSession(workspaceId: string, sessionId: string, signal?: AbortSignal) {
    return this.client
      .getHistories(
        workspaceId,
        {},
        undefined,
        {
          sessionId,
          withMessages: true,
        } as RequestOptions<
          typeof getCopilotHistoriesQuery
        >['variables']['options'],
        signal
      )
      .then(
        histories =>
          (histories?.[0] ?? null) as CopilotChatHistoryFragment | null
      );
  }

  getSessions(
    workspaceId: string,
    docId?: string,
    options?: QueryChatSessionsInput,
    signal?: AbortSignal
  ) {
    return this.client.getSessions(
      workspaceId,
      {},
      docId,
      { ...options, withMessages: true },
      signal
    );
  }

  getRecentSessions(
    workspaceId: string,
    limit?: number,
    offset?: number,
    signal?: AbortSignal
  ) {
    return this.client.getHistories(
      workspaceId,
      { first: limit, offset },
      undefined,
      {
        action: false,
        fork: false,
        sessionOrder: 'desc',
        withMessages: true,
      } as RequestOptions<
        typeof getCopilotHistoriesQuery
      >['variables']['options'],
      signal
    );
  }

  async updateSession(options: UpdateChatSessionInput, signal?: AbortSignal) {
    signal?.throwIfAborted();
    return this.client.updateSession(options, signal);
  }

  async cleanupSessions(
    input: {
      workspaceId: string;
      docId: string | undefined;
      sessionIds: string[];
    },
    signal?: AbortSignal
  ) {
    signal?.throwIfAborted();
    return this.client.cleanupSessions(input, { signal });
  }

  histories = {
    actions: async (
      workspaceId: string,
      docId: string
    ): Promise<BlockSuitePresets.AIHistory[]> => {
      return ((await this.client.getHistories(workspaceId, {}, docId, {
        action: true,
        withPrompt: true,
        withMessages: true,
      } as RequestOptions<
        typeof getCopilotHistoriesQuery
      >['variables']['options'])) ?? []) as BlockSuitePresets.AIHistory[];
    },
    chats: async (
      workspaceId: string,
      sessionId: string,
      docId?: string,
      signal?: AbortSignal
    ): Promise<BlockSuitePresets.AIHistory[]> => {
      signal?.throwIfAborted();
      const histories = await this.client.getHistories(
        workspaceId,
        {},
        docId,
        {
          sessionId,
          withMessages: true,
        } as RequestOptions<
          typeof getCopilotHistoriesQuery
        >['variables']['options'],
        signal
      );
      signal?.throwIfAborted();
      return (histories ?? []) as BlockSuitePresets.AIHistory[];
    },
    cleanup: async (
      workspaceId: string,
      docId: string | undefined,
      sessionIds: string[]
    ) => {
      await this.cleanupSessions({ workspaceId, docId, sessionIds });
    },
    ids: async (
      workspaceId: string,
      docId?: string,
      options?: RequestOptions<
        typeof getCopilotHistoriesQuery
      >['variables']['options'],
      signal?: AbortSignal
    ): Promise<BlockSuitePresets.AIHistoryIds[]> => {
      signal?.throwIfAborted();
      return (await this.client.getHistoryIds(
        workspaceId,
        {},
        docId,
        options,
        signal
      )) as unknown as BlockSuitePresets.AIHistoryIds[];
    },
  };

  async forkChat(
    options: BlockSuitePresets.AIForkChatSessionOptions,
    signal?: AbortSignal
  ) {
    signal?.throwIfAborted();
    const sessionId = await this.client.forkSession(options, signal);
    signal?.throwIfAborted();
    return sessionId;
  }

  withdrawMessage(message: AICreatedMessage, signal?: AbortSignal) {
    return this.client.withdrawMessage(message, signal);
  }

  getAnswer(sessionId: string, messageId?: string, signal?: AbortSignal) {
    return this.client.getAnswer(sessionId, messageId, signal);
  }

  stopAnswer(sessionId: string, answerId: string) {
    return this.client.stopAnswer(sessionId, answerId);
  }

  reportLastAction(event: ActionEventType, host?: unknown) {
    const lastAction = host
      ? this.actionHistory.findLast(item => item.options.host === host)
      : this.actionHistory.at(-1);
    if (!lastAction) return;
    this.actionEvents$.next({
      action: lastAction.action,
      options: lastAction.options,
      event,
    });
  }

  private wrapTextStream(
    stream: AsyncIterable<string>,
    id: AIActionId,
    options: AIActionOptions
  ): AsyncIterable<string> {
    const actionEvents$ = this.actionEvents$;
    return {
      async *[Symbol.asyncIterator]() {
        try {
          yield* stream;
          actionEvents$.next({ action: id, options, event: 'finished' });
        } catch (error) {
          actionEvents$.next({ action: id, options, event: 'error' });
          throw error;
        }
      },
    };
  }

  async executeAction(id: AIActionId, options: AIActionOptions) {
    options.signal?.throwIfAborted();
    const recordedOptions = { ...options };
    delete recordedOptions.onMessageCreated;
    delete recordedOptions.onBeforeStream;
    delete recordedOptions.messageId;
    delete recordedOptions.answerId;
    this.actionHistory.push({ action: id, options: recordedOptions });
    if (this.actionHistory.length > 10) {
      this.actionHistory.shift();
    }
    this.actionEvents$.next({
      action: id,
      options: recordedOptions,
      event: 'started',
    });
    const definition = getActionDefinition(id);
    definition.validate?.(options);
    const promptName = resolveDefinitionValue(
      definition.promptName,
      options
    ) as CreateSessionOptions['promptName'];
    const sessionId = await this.createSession(
      {
        promptName,
        ...options,
      } as CreateSessionOptions,
      options.signal
    );
    options.signal?.throwIfAborted();
    this.lastActionSessionId = sessionId;

    const actionId = resolveDefinitionValue(definition.actionId, options);
    const actionVersion = resolveDefinitionValue(
      definition.actionVersion,
      options
    );
    const transportOptions = {
      ...options,
      client: this.client,
      sessionId,
      content: definition.buildContent?.(options) ?? options.input,
      params: definition.buildParams?.(options),
      timeout: definition.timeout,
      endpoint: definition.endpoint,
      actionId,
      actionVersion,
    };

    const stream =
      definition.responseType === 'image'
        ? toImage(transportOptions)
        : textToText(transportOptions);
    return this.wrapTextStream(
      stream as AsyncIterable<string>,
      id,
      recordedOptions
    );
  }
}

export function createAIRequestService(
  gql: <Query extends GraphQLQuery>(
    options: QueryOptions<Query>
  ) => Promise<QueryResponse<Query>>,
  eventSource: (
    url: string,
    eventSourceInitDict?: EventSourceInit
  ) => EventSource,
  realtime: Pick<NbstoreService['realtime'], 'request'>,
  syncSelectedSources?: (
    docIds: string[],
    signal?: AbortSignal
  ) => Promise<void>,
  fetch?: CopilotClient['fetch']
) {
  return new AIRequestService(
    new CopilotClient(gql, eventSource, realtime, fetch),
    syncSelectedSources
  );
}
