import { showAILoginRequiredAtom } from '@affine/core/components/affine/auth/ai-login-required';
import type { AIToolsConfig } from '@affine/core/modules/ai-button';
import type { NbstoreService } from '@affine/core/modules/storage';
import { UserFriendlyError } from '@affine/error';
import {
  cleanupCopilotSessionMutation,
  createCopilotMessageMutation,
  createCopilotSessionMutation,
  createCopilotSessionWithHistoryMutation,
  forkCopilotSessionMutation,
  getCopilotHistoriesQuery,
  getCopilotHistoryIdsQuery,
  getCopilotRecentSessionsQuery,
  getCopilotSessionQuery,
  getCopilotSessionsQuery,
  type GraphQLQuery,
  type PaginationInput,
  type QueryOptions,
  type QueryResponse,
  type RequestOptions,
  updateCopilotSessionMutation,
  withdrawCopilotMessageMutation,
} from '@affine/graphql';
import { getCurrentStore } from '@toeverything/infra';

import {
  AIProviderFailedError,
  type AIProviderFailure,
  AIUnavailableError,
  GeneralNetworkError,
  NoAccessError,
  PaymentRequiredError,
  SelectedSourcesFailedError,
  SelectedSourcesLimitExceededError,
  SelectedSourcesProcessingError,
  SelectedSourcesUnavailableError,
  UnauthorizedError,
} from '../../provider/error';

export enum Endpoint {
  Action = 'action',
  StreamObject = 'stream-object',
  PluginText = 'plugin-stream',
  Images = 'images',
}

type OptionsField<T extends GraphQLQuery> =
  RequestOptions<T>['variables'] extends { options: infer U } ? U : never;

function toUserFriendlyError(err: any): UserFriendlyError {
  return err instanceof UserFriendlyError
    ? err
    : UserFriendlyError.fromAny(err);
}

function isAbortError(error: UserFriendlyError) {
  return (
    error.name === 'REQUEST_ABORTED' ||
    error.code === 'REQUEST_ABORTED' ||
    error.message?.toLowerCase().includes('aborted') === true
  );
}

const PROVIDER_FAILURES: AIProviderFailure[] = [
  'key',
  'credit',
  'limit',
  'unavailable',
  'unreachable',
  'model',
  'request',
  'pictures',
];

/** A Stop is asked again soon, instead of waiting as long as other requests. */
const STOP_TIMEOUT = 5_000;
/** For a question that is only added to its chat. */
const KEEP_TIMEOUT = 20_000;

function responseStatus(error: UserFriendlyError) {
  const cause = error.cause as { status?: unknown } | undefined;
  return typeof cause?.status === 'number' ? cause.status : error.status;
}

function codeToError(error: UserFriendlyError) {
  if (error.name === 'COPILOT_SELECTED_SOURCES_PROCESSING') {
    return new SelectedSourcesProcessingError(error.message);
  }
  if (error.name === 'COPILOT_SELECTED_SOURCES_FAILED') {
    return new SelectedSourcesFailedError(error.message);
  }
  if (error.name === 'COPILOT_SELECTED_SOURCES_UNAVAILABLE') {
    return new SelectedSourcesUnavailableError(error.message);
  }
  if (error.name === 'COPILOT_SELECTED_SOURCES_LIMIT_EXCEEDED') {
    return new SelectedSourcesLimitExceededError(error.message);
  }
  if (error.name === 'NO_COPILOT_PROVIDER_AVAILABLE') {
    return new AIUnavailableError('no-provider', error.message);
  }
  if (error.name === 'COPILOT_PROVIDER_SIDE_ERROR') {
    // The server's own provider is not set up in the workspace.
    const reason = PROVIDER_FAILURES.find(kind => kind === error.data?.kind);
    if (reason) {
      return new AIProviderFailedError(
        error.data.provider === 'affine_cloud' &&
          (reason === 'key' || reason === 'credit' || reason === 'model')
          ? 'unavailable'
          : reason
      );
    }
  }
  // The server has no error of its own for this.
  if (
    error.name === 'ACTION_FORBIDDEN' &&
    error.message === 'Copilot is disabled.'
  ) {
    return new AIUnavailableError('off', error.message);
  }
  switch (error.status) {
    case 401:
      return new UnauthorizedError();
    case 402:
      return new PaymentRequiredError();
    case 403:
      return new NoAccessError();
    default:
      return new GeneralNetworkError(
        error.code
          ? `${error.code}: ${error.message}\nIdentify: ${error.name}`
          : error.message,
        error.isNetworkError()
      );
  }
}

export type AICreatedMessage = {
  readonly sessionId: string;
  readonly messageId: string;
};

/** Older servers cannot tell whether a message reached the chat. */
export type AIWithdrawOutcome =
  | 'withdrawn'
  | 'accepted'
  | 'unsupported'
  /** The chat does not exist any more. */
  | 'missing';

/** What became of a question that was stopped before its chat had it. */
export type AIKeepOutcome =
  | 'kept'
  /** It was withdrawn or is too old, or the server refuses it for good. */
  | 'gone'
  /** The chat does not exist, or belongs to somebody else. */
  | 'missing'
  /** The server is too old: it would answer the question. */
  | 'unsupported';

/** What the server knows about the last answer of a chat. */
export type AIAnswerState = {
  /** Whether the chat has the message that was asked about. */
  readonly accepted?: boolean;
  /** The message that is answered, unless it is answered again. */
  readonly messageId?: string;
  /** Undefined if the server is too old to stop it. */
  readonly answerId?: string;
  /** Undefined if no answer was asked for within a day, or it was cut off. */
  readonly state?: 'running' | 'answered' | 'stopped' | 'failed';
  readonly error?: Error;
};

export function resolveError(err: any) {
  const original = toUserFriendlyError(err);
  const error = codeToError(original);
  // Chat has one error for most failures. Plugins are told them apart.
  error.cause = original;
  return error;
}

export function handleError(src: any) {
  const err = resolveError(src);
  if (err instanceof UnauthorizedError) {
    getCurrentStore().set(showAILoginRequiredAtom, true);
  }
  return err;
}

export class CopilotClient {
  constructor(
    readonly gql: <Query extends GraphQLQuery>(
      options: QueryOptions<Query>
    ) => Promise<QueryResponse<Query>>,
    readonly eventSource: (
      url: string,
      eventSourceInitDict?: EventSourceInit
    ) => EventSource,
    readonly realtime?: Pick<NbstoreService['realtime'], 'request'>,
    readonly fetch?: (
      input: string,
      init?: RequestInit & { timeout?: number }
    ) => Promise<Response>
  ) {}

  async createSession(
    options: OptionsField<typeof createCopilotSessionMutation>,
    requestOptions?: Pick<
      RequestOptions<typeof createCopilotSessionMutation>,
      'signal' | 'timeout'
    >
  ) {
    try {
      const res = await this.gql({
        query: createCopilotSessionMutation,
        variables: {
          options,
        },
        signal: requestOptions?.signal,
        timeout: requestOptions?.timeout,
      });
      return res.createCopilotSession;
    } catch (err) {
      throw resolveError(err);
    }
  }

  async createSessionWithHistory(
    options: OptionsField<typeof createCopilotSessionWithHistoryMutation>,
    signal?: AbortSignal
  ) {
    try {
      const res = await this.gql({
        query: createCopilotSessionWithHistoryMutation,
        variables: { options },
        signal,
      });
      return res.createCopilotSessionWithHistory;
    } catch (err) {
      throw resolveError(err);
    }
  }

  async updateSession(
    options: OptionsField<typeof updateCopilotSessionMutation>,
    signal?: AbortSignal
  ) {
    try {
      const res = await this.gql({
        query: updateCopilotSessionMutation,
        variables: {
          options,
        },
        signal,
      });
      return res.updateCopilotSession;
    } catch (err) {
      throw resolveError(err);
    }
  }

  async forkSession(
    options: OptionsField<typeof forkCopilotSessionMutation>,
    signal?: AbortSignal
  ) {
    try {
      const res = await this.gql({
        query: forkCopilotSessionMutation,
        variables: {
          options,
        },
        signal,
      });
      return res.forkCopilotSession;
    } catch (err) {
      throw resolveError(err);
    }
  }

  async createMessage(
    options: OptionsField<typeof createCopilotMessageMutation>,
    requestOptions?: Pick<
      RequestOptions<typeof createCopilotMessageMutation>,
      'timeout' | 'signal'
    >
  ) {
    let messageId: unknown;
    try {
      const res = await this.gql({
        query: createCopilotMessageMutation,
        variables: {
          options,
        },
        timeout: requestOptions?.timeout,
        signal: requestOptions?.signal,
      });
      messageId = res?.createCopilotMessage;
    } catch (err) {
      throw resolveError(err);
    }
    if (typeof messageId !== 'string' || !messageId.trim()) {
      throw new GeneralNetworkError('AI message could not be saved.');
    }
    return messageId;
  }

  /** Decides an unknown delivery. A withdrawn message is safe to send again. */
  async withdrawMessage(
    { sessionId, messageId }: AICreatedMessage,
    signal?: AbortSignal
  ): Promise<AIWithdrawOutcome> {
    let withdrawn: unknown;
    try {
      const res = await this.gql({
        query: withdrawCopilotMessageMutation,
        variables: { sessionId, messageId },
        signal,
      });
      withdrawn = res?.withdrawCopilotMessage;
    } catch (err) {
      const error = toUserFriendlyError(err);
      if (
        error.name === 'GRAPHQL_BAD_REQUEST' &&
        error.message.includes('Cannot query field "withdrawCopilotMessage"')
      )
        return 'unsupported';
      if (error.name === 'COPILOT_SESSION_NOT_FOUND') return 'missing';
      throw codeToError(error);
    }
    if (typeof withdrawn !== 'boolean')
      throw new GeneralNetworkError(
        'AI message delivery could not be checked.'
      );
    return withdrawn ? 'withdrawn' : 'accepted';
  }

  /**
   * Without a reader the server goes on, so it has to hear of a Stop. One that
   * is too old to know of it is left alone.
   */
  async stopAnswer(sessionId: string, answerId: string) {
    await this.markStopped(sessionId, answerId);
  }

  /** False if the server does not know of Stop. */
  private async markStopped(sessionId: string, answerId: string) {
    if (!this.fetch) return false;
    const query = this.paramsToQueryString({ answerId });
    try {
      await this.fetch(`/api/copilot/chat/${sessionId}/stop?${query}`, {
        method: 'POST',
        timeout: STOP_TIMEOUT,
      });
      return true;
    } catch (err) {
      const error = toUserFriendlyError(err);
      if (responseStatus(error) !== 404) throw resolveError(error);
      return false;
    }
  }

  /**
   * Adds a question to its chat without starting an answer. Older servers
   * without `/keep` return HTTP 404 and are reported as `unsupported`.
   */
  async keepMessage({
    sessionId,
    messageId,
  }: AICreatedMessage): Promise<AIKeepOutcome> {
    if (!this.fetch) return 'unsupported';
    const query = this.paramsToQueryString({ messageId });
    try {
      const response = await this.fetch(
        `/api/copilot/chat/${sessionId}/keep?${query}`,
        {
          method: 'POST',
          timeout: KEEP_TIMEOUT,
          signal: AbortSignal.timeout(KEEP_TIMEOUT),
        }
      );
      if (!response.ok) {
        if (response.status === 404) return 'unsupported';
        if ([400, 402, 403, 413, 422].includes(response.status)) return 'gone';
        throw resolveError({
          status: response.status,
          code: 'INTERNAL_SERVER_ERROR',
          type: 'INTERNAL_SERVER_ERROR',
          name: 'INTERNAL_SERVER_ERROR',
          message: 'AI message could not be saved.',
        });
      }
      const body = (await response.json().catch(() => null)) as {
        status?: unknown;
      } | null;
      if (
        body?.status === 'kept' ||
        body?.status === 'missing' ||
        body?.status === 'gone'
      ) {
        return body.status;
      }
      throw new GeneralNetworkError('AI message could not be saved.');
    } catch (err) {
      if (err instanceof GeneralNetworkError) throw err;
      const error = toUserFriendlyError(err);
      const status = responseStatus(error);
      if (status === 404) return 'unsupported';
      if ([400, 402, 403, 413, 422].includes(status)) return 'gone';
      throw resolveError(error);
    }
  }

  /** Undefined if the server is too old to know, or the chat is gone. */
  async getAnswer(
    sessionId: string,
    messageId?: string,
    signal?: AbortSignal
  ): Promise<AIAnswerState | undefined> {
    const query = this.paramsToQueryString({ messageId });
    try {
      const response = await this.fetch?.(
        `/api/copilot/chat/${sessionId}/answer?${query}`,
        { signal }
      );
      if (!response) return;
      const { error, ...answer } = await response.json();
      return error ? { ...answer, error: resolveError(error) } : answer;
    } catch (err) {
      const error = toUserFriendlyError(err);
      if (responseStatus(error) === 404) return;
      throw resolveError(error);
    }
  }

  async getSession(workspaceId: string, sessionId: string) {
    try {
      const res = await this.gql({
        query: getCopilotSessionQuery,
        variables: { sessionId, workspaceId },
      });
      return res.currentUser?.copilot?.chats?.edges?.[0]?.node;
    } catch (err) {
      throw resolveError(err);
    }
  }

  async getSessions(
    workspaceId: string,
    pagination: PaginationInput,
    docId?: string,
    options?: RequestOptions<
      typeof getCopilotSessionsQuery
    >['variables']['options'],
    signal?: AbortSignal
  ) {
    try {
      const res = await this.gql({
        query: getCopilotSessionsQuery,
        variables: {
          workspaceId,
          pagination,
          docId,
          options,
        },
        signal,
      });
      return res.currentUser?.copilot?.chats.edges.map(e => e.node);
    } catch (err) {
      const parsed = toUserFriendlyError(err);
      if (isAbortError(parsed) && signal?.aborted) {
        return [];
      }
      throw resolveError(parsed);
    }
  }

  async getRecentSessions(
    workspaceId: string,
    limit?: number,
    offset?: number
  ) {
    try {
      const res = await this.gql({
        query: getCopilotRecentSessionsQuery,
        variables: {
          workspaceId,
          limit,
          offset,
        },
      });
      return res.currentUser?.copilot?.chats.edges.map(e => e.node);
    } catch (err) {
      const parsed = toUserFriendlyError(err);
      if (isAbortError(parsed)) {
        return [];
      }
      throw resolveError(parsed);
    }
  }

  async getHistories(
    workspaceId: string,
    pagination: PaginationInput,
    docId?: string,
    options?: RequestOptions<
      typeof getCopilotHistoriesQuery
    >['variables']['options'],
    signal?: AbortSignal
  ) {
    try {
      const res = await this.gql({
        query: getCopilotHistoriesQuery,
        variables: {
          workspaceId,
          pagination,
          docId,
          options,
        },
        signal,
      });

      return res.currentUser?.copilot?.chats.edges.map(e => e.node);
    } catch (err) {
      const parsed = toUserFriendlyError(err);
      if (isAbortError(parsed) && signal?.aborted) {
        return [];
      }
      throw resolveError(parsed);
    }
  }

  async getHistoryIds(
    workspaceId: string,
    pagination: PaginationInput,
    docId?: string,
    options?: RequestOptions<
      typeof getCopilotHistoryIdsQuery
    >['variables']['options'],
    signal?: AbortSignal
  ) {
    try {
      const res = await this.gql({
        query: getCopilotHistoryIdsQuery,
        variables: {
          workspaceId,
          pagination,
          docId,
          options,
        },
        signal,
      });

      return res.currentUser?.copilot?.chats.edges.map(e => e.node);
    } catch (err) {
      const parsed = toUserFriendlyError(err);
      if (isAbortError(parsed) && signal?.aborted) {
        return [];
      }
      throw resolveError(parsed);
    }
  }

  async cleanupSessions(
    input: {
      workspaceId: string;
      docId: string | undefined;
      sessionIds: string[];
    },
    requestOptions?: Pick<
      RequestOptions<typeof cleanupCopilotSessionMutation>,
      'signal' | 'timeout'
    >
  ) {
    try {
      const res = await this.gql({
        query: cleanupCopilotSessionMutation,
        variables: {
          input,
        },
        signal: requestOptions?.signal,
        timeout: requestOptions?.timeout,
      });
      return res.cleanupCopilotSession;
    } catch (err) {
      throw resolveError(err);
    }
  }

  // Text or image to text
  chatTextStream(
    {
      sessionId,
      messageId,
      reasoning,
      profileId,
      modelId,
      routeTargetId,
      toolsConfig,
      actionId,
      actionVersion,
      runId,
      retry,
      byokLeaseId,
      answerId,
    }: {
      sessionId: string;
      messageId?: string;
      reasoning?: boolean;
      profileId?: string;
      modelId?: string;
      routeTargetId?: string;
      toolsConfig?: AIToolsConfig;
      actionId?: string;
      actionVersion?: string;
      runId?: string;
      retry?: boolean;
      byokLeaseId?: string;
      answerId?: string;
    },
    endpoint = Endpoint.StreamObject
  ) {
    let url =
      endpoint === Endpoint.Action
        ? `/api/copilot/actions/${sessionId}/stream`
        : `/api/copilot/chat/${sessionId}/${endpoint}`;
    const queryString = this.paramsToQueryString({
      messageId,
      reasoning,
      profileId,
      modelId,
      routeTargetId,
      toolsConfig,
      actionId,
      actionVersion,
      runId,
      retry,
      byokLeaseId,
      answerId,
    });
    if (queryString) {
      url += `?${queryString}`;
    }
    return this.eventSource(url);
  }

  // Text or image to images
  imagesStream(
    sessionId: string,
    messageId?: string,
    seed?: string,
    endpoint = Endpoint.Images,
    byokLeaseId?: string
  ) {
    let url = `/api/copilot/chat/${sessionId}/${endpoint}`;
    const queryString = this.paramsToQueryString({
      messageId,
      seed,
      byokLeaseId,
    });
    if (queryString) {
      url += `?${queryString}`;
    }
    return this.eventSource(url);
  }

  paramsToQueryString(
    params: Record<string, string | boolean | undefined | Record<string, any>>
  ) {
    const queryString = new URLSearchParams();
    Object.entries(params).forEach(([key, value]) => {
      if (typeof value === 'boolean') {
        if (value) {
          queryString.append(key, 'true');
        }
      } else if (typeof value === 'string') {
        queryString.append(key, value);
      } else if (typeof value === 'object' && value !== null) {
        queryString.append(key, JSON.stringify(value));
      }
    });
    return queryString.toString();
  }

  async getEmbeddingStatus(workspaceId: string) {
    if (!this.realtime) {
      throw new Error('Realtime client is required');
    }
    return await this.realtime.request(
      'workspace.embedding.progress.get',
      { workspaceId },
      { timeoutMs: 10000 }
    );
  }
}
