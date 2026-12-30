import { BadRequestException, Injectable } from '@nestjs/common';

import { BackendRuntimeEmbeddingService } from '../../../core/backend-runtime';
import type { CopilotScopeMode } from '../access';
import { type Turn } from '../core';
import {
  type ModelConditions,
  ModelInputType,
  type PromptParams,
  type StreamObject,
} from '../providers/types';
import { ChatSession } from '../session';
import { ChatQuerySchema } from '../types';
import { getTools } from '../utils';
import { CapabilityRuntime } from './capability-runtime';
import { ConversationHost } from './hosts/conversation-host';
import { ImageResultHost } from './hosts/image-result-host';
import { TurnPersistence } from './hosts/turn-persistence';
import {
  PLUGIN_ROUTE_PROMPT,
  type PluginChatInput,
  preparePluginChat,
} from './plugin-chat';

/** For the person who waits for the answer. It is not stored with the chat. */
export type AnswerNotice = { type: 'notice'; notice: 'pictures-left-out' };

@Injectable()
export class TurnOrchestrator {
  constructor(
    private readonly conversations: ConversationHost,
    private readonly runtime: CapabilityRuntime,
    private readonly imageResults: ImageResultHost,
    private readonly turnPersistence: TurnPersistence,
    private readonly embeddings: BackendRuntimeEmbeddingService
  ) {}

  private buildPromptParams(latestTurn?: Turn): Record<string, unknown> {
    return this.conversations.buildLatestTurnPromptParams(latestTurn);
  }

  private async prepareChatSelection(
    userId: string,
    sessionId: string,
    query: Record<string, string | string[]>,
    selection: {
      responseMode: 'text' | 'object' | 'image';
    },
    ephemeral = false,
    signal?: AbortSignal
  ) {
    const prepared = await this.conversations.prepareTurn(
      userId,
      sessionId,
      query,
      ephemeral
    );
    const {
      profileId,
      modelId,
      routeTargetId,
      reasoning,
      webSearch,
      toolsConfig,
      byokLeaseId,
    } = ChatQuerySchema.parse(query);
    const promptParams = this.buildPromptParams(prepared.latestTurn);
    const scope = prepared.latestTurn?.scopeSnapshot?.retrieval;
    if (scope?.mode === 'required' && scope.requiredDocIds.length) {
      signal?.throwIfAborted();
      await this.embeddings.prepareSelectedDocuments(
        prepared.session.config.workspaceId,
        scope.requiredDocIds
      );
    }
    const finalMessage = prepared.session.finish({
      ...prepared.params,
      ...promptParams,
    });
    return {
      prepared,
      finalMessage,
      selection: {
        model: profileId && modelId ? modelId : 'route-selected',
        conditions: { profileId, modelId },
        providerOptions: {
          ...prepared.session.config.promptConfig,
          user: prepared.session.config.userId,
          session: prepared.session.config.sessionId,
          workspace: prepared.session.config.workspaceId,
          profileId,
          byokLeaseId,
          billingUnitId: prepared.latestTurn?.id,
          builtInRouteId: prepared.session.config.promptName,
          managedTargetId: routeTargetId,
          quotaBackedRoutesAllowed: prepared.quotaBackedRoutesAllowed,
          retrievalScope: prepared.latestTurn?.scopeSnapshot?.retrieval,
          selectionInText: ['selectedMarkdown', 'selectedSnapshot'].some(
            key => !!prepared.latestTurn?.metadata[key]
          ),
          featureKind:
            selection.responseMode === 'image'
              ? 'image'
              : selection.responseMode === 'object'
                ? 'action'
                : 'chat',
          reasoning,
          webSearch,
          tools: getTools(
            prepared.session.config.promptConfig?.tools,
            toolsConfig
          ),
        },
      },
    };
  }

  async streamText(
    userId: string,
    sessionId: string,
    query: Record<string, string | string[]>,
    signal?: AbortSignal,
    wasAborted: () => boolean = () => false
  ) {
    const { prepared, finalMessage, selection } =
      await this.prepareChatSelection(
        userId,
        sessionId,
        query,
        {
          responseMode: 'text',
        },
        false,
        signal
      );

    const stream = this.streamTextResult(
      prepared.session,
      selection.conditions,
      finalMessage,
      {
        ...selection.providerOptions,
        signal,
      },
      wasAborted
    );

    return {
      messageId: prepared.messageId,
      model: selection.model,
      finalMessage,
      stream,
    };
  }

  private async *streamTextResult(
    session: ChatSession,
    conditions: ModelConditions,
    finalMessage: ReturnType<ChatSession['finish']>,
    options: Record<string, unknown>,
    wasAborted: () => boolean
  ) {
    let buffer = '';
    for await (const chunk of this.runtime.streamText(
      conditions,
      finalMessage,
      options
    )) {
      buffer += chunk;
      yield chunk;
    }
    await this.turnPersistence.persistTextResult(session, buffer, wasAborted());
  }

  async streamObject(
    userId: string,
    sessionId: string,
    query: Record<string, string | string[]>,
    signal?: AbortSignal,
    ephemeral = false
  ) {
    if (ephemeral) {
      return await this.streamEphemeral(userId, sessionId, query, signal);
    }
    const { prepared, finalMessage, selection } =
      await this.prepareChatSelection(
        userId,
        sessionId,
        query,
        {
          responseMode: 'object',
        },
        false,
        signal
      );

    return {
      messageId: prepared.messageId,
      model: selection.model,
      finalMessage,
      stream: this.streamObjectResult(
        prepared.session,
        selection.conditions,
        finalMessage,
        {
          ...selection.providerOptions,
          signal,
        }
      ),
    };
  }

  /**
   * Answers one request in a session made for it. The answer is not saved, no
   * title is generated and the question is deleted however the stream ends.
   */
  private async streamEphemeral(
    userId: string,
    sessionId: string,
    query: Record<string, string | string[]>,
    signal?: AbortSignal
  ) {
    await this.conversations.claimEphemeral(sessionId, userId);
    const discard = () =>
      this.conversations.discardEphemeral(sessionId, userId);
    try {
      // Nobody reads the stream of a connection that is already gone.
      signal?.throwIfAborted();
      const { prepared, finalMessage, selection } =
        await this.prepareChatSelection(
          userId,
          sessionId,
          query,
          { responseMode: 'object' },
          true,
          signal
        );
      const options: Record<string, unknown> = {
        ...selection.providerOptions,
        // Looked up again, because the time since then has no limit.
        quotaBackedRoutesAllowed: undefined,
        signal,
      };
      const ownKey = await this.runtime.usesOwnKey(
        selection.conditions,
        options
      );
      signal?.throwIfAborted();
      if (!ownKey) await this.conversations.chargeEphemeral(sessionId, userId);
      // A key that is gone by now must not become a hosted request for free.
      options.quotaBackedRoutesAllowed = !ownKey;
      const stream = this.runtime.streamObject(
        selection.conditions,
        finalMessage,
        options
      );
      return {
        messageId: prepared.messageId,
        model: selection.model,
        finalMessage,
        stream: this.thenDiscard(stream, discard),
      };
    } catch (error) {
      await discard();
      throw error;
    }
  }

  /**
   * Answers one round of a plugin's chat. The request comes whole, so nothing
   * of it is stored: only an empty record, for what it costs.
   */
  async streamPluginChat(
    userId: string,
    input: PluginChatInput,
    signal: AbortSignal
  ) {
    signal.throwIfAborted();
    const chat = preparePluginChat(input);
    const { workspaceId, byokLeaseId, routeTargetId } = input;
    const sessionId = await this.conversations.openEphemeral(
      userId,
      workspaceId,
      PLUGIN_ROUTE_PROMPT
    );
    const discard = () =>
      this.conversations.discardEphemeral(sessionId, userId);
    try {
      const options: Record<string, unknown> = {
        user: userId,
        session: sessionId,
        workspace: workspaceId,
        byokLeaseId,
        builtInRouteId: PLUGIN_ROUTE_PROMPT,
        managedTargetId: routeTargetId,
        featureKind: 'action',
        signal,
      };
      const ownKey = await this.runtime.usesOwnKey({}, options);
      signal.throwIfAborted();
      if (!ownKey) await this.conversations.chargeEphemeral(sessionId, userId);
      options.quotaBackedRoutesAllowed = !ownKey;
      return this.thenDiscard(
        this.runtime.streamPluginChat(chat, options),
        discard
      );
    } catch (error) {
      await discard();
      throw error;
    }
  }

  private async *thenDiscard<Chunk, End>(
    stream: AsyncGenerator<Chunk, End>,
    discard: () => Promise<void>
  ): AsyncGenerator<Chunk, End> {
    try {
      return yield* stream;
    } finally {
      await discard();
    }
  }

  private async *streamObjectResult(
    session: ChatSession,
    conditions: ModelConditions,
    finalMessage: ReturnType<ChatSession['finish']>,
    options: Record<string, unknown>
  ): AsyncIterableIterator<StreamObject | AnswerNotice> {
    const chunks: StreamObject[] = [];
    let isIncomplete = false;
    const onPicturesLeftOut = () => {
      isIncomplete = true;
    };
    const { signal } = options as { signal?: AbortSignal };
    try {
      for await (const chunk of this.runtime.streamObject(
        conditions,
        finalMessage,
        { ...options, onPicturesLeftOut }
      )) {
        if (isIncomplete) {
          isIncomplete = false;
          yield { type: 'notice', notice: 'pictures-left-out' };
        }
        chunks.push(chunk);
        yield chunk;
      }
    } catch (error) {
      if (!signal?.aborted) throw error;
    }
    let written = chunks;
    if (signal?.aborted) {
      // Nothing would ever say how a tool ended that was still running.
      const ended = new Set(
        chunks.map(chunk => chunk.type === 'tool-result' && chunk.toolCallId)
      );
      written = chunks.filter(
        chunk => chunk.type !== 'tool-call' || ended.has(chunk.toolCallId)
      );
      if (!written.length) return;
    }
    await this.turnPersistence.persistObjectResult(session, written, false);
  }

  async streamImages(
    userId: string,
    sessionId: string,
    query: Record<string, string | string[]>,
    signal?: AbortSignal,
    wasAborted: () => boolean = () => false
  ) {
    const { prepared, finalMessage, selection } =
      await this.prepareChatSelection(
        userId,
        sessionId,
        query,
        {
          responseMode: 'image',
        },
        false,
        signal
      );
    const [systemMessage] = finalMessage;
    const finalParams: PromptParams = systemMessage?.params ?? {};
    const hasAttachment =
      !!prepared.session.latestUserTurn?.attachments?.length;
    if (prepared.scopeMode !== 'canonical') {
      throw new BadRequestException(
        "Local workspaces don't support generated images."
      );
    }

    return {
      messageId: prepared.messageId,
      model: selection.model,
      finalMessage,
      stream: this.streamImageResult(
        userId,
        prepared.session,
        prepared.scopeMode,
        selection.conditions,
        hasAttachment,
        finalMessage,
        {
          ...selection.providerOptions,
          quality:
            typeof finalParams.quality === 'string'
              ? finalParams.quality
              : undefined,
          seed: this.parseNumber(finalParams.seed),
          signal,
        },
        wasAborted
      ),
    };
  }

  private async *streamImageResult(
    userId: string,
    session: ChatSession,
    scopeMode: CopilotScopeMode,
    conditions: ModelConditions,
    hasAttachment: boolean,
    finalMessage: ReturnType<ChatSession['finish']>,
    options: Record<string, unknown>,
    wasAborted: () => boolean
  ): AsyncIterableIterator<string> {
    const attachments: string[] = [];
    for await (const artifact of this.runtime.streamImageArtifacts(
      {
        ...conditions,
        inputTypes: hasAttachment
          ? [ModelInputType.Image]
          : [ModelInputType.Text],
      },
      finalMessage,
      options
    )) {
      const handled = await this.imageResults.persistNativeArtifact(
        userId,
        session.config.workspaceId,
        artifact,
        scopeMode
      );
      if (handled) {
        attachments.push(handled);
        yield handled;
      }
    }
    await this.turnPersistence.persistImageResult(
      session,
      attachments,
      wasAborted()
    );
  }

  private parseNumber(value: unknown) {
    if (!value) {
      return undefined;
    }
    const num = Number.parseInt(String(value), 10);
    return Number.isNaN(num) ? undefined : num;
  }
}
