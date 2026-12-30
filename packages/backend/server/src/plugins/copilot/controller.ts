import {
  BeforeApplicationShutdown,
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  Post,
  Query,
  Req,
  RequestMethod,
  Res,
  Sse,
} from '@nestjs/common';
import { METHOD_METADATA } from '@nestjs/common/constants.js';
import type { Request, Response } from 'express';
import {
  BehaviorSubject,
  catchError,
  concatWith,
  defer,
  EMPTY,
  filter,
  finalize,
  from,
  interval,
  lastValueFrom,
  map,
  merge,
  Observable,
  of,
  ReplaySubject,
  take,
  takeUntil,
  tap,
} from 'rxjs';
import { z } from 'zod';

import {
  BadRequest,
  CallMetric,
  Config,
  CopilotSessionNotFound,
  mapSseError,
  metrics,
  UnsplashIsNotConfigured,
} from '../../base';
import { CurrentUser } from '../../core/auth';
import {
  copilotClientToolsVersion,
  copilotFinishReasonVersion,
} from '../../native';
import { AnswerStates, type RunningAnswer } from './conversation/answer-state';
import { ConversationInboxService } from './conversation/inbox';
import { CopilotEnabled } from './feature';
import {
  ActionStreamHost,
  projectActionEventToChatEvent,
} from './runtime/hosts/action-stream-host';
import { ConversationHost } from './runtime/hosts/conversation-host';
import { isRateLimited, isRouteUnavailable } from './runtime/native-errors';
import {
  PLUGIN_CHAT_INPUT_CHARS,
  type PluginChatChunk,
  type PluginChatEnd,
  PluginChatSchema,
} from './runtime/plugin-chat';
import { TurnOrchestrator } from './runtime/turn-orchestrator';
import { ChatQuerySchema } from './types';
import { getReaderSignal, getSignal } from './utils';

export interface ChatEvent {
  type: 'event' | 'attachment' | 'message' | 'error' | 'ping' | 'complete';
  id?: string;
  data: string | object;
}

const PING_INTERVAL = 5000;

const AnswerIdSchema = z.string().uuid();
const MessageIdSchema = z.string().min(1);

@CopilotEnabled()
@Controller('/api/copilot')
export class CopilotController implements BeforeApplicationShutdown {
  private readonly ongoingStreamCount$ = new BehaviorSubject(0);

  constructor(
    private readonly config: Config,
    private readonly orchestrator: TurnOrchestrator,
    private readonly actionStreams: ActionStreamHost,
    private readonly answers: AnswerStates,
    private readonly inbox: ConversationInboxService,
    private readonly conversations: ConversationHost
  ) {}

  async beforeApplicationShutdown() {
    await lastValueFrom(
      this.ongoingStreamCount$.asObservable().pipe(
        filter(count => count === 0),
        take(1)
      )
    );
    this.ongoingStreamCount$.complete();
  }

  private mergePingStream(
    messageId: string | undefined,
    source$: Observable<ChatEvent>,
    signal: AbortSignal,
    completion: () => Partial<PluginChatEnd> = () => ({})
  ): Observable<ChatEvent> {
    return defer(() => {
      let failed = false;
      const ended$ = new ReplaySubject<void>(1);
      const ping$ = interval(PING_INTERVAL).pipe(
        map(() => ({ type: 'ping' as const, id: messageId, data: '' })),
        takeUntil(ended$)
      );
      const messages$ = source$.pipe(
        tap(event => {
          if (event.type === 'error') failed = true;
        }),
        concatWith(
          defer(() =>
            failed || signal.aborted
              ? EMPTY
              : of<ChatEvent>({
                  type: 'complete',
                  id: messageId,
                  data: { version: 1, ...completion() },
                })
          )
        ),
        finalize(() => {
          ended$.next();
          ended$.complete();
        })
      );
      return merge(messages$, ping$);
    });
  }

  private toMessageEvent(messageId: string | undefined, data: string | object) {
    return { type: 'message' as const, id: messageId, data };
  }

  private toAttachmentEvent(messageId: string | undefined, data: string) {
    return { type: 'attachment' as const, id: messageId, data };
  }

  private pluginError(error: unknown): Observable<ChatEvent> {
    const status = isRateLimited(error)
      ? 429
      : isRouteUnavailable(error)
        ? 501
        : error &&
            typeof error === 'object' &&
            'status' in error &&
            typeof error.status === 'number' &&
            [400, 401, 402, 403, 404, 408, 429, 500, 501, 503, 504].includes(
              error.status
            )
          ? error.status
          : 500;
    return of({ type: 'error', data: { status } });
  }

  @Get('/plugins/capabilities')
  pluginCapabilities(@CurrentUser() _user: CurrentUser) {
    return {
      generation: 1,
      routeCheck: 1,
      finishReason: copilotFinishReasonVersion() ?? 0,
      ephemeral: 1,
      search: 1,
      ...(copilotClientToolsVersion()
        ? { chat: 1, chatInputChars: PLUGIN_CHAT_INPUT_CHARS }
        : {}),
    };
  }

  /**
   * One whole request of a plugin in one call. Every refusal except that of
   * the session is an `error` event with a status, also before the answer.
   */
  @Sse('/plugins/generate', { [METHOD_METADATA]: RequestMethod.POST })
  @HttpCode(200)
  @CallMetric('ai', 'plugin_chat', { timer: true })
  async pluginChat(
    @CurrentUser() user: CurrentUser,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Body() body: unknown
  ): Promise<Observable<ChatEvent>> {
    const input = PluginChatSchema.safeParse(body);
    if (!input.success) return this.pluginError(new BadRequest());
    // Nobody but the plugin reads the answer, so it ends with the connection.
    const closed = new AbortController();
    if (req.socket.destroyed) closed.abort();
    res.once('close', () => closed.abort());
    let stream: AsyncGenerator<PluginChatChunk, PluginChatEnd>;
    try {
      stream = await this.orchestrator.streamPluginChat(
        user.id,
        input.data,
        closed.signal
      );
    } catch (error) {
      return this.pluginError(error);
    }
    this.ongoingStreamCount$.next(this.ongoingStreamCount$.value + 1);
    const completion: Partial<PluginChatEnd> = {};
    const chunks = async function* () {
      Object.assign(completion, yield* stream);
    };
    return this.mergePingStream(
      undefined,
      from(chunks()).pipe(
        map(data => this.toMessageEvent(undefined, data)),
        catchError(error => this.pluginError(error)),
        finalize(() => {
          this.ongoingStreamCount$.next(this.ongoingStreamCount$.value - 1);
        })
      ),
      closed.signal,
      () => completion
    );
  }

  @Sse('/chat/:sessionId/plugin-stream')
  async pluginStream(
    @CurrentUser() user: CurrentUser,
    @Req() req: Request,
    @Param('sessionId') sessionId: string,
    @Query() query: Record<string, string>
  ): Promise<Observable<ChatEvent>> {
    const { messageId, routeTargetId, byokLeaseId } = query;
    return this.streamObjects(
      user,
      req,
      sessionId,
      {
        ...(messageId ? { messageId } : {}),
        ...(routeTargetId ? { routeTargetId } : {}),
        ...(byokLeaseId ? { byokLeaseId } : {}),
        toolsConfig: JSON.stringify({ enabled: false }),
        reasoning: 'false',
      },
      true
    );
  }

  @Sse('/chat/:sessionId/stream')
  @CallMetric('ai', 'chat_stream', { timer: true })
  async chatStream(
    @CurrentUser() user: CurrentUser,
    @Req() req: Request,
    @Param('sessionId') sessionId: string,
    @Query() query: Record<string, string>
  ): Promise<Observable<ChatEvent>> {
    try {
      const { signal, onConnectionClosed } = getSignal(req);
      let endBeforePromiseResolve = false;
      onConnectionClosed(isAborted => {
        if (isAborted) {
          endBeforePromiseResolve = true;
        }
      });

      const prepared = await this.orchestrator.streamText(
        user.id,
        sessionId,
        query,
        signal,
        () => endBeforePromiseResolve
      );

      metrics.ai.counter('chat_stream_calls').add(1);
      this.ongoingStreamCount$.next(this.ongoingStreamCount$.value + 1);

      const source$ = from(prepared.stream).pipe(
        map(data => this.toMessageEvent(prepared.messageId, data)),
        catchError(e => {
          metrics.ai.counter('chat_stream_errors').add(1, { stage: 'stream' });
          return mapSseError(e, { endpoint: 'chat', stage: 'stream' });
        }),
        finalize(() => {
          this.ongoingStreamCount$.next(this.ongoingStreamCount$.value - 1);
        })
      );

      return this.mergePingStream(prepared.messageId, source$, signal);
    } catch (err) {
      metrics.ai.counter('chat_stream_errors').add(1, { stage: 'prepare' });
      return mapSseError(err, { endpoint: 'chat', stage: 'prepare' });
    }
  }

  /**
   * How the last answer goes, and whether the chat has the question. It says
   * nothing that this user was not told, so it also answers without access.
   */
  @Get('/chat/:sessionId/answer')
  async answer(
    @CurrentUser() user: CurrentUser,
    @Param('sessionId') sessionId: string,
    @Query('messageId') messageId?: string
  ) {
    const accepted = messageId
      ? await this.inbox.isAccepted(user.id, sessionId, messageId)
      : undefined;
    return { accepted, ...(await this.answers.get(user.id, sessionId)) };
  }

  /** Closing the page does not end an answer, so a person's Stop says it. */
  @Post('/chat/:sessionId/stop')
  @HttpCode(204)
  async stopAnswer(
    @CurrentUser() user: CurrentUser,
    @Param('sessionId') sessionId: string,
    @Query('answerId') answerId: unknown
  ) {
    await this.answers.stop(user.id, sessionId, AnswerIdSchema.parse(answerId));
  }

  /**
   * Adds a submitted question to its chat without starting an answer, running
   * embeddings, or calling any AI provider.
   */
  @Post('/chat/:sessionId/keep')
  @HttpCode(200)
  async keepMessage(
    @CurrentUser() user: CurrentUser,
    @Param('sessionId') sessionId: string,
    @Query('messageId') messageId: unknown
  ) {
    const parsed = MessageIdSchema.parse(messageId);
    let scope;
    try {
      scope = await this.inbox.assertOwned(user.id, sessionId, parsed);
    } catch (error) {
      if (error instanceof CopilotSessionNotFound) {
        return { status: 'missing' as const };
      }
      throw error;
    }
    if (scope.promptAction) {
      return { status: 'missing' as const };
    }
    const result = await this.conversations.keepMessage(
      user.id,
      sessionId,
      parsed
    );
    if (result.status === 'kept' && result.isLatestTurn) {
      await this.answers.recordStopped(
        user.id,
        sessionId,
        parsed,
        result.wasNewlyAccepted
      );
    }
    return { status: result.status };
  }

  @Sse('/chat/:sessionId/stream-object')
  @CallMetric('ai', 'chat_object_stream', { timer: true })
  async chatStreamObject(
    @CurrentUser() user: CurrentUser,
    @Req() req: Request,
    @Param('sessionId') sessionId: string,
    @Query() query: Record<string, string>
  ): Promise<Observable<ChatEvent>> {
    return this.streamObjects(user, req, sessionId, query, false);
  }

  private async streamObjects(
    user: CurrentUser,
    req: Request,
    sessionId: string,
    { answerId, ...query }: Record<string, string>,
    plugin: boolean
  ): Promise<Observable<ChatEvent>> {
    let answer: RunningAnswer | undefined;
    try {
      const closed = getReaderSignal(req);
      const session = plugin
        ? undefined
        : await this.inbox.assertOwned(user.id, sessionId, query.messageId);
      // A chat finishes without its reader, however the connection closed: only
      // Stop ends it. What a plugin or an action such as "Improve writing" gets
      // has no other reader.
      if (session && !session.promptAction) {
        const id = AnswerIdSchema.optional().parse(answerId);
        const { retry } = ChatQuerySchema.parse(query);
        answer = await this.answers.start(
          user.id,
          sessionId,
          query.messageId,
          id,
          retry
        );
      }
      const prepared = await this.orchestrator.streamObject(
        user.id,
        sessionId,
        query,
        answer?.signal ?? closed,
        plugin
      );

      metrics.ai.counter('chat_object_stream_calls').add(1);
      this.ongoingStreamCount$.next(this.ongoingStreamCount$.value + 1);

      const completion: Partial<PluginChatEnd> = {};
      const { stream } = prepared;
      const pluginChunks = async function* () {
        const finishReason = yield* stream;
        if (finishReason) completion.finishReason = finishReason;
      };

      const chunks = answer ? answer.follow(stream) : pluginChunks();
      const source$ = from<AsyncIterable<string | object>>(chunks).pipe(
        map(data => this.toMessageEvent(prepared.messageId, data)),
        catchError(e => {
          metrics.ai
            .counter('chat_object_stream_errors')
            .add(1, { stage: 'stream' });
          if (plugin) {
            return this.pluginError(e);
          }
          return mapSseError(e, {
            endpoint: 'chat_object',
            stage: 'stream',
          });
        }),
        finalize(() => {
          this.ongoingStreamCount$.next(this.ongoingStreamCount$.value - 1);
        })
      );

      return this.mergePingStream(
        prepared.messageId,
        source$,
        closed,
        () => completion
      );
    } catch (err) {
      await answer?.fail(err);
      if (answer?.signal.aborted && err === answer.signal.reason) {
        return of<ChatEvent>({ type: 'complete', data: { version: 1 } });
      }
      metrics.ai
        .counter('chat_object_stream_errors')
        .add(1, { stage: 'prepare' });
      if (plugin) {
        return this.pluginError(err);
      }
      return mapSseError(err, {
        endpoint: 'chat_object',
        stage: 'prepare',
      });
    }
  }

  @Sse('/actions/:sessionId/stream')
  @CallMetric('ai', 'action_stream', { timer: true })
  async actionStream(
    @CurrentUser() user: CurrentUser,
    @Req() req: Request,
    @Param('sessionId') sessionId: string,
    @Query() query: Record<string, string>
  ): Promise<Observable<ChatEvent>> {
    try {
      const signal = getReaderSignal(req);

      const prepared = await this.actionStreams.stream(
        user.id,
        sessionId,
        query,
        signal
      );
      metrics.ai.counter('action_stream_calls').add(1);
      this.ongoingStreamCount$.next(this.ongoingStreamCount$.value + 1);

      const source$ = from(prepared.stream).pipe(
        map(data => projectActionEventToChatEvent(prepared.messageId, data)),
        catchError(e => {
          metrics.ai
            .counter('action_stream_errors')
            .add(1, { stage: 'stream' });
          return mapSseError(e, { endpoint: 'action', stage: 'stream' });
        }),
        finalize(() =>
          this.ongoingStreamCount$.next(this.ongoingStreamCount$.value - 1)
        )
      );

      return this.mergePingStream(prepared.messageId, source$, signal);
    } catch (err) {
      metrics.ai.counter('action_stream_errors').add(1, { stage: 'prepare' });
      return mapSseError(err, { endpoint: 'action', stage: 'prepare' });
    }
  }

  @Sse('/chat/:sessionId/images')
  @CallMetric('ai', 'chat_images', { timer: true })
  async chatImagesStream(
    @CurrentUser() user: CurrentUser,
    @Req() req: Request,
    @Param('sessionId') sessionId: string,
    @Query() query: Record<string, string>
  ): Promise<Observable<ChatEvent>> {
    try {
      const signal = getReaderSignal(req);

      const prepared = await this.orchestrator.streamImages(
        user.id,
        sessionId,
        query,
        signal,
        () => signal.aborted
      );
      metrics.ai.counter('images_stream_calls').add(1);
      this.ongoingStreamCount$.next(this.ongoingStreamCount$.value + 1);

      const source$ = from(prepared.stream).pipe(
        map(attachment =>
          this.toAttachmentEvent(prepared.messageId, attachment)
        ),
        catchError(e => {
          metrics.ai
            .counter('images_stream_errors')
            .add(1, { stage: 'stream' });
          return mapSseError(e, { endpoint: 'images', stage: 'stream' });
        }),
        finalize(() =>
          this.ongoingStreamCount$.next(this.ongoingStreamCount$.value - 1)
        )
      );

      return this.mergePingStream(prepared.messageId, source$, signal);
    } catch (err) {
      metrics.ai.counter('images_stream_errors').add(1, { stage: 'prepare' });
      return mapSseError(err, { endpoint: 'images', stage: 'prepare' });
    }
  }

  @Get('/unsplash/photos')
  @CallMetric('ai', 'unsplash')
  async unsplashPhotos(
    @Req() req: Request,
    @Res() res: Response,
    @Query() params: Record<string, string>
  ) {
    const { key } = this.config.copilot.unsplash;
    if (!key) {
      throw new UnsplashIsNotConfigured();
    }

    const query = new URLSearchParams(params);
    const response = await fetch(
      `https://api.unsplash.com/search/photos?${query}`,
      {
        headers: { Authorization: `Client-ID ${key}` },
        signal: getSignal(req).signal,
      }
    );

    res.set({
      'Content-Type': response.headers.get('Content-Type'),
      'Content-Length': response.headers.get('Content-Length'),
      'X-Ratelimit-Limit': response.headers.get('X-Ratelimit-Limit'),
      'X-Ratelimit-Remaining': response.headers.get('X-Ratelimit-Remaining'),
    });

    res.status(response.status).send(await response.json());
  }
}
