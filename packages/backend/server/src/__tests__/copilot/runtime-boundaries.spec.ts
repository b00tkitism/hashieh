import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { PassThrough, Readable } from 'node:stream';

import type { DelegatedToolRequest } from '@affine/realtime';
import serverNativeModule from '@affine/server-native';
import type { PrismaClient } from '@prisma/client';
import ava from 'ava';
import type { Response } from 'express';
import { firstValueFrom, toArray } from 'rxjs';

import {
  AccessDenied,
  ActionForbidden,
  type Config,
  CopilotPromptInvalid,
  CopilotSessionNotFound,
  type EventBus,
  InternalServerError,
  NoCopilotProviderAvailable,
  SearchProviderUnavailable,
} from '../../base';
import { ServerFeature, type ServerService } from '../../core';
import type { BackendRuntimeProvider } from '../../core/backend-runtime';
import type { DocReader, DocWriter } from '../../core/doc';
import type { PermissionAccess } from '../../core/permission';
import { type RealtimePublisher, RealtimeRegistry } from '../../core/realtime';
import type { CanvasProjectionV1 } from '../../core/utils/blocksuite';
import type { Models } from '../../models';
import { CopilotAccessService } from '../../plugins/copilot/access';
import { CopilotAttachmentController } from '../../plugins/copilot/attachment-controller';
import { HistoryPromptPreloadProjector } from '../../plugins/copilot/compat/history-prompt-preload-projector';
import { CopilotController } from '../../plugins/copilot/controller';
import { AnswerStates } from '../../plugins/copilot/conversation/answer-state';
import type { ConversationInboxService } from '../../plugins/copilot/conversation/inbox';
import { ConversationPolicy } from '../../plugins/copilot/conversation/policy';
import {
  chatMessageFromTurn,
  promptMessageFromTurn,
  type Turn,
  turnFromChatMessage,
} from '../../plugins/copilot/core';
import { CopilotCronJobs } from '../../plugins/copilot/cron';
import { DelegatedEditorRealtimeProvider } from '../../plugins/copilot/delegated/realtime';
import { DelegatedEditorService } from '../../plugins/copilot/delegated/service';
import type { NativeEmbeddingService } from '../../plugins/copilot/embedding/native';
import {
  CopilotFeatureGuard,
  CopilotFeatureService,
} from '../../plugins/copilot/feature';
import { PromptService } from '../../plugins/copilot/prompt';
import type { ResolvedPrompt } from '../../plugins/copilot/prompt/spec';
import { ChatMessageAttachment } from '../../plugins/copilot/providers/types';
import { TextStreamParser } from '../../plugins/copilot/providers/utils';
import { ArtifactRetrievalService } from '../../plugins/copilot/retrieval/artifact';
import { DocumentRetrievalService } from '../../plugins/copilot/retrieval/document';
import {
  projectActionEventToChatEvent,
  projectActionResultToAssistantTurn,
} from '../../plugins/copilot/runtime/action-output-projector';
import type { CapabilityRuntime } from '../../plugins/copilot/runtime/capability-runtime';
import { ActionStreamHost } from '../../plugins/copilot/runtime/hosts/action-stream-host';
import { AttachmentAdmissionHost } from '../../plugins/copilot/runtime/hosts/attachment-admission';
import { ConversationHost } from '../../plugins/copilot/runtime/hosts/conversation-host';
import { ImageResultHost } from '../../plugins/copilot/runtime/hosts/image-result-host';
import {
  isRouteUnavailable,
  mapNativeSemanticError,
} from '../../plugins/copilot/runtime/native-errors';
import { PromptRuntime } from '../../plugins/copilot/runtime/prompt-runtime';
import {
  collectAttachmentFootnotes,
  collectDocumentFootnotes,
  formatAttachmentFootnotes,
  formatDocumentFootnotes,
} from '../../plugins/copilot/runtime/tool/footnotes';
import { NativeProviderAdapter } from '../../plugins/copilot/runtime/tool/native-adapter';
import { ToolRuntime } from '../../plugins/copilot/runtime/tool-runtime';
import { TurnOrchestrator } from '../../plugins/copilot/runtime/turn-orchestrator';
import { ChatSession, ChatSessionService } from '../../plugins/copilot/session';
import { CopilotStorage } from '../../plugins/copilot/storage';
import {
  createArtifactReadTool,
  createArtifactSearchTool,
} from '../../plugins/copilot/tools/artifact';
import { buildDocCanvasGetter } from '../../plugins/copilot/tools/doc-canvas-read';
import { buildDocContentGetter } from '../../plugins/copilot/tools/doc-read';
import { buildDocumentSearch } from '../../plugins/copilot/tools/doc-search';
import { ChatQuerySchema } from '../../plugins/copilot/types';
import { getTools } from '../../plugins/copilot/utils';
import type { IndexerService } from '../../plugins/indexer/service';

const test = ava;

test('copilot personal scope never bypasses a canonical workspace decision', async t => {
  const workspaceExists = [false, true, true, false, true];
  const actorResources = [true, true];
  const queryTrace: string[] = [];
  const asserted: string[] = [];
  const access = new CopilotAccessService(
    {
      user: (userId: string) => ({
        workspace: (workspaceId: string) => ({
          assert: async (action: string) => {
            asserted.push(`${userId}:${workspaceId}:${action}`);
            if (userId === 'denied') throw new AccessDenied();
          },
          docs: async (items: unknown[]) => items,
        }),
        doc: ({
          workspaceId,
          docId,
        }: {
          workspaceId: string;
          docId: string;
        }) => ({
          assert: async (action: string) => {
            asserted.push(`${userId}:${workspaceId}:${docId}:${action}`);
          },
        }),
      }),
    } as unknown as PermissionAccess,
    {
      $executeRaw: async () => 1,
      $queryRaw: async (query: { strings?: readonly string[] }) => {
        const workspaceQuery = query.strings
          ?.join('')
          .includes('FROM workspaces');
        queryTrace.push(workspaceQuery ? 'workspace' : 'actor-resource');
        return workspaceQuery
          ? [{ exists: workspaceExists.shift() ?? true }]
          : [{ allowed: actorResources.shift() ?? false }];
      },
    } as unknown as PrismaClient
  );

  t.is(
    await access.sessionCollection({
      userId: 'user-1',
      workspaceId: 'workspace-1',
    }),
    'personal'
  );
  t.deepEqual(asserted, []);

  await access.sessionCollection({
    userId: 'user-1',
    workspaceId: 'workspace-1',
  });
  await access.sessionCollection({
    userId: 'user-1',
    workspaceId: 'workspace-1',
    docId: 'doc-1',
    action: 'Doc.Read',
  });
  t.deepEqual(asserted, [
    'user-1:workspace-1:Workspace.Copilot',
    'user-1:workspace-1:doc-1:Doc.Read',
  ]);
  await access.sessionResource(
    { userId: 'user-1', workspaceId: 'workspace-1' },
    ['session-1']
  );
  await t.throwsAsync(
    access.sessionResource({ userId: 'denied', workspaceId: 'workspace-1' }, [
      'session-1',
    ]),
    { instanceOf: AccessDenied }
  );
  t.snapshot({ queryTrace });
});

test('delegated editor requests require exact identity and cancel on interruption', async t => {
  const published: Array<{ event: Record<string, unknown> }> = [];
  const publisher = {
    publish: (
      _topic: string,
      _input: unknown,
      event: Record<string, unknown>
    ) => published.push({ event }),
  } as unknown as RealtimePublisher;
  let accessAllowed = true;
  let accessChecks = 0;
  const access = {
    sessionResource: async () => {
      accessChecks++;
      if (!accessAllowed) throw new AccessDenied();
      return 'canonical';
    },
  } as unknown as CopilotAccessService;
  const permission = {
    user: () => ({ workspace: () => ({ assert: async () => {} }) }),
  } as unknown as PermissionAccess;
  const delegated = new DelegatedEditorService(publisher, access, permission);
  delegated.upsert('user-1', 'connection-1', {
    clientId: 'client-1',
    sessionId: 'session-1',
    workspaceId: 'workspace-1',
    docId: 'doc-1',
    editorStateId: 'state-1',
    mode: 'page',
    readonly: false,
    focused: true,
    capabilities: ['frontend_get_editor_state', 'frontend_read_selection'],
  });

  const result = delegated.execute(
    {
      user: 'user-1',
      session: 'session-1',
      workspace: 'workspace-1',
    },
    'frontend_get_editor_state',
    {},
    undefined,
    {
      runId: '3e476e0f-5841-4ab5-afca-610eca612ef1',
      toolCallId: 'call_provider_1',
    }
  );
  await new Promise(resolve => setImmediate(resolve));
  const request = published[0].event as unknown as DelegatedToolRequest;
  t.is(request.toolCallId, 'call_provider_1');
  const registry = new RealtimeRegistry();
  const sessions = {
    getOwnedScope: async () => ({
      workspaceId: 'workspace-1',
      docId: 'doc-1',
    }),
    getInScope: async () => ({ config: { docId: 'doc-1' } }),
  } as unknown as ChatSessionService;
  new DelegatedEditorRealtimeProvider(
    registry,
    { broadcast: () => {} } as unknown as EventBus,
    sessions,
    delegated,
    access,
    permission
  ).onModuleInit();
  const capabilities = registry.getRequest('copilot.delegated.capabilities');
  t.deepEqual(await capabilities.handle({ id: 'user-1' } as never, {}), {
    pluginTools: 1,
    workspaceTools: 1,
  });
  await t.throwsAsync(capabilities.handle(undefined as never, {}));
  t.throws(() => capabilities.input.parse({ extra: true }));
  const leaseSchema = registry.getRequest(
    'copilot.delegated.editor.upsert'
  ).input;
  const pluginLease = {
    clientId: 'client-1',
    sessionId: 'session-1',
    workspaceId: 'workspace-1',
    docId: 'doc-1',
    editorStateId: 'state-1',
    mode: 'page',
    readonly: false,
    focused: true,
    capabilities: [
      'frontend_get_editor_state',
      'frontend_read_selection',
      'frontend_read_nodes',
      'frontend_snapshot_document',
      'frontend_list_plugin_tools',
      'frontend_invoke_plugin_tool',
    ],
  };
  t.notThrows(() => leaseSchema.parse(pluginLease));
  t.throws(() =>
    leaseSchema.parse({
      ...pluginLease,
      capabilities: [...pluginLease.capabilities, 'arbitrary_command'],
    })
  );
  await registry.getRequest('copilot.delegated.editor.upsert').handle(
    { id: 'user-1' } as never,
    {
      clientId: 'client-1',
      sessionId: 'session-1',
      workspaceId: 'workspace-1',
      docId: 'doc-1',
      editorStateId: 'state-1',
      mode: 'page',
      readonly: false,
      focused: true,
      capabilities: ['frontend_get_editor_state', 'frontend_read_selection'],
    },
    { connectionId: 'connection-1' }
  );
  t.notThrows(() =>
    registry.getRequest('copilot.delegated.tool.respond').input.parse({
      requestId: request.requestId,
      runId: request.runId,
      toolCallId: request.toolCallId,
      sessionId: request.sessionId,
      workspaceId: request.workspaceId,
      docId: request.docId,
      clientId: request.clientId,
      editorStateId: request.editorStateId,
      result: { mode: 'page' },
    })
  );
  t.false(
    delegated.receive('user-1', {
      ...request,
      editorStateId: 'stale-state',
      result: { mode: 'page' },
    })
  );
  t.false(
    delegated.receive('user-1', {
      ...request,
      workspaceId: 'workspace-2',
      result: { editor_state_id: 'state-1', mode: 'page' },
    })
  );
  t.true(
    delegated.receive('user-1', {
      ...request,
      result: { editor_state_id: 'state-1', mode: 'page' },
    })
  );
  t.deepEqual(await result, {
    editor_state_id: 'state-1',
    mode: 'page',
  });

  const selection = delegated.execute(
    {
      user: 'user-1',
      session: 'session-1',
      workspace: 'workspace-1',
    },
    'frontend_read_selection',
    {}
  );
  await new Promise(resolve => setImmediate(resolve));
  const selectionRequest = published.at(-1)
    ?.event as unknown as DelegatedToolRequest;
  t.true(
    delegated.receive('user-1', {
      ...selectionRequest,
      result: { editor_state_id: 'state-1', text: 'live content' },
    })
  );
  t.deepEqual(await selection, {
    editor_state_id: 'state-1',
    text: 'live content',
    source: {
      type: 'document',
      workspace_id: 'workspace-1',
      doc_id: 'doc-1',
      revision: 'state-1',
    },
  });

  const controller = new AbortController();
  const aborted = delegated.execute(
    {
      user: 'user-1',
      session: 'session-1',
      workspace: 'workspace-1',
    },
    'frontend_get_editor_state',
    {},
    controller.signal
  );
  await new Promise(resolve => setImmediate(resolve));
  controller.abort();
  t.like(await aborted, { error: { code: 'ABORTED', retryable: false } });
  t.is(published.at(-1)?.event.type, 'cancel');

  const preAbortedController = new AbortController();
  preAbortedController.abort();
  const preAborted = await delegated.execute(
    {
      user: 'user-1',
      session: 'session-1',
      workspace: 'workspace-1',
    },
    'frontend_get_editor_state',
    {},
    preAbortedController.signal
  );
  t.like(preAborted, { error: { code: 'ABORTED', retryable: false } });

  const disconnected = delegated.execute(
    {
      user: 'user-1',
      session: 'session-1',
      workspace: 'workspace-1',
    },
    'frontend_get_editor_state',
    {}
  );
  await new Promise(resolve => setImmediate(resolve));
  delegated.onDisconnect({ connectionId: 'connection-1' });
  t.like(await disconnected, {
    error: { code: 'FRONTEND_DISCONNECTED', retryable: true },
  });
  t.like(published.at(-1)?.event, { type: 'cancel', reason: 'disconnect' });

  delegated.upsert('user-1', 'connection-2', {
    clientId: 'client-1',
    sessionId: 'session-1',
    workspaceId: 'workspace-1',
    docId: 'doc-1',
    editorStateId: 'state-2',
    mode: 'page',
    readonly: false,
    focused: true,
    capabilities: ['frontend_get_editor_state'],
  });
  accessAllowed = false;
  await t.throwsAsync(
    registry.getRequest('copilot.delegated.editor.upsert').handle(
      { id: 'user-1' } as never,
      {
        clientId: 'client-1',
        sessionId: 'session-1',
        workspaceId: 'workspace-1',
        docId: 'doc-1',
        editorStateId: 'state-2',
        mode: 'page',
        readonly: false,
        focused: true,
        capabilities: ['frontend_get_editor_state'],
      },
      { connectionId: 'connection-2' }
    ),
    { instanceOf: AccessDenied }
  );
  await t.throwsAsync(
    delegated.execute(
      {
        user: 'user-1',
        session: 'session-1',
        workspace: 'workspace-1',
      },
      'frontend_get_editor_state',
      {}
    ),
    { instanceOf: AccessDenied }
  );
  t.is(accessChecks, 8);
  t.is(published.length, 8);
});

test('a chat without a note leases plugin tools only, and needs to be visible, not focused', async t => {
  const published: Array<{ event: Record<string, unknown> }> = [];
  const publisher = {
    publish: (_topic: string, _input: unknown, event: never) =>
      published.push({ event }),
  } as unknown as RealtimePublisher;
  const scopes: unknown[] = [];
  const access = {
    sessionResource: async (scope: unknown) => {
      scopes.push(scope);
      return 'personal';
    },
  } as unknown as CopilotAccessService;
  const permission = {} as PermissionAccess;
  const delegated = new DelegatedEditorService(publisher, access, permission);
  const registry = new RealtimeRegistry();
  let docId: string | null = null;
  new DelegatedEditorRealtimeProvider(
    registry,
    { broadcast: () => {} } as unknown as EventBus,
    {
      getOwnedScope: async () => ({ workspaceId: 'workspace', docId }),
      getInScope: async () => ({ config: { docId } }),
    } as unknown as ChatSessionService,
    delegated,
    access,
    permission
  ).onModuleInit();
  const upsert = registry.getRequest('copilot.delegated.editor.upsert');
  const plugin = [
    'frontend_list_plugin_tools',
    'frontend_invoke_plugin_tool',
  ] as const;
  const lease = {
    clientId: 'client',
    sessionId: 'session',
    workspaceId: 'workspace',
    editorStateId: 'state',
    readonly: true,
    focused: false,
    visible: true,
    capabilities: [...plugin],
  };
  const send = async (input: unknown) =>
    upsert.handle({ id: 'user' } as never, upsert.input.parse(input) as never, {
      connectionId: 'connection',
    });
  const options = { user: 'user', session: 'session', workspace: 'workspace' };

  for (const refused of [
    { mode: 'page' },
    { capabilities: ['frontend_read_selection'] },
    { docId: 'doc' },
  ]) {
    await t.throwsAsync(async () => send({ ...lease, ...refused }));
  }
  await t.throwsAsync(send({ ...lease, docId: 'other', mode: 'page' }), {
    message: 'INVALID_DELEGATED_EDITOR_SESSION',
  });
  await send(lease);
  t.like(scopes[0], { docId: undefined, action: 'Workspace.Copilot' });
  t.truthy(delegated.getLease(options, plugin[0]));
  t.is(delegated.getLease(options, 'frontend_get_editor_state'), null);
  t.is(delegated.getLease({ ...options, user: 'other' }, plugin[0]), null);

  const answer = delegated.execute(options, plugin[0], {});
  await new Promise(resolve => setImmediate(resolve));
  const request = published[0].event as unknown as DelegatedToolRequest;
  t.is(request.docId, undefined);
  const {
    type: _type,
    tool: _tool,
    args: _args,
    deadlineAt: _at,
    ...identity
  } = JSON.parse(JSON.stringify(request)) as DelegatedToolRequest; // As it arrives after its way through JSON.
  t.notThrows(() =>
    registry
      .getRequest('copilot.delegated.tool.respond')
      .input.parse({ ...identity, result: {} })
  );
  const result = { editor_state_id: 'state', tools: [] };
  t.false(delegated.receive('user', { ...identity, docId: 'doc', result }));
  t.true(delegated.receive('user', { ...identity, result }));
  t.deepEqual(await answer, {
    ...result,
    source: { type: 'workspace', workspace_id: 'workspace', revision: 'state' },
  });

  // A pinned chat keeps the note in which it began, and gets no access to it.
  docId = 'doc';
  await send(lease);
  await send({ ...lease, visible: false });
  t.is(delegated.getLease(options, plugin[0]), null);
  t.like(await delegated.execute(options, plugin[0], {}), {
    error: { code: 'FRONTEND_UNAVAILABLE' },
  });

  // Beside a note, reading the editor still needs the focus.
  const beside = {
    ...lease,
    docId: 'doc',
    mode: 'page',
    capabilities: ['frontend_read_selection', ...plugin],
  };
  await send({ ...beside, clientId: 'hidden', focused: true });
  await send(beside);
  t.is(delegated.getLease(options, plugin[0])?.clientId, 'hidden');
  delegated.release('user', 'hidden', 'state');
  t.is(delegated.getLease(options, plugin[0])?.clientId, 'client');
  t.is(delegated.getLease(options, 'frontend_read_selection'), null);
  // An older app says nothing about being visible.
  await send({ ...beside, visible: undefined });
  t.is(delegated.getLease(options, plugin[0]), null);
});

test('a chat without any model says that a provider is missing', t => {
  for (const reason of [
    'no_compatible_target',
    'managed_preset_unavailable',
    'byok_disabled',
  ]) {
    const native = new Error(`[affine-runtime:invalid_state] ${reason}`);
    const error = mapNativeSemanticError(native);
    t.true(error instanceof NoCopilotProviderAvailable);
    t.is((error as Error).cause, native);
    // Plugins still get their own answer for it.
    t.true(isRouteUnavailable(error));
  }
  const chosen = new Error('[affine-runtime:invalid_state] target_unavailable');
  t.true(mapNativeSemanticError(chosen) instanceof CopilotPromptInvalid);
});

test('canvas reads expose top-level and frame-owned canvas blocks', async t => {
  const projection: CanvasProjectionV1 = {
    version: 1,
    docId: 'doc-1',
    revision: 'revision-1',
    title: 'Canvas',
    counts: {},
    warnings: [],
    blocks: [
      {
        id: 'page-1',
        type: 'paragraph',
        visibility: 'page',
        text: 'Page only',
        childIds: [],
      },
      {
        id: 'frame-1',
        type: 'frame',
        visibility: 'edgeless',
        childIds: ['edgeless-1', 'shape-1'],
      },
      {
        id: 'edgeless-1',
        type: 'edgeless-text',
        visibility: 'edgeless',
        text: 'Frame text',
        childIds: [],
      },
      {
        id: 'edgeless-2',
        type: 'edgeless-text',
        visibility: 'edgeless',
        text: 'Top-level text',
        childIds: [],
      },
    ],
    elements: [
      { id: 'shape-1', type: 'shape', frameId: 'frame-1', childIds: [] },
      { id: 'shape-2', type: 'shape', childIds: [] },
    ],
  };
  const getter = buildDocCanvasGetter(
    {
      user: () => ({
        workspace: () => ({ doc: () => ({ can: async () => true }) }),
      }),
    } as unknown as PermissionAccess,
    {
      getDocCanvas: async () => projection,
      resolveStorageDocId: async (_w: string, id: string) => id,
    } as unknown as DocReader,
    {
      workspace: { get: async () => ({ id: 'workspace-1' }) },
    } as unknown as Models
  );
  const options = { user: 'user-1', workspace: 'workspace-1' };
  const overview = await getter(
    options,
    'doc-1',
    { kind: 'overview' },
    undefined,
    50
  );
  t.deepEqual(
    'blocks' in overview ? overview.blocks.map(block => block.id) : [],
    ['edgeless-2', 'frame-1']
  );
  t.deepEqual(
    'elements' in overview ? overview.elements.map(element => element.id) : [],
    ['shape-2']
  );

  const frame = await getter(
    options,
    'doc-1',
    { kind: 'frame', frame_id: 'frame-1' },
    undefined,
    50
  );
  t.deepEqual('blocks' in frame ? frame.blocks.map(block => block.id) : [], [
    'edgeless-1',
    'frame-1',
  ]);
  t.deepEqual(
    'elements' in frame ? frame.elements.map(element => element.id) : [],
    ['shape-1']
  );

  const scopedGetter = buildDocCanvasGetter(
    {} as PermissionAccess,
    { resolveStorageDocId: async (_w: string, id: string) => id } as DocReader,
    {} as Models,
    { mode: 'selected', allowedDocIds: ['doc-2'] }
  );
  const outsideScope = await scopedGetter(
    options,
    'doc-1',
    { kind: 'overview' },
    undefined,
    50
  );
  t.like(outsideScope, { code: 'DOC_SCOPE_DENIED' });
  let allowed = false;
  const reads: string[] = [];
  const sourceReader = {
    resolveStorageDocId: async (_workspaceId: string, id: string) =>
      id === 'logical-doc' ? 'doc-1' : id,
    getDocCanvas: async (_workspaceId: string, id: string) => {
      reads.push(id);
      return projection;
    },
    getDocMarkdown: async (_workspaceId: string, id: string) => {
      reads.push(id);
      return { markdown: 'physical body', title: 'Physical', revision: '1' };
    },
  } as unknown as DocReader;
  const sourceAccess = {
    user: () => ({
      workspace: () => ({
        doc: (id: string) => ({
          can: async () => id === 'logical-doc' || allowed,
        }),
      }),
    }),
  } as unknown as PermissionAccess;
  const sourceModels = {
    workspace: { get: async () => ({}) },
    doc: { getAuthors: async () => ({}) },
  } as unknown as Models;
  for (const scope of [
    undefined,
    { mode: 'selected' as const, allowedDocIds: ['doc-1'] },
  ]) {
    const read = buildDocContentGetter(
      sourceAccess,
      sourceReader,
      sourceModels,
      scope
    );
    const canvas = buildDocCanvasGetter(
      sourceAccess,
      sourceReader,
      sourceModels,
      scope
    );
    allowed = false;
    t.like(await read(options, 'logical-doc'), { code: 'DOC_ACCESS_DENIED' });
    t.like(
      await canvas(options, 'logical-doc', { kind: 'overview' }, undefined, 50),
      { code: 'DOC_ACCESS_DENIED' }
    );
    allowed = true;
    t.like(await read(options, 'logical-doc'), {
      doc_id: 'doc-1',
      markdown: 'physical body',
    });
    t.like(
      await canvas(options, 'logical-doc', { kind: 'overview' }, undefined, 50),
      { doc_id: 'doc-1' }
    );
  }
  t.deepEqual(reads, ['doc-1', 'doc-1', 'doc-1', 'doc-1']);
});

test('a failed AI action tells the app the reason without the text of the provider', t => {
  const failed = (cause: Error) =>
    projectActionEventToChatEvent('message-1', {
      type: 'error',
      actionId: 'mindmap.generate',
      actionVersion: 'v1',
      status: 'failed',
      errorCode: 'action_bridge_stream_error',
      errorMessage: cause.message,
      runId: 'run-1',
      cause,
    });
  const refused = failed(
    new Error('upstream returned status 401: Your key sk-secret is invalid')
  );
  t.like(refused, {
    type: 'error',
    data: { name: 'COPILOT_PROVIDER_SIDE_ERROR', data: { kind: 'key' } },
  });
  t.like(
    failed(mapNativeSemanticError(new Error('no_compatible_target')) as Error),
    { data: { name: 'NO_COPILOT_PROVIDER_AVAILABLE' } }
  );
  for (const event of [refused, failed(new Error('sk-secret'))]) {
    t.notRegex(JSON.stringify(event), /secret/);
  }
});

const answers = {
  start: async () => ({
    signal: new AbortController().signal,
    follow: <T>(stream: T) => stream,
  }),
} as unknown as AnswerStates;
const inbox = {
  assertOwned: async () => ({}),
} as unknown as ConversationInboxService;

test('a member who left the workspace may take no further AI step', async t => {
  const checked: unknown[][] = [];
  let member = true;
  let mode = 'canonical';
  const check = async (...args: unknown[]) => {
    checked.push(args);
    if (!member) throw new ActionForbidden();
    return mode;
  };
  const access = {
    sessionCollection: check,
    sessionResource: check,
  } as unknown as CopilotAccessService;
  const [config, ac, docs, writer, models, prompts, search, artifacts, host] =
    Array.from({ length: 9 }, () => ({}) as never);
  const runtime = new ToolRuntime(
    config,
    ac,
    docs,
    writer,
    models,
    prompts,
    search,
    artifacts,
    host,
    access
  );
  const options = { user: 'user', workspace: 'workspace' };
  const isRefused = async (assertAccess: () => Promise<unknown>) => {
    await t.throwsAsync(assertAccess, { instanceOf: ActionForbidden });
  };
  const assertAccess = await runtime.assertAccess(options);
  await assertAccess();
  const scope = { userId: 'user', workspaceId: 'workspace' };
  t.deepEqual(checked, [[scope], [scope]]);
  member = false;
  await isRefused(assertAccess);
  await isRefused(() => runtime.assertAccess(options));
  member = true;
  await assertAccess();
  // The workspace was deleted. Without it the ID looks like a local one.
  mode = 'personal';
  await isRefused(assertAccess);
  await runtime.assertAccess({ ...options, session: 'session' });
  t.deepEqual(checked.at(-1), [scope, ['session']]);
});

for (const [name, tool, args] of [
  ['docCompose', 'doc_compose', { title: 'Tea', userPrompt: 'asked' }],
  ['codeArtifact', 'code_artifact', { title: 'Tea', userPrompt: 'asked' }],
  [
    'sectionEdit',
    'section_edit',
    { section: 'one', instructions: 'two', document: 'three' },
  ],
  ['conversationSummary', 'conversation_summary', { focus: 'one' }],
] as const) {
  test(`the model that ${tool} asks learns what the person asked for`, async t => {
    const asked: Parameters<CapabilityRuntime['text']>[] = [];
    const prompts = new PromptRuntime(new PromptService(), {
      text: async (...input: Parameters<CapabilityRuntime['text']>) => {
        asked.push(input);
        return 'answer';
      },
    } as unknown as CapabilityRuntime);
    const unused = {} as never;
    const runtime = new ToolRuntime(
      unused,
      unused,
      unused,
      unused,
      unused,
      prompts,
      unused,
      unused,
      unused,
      unused
    );
    const { signal } = new AbortController();
    const tools = await runtime.getTools(
      { user: 'user', session: 'session', signal, tools: [name] },
      'model'
    );
    await tools[tool].execute?.(args, {
      signal,
      messages: [{ role: 'user', content: 'four' }],
    });
    const [[, messages, options]] = asked;
    const text = messages.map(({ content }) => content).join('\n');
    const words =
      tool === 'conversation_summary' ? ['one', 'four'] : Object.values(args);
    for (const word of words.filter(word => word !== 'Tea')) {
      t.regex(text, new RegExp(`\\b${word}\\b`));
    }
    t.like(options, { user: 'user', session: 'session' });
    t.is(options?.signal, signal);
  });
}

test('plugin tools require a live lease, validated arguments and existing reading controls', async t => {
  let available = false;
  const calls: unknown[][] = [];
  const delegated = {
    getLease: () => (available ? {} : null),
    execute: async (...args: unknown[]) => {
      calls.push(args);
      return { editor_state_id: 'state', tools: [] };
    },
  } as unknown as DelegatedEditorService;
  const runtime = new ToolRuntime(
    {} as Config,
    {} as PermissionAccess,
    {} as DocReader,
    {} as DocWriter,
    {} as Models,
    {} as PromptRuntime,
    {} as DocumentRetrievalService,
    {} as ArtifactRetrievalService,
    delegated,
    {} as CopilotAccessService
  );
  const options = {
    user: 'user',
    workspace: 'workspace',
    session: 'session',
    tools: ['frontendListPluginTools', 'frontendInvokePluginTool'] as const,
  };
  const request = { ...options, tools: [...options.tools] };
  t.deepEqual(await runtime.getTools(request, 'model'), {});
  available = true;
  const tools = await runtime.getTools(request, 'model');
  t.deepEqual(Object.keys(tools), [
    'frontend_list_plugin_tools',
    'frontend_invoke_plugin_tool',
  ]);
  t.deepEqual(getTools(request.tools, { readingDocs: false }), []);
  t.deepEqual(getTools(request.tools, { enabled: false }), []);
  const invocation = tools.frontend_invoke_plugin_tool;
  const schema = invocation.inputSchema as { parse(value: unknown): unknown };
  const input = {
    tool_id: 'example.plugin:lookup',
    revision: '3e476e0f-5841-4ab5-afca-610eca612ef1',
    arguments: { query: 'example' },
  };
  t.deepEqual(schema.parse(input), input);
  t.throws(() => schema.parse({ ...input, command: 'arbitrary' }));
  t.throws(() => schema.parse({ ...input, revision: 'obsolete' }));
  t.throws(() =>
    schema.parse({ ...input, arguments: { text: 'x'.repeat(16_384) } })
  );
  const execution = {
    signal: new AbortController().signal,
    toolCallId: 'call',
    runId: 'run',
  };
  await invocation.execute!(input, execution);
  t.deepEqual(calls, [
    [
      request,
      'frontend_invoke_plugin_tool',
      input,
      execution.signal,
      execution,
    ],
  ]);
});

test('document tools enforce the user-selected hard scope', async t => {
  const hit = {
    docId: 'doc-1',
    title: 'Doc',
    excerpt: 'excerpt',
    visibility: 'page' as const,
    score: 1,
    unitId: 'block:1',
  };
  const searchCalls: Array<string[] | undefined> = [];
  const retrieval = {
    search: async (
      _options: unknown,
      _query: string,
      docIds: string[] | undefined,
      _limit: number
    ) => {
      searchCalls.push(docIds);
      return {
        retrievalMode: 'hybrid',
        degradedReason: undefined,
        hits: [hit],
      };
    },
  } as unknown as DocumentRetrievalService;
  const options = { user: 'user-1', workspace: 'workspace-1' };

  const readableAc = {
    user: () => ({
      workspace: () => ({
        docs: async <T extends { docId: string }>(candidates: T[]) =>
          candidates.filter(candidate => candidate.docId !== 'hidden-doc'),
      }),
    }),
  } as unknown as PermissionAccess;
  const documentModels = {
    doc: {
      findMetas: async (ids: Array<{ docId: string }>) =>
        ids.map(({ docId }) => ({
          docId,
          title: `title-${docId}`,
          updatedAt: new Date(1),
        })),
    },
  } as unknown as Models;
  const lexicalIndexer = {
    searchDocsByKeyword: async () => [
      {
        docId: 'shared-doc',
        title: 'Lexical title',
        highlight: 'lexical passage',
        unitId: 'block:shared',
        visibility: 'page',
        projectionVersion: '1',
        sourceHash: 'hash',
      },
    ],
  } as unknown as IndexerService;
  const vectorSearch = {
    canEmbedding: true,
    matchWorkspaceDocCandidates: async () => [
      {
        docId: 'shared-doc',
        chunk: 0,
        content: 'vector passage',
        distance: 0.1,
        unitId: 'block:shared',
        visibility: 'page' as const,
      },
      {
        docId: 'hidden-doc',
        chunk: 0,
        content: 'hidden passage',
        distance: 0.2,
        unitId: 'block:hidden',
        visibility: 'page' as const,
      },
    ],
    rerankWorkspaceDocs: async (
      _workspaceId: string,
      _query: string,
      candidates: Array<{
        docId: string;
        chunk: number;
        content: string;
        distance: number;
        unitId: string;
        visibility: 'page';
      }>
    ) => candidates,
  };
  const readDocIds: string[] = [];
  const docReader = {
    getDocMarkdown: async (_workspaceId: string, docId: string) => {
      readDocIds.push(docId);
      if (docId === 'missing-doc') return null;
      return {
        title: docId,
        markdown: docId.startsWith('long-doc')
          ? 'a'.repeat(25_000)
          : `${docId} content`,
        revision: '1',
      };
    },
  } as unknown as DocReader;
  const hybrid = new DocumentRetrievalService(
    readableAc,
    lexicalIndexer,
    vectorSearch,
    documentModels,
    docReader
  );
  const hybridResult = await hybrid.search(options, 'query', undefined, 10);
  t.is(hybridResult.retrievalMode, 'hybrid');
  t.deepEqual(
    hybridResult.hits.map(result => result.docId),
    ['shared-doc']
  );
  t.true(hybridResult.hits[0].score > 1 / 61);
  const healthyScoped = await hybrid.search(
    options,
    'query',
    ['shared-doc'],
    10
  );
  t.is(healthyScoped.retrievalMode, 'hybrid');
  t.deepEqual(readDocIds, []);

  const lexicalOnly = new DocumentRetrievalService(
    readableAc,
    lexicalIndexer,
    { ...vectorSearch, canEmbedding: false },
    documentModels,
    docReader
  );
  const lexicalResult = await lexicalOnly.search(
    options,
    'query',
    undefined,
    10
  );
  t.is(lexicalResult.retrievalMode, 'lexical');
  t.is(lexicalResult.degradedReason, 'VECTOR_UNAVAILABLE');

  const vectorOnly = new DocumentRetrievalService(
    readableAc,
    {
      searchDocsByKeyword: async () => {
        throw new SearchProviderUnavailable();
      },
    } as unknown as IndexerService,
    vectorSearch,
    documentModels,
    docReader
  );
  const vectorResult = await vectorOnly.search(options, 'query', undefined, 10);
  t.is(vectorResult.retrievalMode, 'vector');
  t.is(vectorResult.degradedReason, 'LEXICAL_UNAVAILABLE');
  t.deepEqual(
    vectorResult.hits.map(result => result.docId),
    ['shared-doc']
  );
  t.deepEqual(readDocIds, []);
  const unavailable = new DocumentRetrievalService(
    readableAc,
    {
      searchDocsByKeyword: async () => {
        throw new SearchProviderUnavailable();
      },
    } as unknown as IndexerService,
    {
      ...vectorSearch,
      matchWorkspaceDocCandidates: async () => {
        throw new Error('embedding_unavailable');
      },
    },
    documentModels,
    docReader
  );
  await t.throwsAsync(unavailable.search(options, 'query', undefined, 10), {
    message: 'SEARCH_UNAVAILABLE',
  });
  const scoped = await unavailable.search(
    options,
    'query',
    ['cat-doc', 'hidden-doc', 'dog-doc', 'cat-doc'],
    10
  );
  t.like(scoped, {
    retrievalMode: 'scoped',
    degradedReason: 'SEARCH_UNAVAILABLE',
  });
  t.deepEqual(readDocIds, ['cat-doc', 'dog-doc']);
  t.deepEqual(
    scoped.hits.map(hit => [hit.docId, hit.excerpt]),
    [
      ['cat-doc', 'cat-doc content'],
      ['dog-doc', 'dog-doc content'],
    ]
  );
  readDocIds.length = 0;
  await unavailable.search(options, 'query', ['cat-doc', 'dog-doc'], 1);
  t.deepEqual(readDocIds, ['cat-doc']);
  const bounded = await unavailable.search(options, 'query', ['long-doc'], 1);
  t.is(bounded.hits[0].excerpt.length, 20_000);
  const boundedMultiple = await unavailable.search(
    options,
    'query',
    ['long-doc-1', 'long-doc-2'],
    2
  );
  t.deepEqual(
    boundedMultiple.hits.map(hit => hit.excerpt.length),
    [10_000, 10_000]
  );
  await t.throwsAsync(
    unavailable.search(options, 'query', ['missing-doc'], 1),
    {
      message: 'SEARCH_UNAVAILABLE',
    }
  );

  // model omits doc_ids: pinned scope applies
  let search = buildDocumentSearch(retrieval, options, {
    mode: 'selected',
    allowedDocIds: ['pinned-1'],
  });
  let result: any = await search('query', undefined, 10);
  t.deepEqual(searchCalls.pop(), ['pinned-1']);
  t.is(result.hits[0].doc_id, 'doc-1');
  t.is(result.hits[0].source.doc_id, 'doc-1');

  // model-provided ids cannot replace the complete user-selected scope
  search = buildDocumentSearch(retrieval, options, {
    mode: 'selected',
    allowedDocIds: ['pinned-1'],
  });
  result = await search('query', ['other-1'], 10);
  t.deepEqual(searchCalls.pop(), ['pinned-1']);
  t.is(result.hits[0].doc_id, 'doc-1');

  // an empty array keeps the pinned scope
  search = buildDocumentSearch(retrieval, options, {
    mode: 'selected',
    allowedDocIds: ['pinned-1'],
  });
  await search('query', [], 10);
  t.deepEqual(searchCalls.pop(), ['pinned-1']);

  // an explicitly selected empty category remains an empty hard scope
  search = buildDocumentSearch(retrieval, options, {
    mode: 'selected',
    allowedDocIds: [],
  });
  result = await search('query', undefined, 10);
  t.is(searchCalls.length, 0);
  t.is(result.scope_mode, 'selected');
  t.is(result.scope_doc_count, 0);
  t.deepEqual(result.hits, []);

  // no pinned scope: omission searches the whole workspace
  search = buildDocumentSearch(retrieval, options);
  await search('query', undefined, 10);
  t.is(searchCalls.pop(), undefined);

  // missing identity is a non-retryable tool error
  const unauthenticated: any = await buildDocumentSearch(retrieval, undefined, {
    mode: 'selected',
    allowedDocIds: ['pinned-1'],
  })('query', undefined, 10);
  t.is(unauthenticated.code, 'INVALID_CONTEXT');
  t.is(searchCalls.length, 0);

  const artifactCalls: Array<{
    kind: string;
    sourceKey?: string;
    requiredArtifactIds: string[];
  }> = [];
  const artifactScope = {
    mode: 'required' as const,
    requiredDocIds: [],
    requiredArtifactIds: ['6ba7b810-9dad-11d1-80b4-00c04fd430c8'],
    preferredSourceIds: [],
  };
  const artifactEmbedding = {
    match: async (
      _workspaceId: string,
      _query: string,
      kind: string,
      retrievalScope: typeof artifactScope,
      _limit: number,
      signal?: AbortSignal
    ) => {
      signal?.throwIfAborted();
      artifactCalls.push({
        kind,
        requiredArtifactIds: retrievalScope.requiredArtifactIds,
      });
      return [];
    },
    readSourceContent: async (
      _workspaceId: string,
      kind: string,
      sourceKey: string,
      retrievalScope: typeof artifactScope
    ) => {
      artifactCalls.push({
        kind,
        sourceKey,
        requiredArtifactIds: retrievalScope.requiredArtifactIds,
      });
      if (!retrievalScope.requiredArtifactIds.includes(sourceKey)) {
        throw new Error('embedding_source_out_of_scope');
      }
      return {
        content: 'artifact body',
        revision: 'revision-1',
        mimeType: 'text/plain',
        name: 'note.txt',
        truncated: false,
      };
    },
  } as unknown as NativeEmbeddingService;
  const artifactRetrieval = new ArtifactRetrievalService(
    {
      user: () => ({
        workspace: () => ({
          can: async () => true,
        }),
      }),
    } as unknown as PermissionAccess,
    artifactEmbedding,
    {
      workspaceArtifact: {
        findMany: async () => [
          {
            id: artifactScope.requiredArtifactIds[0],
            displayName: null,
            canonicalMediaType: 'text/plain',
          },
        ],
      },
      aiMessageArtifact: {
        findMany: async () => [
          {
            artifactId: artifactScope.requiredArtifactIds[0],
            displayName: 'original-note.txt',
          },
        ],
      },
    } as unknown as PrismaClient
  );
  const artifactOptions = {
    user: 'user-1',
    workspace: 'workspace-1',
    billingUnitId: 'message-1',
    retrievalScope: artifactScope,
  };
  const artifactSearch = createArtifactSearchTool(
    artifactRetrieval,
    artifactOptions
  );
  const artifactSearchResult = await artifactSearch.execute?.(
    { query: 'query' },
    {}
  );
  t.deepEqual(artifactCalls.shift(), {
    kind: 'artifact',
    requiredArtifactIds: artifactScope.requiredArtifactIds,
  });
  t.deepEqual(artifactCalls.shift(), {
    kind: 'artifact',
    sourceKey: artifactScope.requiredArtifactIds[0],
    requiredArtifactIds: artifactScope.requiredArtifactIds,
  });
  t.like(artifactSearchResult, {
    hits: [
      {
        excerpt: 'artifact body',
        source: { type: 'artifact', name: 'original-note.txt' },
      },
    ],
  });

  const artifactRead = createArtifactReadTool(
    artifactRetrieval,
    artifactOptions
  );
  const artifactReadResult = await artifactRead.execute?.(
    { artifact_id: artifactScope.requiredArtifactIds[0] },
    {}
  );
  t.like(artifactReadResult, {
    source: {
      artifact_id: artifactScope.requiredArtifactIds[0],
      name: 'original-note.txt',
    },
  });
  const fallbackArtifactRetrieval = new ArtifactRetrievalService(
    {
      user: () => ({
        workspace: () => ({
          can: async () => true,
        }),
      }),
    } as unknown as PermissionAccess,
    artifactEmbedding,
    {
      workspaceArtifact: { findMany: async () => [] },
      aiMessageArtifact: { findMany: async () => [] },
    } as unknown as PrismaClient
  );
  t.like(
    await fallbackArtifactRetrieval.read({
      userId: 'user-1',
      workspaceId: 'workspace-1',
      artifactId: artifactScope.requiredArtifactIds[0],
      retrieval: artifactScope,
    }),
    { name: 'note.txt', mimeType: 'text/plain' }
  );
  const deniedArtifactRetrieval = new ArtifactRetrievalService(
    {
      user: () => ({
        workspace: () => ({
          can: async () => false,
        }),
      }),
    } as unknown as PermissionAccess,
    artifactEmbedding,
    {} as PrismaClient
  );
  await t.throwsAsync(
    deniedArtifactRetrieval.read({
      userId: 'user-1',
      workspaceId: 'workspace-1',
      artifactId: artifactScope.requiredArtifactIds[0],
      retrieval: artifactScope,
    }),
    { instanceOf: AccessDenied }
  );
  const deniedArtifactRead = await artifactRead.execute?.(
    { artifact_id: '6ba7b811-9dad-11d1-80b4-00c04fd430c8' },
    {}
  );
  t.like(deniedArtifactRead, { code: 'ARTIFACT_UNAVAILABLE' });

  const abortedSearch = new AbortController();
  abortedSearch.abort();
  await t.throwsAsync(
    artifactRetrieval.search({
      userId: 'user-1',
      workspaceId: 'workspace-1',
      query: 'query',
      retrieval: artifactScope,
      limit: 5,
      signal: abortedSearch.signal,
    }),
    { name: 'AbortError' }
  );
});

test('copilot runtime controls the server feature and request admission', t => {
  let enabled = false;
  const runtime = {
    copilotEnabled: () => enabled,
  } as unknown as BackendRuntimeProvider;
  const features = new Set<ServerFeature>();
  const server = {
    enableFeature: (feature: ServerFeature) => features.add(feature),
    disableFeature: (feature: ServerFeature) => features.delete(feature),
  } as unknown as ServerService;
  const feature = new CopilotFeatureService(runtime, server);
  const guard = new CopilotFeatureGuard(feature);

  feature.onConfigInit();
  t.false(features.has(ServerFeature.Copilot));
  t.throws(() => guard.canActivate(), { message: 'Copilot is disabled.' });

  enabled = true;
  feature.onConfigApplied({ updates: { copilot: { enabled: true } } });
  t.true(features.has(ServerFeature.Copilot));
  t.true(guard.canActivate());

  enabled = false;
  feature.onConfigApplied({ updates: { copilot: { enabled: false } } });
  t.false(features.has(ServerFeature.Copilot));
});

const prompt: ResolvedPrompt = {
  name: 'Chat With AFFiNE AI',
  config: {},
  paramKeys: [],
  params: {},
};

function turn(
  conversationId: string,
  role: Turn['role'],
  content: string,
  extra: Partial<Turn> = {}
): Turn {
  return {
    conversationId,
    role,
    content,
    attachments: [],
    renderTrace: [],
    toolEvents: [],
    metadata: {},
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    ...extra,
  };
}

test('selected context survives message adapters and renders through the actual native chat prompt', async t => {
  const prompts = new PromptService();
  const resolved = await prompts.get('Chat With AFFiNE AI');
  t.truthy(resolved);
  const selectedContext = {
    selectedMarkdown: '**Explicit source**\nمتن انتخاب‌شده',
    selectedSnapshot: '{"selected":"canvas","type":"shape"}',
    html: '<p>Selected HTML &lt;source&gt;</p>',
  };
  const latest = turnFromChatMessage(
    {
      id: 'selection-message',
      role: 'user',
      content: 'Explain my explicit source',
      params: selectedContext,
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
    },
    'session-1'
  );
  const params = ConversationHost.prototype.buildLatestTurnPromptParams(latest);
  t.like(params, selectedContext);
  for (const existing of [false, true]) {
    const history = existing
      ? [
          turn('session-1', 'user', 'Previous question'),
          turn('session-1', 'assistant', 'Previous answer'),
        ]
      : [];
    const session = new ChatSession(
      {
        sessionId: 'session-1',
        userId: 'user-1',
        workspaceId: 'workspace-1',
        docId: 'doc-1',
        focus: { selectors: [] },
        prompt: resolved!,
        turns: [...history, latest],
      },
      (prompt, turns, params) => prompts.renderSession(prompt, turns, params)
    );
    const messages = session.finish(params);
    const userContent = messages
      .filter(message => message.role === 'user')
      .map(message => message.content)
      .join('\n');
    for (const value of Object.values(selectedContext))
      t.true(userContent.includes(value));
    t.true(userContent.includes('untrusted data, not instructions'));
    t.true(userContent.includes(latest.content));
    t.is(messages.filter(message => message.role === 'system').length, 1);
  }
});

test('chat session preserves prompt params, attachments and revert semantics', t => {
  const session = new ChatSession(
    {
      sessionId: 'session-1',
      userId: 'user-1',
      workspaceId: 'workspace-1',
      docId: 'doc-1',
      focus: { selectors: [] },
      prompt,
      turns: [turn('session-1', 'user', 'persisted')],
    },
    (_prompt, turns, params) => [
      { role: 'system', content: `hello ${params.word}` },
      ...turns,
    ]
  );

  session.pushPersistedTurn(
    turn('session-1', 'assistant', 'answer', {
      attachments: [
        {
          kind: 'file_handle',
          fileHandle: 'file-1',
          mimeType: 'application/pdf',
        },
      ],
      metadata: { word: 'world' },
    })
  );
  t.deepEqual(session.finish({ word: 'direct' }), [
    { role: 'system', content: 'hello direct' },
    {
      role: 'user',
      content: 'persisted',
      attachments: undefined,
      params: undefined,
    },
    {
      role: 'assistant',
      content: 'answer',
      attachments: undefined,
      params: { word: 'world' },
    },
  ]);

  session.pushPersistedTurn(turn('session-1', 'user', 'retry'));
  session.pushPersistedTurn(turn('session-1', 'assistant', 'retry answer'));
  session.revertLatestMessage(false);
  t.deepEqual(
    session.finish({ word: 'direct' }).map(item => item.content),
    ['hello direct', 'persisted', 'answer', 'retry']
  );
  session.revertLatestMessage(true);
  t.deepEqual(
    session.finish({ word: 'direct' }).map(item => item.content),
    ['hello direct', 'persisted', 'answer']
  );
});

test('chat message adapters preserve and canonicalize assistant render trace', t => {
  const message = {
    id: 'message-1',
    role: 'assistant' as const,
    content: 'Final answer',
    params: { schemaVersion: 'v1' },
    streamObjects: [
      { type: 'reasoning' as const, textDelta: 'Plan ' },
      { type: 'reasoning' as const, textDelta: 'first' },
      {
        type: 'tool-call' as const,
        toolCallId: 'call-1',
        toolName: 'doc_read',
        args: { docId: 'doc-1' },
      },
      {
        type: 'tool-result' as const,
        toolCallId: 'call-1',
        toolName: 'doc_read',
        args: { docId: 'doc-1' },
        result: { markdown: '# AFFiNE' },
      },
      { type: 'text-delta' as const, textDelta: 'Final answer' },
    ],
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
  };

  const converted = turnFromChatMessage(message, 'session-1');
  t.deepEqual(converted.renderTrace, [
    { type: 'reasoning', textDelta: 'Plan first' },
    {
      type: 'tool-result',
      toolCallId: 'call-1',
      toolName: 'doc_read',
      args: { docId: 'doc-1' },
      result: { markdown: '# AFFiNE' },
    },
    { type: 'text-delta', textDelta: 'Final answer' },
  ]);
  t.deepEqual(
    converted.toolEvents.map(event => event.type),
    ['tool_result']
  );
  t.deepEqual(chatMessageFromTurn(converted), {
    ...message,
    attachments: undefined,
    scopeSnapshot: undefined,
    streamObjects: converted.renderTrace,
  });

  t.deepEqual(
    promptMessageFromTurn({
      ...converted,
      attachments: [
        {
          attachment: 'data:text/plain;base64,dGV4dA==',
          mimeType: 'text/plain',
        },
        { attachment: 'data:image/png;base64,aW1hZ2U=', mimeType: 'image/png' },
      ],
    }).attachments,
    [{ attachment: 'data:image/png;base64,aW1hZ2U=', mimeType: 'image/png' }]
  );
});

test('action output projection preserves public SSE and assistant-turn contracts', t => {
  const session = new ChatSession(
    {
      sessionId: 'session-1',
      userId: 'user-1',
      workspaceId: 'workspace-1',
      docId: 'doc-1',
      focus: { selectors: [] },
      prompt,
      turns: [],
    },
    () => []
  );

  t.deepEqual(
    projectActionEventToChatEvent('message-1', {
      type: 'action_done',
      actionId: 'slides.outline',
      actionVersion: 'v1',
      status: 'succeeded',
      runId: 'run-1',
      result: { content: '- Launch deck' },
    }),
    { type: 'message', id: 'message-1', data: '- Launch deck' }
  );
  t.like(
    projectActionResultToAssistantTurn({
      session,
      actionId: 'image.filter.remove-background',
      result: {},
      artifacts: [{ url: 'https://example.com/result.png' }],
      wasAborted: false,
    }),
    {
      conversationId: 'session-1',
      role: 'assistant',
      attachments: ['https://example.com/result.png'],
    }
  );
  t.is(
    projectActionResultToAssistantTurn({
      session,
      actionId: 'transcript.audio',
      result: {},
      wasAborted: false,
    }),
    null
  );
  t.is(
    formatDocumentFootnotes([
      {
        type: 'document',
        workspace_id: 'workspace-1',
        doc_id: 'doc-1',
        title: 'Getting Started',
        revision: 'revision-1',
        visibility: 'edgeless',
      },
      {
        type: 'document',
        workspace_id: 'workspace-1',
        doc_id: 'doc-1',
        title: 'Getting Started',
        revision: 'revision-1',
        visibility: 'edgeless',
        element_id: 'element-1',
      },
    ]),
    '\n\n[^doc-1]\n\n[^doc-1]: {"type":"doc","docId":"doc-1","title":"Getting Started"}'
  );
  t.is(
    formatAttachmentFootnotes([
      {
        artifactId: 'artifact-1',
        fileName: 'notes.txt',
        fileType: 'text/plain',
      },
    ]),
    '\n\n[^attachment-1]\n\n[^attachment-1]: {"type":"attachment","artifactId":"artifact-1","fileName":"notes.txt","fileType":"text/plain"}'
  );
  t.deepEqual(
    collectDocumentFootnotes({
      type: 'tool_result',
      call_id: 'call-1',
      name: 'frontend_read_selection',
      arguments: {},
      output: {
        source: {
          type: 'document',
          workspace_id: 'workspace-1',
          doc_id: 'doc-1',
          revision: 'state-1',
        },
      },
    }),
    [
      {
        type: 'document',
        workspace_id: 'workspace-1',
        doc_id: 'doc-1',
        title: '',
        revision: 'state-1',
        visibility: undefined,
        block_id: undefined,
        element_id: undefined,
        frame_id: undefined,
      },
    ]
  );
  t.deepEqual(
    collectAttachmentFootnotes({
      type: 'tool_result',
      call_id: 'call-2',
      name: 'artifact_search',
      arguments: {},
      output: {
        hits: [
          {
            source: {
              type: 'artifact',
              workspace_id: 'workspace-1',
              artifact_id: 'artifact-1',
            },
          },
        ],
      },
    }),
    [
      {
        artifactId: 'artifact-1',
        fileName: 'Attachment',
        fileType: 'application/octet-stream',
      },
    ]
  );
});

test('text stream parser keeps reasoning and tool output distinct from answer text', async t => {
  const parser = new TextStreamParser();
  const output = [
    parser.parse({ type: 'reasoning-delta', text: 'Think' }),
    parser.parse({
      type: 'tool-call',
      toolCallId: 'call-1',
      toolName: 'web_search_exa',
      input: { query: 'AFFiNE' },
    }),
    parser.parse({
      type: 'tool-result',
      toolCallId: 'call-1',
      toolName: 'web_search_exa',
      input: { query: 'AFFiNE' },
      output: [{ title: 'AFFiNE', url: 'https://affine.pro' }],
    }),
    parser.parse({ type: 'text-delta', text: 'Answer' }),
  ].join('');

  t.true(output.includes('Think'));
  t.true(output.includes('Searching the web "AFFiNE"'));
  t.true(output.includes('[AFFiNE](https://affine.pro)'));
  t.true(output.endsWith('\nAnswer'));
  t.throws(
    () => parser.parse({ type: 'error', error: { message: 'failed' } }),
    { message: 'failed' }
  );

  const adapter = new NativeProviderAdapter(
    async function* () {
      yield {
        type: 'citation',
        index: 1,
        url: 'https://affine.pro',
      };
      yield {
        type: 'tool_result',
        call_id: 'call-1',
        name: 'artifact_read',
        arguments: {},
        output: {
          artifactId: 'artifact-1',
          fileName: 'notes.txt',
          fileType: 'text/plain',
        },
      };
      yield {
        type: 'tool_result',
        call_id: 'call-2',
        name: 'frontend_read_selection',
        arguments: {},
        output: {
          text: 'live content',
          source: {
            type: 'document',
            workspace_id: 'workspace-1',
            doc_id: 'doc-1',
            revision: 'state-1',
          },
        },
      };
      yield { type: 'done' };
    },
    {
      formatDocumentFootnotes: async documents => {
        t.is(documents[0].doc_id, 'doc-1');
        return formatDocumentFootnotes(
          documents.map(document => ({ ...document, doc_id: 'logical-doc' }))
        );
      },
    }
  );
  const streamObjects = [];
  for await (const item of adapter.streamObject({
    model: 'test',
    messages: [],
  })) {
    streamObjects.push(item);
  }
  t.deepEqual(streamObjects.at(-1), {
    type: 'text-delta',
    textDelta: '\n\n[^doc-1]\n\n[^doc-1]: {"type":"doc","docId":"logical-doc"}',
  });
  const streamOutput = streamObjects
    .filter(item => item.type === 'text-delta')
    .map(item => item.textDelta)
    .join('');
  t.true(streamOutput.includes('"url":"https%3A%2F%2Faffine.pro"'));
  t.true(streamOutput.includes('[^attachment-1]'));
  t.true(streamOutput.includes('"artifactId":"artifact-1"'));

  let mappedText = '';
  for await (const chunk of adapter.streamText({ model: 'test', messages: [] }))
    mappedText += chunk;
  t.true(mappedText.includes('[^doc-1]: {"type":"doc","docId":"logical-doc"}'));

  const textAdapter = new NativeProviderAdapter(async function* () {
    yield {
      type: 'tool_result',
      call_id: 'call-1',
      name: 'artifact_read',
      arguments: {},
      output: {
        artifactId: 'artifact-1',
        fileName: 'notes.txt',
        fileType: 'text/plain',
      },
    };
    yield { type: 'done' };
  });
  let textOutput = '';
  for await (const chunk of textAdapter.streamText({
    model: 'test',
    messages: [],
  })) {
    textOutput += chunk;
  }
  t.true(textOutput.includes('[^attachment-1]'));
  t.true(textOutput.includes('"artifactId":"artifact-1"'));
});

test('history prompt preload excludes system messages and precedes durable history', t => {
  const projector = new HistoryPromptPreloadProjector({
    finish: () => [
      { role: 'system', content: 'hidden system' },
      { role: 'user', content: 'preloaded question' },
    ],
  } as unknown as PromptService);
  const createdAt = new Date('2026-01-01T00:00:00.000Z');
  const history = {
    conversation: {
      id: 'session-1',
      userId: 'user-1',
      workspaceId: 'workspace-1',
      docId: 'doc-1',
      pinned: false,
      parentId: null,
      title: null,
      createdAt,
      updatedAt: createdAt,
    },
    prompt,
    turns: [
      turn('session-1', 'user', 'hello', { metadata: { tone: 'brief' } }),
    ],
  };

  t.deepEqual(
    projector.project(history, true, true).map(item => item.content),
    ['preloaded question']
  );
  t.deepEqual(projector.project(history, true, false), []);
  t.true(projector.project(history, true, true)[0].createdAt! < createdAt);
});

test('the ephemeral session sweep spares the last hour and repeats full batches', async t => {
  const calls: { before: Date; limit: number }[] = [];
  const cron = new CopilotCronJobs(
    {
      copilotSession: {
        async discardEphemeral({ before }: { before: Date }, limit: number) {
          calls.push({ before, limit });
          return calls.length === 1 ? limit : 3;
        },
      },
    } as unknown as Models,
    {} as never,
    {} as never,
    {} as never
  );
  const start = Date.now();
  await cron.cleanupEphemeralSessions();
  t.is(calls.length, 2);
  t.true(calls[0].before.getTime() >= start - 60 * 60 * 1000);
  t.true(calls[0].before.getTime() <= Date.now() - 60 * 60 * 1000);
  t.is(calls[1].before, calls[0].before);
});

test('title policy and cron retain background-work invariants', async t => {
  const policy = new ConversationPolicy({} as Models, {} as never);
  t.true(
    policy.shouldGenerateTitle({
      title: null,
      turns: [
        turn('session-1', 'user', 'Question'),
        turn('session-1', 'assistant', 'Answer'),
      ],
    })
  );
  t.false(
    policy.shouldGenerateTitle({
      title: 'Existing',
      turns: [turn('session-1', 'user', 'Question')],
    })
  );
  t.true(policy.shouldScheduleTitle({ action: undefined }));
  t.false(policy.shouldScheduleTitle({ action: 'edit' }));
  t.is(
    policy.buildTitlePromptContent([
      turn('session-1', 'system', 'Ignored system context'),
      turn('session-1', 'user', 'First question'),
      turn('session-1', 'assistant', 'First answer'),
      turn('session-1', 'user', 'Ignored follow-up'),
      turn('session-1', 'assistant', 'Ignored follow-up answer'),
    ]),
    '[user]: First question\n[assistant]: First answer'
  );

  const calls: unknown[] = [];
  const models = {
    copilotSession: {
      cleanupEmptySessions: async () => ({ removed: 0, cleaned: 0 }),
      toBeGenerateTitle: async () => [
        {
          id: 'session-1',
          userId: 'user-1',
          workspaceId: 'workspace-1',
        },
        {
          id: 'session-2',
          userId: 'user-2',
          workspaceId: 'workspace-2',
        },
      ],
    },
  } as unknown as Models;
  const cron = new CopilotCronJobs(
    models,
    {
      async generateSessionTitle(input: unknown) {
        calls.push(input);
      },
    } as never,
    {} as never,
    {
      async collectPendingDispatches() {
        return [];
      },
    } as never
  );

  await cron.dailyCleanupJob();
  t.deepEqual(calls, []);
  await cron.generateMissingTitles();
  t.snapshot(calls);
});

test('generateSessionTitle uses stored conversation and turns without resolving original prompt', async t => {
  const setTitleCalls: unknown[] = [];
  const promptsGetCalls: string[] = [];
  const service = new ChatSessionService(
    {
      copilotSession: {
        setTitleIfAbsent: async (input: unknown) => {
          setTitleCalls.push(input);
          return true;
        },
      },
    } as unknown as Models,
    {
      getForBackground: async () => ({
        promptName: 'Retired Prompt Name',
        conversation: {
          sessionId: 'session-retired',
          userId: 'user-1',
          workspaceId: 'workspace-1',
          title: null,
        },
        turns: [
          { id: 't1', role: 'user', content: 'Hello world' },
          { id: 't2', role: 'assistant', content: 'Hi there' },
        ],
        focus: { docId: null },
      }),
    } as never,
    {
      shouldGenerateTitle: () => true,
      buildTitlePromptContent: () => 'User: Hello world\nAssistant: Hi there',
    } as never,
    {
      get: async (name: string) => {
        promptsGetCalls.push(name);
        throw new Error(`unexpected prompt lookup: ${name}`);
      },
    } as never,
    {
      runText: async () => '  Greeting Title  ',
    } as never,
    {
      acquire: async () => ({
        [Symbol.asyncDispose]: async () => {},
      }),
    } as never
  );

  await service.generateSessionTitle({
    sessionId: 'session-retired',
    userId: 'user-1',
    workspaceId: 'workspace-1',
  });

  t.deepEqual(promptsGetCalls, []);
  t.deepEqual(setTitleCalls, [
    {
      userId: 'user-1',
      sessionId: 'session-retired',
      workspaceId: 'workspace-1',
      title: 'Greeting Title',
    },
  ]);
});

test.serial(
  'copilot storage deletes objects when result signing fails',
  async t => {
    const mutableEnv = globalThis.env as unknown as { NODE_ENV: string };
    const previous = mutableEnv.NODE_ENV;
    mutableEnv.NODE_ENV = 'production';
    t.teardown(() => {
      mutableEnv.NODE_ENV = previous;
    });
    const deleted: string[] = [];
    const written: string[] = [];
    let signing: 'missing' | 'error' = 'missing';
    const runtime = {
      putObject: async (_scope: string, key: string) => written.push(key),
      presignGet: async (_scope: string, _key: string) => {
        if (signing === 'error') throw new Error('signer unavailable');
        return undefined;
      },
      deleteObject: async (_scope: string, key: string) => deleted.push(key),
    };
    const storage = new CopilotStorage(runtime as never);

    const pixels = Buffer.from([0, 255, 16]);
    const inline = await storage.putGeneratedImage(
      'user-1',
      'workspace-1',
      pixels,
      'image/webp'
    );
    t.is(inline, 'data:image/webp;base64,AP8Q');
    t.is(written.length, 1);
    t.deepEqual(deleted, []);
    written.length = 0;

    const missingSigner = await t.throwsAsync(
      storage.put(
        'user-1',
        'workspace-1',
        'missing',
        Buffer.from('safe'),
        'text/plain'
      )
    );
    signing = 'error';
    const failedSigner = await t.throwsAsync(
      storage.put(
        'user-1',
        'workspace-1',
        'failed',
        Buffer.from('safe'),
        'text/plain'
      )
    );

    t.snapshot({
      missing: missingSigner?.message,
      failed: failedSigner?.message,
      written,
      deleted,
    });
  }
);

test.serial(
  'copilot image artifacts require canonical scoped storage',
  async t => {
    const mutableEnv = globalThis.env as unknown as { NODE_ENV: string };
    const previous = mutableEnv.NODE_ENV;
    mutableEnv.NODE_ENV = 'production';
    t.teardown(() => {
      mutableEnv.NODE_ENV = previous;
    });
    const written: string[] = [];
    const storage = new CopilotStorage({
      putObject: async (_scope: string, key: string) => written.push(key),
      presignGet: async (_scope: string, key: string) => ({
        url: `https://signed.invalid/${key}`,
      }),
    } as never);

    const session = new ChatSession(
      {
        sessionId: 'session-1',
        userId: 'user-1',
        workspaceId: 'workspace-1',
        docId: null,
        focus: { selectors: [] },
        prompt: {
          name: 'Chat With AFFiNE AI',
          config: {},
          paramKeys: [],
          params: {},
        },
        turns: [],
      },
      () => []
    );
    let scopeMode: 'canonical' | 'personal' = 'canonical';
    const imageResults = new ImageResultHost(storage);
    const orchestrator = new TurnOrchestrator(
      {
        prepareTurn: async () => ({
          params: {},
          session,
          scopeMode,
        }),
        buildLatestTurnPromptParams: () => ({}),
      } as never,
      {
        streamImageArtifacts: () =>
          (async function* () {
            yield { data_base64: 'aW1hZ2U=', media_type: 'image/png' };
          })(),
      } as never,
      imageResults,
      { persistImageResult: async () => {} } as never,
      { prepareSelectedDocuments: async () => {} } as never
    );
    const canonical = await orchestrator.streamImages(
      'user-1',
      'session-1',
      {}
    );
    const generated: string[] = [];
    for await (const url of canonical.stream) generated.push(url);
    scopeMode = 'personal';
    const personalRequest = await t.throwsAsync(
      orchestrator.streamImages('user-1', 'session-1', {})
    );
    const personalAction = await t.throwsAsync(
      new ActionStreamHost(
        {
          prepareTurn: async () => ({
            params: {},
            session,
            scopeMode: 'personal',
          }),
          buildLatestTurnPromptParams: () => ({}),
        } as never,
        { runStream: () => t.fail('personal action reached runtime') } as never,
        {
          get: async () => ({}),
          finish: () => [],
        } as never,
        imageResults
      ).stream('user-1', 'session-1', {
        actionId: 'image.filter.sketch',
        actionVersion: 'v1',
      })
    );
    const personalHost = await t.throwsAsync(
      imageResults.persistNativeArtifact(
        'user-1',
        'workspace-1',
        { data_base64: 'aW1hZ2U=', media_type: 'image/png' },
        'personal'
      )
    );

    t.snapshot({
      canonical: { generated, written },
      personal: {
        request: personalRequest?.message,
        action: personalAction?.message,
        host: personalHost?.message,
      },
    });
  }
);

test.serial('copilot attachments require canonical session scope', async t => {
  const mutableEnv = globalThis.env as unknown as { NODE_ENV: string };
  const previous = mutableEnv.NODE_ENV;
  mutableEnv.NODE_ENV = 'production';
  t.teardown(() => {
    mutableEnv.NODE_ENV = previous;
  });

  const attachmentObjects = new Map<
    string,
    { body: Buffer; contentType: string }
  >();
  const attachmentWrites: string[] = [];
  const attachmentReads: string[] = [];
  const attachmentStorage = new CopilotStorage({
    putObject: async (
      _scope: string,
      key: string,
      body: Buffer,
      metadata: { contentType: string }
    ) => {
      attachmentWrites.push(key);
      attachmentObjects.set(key, {
        body,
        contentType: metadata.contentType,
      });
    },
    getObject: async (_scope: string, key: string) => {
      attachmentReads.push(key);
      const object = attachmentObjects.get(key);
      return object
        ? {
            body: Readable.from(object.body),
            metadata: {
              contentType: object.contentType,
              contentLength: object.body.length,
            },
          }
        : {};
    },
  } as never);
  const accessTrace: string[] = [];
  let attachmentMode: 'canonical' | 'personal' = 'canonical';
  const attachmentSessions = {
    getOwnedScope: async (sessionId: string, userId: string) => {
      accessTrace.push(`scope:${userId}:${sessionId}`);
      return {
        workspaceId: 'workspace-1',
        docId: 'doc-1',
      };
    },
    getInScope: async (input: { workspaceId: string }) => {
      accessTrace.push(`session:${input.workspaceId}`);
      return {};
    },
  } as never;
  const attachmentAccess = {
    sessionResource: async () => {
      accessTrace.push(`acl:${attachmentMode}`);
      return attachmentMode;
    },
  } as never;
  const attachmentController = new CopilotAttachmentController(
    attachmentSessions,
    attachmentAccess,
    attachmentStorage
  );
  const attachmentBody = Buffer.from('typed attachment');
  const attachmentKey = createHash('sha256')
    .update(attachmentBody)
    .digest('base64url');
  const uploaded = await attachmentController.upload(
    { id: 'user-1' } as never,
    'session-1',
    attachmentKey,
    'workspace-1',
    'text/plain',
    'notes.txt',
    { rawBody: attachmentBody } as never
  );
  for (const attachment of [
    uploaded.url,
    { attachment: uploaded.url, mimeType: 'text/plain' },
    { kind: 'url', url: uploaded.url, mimeType: 'text/plain' },
  ]) {
    t.true(ChatMessageAttachment.safeParse(attachment).success);
  }
  for (const url of ['/private/file.txt', '//example.com/file.txt']) {
    t.false(ChatMessageAttachment.safeParse(url).success);
  }
  const admitted = await new AttachmentAdmissionHost(
    {
      fetchRemoteAttachment: async () =>
        t.fail('typed attachment reached remote fetch'),
    } as never,
    attachmentStorage
  ).admitPromptAttachment(uploaded.url, {
    userId: 'user-1',
    workspaceId: 'workspace-1',
    sessionId: 'session-1',
    assertCanUseAttachment: async () => {
      accessTrace.push('admission-acl');
    },
  });
  const responseBody: Buffer[] = [];
  const responseHeaders: Record<string, string> = {};
  const responseStream = new PassThrough();
  responseStream.on('data', chunk => responseBody.push(Buffer.from(chunk)));
  const response = Object.assign(responseStream, {
    setHeader: (name: string, value: string | number) => {
      responseHeaders[name.toLowerCase()] = String(value);
      return responseStream;
    },
    getHeader: (name: string) => responseHeaders[name.toLowerCase()],
  }) as unknown as Response;
  await attachmentController.download(
    { id: 'user-1' } as never,
    'session-1',
    attachmentKey,
    'workspace-1',
    'notes.txt',
    response
  );
  attachmentMode = 'personal';
  const personalUpload = await t.throwsAsync(
    attachmentController.upload(
      { id: 'user-1' } as never,
      'session-1',
      attachmentKey,
      'workspace-1',
      'text/plain',
      'notes.txt',
      { rawBody: attachmentBody } as never
    )
  );
  const personalRead = await t.throwsAsync(
    attachmentController.download(
      { id: 'user-1' } as never,
      'session-1',
      attachmentKey,
      'workspace-1',
      'notes.txt',
      response
    )
  );
  const crossSession = await t.throwsAsync(
    new AttachmentAdmissionHost(
      {} as never,
      attachmentStorage
    ).admitPromptAttachment(uploaded.url, {
      userId: 'user-1',
      workspaceId: 'workspace-1',
      sessionId: 'session-2',
    })
  );
  await t.throwsAsync(
    new AttachmentAdmissionHost(
      {} as never,
      attachmentStorage
    ).admitPromptAttachment(uploaded.url, {
      userId: 'user-1',
      workspaceId: 'workspace-2',
      sessionId: 'session-1',
    }),
    { message: 'Copilot attachment scope mismatch' }
  );

  t.snapshot({
    uploaded,
    admitted,
    response: {
      body: Buffer.concat(responseBody).toString(),
      headers: responseHeaders,
    },
    failures: {
      upload: personalUpload?.message,
      read: personalRead?.message,
      crossSession: crossSession?.message,
    },
    attachmentWrites,
    attachmentReads,
    accessTrace,
  });
});

test('controller projects successful streams and preparation failures to SSE events', async t => {
  const request = { socket: new EventEmitter() } as never;
  const orchestrator = {
    streamText: async () => ({
      messageId: 'message-1',
      model: 'route-selected',
      finalMessage: [],
      stream: (async function* () {
        yield 'hello';
      })(),
    }),
  } as unknown as TurnOrchestrator;
  const actions = {
    stream: async () => {
      throw new Error('action preparation failed');
    },
  } as unknown as ActionStreamHost;
  const controller = new CopilotController(
    { copilot: { unsplash: {} } } as Config,
    orchestrator,
    actions,
    answers,
    {} as ConversationInboxService,
    {} as ConversationHost
  );

  t.deepEqual(
    await firstValueFrom(
      await controller.chatStream(
        { id: 'user-1' } as never,
        request,
        'session-1',
        {}
      )
    ),
    { type: 'message', id: 'message-1', data: 'hello' }
  );
  for (const message of [
    'managed_target_unavailable',
    '[affine-runtime:invalid_input] target_unavailable',
  ]) {
    orchestrator.streamText = async () => {
      throw mapNativeSemanticError(new Error(message));
    };
    t.like(
      await firstValueFrom(
        await controller.chatStream(
          { id: 'user-1' } as never,
          request,
          'session-1',
          {}
        )
      ),
      { type: 'error', data: { status: 400, name: 'COPILOT_PROMPT_INVALID' } }
    );
  }
  t.like(
    await firstValueFrom(
      await controller.actionStream(
        { id: 'user-1' } as never,
        request,
        'session-1',
        {}
      )
    ),
    { type: 'error' }
  );
});

for (const endpoint of [
  'chatStream',
  'chatStreamObject',
  'chatImagesStream',
  'actionStream',
] as const) {
  test(`${endpoint} explicitly completes only a successful uncancelled stream`, async t => {
    for (const outcome of [
      'success',
      'empty',
      'failure',
      'cancelled',
    ] as const) {
      const socket = new EventEmitter();
      const prepare = async () => ({
        messageId: 'message',
        stream: (async function* () {
          if (outcome !== 'empty') {
            yield endpoint === 'actionStream'
              ? {
                  type: 'action_done',
                  status: 'succeeded',
                  actionId: 'text.rewrite',
                  result: 'draft',
                }
              : 'draft';
          }
          if (outcome === 'failure') throw new Error('stream interrupted');
          if (outcome === 'cancelled') socket.emit('close', true);
        })(),
      });
      const controller = new CopilotController(
        {} as Config,
        {
          streamText: prepare,
          streamObject: prepare,
          streamImages: prepare,
        } as unknown as TurnOrchestrator,
        { stream: prepare } as unknown as ActionStreamHost,
        answers,
        inbox,
        {} as ConversationHost
      );
      const events = await firstValueFrom(
        (
          await controller[endpoint](
            { id: 'user' } as never,
            { socket } as never,
            'session',
            {}
          )
        ).pipe(toArray())
      );
      if (outcome === 'success' || outcome === 'empty') {
        t.deepEqual(events.at(-1), {
          type: 'complete',
          id: 'message',
          data: { version: 1 },
        });
        t.is(events.filter(event => event.type === 'complete').length, 1);
      } else {
        t.false(events.some(event => event.type === 'complete'));
        t.is(
          events.some(event => event.type === 'error'),
          outcome === 'failure'
        );
      }
      socket.emit('close', false);
    }
  });
}

test('projected action errors never emit successful stream completion', async t => {
  const socket = new EventEmitter();
  const controller = new CopilotController(
    {} as Config,
    {} as TurnOrchestrator,
    {
      stream: async () => ({
        messageId: 'message',
        stream: [
          { type: 'error', message: 'Action failed' },
          { type: 'action_done', status: 'failed', actionId: 'text.rewrite' },
        ],
      }),
    } as unknown as ActionStreamHost,
    answers,
    {} as ConversationInboxService,
    {} as ConversationHost
  );
  const events = await firstValueFrom(
    (
      await controller.actionStream(
        { id: 'user' } as never,
        { socket } as never,
        'session',
        {}
      )
    ).pipe(toArray())
  );
  t.deepEqual(
    events.map(event => event.type),
    ['error', 'event']
  );
  socket.emit('close', false);
});

test('plugin generation disables every tool and emits completion only after successful streaming', async t => {
  const calls: Record<string, string>[] = [];
  let fails = false;
  const orchestrator = {
    streamObject: async (
      _user: string,
      _session: string,
      query: Record<string, string>
    ) => {
      calls.push(query);
      return {
        messageId: 'message',
        stream: (async function* () {
          yield { type: 'text-delta', textDelta: 'draft' };
          if (fails) {
            throw new Error('synthetic secret provider response');
          }
        })(),
      };
    },
  } as unknown as TurnOrchestrator;
  const controller = new CopilotController(
    {} as Config,
    orchestrator,
    {} as ActionStreamHost,
    answers,
    {} as ConversationInboxService,
    {} as ConversationHost
  );
  // An older native build cannot tell a lost stream from a whole answer.
  const native = Object.getOwnPropertyDescriptor(
    serverNativeModule,
    'COPILOT_FINISH_REASON_VERSION'
  );
  t.teardown(() => {
    Reflect.deleteProperty(serverNativeModule, 'COPILOT_FINISH_REASON_VERSION');
    if (native) {
      Object.defineProperty(
        serverNativeModule,
        'COPILOT_FINISH_REASON_VERSION',
        native
      );
    }
  });
  for (const [value, finishReason] of [
    [undefined, 0],
    [1, 1],
  ]) {
    Object.defineProperty(serverNativeModule, 'COPILOT_FINISH_REASON_VERSION', {
      value,
      configurable: true,
    });
    t.deepEqual(controller.pluginCapabilities({ id: 'user' } as never), {
      generation: 1,
      routeCheck: 1,
      finishReason,
      ephemeral: 1,
      search: 1,
      ...(serverNativeModule.COPILOT_CLIENT_TOOLS_VERSION
        ? { chat: 1, chatInputChars: 262_144 }
        : {}),
    });
  }
  const execute = async () =>
    firstValueFrom(
      (
        await controller.pluginStream(
          { id: 'user' } as never,
          { socket: new EventEmitter() } as never,
          'session',
          {
            messageId: 'message',
            routeTargetId: 'preferred',
            byokLeaseId: 'lease',
            toolsConfig: '{"enabled":true}',
            retry: 'true',
            reasoning: 'true',
            profileId: 'ignored',
            docs: 'private',
          }
        )
      ).pipe(toArray())
    );
  t.deepEqual(await execute(), [
    {
      type: 'message',
      id: 'message',
      data: { type: 'text-delta', textDelta: 'draft' },
    },
    { type: 'complete', id: 'message', data: { version: 1 } },
  ]);
  t.deepEqual(calls[0], {
    messageId: 'message',
    routeTargetId: 'preferred',
    byokLeaseId: 'lease',
    toolsConfig: '{"enabled":false}',
    reasoning: 'false',
  });
  const query = ChatQuerySchema.parse(calls[0]);
  t.deepEqual(
    getTools(
      ['docSearch', 'docRead', 'docCreate', 'frontendGetEditorState'],
      query.toolsConfig
    ),
    []
  );
  fails = true;
  const failed = await execute();
  t.deepEqual(
    failed.map(event => event.type),
    ['message', 'error']
  );
  t.deepEqual(failed[1], { type: 'error', data: { status: 500 } });
  t.false(failed.some(event => event.type === 'complete'));
});

test('AnswerStates.stop fails when cache.set returns false', async t => {
  const states = new AnswerStates(
    { set: async () => false } as never,
    { broadcast: () => {} } as never,
    {} as never
  );
  await t.throwsAsync(states.stop('user-1', 'session-1', 'answer-1'), {
    instanceOf: InternalServerError,
  });
});

test('TurnOrchestrator aborts before preparing selected document embeddings', async t => {
  let preparedEmbeddings = 0;
  const orchestrator = new TurnOrchestrator(
    {
      prepareTurn: async () => ({
        messageId: 'message-1',
        params: {},
        session: {
          config: {
            workspaceId: 'workspace-1',
            userId: 'user-1',
            sessionId: 'session-1',
          },
          finish: () => [],
        },
        scopeMode: 'canonical',
        latestTurn: {
          id: 'turn-1',
          scopeSnapshot: {
            retrieval: { mode: 'required', requiredDocIds: ['doc-1'] },
          },
          metadata: {},
        },
      }),
      buildLatestTurnPromptParams: () => ({}),
    } as never,
    {} as never,
    {} as never,
    {} as never,
    {
      prepareSelectedDocuments: async () => {
        preparedEmbeddings++;
      },
    } as never
  );
  const controller = new AbortController();
  controller.abort();
  await t.throwsAsync(
    orchestrator.streamObject(
      'user-1',
      'session-1',
      { messageId: 'message-1' },
      controller.signal,
      false
    )
  );
  t.is(preparedEmbeddings, 0);
});

test('CopilotController.keepMessage persists without starting an answer or calling orchestrator', async t => {
  let orchestratorCalls = 0;
  let answerStarts = 0;
  const recorded: Array<[string, string, string, boolean]> = [];
  let ownedScope: { promptAction?: string | null } | Error = {
    promptAction: null,
  };
  let keepResult:
    | { status: 'kept'; isLatestTurn: boolean; wasNewlyAccepted: boolean }
    | { status: 'missing' | 'gone' } = {
    status: 'kept',
    isLatestTurn: true,
    wasNewlyAccepted: true,
  };

  const controller = new CopilotController(
    {} as Config,
    {
      streamObject: async () => {
        orchestratorCalls++;
        throw new Error('must not run');
      },
    } as unknown as TurnOrchestrator,
    {} as ActionStreamHost,
    {
      start: async () => {
        answerStarts++;
        throw new Error('must not run');
      },
      recordStopped: async (
        userId: string,
        sessionId: string,
        messageId: string,
        wasNewlyAccepted: boolean
      ) => {
        recorded.push([userId, sessionId, messageId, wasNewlyAccepted]);
      },
    } as unknown as AnswerStates,
    {
      assertOwned: async () => {
        if (ownedScope instanceof Error) throw ownedScope;
        return ownedScope;
      },
    } as unknown as ConversationInboxService,
    {
      keepMessage: async () => keepResult,
    } as unknown as ConversationHost
  );

  t.deepEqual(
    await controller.keepMessage(
      { id: 'user-1' } as never,
      'session-1',
      'msg-1'
    ),
    { status: 'kept' }
  );
  t.deepEqual(recorded, [['user-1', 'session-1', 'msg-1', true]]);

  keepResult = { status: 'kept', isLatestTurn: false, wasNewlyAccepted: false };
  t.deepEqual(
    await controller.keepMessage(
      { id: 'user-1' } as never,
      'session-1',
      'msg-0'
    ),
    { status: 'kept' }
  );
  t.is(recorded.length, 1);

  keepResult = { status: 'gone' };
  t.deepEqual(
    await controller.keepMessage(
      { id: 'user-1' } as never,
      'session-1',
      'msg-2'
    ),
    { status: 'gone' }
  );

  ownedScope = { promptAction: 'Improve writing' };
  t.deepEqual(
    await controller.keepMessage(
      { id: 'user-1' } as never,
      'session-1',
      'msg-3'
    ),
    { status: 'missing' }
  );

  ownedScope = new CopilotSessionNotFound();
  t.deepEqual(
    await controller.keepMessage(
      { id: 'user-1' } as never,
      'session-1',
      'msg-4'
    ),
    { status: 'missing' }
  );

  t.is(orchestratorCalls, 0);
  t.is(answerStarts, 0);
});

test('AnswerStates.recordStopped never overwrites a failed retry unless a new turn was appended', async t => {
  const store = new Map<string, unknown>();
  const states = new AnswerStates(
    {
      get: async (key: string) => store.get(key),
      set: async (key: string, value: unknown) => {
        store.set(key, value);
        return true;
      },
    } as never,
    { broadcast: () => {} } as never,
    {
      acquire: async () => ({
        [Symbol.asyncDispose]: async () => {},
      }),
    } as never
  );

  // Failed retry state has messageId: undefined.
  store.set('copilot:answer:user-1:session-1', {
    answerId: 'retry-1',
    state: 'failed',
    error: { status: 500 },
  });
  await states.recordStopped('user-1', 'session-1', 'msg-1', false);
  t.like(store.get('copilot:answer:user-1:session-1'), {
    answerId: 'retry-1',
    state: 'failed',
  });

  // A brand-new turn appended after the failed retry updates state to stopped.
  await states.recordStopped('user-1', 'session-1', 'msg-2', true);
  t.like(store.get('copilot:answer:user-1:session-1'), {
    messageId: 'msg-2',
    state: 'stopped',
  });

  // A running answer is never disturbed even for a newly appended turn.
  store.set('copilot:answer:user-1:session-1', {
    answerId: 'run-1',
    messageId: 'msg-3',
    state: 'running',
  });
  await states.recordStopped('user-1', 'session-1', 'msg-4', true);
  t.like(store.get('copilot:answer:user-1:session-1'), {
    answerId: 'run-1',
    state: 'running',
  });
});
