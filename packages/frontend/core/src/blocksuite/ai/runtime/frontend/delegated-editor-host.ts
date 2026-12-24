import type { NbstoreService } from '@affine/core/modules/storage';
import type {
  DelegatedToolCancel,
  DelegatedToolIdentity,
  DelegatedToolName,
  DelegatedToolRequest,
  DelegatedToolResponse,
} from '@affine/realtime';
import type {
  PluginAIBridge,
  PluginAIDisplay,
  PluginAIIdentity,
  PluginAIScope,
} from '@affine-ext/host/ai';
import {
  type EditorHost,
  SurfaceSelection,
  TextSelection,
} from '@blocksuite/affine/std';
import { GfxControllerIdentifier } from '@blocksuite/affine/std/gfx';
import type { Subscription } from 'rxjs';

import {
  getLiveEditorMode,
  getLiveSelectionIds,
  lightEditorContext,
  readEditorState,
  readNodes,
  readSelection,
  snapshotDocument,
} from './live-projection';

type Realtime = Pick<NbstoreService['realtime'], 'request' | 'subscribe'>;

type HostOptions = {
  realtime: Realtime;
  /** Without it and `docId`, only plugin tools for the workspace are there. */
  host?: EditorHost;
  sessionId: string;
  workspaceId: string;
  docId?: string;
  plugins?: PluginAIBridge;
  /** Whether the chat still answers. If unknown, it counts as answering. */
  isAnswering?: () => boolean;
};

const capabilities: DelegatedToolName[] = [
  'frontend_get_editor_state',
  'frontend_read_selection',
  'frontend_read_nodes',
  'frontend_snapshot_document',
];

const STATE_UPSERT_DELAY_MS = 150;
const LEASE_RENEWAL_MS = 10_000;
const pluginCapabilities: DelegatedToolName[] = [
  'frontend_list_plugin_tools',
  'frontend_invoke_plugin_tool',
];

// Longer than the server waits for an answer, at one state per upsert.
const KNOWN_STATES = 200;

// Codes of the plugin host that chat may see, and whether calling the tool
// again can help, perhaps with other arguments. Any other failure is reported
// without its text.
const pluginErrors: Record<string, boolean> = {
  invalid_request: true,
  limit_exceeded: true,
  busy: true,
  offline: true,
  transport: true,
  stale_context: true,
  permission_denied: false,
  tool_unavailable: false,
  unavailable: false,
  duplicate_request: false,
  timeout: false,
  cancelled: false,
  quota: false,
  conflict: false,
  provider: false,
  filtered: false,
  tool_failed: false,
};

function pluginError(error: unknown) {
  if (
    !(error instanceof Error && error.name === 'AIError' && 'code' in error) ||
    !Object.hasOwn(pluginErrors, String(error.code))
  ) {
    return { code: 'PLUGIN_TOOL_FAILED', retryable: false };
  }
  const code = String(error.code);
  return {
    code: code === 'stale_context' ? 'EDITOR_STATE_CHANGED' : code,
    retryable: pluginErrors[code],
    message: error.message.trim().slice(0, 500),
  };
}

/**
 * Replaces lone surrogates, which are left when text is cut in the middle of an
 * emoji. The server's JSON parser refuses them and ends the whole chat answer.
 */
function wellFormed(value: unknown): unknown {
  if (typeof value === 'string') return value.toWellFormed();
  if (Array.isArray(value)) return value.map(wellFormed);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      key.toWellFormed(),
      wellFormed(item),
    ])
  );
}

const reportConnectionFailure = () => {
  console.warn('Delegated editor connection unavailable.');
};

export class DelegatedEditorHost {
  readonly clientId = crypto.randomUUID();
  private editorStateId = crypto.randomUUID();
  private subscription?: Subscription;
  private subscriptionError?: Error;
  private pluginUnsubscribe?: () => void;
  private lifetimeAbort = new AbortController();
  private pluginSupport?: {
    account: string;
    enabled: boolean;
    /** Takes leases without a note, and `visible`. */
    workspace: boolean;
    expiresAt: number;
  };
  private heartbeat?: ReturnType<typeof setTimeout>;
  private stateUpsert?: ReturnType<typeof setTimeout>;
  private blockSubscription?: { unsubscribe(): void };
  private selectionSubscription?: { unsubscribe(): void };
  private viewportSubscriptions: Array<{ unsubscribe(): void }> = [];
  private upsertInFlight?: Promise<void>;
  private upsertRequested = false;
  private disposed = false;
  private metadataSignature = '';
  private publishedEditorStateId?: string;
  private documentRevision = 0;
  /** What the server may still name in a request, the newest last. */
  private readonly publishedStates = new Map<
    string,
    ReturnType<DelegatedEditorHost['snapshot']>
  >();
  private readonly inFlight = new Map<
    string,
    {
      identity: DelegatedToolIdentity;
      abort: AbortController;
    }
  >();
  private readonly focusChanged = () => {
    this.editorStateId = crypto.randomUUID();
    void this.requestUpsert().catch(reportConnectionFailure);
  };

  constructor(private readonly options: HostOptions) {}

  context() {
    // The user decides about proposals after the answer that made them.
    const proposals =
      this.options.plugins?.outcomes?.(this.options.sessionId) ?? [];
    return JSON.stringify({
      workspace_id: this.options.workspaceId,
      doc_id: this.options.docId,
      session_id: this.options.sessionId,
      ...(this.options.host
        ? lightEditorContext(this.options.host, this.editorStateId)
        : { editor_state_id: this.editorStateId }),
      ...(proposals.length && { plugin_proposals: proposals }),
    });
  }

  async start() {
    if (this.subscription && !this.disposed) return this.sync();
    this.disposed = false;
    this.subscriptionError = undefined;
    this.lifetimeAbort = new AbortController();
    this.subscription = this.options.realtime
      .subscribe('copilot.delegated.tool.requested', {
        clientId: this.clientId,
      })
      .subscribe({
        next: event => {
          if (event.type === 'request') {
            void this.respond(event).catch(() => {
              console.warn('Delegated editor response failed.');
            });
          } else if (event.type === 'cancel') {
            this.cancel(event);
          }
        },
        error: () => {
          this.subscriptionError = new Error(
            'The editor connection is unavailable'
          );
          this.dispose();
        },
      });
    if (this.subscriptionError) throw this.subscriptionError;
    const changed = () => {
      this.editorStateId = crypto.randomUUID();
      this.scheduleStateUpsert();
    };
    const { host } = this.options;
    this.blockSubscription = host?.store.slots.blockUpdated.subscribe(() => {
      this.documentRevision++;
      changed();
    });
    this.metadataSignature = this.getMetadataSignature();
    this.pluginUnsubscribe = this.options.plugins?.subscribe(() => {
      this.refreshMetadataState(true);
    });
    if (host) {
      this.selectionSubscription = host.selection.slots.changed.subscribe(
        () => {
          this.refreshMetadataState(true);
        }
      );
      const viewport = host.std.get(GfxControllerIdentifier).viewport;
      const viewportChanged = () => {
        if (getLiveEditorMode(host) === 'edgeless') changed();
      };
      this.viewportSubscriptions = [
        viewport.viewportUpdated.subscribe(viewportChanged),
        viewport.sizeUpdated.subscribe(viewportChanged),
      ];
    }
    window.addEventListener('focus', this.focusChanged);
    window.addEventListener('blur', this.focusChanged);
    document.addEventListener('visibilitychange', this.focusChanged);
    await this.sync();
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    // Stop also ends what the answer has proposed. The next question does not:
    // then the user can still review what a finished answer has proposed.
    if (this.options.isAnswering?.() ?? true) {
      this.cancelWork();
    } else {
      this.abortRequests();
    }
    this.lifetimeAbort.abort();
    this.pluginUnsubscribe?.();
    this.pluginUnsubscribe = undefined;
    this.subscription?.unsubscribe();
    this.blockSubscription?.unsubscribe();
    this.selectionSubscription?.unsubscribe();
    this.viewportSubscriptions.forEach(subscription =>
      subscription.unsubscribe()
    );
    this.viewportSubscriptions = [];
    window.removeEventListener('focus', this.focusChanged);
    window.removeEventListener('blur', this.focusChanged);
    document.removeEventListener('visibilitychange', this.focusChanged);
    if (this.heartbeat) clearTimeout(this.heartbeat);
    if (this.stateUpsert) clearTimeout(this.stateUpsert);
    const release = () =>
      this.options.realtime.request('copilot.delegated.editor.release', {
        clientId: this.clientId,
        editorStateId: this.publishedEditorStateId ?? this.editorStateId,
      });
    void (this.upsertInFlight ?? Promise.resolve())
      .catch(() => {})
      .then(release)
      .catch(reportConnectionFailure);
  }

  async sync() {
    if (this.subscriptionError) throw this.subscriptionError;
    while (!this.disposed) {
      this.refreshMetadataState();
      if (this.stateUpsert) {
        clearTimeout(this.stateUpsert);
        this.stateUpsert = undefined;
      }
      if (this.upsertInFlight) {
        await this.upsertInFlight;
        continue;
      }
      if (this.publishedEditorStateId === this.editorStateId) return;
      await this.requestUpsert();
    }
    if (this.subscriptionError) throw this.subscriptionError;
  }

  private abortRequests() {
    for (const request of this.inFlight.values()) request.abort.abort();
    this.inFlight.clear();
  }

  cancelWork() {
    this.abortRequests();
    this.options.plugins?.cancel(this.clientId, this.options.sessionId);
  }

  private getSelectionSignature() {
    const { host } = this.options;
    if (!host) return '';
    const text = host.selection.find(TextSelection);
    const surface = host.selection.find(SurfaceSelection);
    return JSON.stringify([
      getLiveEditorMode(host),
      getLiveSelectionIds(host),
      text ? { from: text.from, to: text.to, reverse: text.reverse } : null,
      surface
        ? {
            blockId: surface.blockId,
            elements: surface.elements,
            editing: surface.editing,
            inoperable: surface.inoperable,
          }
        : null,
    ]);
  }

  private getMetadataSignature() {
    const { host } = this.options;
    return JSON.stringify([
      host && getLiveEditorMode(host),
      host?.store.readonly$.value,
      this.getSelectionSignature(),
      this.getToolsSignature(),
    ]);
  }

  // A plugin that starts knows more about its tools, but they are the same.
  private getToolsSignature() {
    return JSON.stringify([
      this.options.plugins?.accountId(),
      this.pluginTools().map(tool => {
        const { id, revision } = tool as { id?: unknown; revision?: unknown };
        return [id, revision];
      }),
    ]);
  }

  /** The parts of the state that a plugin's tool can depend on. */
  private snapshot() {
    return {
      session: this.options.plugins?.accountId(),
      document: this.documentRevision,
      selection: this.getSelectionSignature(),
      tools: this.getToolsSignature(),
    };
  }

  private isUnchanged(
    editorStateId: string,
    part: keyof ReturnType<DelegatedEditorHost['snapshot']>
  ) {
    const state = this.publishedStates.get(editorStateId);
    return !!state && state[part] === this.snapshot()[part];
  }

  /** Whether what a tool depends on is as it was when the model called it. */
  private isCurrent(editorStateId: string, scope: PluginAIScope) {
    this.refreshMetadataState(true);
    if (this.disposed || !this.isUnchanged(editorStateId, 'session')) {
      return false;
    }
    return scope === 'editor'
      ? editorStateId === this.editorStateId && this.isFocused()
      : this.isUnchanged(editorStateId, scope);
  }

  private refreshMetadataState(scheduleUpsert = false) {
    const signature = this.getMetadataSignature();
    const changed =
      !!this.metadataSignature && signature !== this.metadataSignature;
    if (changed) {
      this.editorStateId = crypto.randomUUID();
      if (scheduleUpsert) this.scheduleStateUpsert();
    }
    this.metadataSignature = signature;
    return changed;
  }

  private scheduleStateUpsert() {
    if (this.stateUpsert || this.disposed) return;
    this.stateUpsert = setTimeout(() => {
      this.stateUpsert = undefined;
      void this.requestUpsert().catch(reportConnectionFailure);
    }, STATE_UPSERT_DELAY_MS);
  }

  private scheduleHeartbeat() {
    if (this.heartbeat) clearTimeout(this.heartbeat);
    if (this.disposed) return;
    this.heartbeat = setTimeout(() => {
      this.heartbeat = undefined;
      void this.requestUpsert().catch(reportConnectionFailure);
    }, LEASE_RENEWAL_MS);
  }

  private pluginIdentity(): PluginAIIdentity | undefined {
    const account = this.options.plugins?.accountId();
    if (!account) return undefined;
    return {
      account,
      workspaceId: this.options.workspaceId,
      docId: this.options.docId,
      sessionId: this.options.sessionId,
      clientId: this.clientId,
      editorStateId: this.editorStateId,
    };
  }

  private pluginTools() {
    const identity = this.pluginIdentity();
    return identity ? (this.options.plugins?.list(identity) ?? []) : [];
  }

  private async negotiatedCapabilities(): Promise<DelegatedToolName[]> {
    const editor = this.options.host ? capabilities : [];
    const identity = this.pluginIdentity();
    if (!identity || !this.pluginTools().length) return editor;
    if (
      !this.pluginSupport ||
      this.pluginSupport.account !== identity.account ||
      this.pluginSupport.expiresAt <= Date.now()
    ) {
      const known =
        this.pluginSupport?.account === identity.account
          ? this.pluginSupport
          : undefined;
      let enabled = known?.enabled ?? false;
      let workspace = known?.workspace ?? false;
      try {
        // An older server refuses at once. A slow line is not a refusal.
        const result = await this.options.realtime.request(
          'copilot.delegated.capabilities',
          {},
          { signal: this.lifetimeAbort.signal }
        );
        enabled = result.pluginTools === 1;
        workspace = enabled && result.workspaceTools === 1;
      } catch {
        // Keeps what the server said before.
      }
      this.pluginSupport = {
        account: identity.account,
        enabled,
        workspace,
        expiresAt: Date.now() + 30_000,
      };
    }
    const { enabled, workspace } = this.pluginSupport;
    return (this.options.host ? enabled : workspace)
      ? [...editor, ...pluginCapabilities]
      : editor;
  }

  private requestUpsert() {
    if (this.disposed) return Promise.resolve();
    this.refreshMetadataState();
    this.upsertRequested = true;
    if (this.upsertInFlight) return this.upsertInFlight;
    this.upsertInFlight = (async () => {
      while (this.upsertRequested && !this.disposed) {
        this.upsertRequested = false;
        if (this.stateUpsert) {
          clearTimeout(this.stateUpsert);
          this.stateUpsert = undefined;
        }
        try {
          const advertised = await this.negotiatedCapabilities();
          if (this.disposed) return;
          this.refreshMetadataState();
          const editorStateId = this.editorStateId;
          this.publishedStates.delete(editorStateId);
          this.publishedStates.set(editorStateId, this.snapshot());
          for (const id of this.publishedStates.keys()) {
            if (this.publishedStates.size <= KNOWN_STATES) break;
            this.publishedStates.delete(id);
          }
          const { host } = this.options;
          if (!host && !advertised.length) {
            // An older server, or nothing to offer. There is no lease to keep.
            this.publishedEditorStateId = editorStateId;
            continue;
          }
          const visible = document.visibilityState === 'visible';
          await this.options.realtime.request(
            'copilot.delegated.editor.upsert',
            {
              clientId: this.clientId,
              sessionId: this.options.sessionId,
              workspaceId: this.options.workspaceId,
              ...(host && {
                docId: this.options.docId,
                mode: getLiveEditorMode(host),
              }),
              editorStateId,
              readonly: host?.store.readonly$.value ?? true,
              focused: visible && document.hasFocus(),
              ...(this.pluginSupport?.workspace && { visible }),
              capabilities: advertised,
            }
          );
          this.publishedEditorStateId = editorStateId;
        } finally {
          this.scheduleHeartbeat();
        }
      }
    })().finally(() => {
      this.upsertInFlight = undefined;
      if (this.upsertRequested && !this.disposed && !this.stateUpsert) {
        this.stateUpsert = setTimeout(() => {
          this.stateUpsert = undefined;
          void this.requestUpsert().catch(reportConnectionFailure);
        }, STATE_UPSERT_DELAY_MS);
      }
    });
    return this.upsertInFlight;
  }

  private async respond(request: DelegatedToolRequest) {
    if (this.disposed || this.inFlight.has(request.requestId)) return;
    if (
      request.sessionId !== this.options.sessionId ||
      request.workspaceId !== this.options.workspaceId ||
      request.docId !== this.options.docId ||
      request.clientId !== this.clientId
    ) {
      await this.sendError(request, 'EDITOR_CONTEXT_CHANGED');
      return;
    }
    this.refreshMetadataState(true);
    if (request.deadlineAt <= Date.now()) {
      await this.sendError(request, 'FRONTEND_TIMEOUT');
      return;
    }
    const pluginRequest = pluginCapabilities.includes(request.tool);
    const isInvocation = request.tool === 'frontend_invoke_plugin_tool';
    // The plugin host knows what the called tool depends on, and checks it
    // before and while the tool runs.
    let scope: PluginAIScope = 'editor';
    const isCurrent = (required: PluginAIScope = 'editor') => {
      scope = required;
      return this.isCurrent(request.editorStateId, required);
    };
    const isAnswerable = () =>
      isInvocation
        ? this.isCurrent(request.editorStateId, scope)
        : pluginRequest
          ? this.isUnchanged(request.editorStateId, 'tools')
          : request.editorStateId === this.editorStateId;
    if (!isInvocation && !isAnswerable()) {
      await this.sendError(request, 'EDITOR_STATE_CHANGED');
      return;
    }
    if (pluginRequest && !this.pluginSupport?.enabled) {
      await this.sendError(request, 'PLUGIN_TOOL_UNAVAILABLE', false);
      return;
    }
    const identity = this.identity(request);
    const abort = new AbortController();
    let timedOut = false;
    const timeout = setTimeout(
      () => {
        timedOut = true;
        abort.abort();
      },
      Math.min(15_000, request.deadlineAt - Date.now())
    );
    this.inFlight.set(request.requestId, { identity, abort });
    try {
      const result = await this.execute(request, abort.signal, isCurrent);
      if (abort.signal.aborted) {
        if (timedOut) await this.sendError(request, 'FRONTEND_TIMEOUT', false);
        return;
      }
      this.refreshMetadataState(true);
      if (!isAnswerable()) {
        await this.sendError(request, 'EDITOR_STATE_CHANGED');
        return;
      }
      const resultError = this.resultError(result);
      if (resultError) {
        await this.sendAnswer(request, { error: resultError });
        return;
      }
      const response = await this.sendAnswer(request, { result });
      if (response.accepted === false) abort.abort();
    } catch (error) {
      const cancelled = abort.signal.aborted;
      abort.abort();
      if (timedOut) {
        await this.sendError(request, 'FRONTEND_TIMEOUT', false);
      } else if (!cancelled) {
        const { code, retryable, message } = pluginRequest
          ? pluginError(error)
          : { code: 'FRONTEND_READ_FAILED', retryable: true };
        await this.sendError(request, code, retryable, message);
      }
    } finally {
      clearTimeout(timeout);
      if (this.inFlight.get(request.requestId)?.abort === abort) {
        this.inFlight.delete(request.requestId);
      }
    }
  }

  private cancel(event: DelegatedToolCancel) {
    const request = this.inFlight.get(event.requestId);
    if (request && this.sameIdentity(request.identity, event)) {
      request.abort.abort();
      this.inFlight.delete(event.requestId);
    }
  }

  private isFocused() {
    return document.visibilityState === 'visible' && document.hasFocus();
  }

  private async execute(
    request: DelegatedToolRequest,
    signal: AbortSignal,
    isCurrent: (scope?: PluginAIScope) => boolean
  ) {
    const { host } = this.options;
    if (host) {
      switch (request.tool) {
        case 'frontend_get_editor_state':
          return readEditorState(host, this.editorStateId);
        case 'frontend_read_selection':
          return readSelection(host, this.editorStateId, request.args);
        case 'frontend_read_nodes':
          return readNodes(host, this.editorStateId, request.args);
        case 'frontend_snapshot_document':
          return snapshotDocument(host, this.editorStateId, request.args);
      }
    }
    switch (request.tool) {
      case 'frontend_list_plugin_tools': {
        if (Object.keys(request.args).length) throw new Error('INVALID_INPUT');
        return {
          editor_state_id: request.editorStateId,
          tools: this.pluginTools(),
        };
      }
      case 'frontend_invoke_plugin_tool': {
        const plugins = this.options.plugins;
        const identity = this.pluginIdentity();
        const { tool_id: id, revision, arguments: args } = request.args;
        if (
          !plugins ||
          !identity ||
          typeof id !== 'string' ||
          typeof revision !== 'string' ||
          Object.keys(request.args).some(
            key => !['tool_id', 'revision', 'arguments'].includes(key)
          )
        ) {
          throw new Error('INVALID_INPUT');
        }
        let display: PluginAIDisplay | undefined;
        const result = await plugins.invoke(
          {
            ...identity,
            show: value => {
              display = value;
            },
            editorStateId: request.editorStateId,
            requestId: request.requestId,
            signal,
            current: scope =>
              isCurrent(scope) && plugins.accountId() === identity.account,
          },
          id,
          revision,
          args
        );
        return {
          editor_state_id: request.editorStateId,
          tool_id: id,
          revision,
          result,
          ...(display && { display }),
        };
      }
      default:
        throw new Error('UNKNOWN_TOOL');
    }
  }

  private identity(request: DelegatedToolRequest): DelegatedToolIdentity {
    const {
      requestId,
      runId,
      toolCallId,
      sessionId,
      workspaceId,
      docId,
      clientId,
      editorStateId,
    } = request;
    return {
      requestId,
      runId,
      toolCallId,
      sessionId,
      workspaceId,
      docId,
      clientId,
      editorStateId,
    };
  }

  private sameIdentity(
    expected: DelegatedToolIdentity,
    actual: DelegatedToolIdentity
  ) {
    return Object.entries(expected).every(
      ([key, value]) => actual[key as keyof DelegatedToolIdentity] === value
    );
  }

  private sendError(
    request: DelegatedToolRequest,
    code: string,
    retryable = true,
    message = 'The requested editor operation could not complete.'
  ) {
    return this.sendAnswer(request, { error: { code, message, retryable } });
  }

  private sendAnswer(
    request: DelegatedToolRequest,
    answer: Pick<DelegatedToolResponse, 'result' | 'error'>
  ) {
    return this.options.realtime.request('copilot.delegated.tool.respond', {
      ...this.identity(request),
      ...(wellFormed(answer) as typeof answer),
    });
  }

  private resultError(result: unknown) {
    if (!result || typeof result !== 'object' || !('error' in result)) {
      return null;
    }
    const error = result.error;
    if (!error || typeof error !== 'object' || !('code' in error)) return null;
    return {
      code: String(error.code),
      message: 'The requested live editor view is not available.',
      retryable: false,
    };
  }
}
