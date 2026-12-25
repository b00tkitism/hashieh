import { sessionAIError } from './ai';
import { editError } from './ai-document';
import {
  type AIDocumentResult,
  type AIEditAdapter,
  type AIEditPreview,
  type AIPreparedEdit,
  type AIUndo,
  documentOf,
  documentStatus,
  prepareEdit,
  refusedResults,
} from './ai-edits';
import { AIError, type AIErrorCode, safeAIError } from './ai-error';
import {
  type AIFinalStatus,
  AIOutcomes,
  type AIOutcomeStatus,
} from './ai-outcomes';
import {
  type AIReviewPlan,
  parseAction,
  parsePlan,
  planLimits,
} from './ai-plan';
import { type AIJson, copyAIJson } from './ai-schema';
import type { AIToolDescriptor, AIToolInvocation } from './ai-tools';
import type { DataContext } from './doc-handle';
import type { Host } from './host';
import { type Disposable, Signal } from './lifetime';
import type { Entry } from './plugin';

export type AIProposalStatus =
  | 'pending'
  | 'reviewing'
  | 'applying'
  | AIFinalStatus;
/**
 * What the status alone does not say. After `offline` and `timeout` the
 * proposal waits as before. `incomplete` has failed, but changed notes first.
 */
export type AIProposalNotice =
  | 'offline'
  | 'timeout'
  | 'undo-failed'
  | 'incomplete';
export type AIProposalState = {
  id: string;
  status: AIProposalStatus;
  owner: AIToolDescriptor['owner'];
  summary: string;
  /** It changes no document. The plugin does something when confirmed. */
  isAction?: boolean;
  /** Missing if it is about none, or about several. */
  document?: { id: string; title: string };
  expiresAt: number;
  notice?: AIProposalNotice;
};
export type AIReview = (
  initial: AIProposalState,
  preview: AIEditPreview,
  controls: {
    confirm(): Promise<void>;
    reject(): void;
    subscribe(callback: (state: AIProposalState) => void): () => void;
    /** Whether `undo` works at the moment. */
    canUndo?(): boolean;
    undo?(): Promise<void>;
  }
) => Disposable;
export type AIProposalTicket = Disposable & { value: AIJson; commit(): void };

/** What a plugin learns. For it, waiting too long is like any other change. */
export type AISettledStatus = 'applied' | 'rejected' | 'stale' | 'failed';
type ActionSignal = { signal: AbortSignal };
export type AIProposalHooks = {
  confirm?(input: AIJson, options: ActionSignal): unknown;
  onSettled?(status: AISettledStatus, input: AIJson): unknown;
};
export type AIReviewRequest = {
  summary: string;
  documents?: { docId: string; operations: unknown[] }[];
  action?: {
    details: { label: string; value: string }[];
    confirm(options: ActionSignal): unknown;
  };
};
export type AIReviewResult = {
  status: AISettledStatus;
  results: AIDocumentResult[];
  action?: 'applied' | 'unchanged' | 'failed';
  code?: AIErrorCode;
  undo?(): Promise<void>;
};
type Settled = Omit<AIReviewResult, 'status' | 'undo'> & { undo?: AIUndo };

type PendingProposal = {
  /** What the model saw when it called the tool. Unused once it is made. */
  identity?: AIToolInvocation;
  owner: Entry;
  approved(): void;
  /** What the user reads before they agree. */
  preview: AIEditPreview;
  edit?: AIPreparedEdit;
  confirm?(options: ActionSignal): unknown;
  settled(status: AIFinalStatus, details: Settled): void;
  controller: AbortController;
  cleanup(): void;
};
type RecordState = {
  state: AIProposalState;
  /** A proposal of a chat belongs to the note beside the chat. */
  scope: Pick<AIToolInvocation, 'account' | 'workspaceId'> &
    Partial<Pick<AIToolInvocation, 'docId' | 'clientId' | 'sessionId'>>;
  pending?: PendingProposal;
  committed: boolean;
  /** Something is written or done, so that nothing can stop it anymore. */
  isFinal?: boolean;
  panel?: Disposable;
  undo?: AIUndo;
};

const lifeMs = 300_000;
const checkingMs = 5_000;
const actionMs = 60_000;
const mostActive = 8;
const mostRecords = 64;

// The server did not answer. Nobody has refused anything.
const notices: Partial<Record<AIErrorCode, AIProposalNotice>> = {
  offline: 'offline',
  transport: 'offline',
  timeout: 'timeout',
};
const staleCodes = new Set<AIErrorCode>([
  'stale_proposal',
  'stale_context',
  'conflict',
  'permission_denied',
  'tool_unavailable',
]);

const forPlugin = (status: AIFinalStatus): AISettledStatus =>
  status === 'expired' ? 'stale' : status === 'undone' ? 'applied' : status;

export class AIProposals {
  readonly changes = new Signal<void>();
  private readonly records = new Map<string, RecordState>();
  private readonly outcomes: AIOutcomes;
  private monitor?: ReturnType<typeof setInterval>;
  private preparing = 0;
  /** Those whose `ctx.ai.review` has no record yet. */
  private readonly asking = new Set<Entry>();

  constructor(
    private readonly host: Host,
    private readonly adapter: AIEditAdapter,
    private readonly present: AIReview,
    storage: Pick<Storage, 'getItem' | 'setItem'>
  ) {
    this.outcomes = new AIOutcomes(storage);
  }

  private active(record: RecordState) {
    return (
      !!record.pending &&
      ['pending', 'reviewing', 'applying'].includes(record.state.status)
    );
  }

  private isInPlace({ scope }: RecordState) {
    const { binding } = this.host;
    return (
      (this.host.aiAccount ?? '') === scope.account &&
      binding.current?.id === scope.workspaceId &&
      (scope.docId === undefined || binding.activeDocId === scope.docId)
    );
  }

  /**
   * A proposal depends on the account, the workspace, the plugin and what it
   * changes. While the tool that makes it still runs, it also depends on all
   * that the model saw, such as the selection and the focus.
   */
  private assertCurrent(record: RecordState, isQuick = false) {
    const pending = record.pending;
    if (
      !pending ||
      !this.active(record) ||
      pending.controller.signal.aborted ||
      !this.isInPlace(record)
    ) {
      throw new AIError('stale_proposal');
    }
    if (!record.committed && pending.identity) {
      const { identity } = pending;
      if (identity.signal.aborted || !identity.current()) {
        throw new AIError('stale_context');
      }
    }
    if (Date.now() >= record.state.expiresAt) {
      throw new AIError('stale_proposal');
    }
    pending.approved();
    pending.edit?.check(isQuick);
    if (
      record.scope.docId !== undefined &&
      pending.edit?.docIds.includes(record.scope.docId)
    ) {
      const host = this.host.binding.view?.()?.host;
      if (host && !host.isConnected) {
        throw new AIError('stale_proposal');
      }
    }
    return pending;
  }

  private finish(
    record: RecordState,
    status: AIFinalStatus,
    details: Partial<Settled> = {}
  ) {
    const pending = record.pending;
    if (!pending || !this.active(record)) return;
    const { state, scope } = record;
    state.status = status;
    delete state.notice;
    if (status === 'failed' && details.undo) {
      state.notice = 'incomplete';
    }
    record.pending = undefined;
    record.isFinal = undefined;
    pending.controller.abort();
    pending.cleanup();
    pending.edit?.dispose();
    if (record.committed) {
      this.remember(record, status);
      pending.settled(status, {
        results: (pending.edit?.docIds ?? []).map(docId => ({
          docId,
          status: 'unchanged',
        })),
        ...(pending.confirm && { action: 'unchanged' as const }),
        ...details,
      });
    }
    if (!this.isInPlace(record)) {
      record.panel?.dispose();
      record.panel = undefined;
    } else if (details.undo && record.panel) {
      this.keepUndo(record, details.undo);
    }
    if (scope.sessionId === undefined && !record.panel) {
      this.records.delete(state.id);
    }
    this.changes.emit();
    if (
      ![...this.records.values()].some(item => this.active(item)) &&
      this.monitor
    ) {
      clearInterval(this.monitor);
      this.monitor = undefined;
    }
  }

  /** Offer Undo as long as the dialog is open. */
  private keepUndo(record: RecordState, undo: AIUndo) {
    const off = this.host.binding.changes.subscribe(() => this.changes.emit());
    record.undo = undo;
    const { panel } = record;
    record.panel = {
      dispose() {
        off();
        record.undo = undefined;
        panel?.dispose();
      },
    };
  }

  private remember({ state, scope }: RecordState, status: AIOutcomeStatus) {
    const { account, sessionId } = scope;
    if (sessionId !== undefined) {
      this.outcomes.save({ id: state.id, account, sessionId, status });
    }
  }

  private recheck(record: RecordState) {
    if (!this.active(record) || record.state.status === 'applying') return;
    try {
      this.assertCurrent(record, true);
    } catch (error) {
      if (!(safeAIError(error, 'stale_proposal').code in notices)) {
        this.end(record, error);
      }
    }
  }

  /** It is not what the user could agree to anymore. */
  private end(record: RecordState, error?: unknown) {
    const isExpired = Date.now() >= record.state.expiresAt;
    this.finish(record, isExpired ? 'expired' : 'stale', {
      results: refusedResults(record.pending?.edit?.docIds ?? [], error),
      ...(error !== undefined &&
        !isExpired && { code: safeAIError(error, 'stale_proposal').code }),
    });
  }

  state(id: string): AIProposalState | undefined {
    const record = this.records.get(id);
    if (
      !record?.committed ||
      (this.host.aiAccount ?? '') !== record.scope.account
    )
      return;
    this.recheck(record);
    return copyAIJson(record.state, 4096) as AIProposalState;
  }

  /** How a proposal ended that this page has forgotten or never knew. */
  outcome(id: string) {
    return this.outcomes.get(id, this.host.aiAccount);
  }

  /** The proposals of a chat, for the model. The newest last. */
  ofSession(sessionId: string, most = 10) {
    const known = new Map<string, AIProposalStatus>(
      this.outcomes
        .ofSession(sessionId, this.host.aiAccount)
        .map(({ id, status }) => [id, status])
    );
    for (const [id, { scope }] of this.records) {
      const state = scope.sessionId === sessionId && this.state(id);
      if (state) {
        known.delete(id);
        known.set(id, state.status);
      }
    }
    return [...known].map(([id, status]) => ({ id, status })).slice(-most);
  }

  /** The user has stopped the answer that made these proposals. */
  cancel(clientId: string, sessionId: string) {
    this.endAll(
      'rejected',
      ({ scope }) =>
        scope.sessionId === sessionId && scope.clientId === clientId
    );
  }

  /** The user has left the chat. Nobody can review its proposals anymore. */
  endSession(sessionId: string) {
    this.endAll('stale', ({ scope }) => scope.sessionId === sessionId);
  }

  private endAll(
    status: 'rejected' | 'stale',
    matches: (record: RecordState) => boolean
  ) {
    for (const record of this.records.values()) {
      // What is being written or done already goes on.
      if (!record.isFinal && matches(record)) {
        this.finish(record, status);
      }
    }
  }

  private async reserve<T>(prepare: () => Promise<T>) {
    const active = [...this.records.values()].filter(item => this.active(item));
    if (this.preparing + active.length >= mostActive) {
      throw new AIError('busy');
    }
    this.preparing++;
    try {
      return await prepare();
    } finally {
      this.preparing--;
    }
  }

  private add(
    pending: Omit<PendingProposal, 'controller' | 'cleanup'>,
    scope: RecordState['scope'],
    signals: AbortSignal[]
  ) {
    const { preview, owner } = pending;
    const { manifest, lifetime } = owner;
    const id = crypto.randomUUID();
    const controller = new AbortController();
    const record: RecordState = {
      state: {
        id,
        status: 'pending',
        owner: {
          id: manifest.id,
          name: manifest.name,
          version: manifest.version,
        },
        summary: preview.summary,
        ...(preview.document && { document: preview.document }),
        ...(!pending.edit && { isAction: true }),
        expiresAt: Date.now() + lifeMs,
      },
      scope,
      pending: { ...pending, controller, cleanup: () => {} },
      committed: false,
    };
    this.assertCurrent(record);
    const changed = () => this.recheck(record);
    const abort = () => {
      if (!record.isFinal) {
        this.finish(record, 'rejected');
      }
    };
    const disposers = [
      this.host.updates.subscribe(changed),
      this.host.binding.changes.subscribe(changed),
      this.host.binding.activeChanged.subscribe(changed),
      this.host.binding.viewChanged.subscribe(changed),
      this.host.ai.changes.subscribe(changed),
    ];
    lifetime.signal.addEventListener('abort', changed, { once: true });
    for (const signal of signals) {
      signal.addEventListener('abort', abort, { once: true });
    }
    if (record.pending) {
      record.pending.cleanup = () => {
        disposers.forEach(dispose => dispose());
        lifetime.signal.removeEventListener('abort', changed);
        for (const signal of signals) {
          signal.removeEventListener('abort', abort);
        }
      };
    }
    for (const [key, previous] of this.records) {
      if (
        !this.active(previous) &&
        (this.records.size >= mostRecords ||
          previous.state.expiresAt <= Date.now())
      ) {
        previous.panel?.dispose();
        this.records.delete(key);
      }
    }
    this.records.set(id, record);
    this.monitor ??= setInterval(() => {
      for (const current of this.records.values()) this.recheck(current);
    }, 250);
    return { record, abort };
  }

  /** Keep what a tool suggests until the user has reviewed it. */
  async prepare(
    owner: Entry,
    identity: AIToolInvocation,
    tool: AIToolDescriptor,
    input: AIJson,
    output: AIJson,
    signal: AbortSignal,
    { confirm, onSettled }: AIProposalHooks = {},
    context?: DataContext
  ): Promise<AIProposalTicket> {
    const isAction = tool.kind === 'propose-action';
    if (isAction && !confirm) {
      throw new AIError('invalid_request');
    }
    const { docId } = identity;
    if (docId === undefined) {
      throw new AIError('invalid_request');
    }
    const action = isAction ? parseAction(output) : undefined;
    const edit = await this.reserve(async () =>
      action ? undefined : this.adapter({ docId }, output, signal, context)
    );
    const preview = edit?.preview ?? {
      summary: action?.summary ?? '',
      details: action?.details,
    };
    try {
      signal.throwIfAborted();
      identity.signal.throwIfAborted();
      const { account, workspaceId, clientId, sessionId } = identity;
      const { record, abort } = this.add(
        {
          identity,
          owner,
          approved: () => this.host.ai.assertOffered(owner, tool),
          preview,
          edit,
          ...(isAction &&
            confirm && { confirm: options => confirm(input, options) }),
          settled: status => {
            if (onSettled && !owner.lifetime.disposed) {
              owner.lifetime.timed('ai-tool:settled', () =>
                onSettled(forPlugin(status), input)
              )();
            }
          },
        },
        { account, workspaceId, docId, clientId, sessionId },
        [identity.signal, signal]
      );
      const { id } = record.state;
      const value = copyAIJson(
        {
          type: 'proposal',
          proposalId: id,
          status: 'pending',
          owner: tool.owner,
          ...preview,
        },
        65_536,
        32
      );
      return {
        value,
        commit: () => {
          this.assertCurrent(record);
          signal.removeEventListener('abort', abort);
          record.committed = true;
          this.remember(record, 'waiting');
          this.changes.emit();
        },
        dispose: abort,
      };
    } catch (error) {
      edit?.dispose();
      throw error;
    }
  }

  /** `ctx.ai.review`: ask the user at once, and tell the plugin the answer. */
  async request(
    owner: Entry,
    context: DataContext,
    input: AIReviewRequest,
    { signal }: { signal?: AbortSignal } = {}
  ): Promise<AIReviewResult> {
    const { aiAccount, binding } = this.host;
    const aborted = () => new AIError('cancelled');
    try {
      const { action, ...rest } = input ?? {};
      if (
        action !== undefined &&
        (typeof action?.confirm !== 'function' ||
          !Array.isArray(action.details))
      ) {
        throw new AIError(
          'invalid_request',
          'action needs details and confirm.'
        );
      }
      const confirm = action?.confirm.bind(action);
      const plan: AIReviewPlan = parsePlan(
        { ...rest, ...(action && { details: action.details }) },
        planLimits.plugin
      );
      context.check(plan.documents.length ? 'workspace.write' : undefined);
      if (signal?.aborted) throw aborted();
      const workspace = binding.require();
      const installed = this.host.ai.installed(owner);
      installed();
      // Someone who is not signed in can still review a change of a local note.
      const scope = { account: aiAccount ?? '', workspaceId: workspace.id };
      const isBusy =
        this.asking.has(owner) ||
        [...this.records.values()].some(
          record =>
            this.active(record) &&
            record.pending?.owner === owner &&
            record.scope.sessionId === undefined
        );
      if (isBusy) {
        throw new AIError('busy');
      }
      const stop = AbortSignal.any([
        owner.lifetime.signal,
        ...(signal ? [signal] : []),
      ]);
      let edit: AIPreparedEdit | undefined;
      this.asking.add(owner);
      try {
        edit = await this.reserve(async () =>
          plan.documents.length
            ? prepareEdit(context, plan, planLimits.plugin, stop)
            : undefined
        );
      } catch (error) {
        const known = editError(error);
        if (known instanceof AIError && known.code === 'conflict') {
          // The same as if it changes a moment later. The plugin reads again.
          return {
            status: 'stale',
            results: refusedResults(
              plan.documents.map(({ docId }) => docId),
              known
            ),
            ...(action && { action: 'unchanged' }),
            code: known.code,
          };
        }
        throw known;
      } finally {
        this.asking.delete(owner);
      }
      const { promise, resolve, reject } =
        Promise.withResolvers<AIReviewResult>();
      try {
        const { record } = this.add(
          {
            owner,
            approved: () => {
              installed();
              if (edit) {
                context.check('workspace.write');
              }
            },
            preview: edit?.preview ?? {
              summary: plan.summary,
              details: plan.details,
            },
            edit,
            ...(confirm && { confirm }),
            settled: (status, { undo, ...details }) =>
              // Only the user can turn a review down.
              stop.aborted && status === 'rejected'
                ? reject(aborted())
                : resolve({
                    status: forPlugin(status),
                    ...details,
                    ...(undo && { undo: () => undo.undo() }),
                  }),
          },
          scope,
          [stop]
        );
        const stopped = () => {
          if (!record.isFinal) {
            record.panel?.dispose();
          }
        };
        stop.addEventListener('abort', stopped, { once: true });
        record.committed = true;
        this.review(record.state.id);
        return await promise.finally(() =>
          stop.removeEventListener('abort', stopped)
        );
      } catch (error) {
        edit?.dispose();
        throw error;
      }
    } catch (error) {
      throw editError(error);
    }
  }

  review(id: string) {
    const record = this.records.get(id);
    if (!record?.committed || record.panel) return;
    this.recheck(record);
    if (record.state.status !== 'pending' || !record.pending) return;
    const { preview } = record.pending;
    record.state.status = 'reviewing';
    try {
      record.panel = this.present(
        { ...record.state },
        copyAIJson(preview, 1_048_576, 32) as AIEditPreview,
        {
          confirm: () => this.confirm(record),
          reject: () => {
            const { panel } = record;
            record.panel = undefined;
            record.undo = undefined;
            if (!record.isFinal) {
              this.finish(record, 'rejected');
            }
            if (record.scope.sessionId === undefined) {
              this.records.delete(id);
            }
            panel?.dispose();
          },
          subscribe: callback =>
            this.changes.subscribe(() => {
              const current = this.state(id) ?? { ...record.state };
              callback(current);
            }),
          canUndo: () => !!record.undo?.canUndo(),
          undo: () => this.takeBack(record),
        }
      );
      this.changes.emit();
    } catch {
      this.finish(record, 'failed');
    }
  }

  private async takeBack(record: RecordState) {
    const { undo, state } = record;
    if (!undo) return;
    try {
      await undo.undo();
      state.status = 'undone';
      delete state.notice;
      record.undo = undefined;
      this.remember(record, 'undone');
    } catch {
      state.notice = 'undo-failed';
    }
    this.changes.emit();
  }

  /** Ask the server once more. Nothing is written yet. */
  private async validate(record: RecordState) {
    const { signal } = this.assertCurrent(record).controller;
    const attempt = new AbortController();
    const timeout = setTimeout(
      () => attempt.abort(new AIError('timeout')),
      checkingMs
    );
    const either = AbortSignal.any([signal, attempt.signal]);
    try {
      await new Promise<void>((resolve, reject) => {
        const interrupted = () =>
          reject(
            attempt.signal.aborted
              ? attempt.signal.reason
              : new AIError('stale_proposal')
          );
        either.addEventListener('abort', interrupted, { once: true });
        const check = async () => {
          try {
            await this.assertCurrent(record).owner.source.checkSession?.();
          } catch (error) {
            const known = sessionAIError(error);
            // The code of another account, or of another catalog.
            throw known.code === 'permission_denied'
              ? new AIError('stale_proposal')
              : known;
          }
          await this.assertCurrent(record).edit?.validate(either);
        };
        void check()
          .then(resolve, reject)
          .finally(() => either.removeEventListener('abort', interrupted));
      });
    } finally {
      clearTimeout(timeout);
    }
  }

  private async confirm(record: RecordState) {
    if (record.state.status !== 'reviewing' || !record.pending) return;
    record.state.status = 'applying';
    delete record.state.notice;
    this.changes.emit();
    let details: Settled = { results: [] };
    let pending: PendingProposal;
    try {
      await this.validate(record);
      pending = this.assertCurrent(record);
      this.remember(record, 'applying');
      const applied = pending.edit?.apply();
      if (applied) {
        const { results, error, saved } = applied;
        // It is written. The device stores it now, even if nobody waits.
        record.isFinal = true;
        details = {
          results,
          undo: applied,
          ...(error && { code: error.code }),
        };
        await saved.catch(error =>
          pending.owner.lifetime.report('ai-review', error)
        );
      }
    } catch (error) {
      const known = safeAIError(error, 'tool_failed');
      const notice = notices[known.code];
      if (notice && this.active(record) && !record.isFinal) {
        if (Date.now() < record.state.expiresAt) {
          record.state.status = 'reviewing';
          record.state.notice = notice;
          this.changes.emit();
          return;
        }
        this.end(record);
        return;
      }
      const isStale = staleCodes.has(known.code);
      if (isStale && Date.now() >= record.state.expiresAt) {
        this.end(record);
        return;
      }
      const place = documentOf(error);
      this.finish(record, isStale ? 'stale' : 'failed', {
        results: (record.pending?.edit?.docIds ?? []).map(docId => ({
          docId,
          status: docId === place ? documentStatus(error) : 'unchanged',
        })),
        code: known.code,
      });
      return;
    }
    if (details.code) {
      this.finish(record, 'failed', details);
      return;
    }
    if (pending.confirm) {
      record.isFinal = true;
      const { lifetime } = pending.owner;
      const limit = AbortSignal.timeout(actionMs);
      const signal = AbortSignal.any([lifetime.signal, limit]);
      try {
        await new Promise<void>((resolve, reject) => {
          const interrupted = () =>
            reject(new AIError(limit.aborted ? 'timeout' : 'cancelled'));
          signal.addEventListener('abort', interrupted, { once: true });
          void (async () => pending.confirm?.({ signal }))()
            .then(() => resolve(), reject)
            .finally(() => signal.removeEventListener('abort', interrupted));
        });
      } catch (error) {
        lifetime.report('ai-review', error);
        const known = safeAIError(error, 'tool_failed');
        this.finish(record, 'failed', {
          ...details,
          action: 'failed',
          code: known.code,
        });
        return;
      }
      details = { ...details, action: 'applied' };
    }
    this.finish(record, 'applied', details);
  }
}
