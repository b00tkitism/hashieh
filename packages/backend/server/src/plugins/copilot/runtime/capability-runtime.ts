/* oxlint-disable import/no-cycle -- Tool callbacks can invoke nested Copilot prompts. */
import { randomUUID } from 'node:crypto';

import { Injectable } from '@nestjs/common';

import { Config } from '../../../base/config';
import { CopilotPromptInvalid } from '../../../base/error/errors.gen';
import { BackendRuntimeProvider } from '../../../core/backend-runtime';
import { DocReader } from '../../../core/doc';
import {
  buildLlmEmbeddingRequest,
  buildLlmImageRequestFromMessages,
  buildLlmRerankRequest,
  type LlmImageResponse,
  type LlmRequest,
  type LlmToolCallbackRequest,
  type LlmToolLoopStreamEvent,
  llmValidateJsonSchema,
} from '../../../native';
import {
  getByokSourceCoverage,
  getCopilotFeatureAccess,
} from '../access/feature-coverage';
import { assertCopilotEnabled } from '../availability';
import { ByokEntitlementPolicy } from '../byok/policy';
import type { ByokFeatureKind } from '../byok/types';
import { CopilotGenerationLimitsSchema } from '../config';
import { ConversationPolicy } from '../conversation/policy';
import { ValidatedStructuredValueSchema } from '../core/types';
import {
  type CopilotChatOptions,
  type CopilotEmbeddingOptions,
  type CopilotImageOptions,
  type CopilotProviderType,
  type CopilotRerankRequest,
  type CopilotStructuredOptions,
  type ModelAttachmentCapability,
  type ModelConditions,
  type PromptAttachment,
  type PromptMessage,
  type StreamObject,
} from '../providers/types';
import { promptAttachmentMimeType } from '../providers/utils';
import type { CopilotToolSet } from '../tools';
import type { DocSource } from '../tools/types';
import {
  buildToolContracts,
  type RequiredStructuredOutputContract,
  requireStructuredOutputContract,
} from './contracts';
import {
  type CopilotRuntimeEvent,
  CopilotRuntimeEventConsumer,
} from './copilot-runtime-event-consumer';
import { AttachmentAdmissionHost } from './hosts/attachment-admission';
import {
  isRouteUnavailable,
  mapAnswerError,
  mapNativeSemanticError,
  picturesUnsupported,
} from './native-errors';
import {
  buildCanonicalNativeRequest,
  buildCanonicalNativeStructuredRequest,
  preparePromptMessagesForNativeRequest,
} from './native-request-runtime';
import {
  type PluginChatChunk,
  type PluginChatEnd,
  type PreparedPluginChat,
  projectPluginChat,
} from './plugin-chat';
import { executeToolCall } from './tool/bridge';
import { formatDocumentFootnotes } from './tool/footnotes';
import {
  type GenerationFinish,
  NativeProviderAdapter,
} from './tool/native-adapter';
import { ToolRuntime } from './tool-runtime';

type ProviderFilter = { prefer?: CopilotProviderType };
type RuntimeOptions = NonNullable<CopilotChatOptions> & {
  dimensions?: number;
  responseSchemaJson?: Record<string, unknown>;
  schemaHash?: string;
  strict?: boolean;
  profileId?: string;
};

export type NativeImageArtifact = LlmImageResponse['images'][number];

const attachmentCapability = {
  kinds: ['image', 'audio', 'file'],
  sourceKinds: ['url', 'data', 'bytes', 'file_handle'],
  allowRemoteUrls: true,
} satisfies ModelAttachmentCapability;

const isPicture = (attachment: PromptAttachment) =>
  (promptAttachmentMimeType(attachment) ?? 'image/').startsWith('image/');

const hasPicture = ({ attachments }: PromptMessage) =>
  !!attachments?.some(isPicture);

/** A title or a document consists of the answer, not of the way to it. */
async function* withoutThoughts<Event extends { type: string }>(
  stream: AsyncIterable<Event>
) {
  for await (const event of stream) {
    if (event.type !== 'reasoning_delta') yield event;
  }
}

/**
 * Undefined if the last question is about its picture. The model has to know
 * that there was one, and a message must not become empty.
 */
function withoutPictures(
  messages: PromptMessage[],
  isSelectionInText: boolean
) {
  const question = messages.findLastIndex(({ role }) => role === 'user');
  const isQuestionChanged = question >= 0 && hasPicture(messages[question]);
  if (isQuestionChanged && !isSelectionInText) return;
  return {
    isQuestionChanged,
    messages: messages.map(message =>
      hasPicture(message)
        ? {
            ...message,
            content: `${message.content}\n\n(A picture was here. You cannot see it.)`,
            attachments: message.attachments?.filter(
              attachment => !isPicture(attachment)
            ),
          }
        : message
    ),
  };
}

@Injectable()
export class CapabilityRuntime {
  constructor(
    private readonly backend: BackendRuntimeProvider,
    private readonly entitlement: ByokEntitlementPolicy,
    private readonly conversations: ConversationPolicy,
    private readonly tools: ToolRuntime,
    private readonly events: CopilotRuntimeEventConsumer,
    private readonly attachments: AttachmentAdmissionHost,
    private readonly docReader: DocReader,
    private readonly config: Config
  ) {}

  private get generationLimits() {
    return CopilotGenerationLimitsSchema.parse(
      this.config.copilot.generationLimits
    );
  }

  private generationOptions<T extends RuntimeOptions>(options: T): T {
    const limit = this.generationLimits.maxOutputTokens;
    if (limit === null) return options;
    return {
      ...options,
      maxOutputTokens: Math.min(options.maxOutputTokens ?? limit, limit),
    };
  }

  private async documentFootnotes(documents: DocSource[]) {
    const aliases = new Map(
      await Promise.all(
        [...new Set(documents.map(document => document.workspace_id))].map(
          async workspaceId => {
            const ids = await this.docReader.getDocIdAliases(workspaceId);
            return [
              workspaceId,
              new Map(
                [...ids].map(([logical, physical]) => [physical, logical])
              ),
            ] as const;
          }
        )
      )
    );
    return formatDocumentFootnotes(
      documents.map(document => ({
        ...document,
        doc_id:
          aliases.get(document.workspace_id)?.get(document.doc_id) ??
          document.doc_id,
      }))
    );
  }

  private async prepareMessages(
    messages: PromptMessage[],
    options: RuntimeOptions
  ) {
    assertCopilotEnabled(this.backend.copilotEnabled());
    return await this.attachments.preparePromptMessages(messages, {
      userId: options.user ?? '',
      workspaceId: options.workspace ?? '',
      sessionId: options.session,
      signal: options.signal,
    });
  }

  private async access(options: RuntimeOptions) {
    assertCopilotEnabled(this.backend.copilotEnabled());
    const workspaceId = options.workspace;
    const featureKind = (options.featureKind ?? 'chat') as ByokFeatureKind;
    const coverage = getByokSourceCoverage(featureKind);
    const [[serverByok, localByok], premium] = await Promise.all([
      workspaceId && (coverage.server || coverage.local)
        ? this.entitlement.hasEntitlement(
            workspaceId,
            coverage.local ? options.user : undefined
          )
        : ([false, false] as const),
      this.entitlement.hasAiPlan(options.user),
    ]);
    const routeAllowed =
      options.quotaBackedRoutesAllowed ??
      (!getCopilotFeatureAccess(featureKind).quotaMetered ||
        !options.user ||
        (await this.conversations.hasQuota(options.user)));
    return {
      routeAllowed,
      managedTier: premium ? ('Premium' as const) : ('Standard' as const),
      serverByok: coverage.server && serverByok,
      localByok: coverage.local && localByok,
    };
  }

  private eventContext(options: RuntimeOptions) {
    return {
      workspaceId: options.workspace,
      userId: options.user,
      sessionId: options.session,
      taskId: options.taskId,
      actionId: options.actionId,
      billingUnitId: options.billingUnitId,
      featureKind: (options.featureKind ?? 'chat') as ByokFeatureKind,
    };
  }

  private targetOverride(cond: ModelConditions) {
    return cond.profileId && cond.modelId
      ? { profileId: cond.profileId, modelId: cond.modelId }
      : undefined;
  }

  async assertRoute(
    slot: string,
    cond: ModelConditions,
    options: CopilotChatOptions = {}
  ) {
    try {
      return await this.backend.assertCopilotRoute({
        slot,
        builtInRouteId: options.builtInRouteId,
        workspaceId: options.workspace,
        userId: options.user,
        localLeaseId: options.byokLeaseId,
        access: await this.access(options),
        managedTargetId: options.managedTargetId,
        targetOverride: this.targetOverride(cond),
      });
    } catch (error) {
      throw mapNativeSemanticError(error);
    }
  }

  /**
   * Whether `streamObject` would use the user's own key now. It rejects if there
   * is no route, for example because the quota is used up.
   */
  async usesOwnKey(cond: ModelConditions, options: CopilotChatOptions) {
    const route = await this.assertRoute('chat.default', cond, options);
    // A native build from before this check does not say who pays.
    return !!route && route.source !== 'affine_cloud';
  }

  private async execute(
    slot: string,
    request: unknown,
    cond: ModelConditions,
    options: RuntimeOptions
  ) {
    await this.tools.assertAccess(options);
    try {
      const output = await this.backend.executeCopilot({
        slot,
        builtInRouteId: options.builtInRouteId,
        workspaceId: options.workspace,
        userId: options.user,
        localLeaseId: options.byokLeaseId,
        access: await this.access(options),
        managedTargetId: options.managedTargetId,
        targetOverride: this.targetOverride(cond),
        request,
      });
      await this.events.consume(
        output.events as CopilotRuntimeEvent[],
        this.eventContext(options)
      );
      return output.result;
    } catch (error) {
      throw mapNativeSemanticError(error);
    }
  }

  private async prepareChat(
    messages: PromptMessage[],
    options: RuntimeOptions
  ) {
    const toolSet = await this.tools.getTools(options, '');
    const { request } = await buildCanonicalNativeRequest({
      model: 'route-selected',
      messages: await this.prepareMessages(messages, options),
      options: this.generationOptions(options),
      toolContracts: buildToolContracts(toolSet),
      attachmentCapability,
      include: options.reasoning ? ['reasoning'] : undefined,
      reasoning: options.reasoning ? { effort: 'medium' } : undefined,
    });
    return { request: { ...request, stream: true }, toolSet };
  }

  private async stream(
    slot: string,
    cond: ModelConditions,
    messages: PromptMessage[],
    options: RuntimeOptions
  ) {
    const start = async (messages: PromptMessage[]) => {
      const { request, toolSet } = await this.prepareChat(messages, options);
      const stream = await this.dispatch(slot, cond, request, options, {
        maxSteps: this.generationLimits.maxToolSteps,
        messages,
        toolSet,
      });
      return { request, stream };
    };
    const { request, stream } = await start(messages);
    return {
      request,
      stream: messages.some(hasPicture)
        ? this.retryWithoutPictures(stream, async error => {
            // Nothing was sent if there is no route. Is it because of them?
            if (!isRouteUnavailable(error)) return;
            await this.assertRoute(slot, cond, options);
            const text = withoutPictures(messages, !!options.selectionInText);
            if (!text) throw picturesUnsupported(error);
            if (text.isQuestionChanged) options.onPicturesLeftOut?.();
            return (await start(text.messages)).stream;
          })
        : stream,
    };
  }

  /**
   * Without this, a model that takes only text could not answer any question of
   * a chat in which there was a picture once.
   */
  private async *retryWithoutPictures<Event>(
    stream: AsyncGenerator<Event>,
    retry: (error: unknown) => Promise<AsyncGenerator<Event> | undefined>
  ): AsyncGenerator<Event> {
    let events = stream;
    let first: IteratorResult<Event>;
    try {
      first = await events.next();
    } catch (error) {
      const next = await retry(error);
      if (!next) throw error;
      events = next;
      first = await events.next();
    }
    try {
      if (first.done) return;
      yield first.value;
      yield* events;
    } finally {
      await events.return(undefined);
    }
  }

  private async dispatch(
    slot: string,
    cond: ModelConditions,
    request: LlmRequest,
    options: RuntimeOptions,
    {
      maxSteps,
      messages = [],
      toolSet = {},
    }: {
      /** 0 for one round, whose tool calls are left to the client. */
      maxSteps: number;
      messages?: PromptMessage[];
      toolSet?: CopilotToolSet;
    }
  ) {
    const runId = randomUUID();
    let refusal: unknown;
    const checkAccess = await this.tools.assertAccess(options);
    const assertAccess = () =>
      checkAccess().catch(error => {
        refusal = error;
        throw error;
      });
    const rawStream = this.backend.streamCopilot<
      LlmToolLoopStreamEvent | CopilotRuntimeEvent
    >(
      {
        slot,
        builtInRouteId: options.builtInRouteId,
        workspaceId: options.workspace,
        userId: options.user,
        localLeaseId: options.byokLeaseId,
        access: await this.access(options),
        managedTargetId: options.managedTargetId,
        targetOverride: this.targetOverride(cond),
        request,
      },
      async requestJson => {
        options.signal?.throwIfAborted();
        const toolRequest = JSON.parse(requestJson) as LlmToolCallbackRequest;
        // A tool can ask the model itself.
        await assertAccess();
        const result = await executeToolCall(toolSet, toolRequest, {
          signal: options.signal,
          messages,
          runId,
          toolCallId: toolRequest.callId,
        });
        // The result would go to the model with another paid request.
        await assertAccess();
        return JSON.stringify(result);
      },
      {
        maxSteps,
        signal: options.signal,
      }
    );
    const runtimeEvents = this.events;
    const eventContext = this.eventContext(options);
    async function* productEvents() {
      let source: string | undefined;
      for await (const event of rawStream) {
        if ('route' in event) {
          source = event.route.source;
          await runtimeEvents.consume([event], eventContext);
        } else if (event.type === 'error') {
          if (refusal) throw refusal;
          throw mapAnswerError(
            new Error(
              typeof event.message === 'string'
                ? event.message
                : 'native runtime stream error'
            ),
            source
          );
        } else {
          yield event;
        }
      }
    }
    return productEvents();
  }

  /** One round of a plugin's chat. The plugin runs the tools itself. */
  async *streamPluginChat(
    chat: PreparedPluginChat,
    options: CopilotChatOptions
  ): AsyncGenerator<PluginChatChunk, PluginChatEnd> {
    const build = async (messages: PromptMessage[]) =>
      await buildCanonicalNativeRequest({
        model: 'route-selected',
        messages: await this.prepareMessages(messages, options ?? {}),
        options: this.generationOptions(options ?? {}),
        toolContracts: chat.tools,
        attachmentCapability,
        responseContract: { responseSchemaJson: chat.responseSchema },
      });
    const { request } = await build([chat.system]);
    for (const message of chat.messages) {
      if (typeof message.content === 'string') {
        // The builder knows how each kind of file is sent.
        const built = await build([message as PromptMessage]);
        request.messages.push(...built.request.messages);
      } else {
        request.messages.push(message as LlmRequest['messages'][number]);
      }
    }
    // The runtime reads these names and ignores those of the builder.
    const limits = {
      max_tokens: request.maxTokens,
      response_schema: request.responseSchema,
    };
    const events = await this.dispatch(
      'chat.default',
      {},
      { ...request, ...limits, stream: true },
      options ?? {},
      { maxSteps: 0 }
    );
    return yield* projectPluginChat(events, chat.parse);
  }

  async text(
    cond: ModelConditions,
    messages: PromptMessage[],
    options: CopilotChatOptions = {},
    _filter?: ProviderFilter
  ) {
    const prepared = await this.stream('prompt.text', cond, messages, options);
    return await new NativeProviderAdapter(
      () => withoutThoughts(prepared.stream),
      {
        formatDocumentFootnotes: documents => this.documentFootnotes(documents),
      }
    ).text(prepared.request, options.signal, messages);
  }

  async *streamText(
    cond: ModelConditions,
    messages: PromptMessage[],
    options: CopilotChatOptions = {},
    _filter?: ProviderFilter
  ): AsyncIterableIterator<string> {
    const prepared = await this.stream('chat.default', cond, messages, options);
    yield* new NativeProviderAdapter(() => prepared.stream, {
      formatDocumentFootnotes: documents => this.documentFootnotes(documents),
    }).streamText(prepared.request, options.signal, messages);
  }

  async *streamObject(
    cond: ModelConditions,
    messages: PromptMessage[],
    options: CopilotChatOptions = {},
    _filter?: ProviderFilter
  ): AsyncGenerator<StreamObject, GenerationFinish> {
    const prepared = await this.stream('chat.default', cond, messages, options);
    return yield* new NativeProviderAdapter(() => prepared.stream, {
      formatDocumentFootnotes: documents => this.documentFootnotes(documents),
    }).streamObject(prepared.request, options.signal, messages);
  }

  async generateStructured(
    cond: ModelConditions,
    messages: PromptMessage[],
    options: CopilotStructuredOptions = {},
    _filter?: ProviderFilter,
    responseContract?: RequiredStructuredOutputContract,
    slot = 'prompt.structured'
  ) {
    const contract = requireStructuredOutputContract(responseContract);
    if (!contract) {
      throw new CopilotPromptInvalid('Structured schema contract is required');
    }
    const { request } = await buildCanonicalNativeStructuredRequest({
      model: 'route-selected',
      messages: await this.prepareMessages(messages, options),
      options: this.generationOptions(options),
      responseContract: contract,
      attachmentCapability,
    });
    const result = (await this.execute(slot, request, cond, options).catch(
      async error => {
        if (messages.some(hasPicture) && isRouteUnavailable(error)) {
          await this.assertRoute(slot, cond, options);
          throw picturesUnsupported(error);
        }
        throw error;
      }
    )) as {
      output_json?: unknown;
      output_text: string;
    };
    if (result.output_json === undefined) {
      throw new CopilotPromptInvalid(
        'Structured response is missing output_json'
      );
    }
    return JSON.stringify(
      llmValidateJsonSchema(request.schema, result.output_json)
    );
  }

  async generateStructuredValue(
    cond: ModelConditions,
    messages: PromptMessage[],
    options: CopilotStructuredOptions,
    responseContract?: RequiredStructuredOutputContract,
    filter?: ProviderFilter,
    slot = 'prompt.structured'
  ) {
    const contract = requireStructuredOutputContract(responseContract);
    if (!contract) {
      throw new CopilotPromptInvalid('Structured schema contract is required');
    }
    const value = JSON.parse(
      await this.generateStructured(
        cond,
        messages,
        options,
        filter,
        contract,
        slot
      )
    );
    return ValidatedStructuredValueSchema.parse({
      value,
      schemaHash: contract.schemaHash,
      schemaValidationVersion: 'json-schema-v1',
      provider: 'auto',
      model: 'route-selected',
    });
  }

  async embeddingConfigured(_modelId: string) {
    return this.backend.copilotEnabled();
  }

  async embed(
    _modelId: string,
    input: string | string[],
    options: CopilotEmbeddingOptions = {}
  ) {
    const result = (await this.execute(
      'index.embedding',
      buildLlmEmbeddingRequest({
        model: 'route-selected',
        inputs: Array.isArray(input) ? input : [input],
        dimensions: options.dimensions,
      }),
      {},
      options
    )) as { embeddings: number[][] };
    return result.embeddings;
  }

  async rerankConfigured(_modelId: string) {
    return this.backend.copilotEnabled();
  }

  async rerank(
    _modelId: string,
    request: CopilotRerankRequest,
    options: CopilotChatOptions = {}
  ) {
    const result = (await this.execute(
      'search.rerank',
      buildLlmRerankRequest('route-selected', request),
      {},
      options
    )) as { scores: number[] };
    return result.scores;
  }

  async *streamImageArtifacts(
    cond: ModelConditions,
    messages: PromptMessage[],
    options: CopilotImageOptions = {},
    _filter?: ProviderFilter,
    slot = 'image.generate'
  ): AsyncIterableIterator<NativeImageArtifact> {
    const { quality, seed, modelName, loras } = options;
    const result = (await this.execute(
      slot,
      buildLlmImageRequestFromMessages({
        model: 'route-selected',
        messages: preparePromptMessagesForNativeRequest(
          await this.prepareMessages(messages, options),
          true
        ),
        options: { quality, seed, modelName, loras },
      }),
      cond,
      options
    )) as LlmImageResponse;
    yield* result.images;
  }
}
