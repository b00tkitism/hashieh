import type { NbstoreService } from '@affine/core/modules/storage';
import type {
  DelegatedToolCancel,
  DelegatedToolName,
  DelegatedToolRequest,
} from '@affine/realtime';
import type { PluginAIBridge, PluginAIIdentity } from '@affine-ext/host/ai';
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
  host: EditorHost;
  sessionId: string;
  workspaceId: string;
  docId: string;
  plugins?: PluginAIBridge;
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
  private readonly inFlight = new Map<
    string,
    {
      identity: ReturnType<DelegatedEditorHost['identity']>;
      abort: AbortController;
    }
  >();
  private readonly focusChanged = () => {
    this.editorStateId = crypto.randomUUID();
    void this.requestUpsert().catch(reportConnectionFailure);
  };

  constructor(private readonly options: HostOptions) {}

  context() {
    return JSON.stringify({
      workspace_id: this.options.workspaceId,
      doc_id: this.options.docId,
      session_id: this.options.sessionId,
      ...lightEditorContext(this.options.host, this.editorStateId),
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
    this.blockSubscription =
      this.options.host.store.slots.blockUpdated.subscribe(changed);
    this.metadataSignature = this.getMetadataSignature();
    this.pluginUnsubscribe = this.options.plugins?.subscribe(() => {
      this.refreshMetadataState(true);
    });
    this.selectionSubscription =
      this.options.host.selection.slots.changed.subscribe(() => {
        this.refreshMetadataState(true);
      });
    const viewport = this.options.host.std.get(
      GfxControllerIdentifier
    ).viewport;
    const viewportChanged = () => {
      if (getLiveEditorMode(this.options.host) === 'edgeless') changed();
    };
    this.viewportSubscriptions = [
      viewport.viewportUpdated.subscribe(viewportChanged),
      viewport.sizeUpdated.subscribe(viewportChanged),
    ];
    window.addEventListener('focus', this.focusChanged);
    window.addEventListener('blur', this.focusChanged);
    document.addEventListener('visibilitychange', this.focusChanged);
    await this.sync();
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.cancelWork();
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

  cancelWork() {
    for (const request of this.inFlight.values()) request.abort.abort();
    this.inFlight.clear();
    this.options.plugins?.cancel(this.clientId, this.options.sessionId);
  }

  private getSelectionSignature() {
    const text = this.options.host.selection.find(TextSelection);
    const surface = this.options.host.selection.find(SurfaceSelection);
    return JSON.stringify([
      getLiveEditorMode(this.options.host),
      getLiveSelectionIds(this.options.host),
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
    return JSON.stringify([
      getLiveEditorMode(this.options.host),
      this.options.host.store.readonly$.value,
      this.getSelectionSignature(),
      this.options.plugins?.accountId(),
      this.pluginTools(),
    ]);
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
    const identity = this.pluginIdentity();
    if (!identity || !this.pluginTools().length) return capabilities;
    if (
      !this.pluginSupport ||
      this.pluginSupport.account !== identity.account ||
      this.pluginSupport.expiresAt <= Date.now()
    ) {
      let enabled = false;
      try {
        const result = await this.options.realtime.request(
          'copilot.delegated.capabilities',
          {},
          { timeoutMs: 1_000, signal: this.lifetimeAbort.signal }
        );
        enabled = result.pluginTools === 1;
      } catch {
        enabled = false;
      }
      this.pluginSupport = {
        account: identity.account,
        enabled,
        expiresAt: Date.now() + 30_000,
      };
    }
    return this.pluginSupport.enabled
      ? [...capabilities, ...pluginCapabilities]
      : capabilities;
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
          await this.options.realtime.request(
            'copilot.delegated.editor.upsert',
            {
              clientId: this.clientId,
              sessionId: this.options.sessionId,
              workspaceId: this.options.workspaceId,
              docId: this.options.docId,
              editorStateId,
              mode: getLiveEditorMode(this.options.host),
              readonly: this.options.host.store.readonly$.value,
              focused:
                document.visibilityState === 'visible' && document.hasFocus(),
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
    if (request.editorStateId !== this.editorStateId) {
      await this.sendError(request, 'EDITOR_STATE_CHANGED');
      return;
    }
    const pluginRequest = pluginCapabilities.includes(request.tool);
    if (pluginRequest && (!this.pluginSupport?.enabled || !this.isFocused())) {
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
      const result = await this.execute(request, abort.signal);
      if (abort.signal.aborted) {
        if (timedOut) await this.sendError(request, 'FRONTEND_TIMEOUT', false);
        return;
      }
      this.refreshMetadataState(true);
      if (
        request.editorStateId !== this.editorStateId ||
        (pluginRequest && !this.isFocused())
      ) {
        await this.sendError(request, 'EDITOR_STATE_CHANGED');
        return;
      }
      const resultError = this.resultError(result);
      if (resultError) {
        await this.options.realtime.request('copilot.delegated.tool.respond', {
          ...this.identity(request),
          error: resultError,
        });
        return;
      }
      const response = await this.options.realtime.request(
        'copilot.delegated.tool.respond',
        {
          ...this.identity(request),
          result,
        }
      );
      if (response.accepted === false) abort.abort();
    } catch {
      const cancelled = abort.signal.aborted;
      abort.abort();
      if (timedOut) {
        await this.sendError(request, 'FRONTEND_TIMEOUT', false);
      } else if (!cancelled) {
        await this.sendError(
          request,
          pluginRequest ? 'PLUGIN_TOOL_FAILED' : 'FRONTEND_READ_FAILED',
          !pluginRequest
        );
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

  private async execute(request: DelegatedToolRequest, signal: AbortSignal) {
    switch (request.tool) {
      case 'frontend_get_editor_state':
        return readEditorState(this.options.host, this.editorStateId);
      case 'frontend_read_selection':
        return readSelection(
          this.options.host,
          this.editorStateId,
          request.args
        );
      case 'frontend_read_nodes':
        return readNodes(this.options.host, this.editorStateId, request.args);
      case 'frontend_snapshot_document':
        return snapshotDocument(
          this.options.host,
          this.editorStateId,
          request.args
        );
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
        const result = await plugins.invoke(
          {
            ...identity,
            requestId: request.requestId,
            signal,
            current: () => {
              this.refreshMetadataState(true);
              return (
                !this.disposed &&
                this.isFocused() &&
                this.editorStateId === request.editorStateId &&
                plugins.accountId() === identity.account
              );
            },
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
        };
      }
      default:
        throw new Error('UNKNOWN_TOOL');
    }
  }

  private identity(request: DelegatedToolRequest) {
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
    expected: ReturnType<DelegatedEditorHost['identity']>,
    actual: ReturnType<DelegatedEditorHost['identity']>
  ) {
    return Object.entries(expected).every(
      ([key, value]) => actual[key as keyof typeof actual] === value
    );
  }

  private sendError(
    request: DelegatedToolRequest,
    code: string,
    retryable = true
  ) {
    return this.options.realtime.request('copilot.delegated.tool.respond', {
      ...this.identity(request),
      error: {
        code,
        message: 'The requested editor operation could not complete.',
        retryable,
      },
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
