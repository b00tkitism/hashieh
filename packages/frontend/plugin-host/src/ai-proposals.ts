import { AIError, safeAIError } from './ai';
import type { AIEditAdapter, AIEditPreview, AIPreparedEdit } from './ai-edits';
import { type AIJson, copyAIJson } from './ai-schema';
import type { AIToolDescriptor, AIToolInvocation } from './ai-tools';
import type { Host } from './host';
import { type Disposable, Signal } from './lifetime';
import type { Entry } from './plugin';

export type AIProposalStatus =
  | 'pending'
  | 'reviewing'
  | 'applying'
  | 'applied'
  | 'rejected'
  | 'stale'
  | 'expired'
  | 'failed';
export type AIProposalState = {
  id: string;
  status: AIProposalStatus;
  owner: AIToolDescriptor['owner'];
  summary: string;
  document: AIEditPreview['document'];
  expiresAt: number;
};
export type AIReview = (
  initial: AIProposalState,
  preview: AIEditPreview,
  controls: {
    confirm(): Promise<void>;
    reject(): void;
    subscribe(callback: (state: AIProposalState) => void): () => void;
  }
) => Disposable;
export type AIProposalTicket = Disposable & { value: AIJson; commit(): void };

type PendingProposal = {
  identity: AIToolInvocation;
  owner: Entry;
  tool: AIToolDescriptor;
  input: AIJson;
  edit: AIPreparedEdit;
  controller: AbortController;
  cleanup(): void;
};
type RecordState = {
  state: AIProposalState;
  scope: Pick<
    AIToolInvocation,
    'account' | 'workspaceId' | 'docId' | 'clientId' | 'sessionId'
  >;
  pending?: PendingProposal;
  committed: boolean;
  panel?: Disposable;
};

export class AIProposals {
  readonly changes = new Signal<void>();
  private readonly records = new Map<string, RecordState>();
  private monitor?: ReturnType<typeof setInterval>;
  private preparing = 0;

  constructor(
    private readonly host: Host,
    private readonly adapter: AIEditAdapter,
    private readonly present: AIReview
  ) {}

  private active(record: RecordState) {
    return (
      !!record.pending &&
      ['pending', 'reviewing', 'applying'].includes(record.state.status)
    );
  }

  private assertCurrent(record: RecordState) {
    const pending = record.pending;
    if (
      !pending ||
      !this.active(record) ||
      pending.controller.signal.aborted ||
      pending.identity.signal.aborted ||
      !pending.identity.current() ||
      this.host.ai.validate(
        pending.identity,
        pending.tool.id,
        pending.tool.revision
      ) !== pending.owner
    ) {
      throw new AIError('stale_proposal');
    }
    if (Date.now() >= record.state.expiresAt) throw new AIError('timeout');
    pending.edit.check();
    return pending;
  }

  private finish(record: RecordState, status: AIProposalStatus) {
    const pending = record.pending;
    if (!pending || !this.active(record)) return;
    record.state.status = status;
    record.pending = undefined;
    pending.controller.abort();
    pending.cleanup();
    pending.edit.dispose();
    if (
      this.host.aiAccount !== record.scope.account ||
      this.host.binding.current?.id !== record.scope.workspaceId ||
      this.host.binding.activeDocId !== record.scope.docId
    ) {
      record.panel?.dispose();
      record.panel = undefined;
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

  private recheck(record: RecordState) {
    if (!this.active(record) || record.state.status === 'applying') return;
    try {
      this.assertCurrent(record);
    } catch (error) {
      this.finish(
        record,
        safeAIError(error).code === 'timeout' ? 'expired' : 'stale'
      );
    }
  }

  state(id: string): AIProposalState | undefined {
    const record = this.records.get(id);
    if (!record?.committed || this.host.aiAccount !== record.scope.account)
      return;
    this.recheck(record);
    return copyAIJson(record.state, 4096) as AIProposalState;
  }

  cancel(clientId: string, sessionId: string) {
    for (const record of this.records.values()) {
      if (
        record.scope.clientId === clientId &&
        record.scope.sessionId === sessionId
      ) {
        this.finish(record, 'rejected');
      }
    }
  }

  async prepare(
    owner: Entry,
    identity: AIToolInvocation,
    tool: AIToolDescriptor,
    input: AIJson,
    output: AIJson,
    signal: AbortSignal
  ): Promise<AIProposalTicket> {
    if (
      this.preparing +
        [...this.records.values()].filter(item => this.active(item)).length >=
      8
    ) {
      throw new AIError('busy');
    }
    this.preparing++;
    let edit: AIPreparedEdit;
    try {
      edit = await this.adapter(identity, output, signal);
    } finally {
      this.preparing--;
    }
    try {
      signal.throwIfAborted();
      identity.signal.throwIfAborted();
      const pending: PendingProposal = {
        identity: { ...identity },
        owner,
        tool,
        input: copyAIJson(input, 16_384),
        edit,
        controller: new AbortController(),
        cleanup: () => {},
      };
      const record: RecordState = {
        state: {
          id: crypto.randomUUID(),
          status: 'pending',
          owner: tool.owner,
          summary: edit.preview.summary,
          document: edit.preview.document,
          expiresAt: Date.now() + 300_000,
        },
        scope: {
          account: identity.account,
          workspaceId: identity.workspaceId,
          docId: identity.docId,
          clientId: identity.clientId,
          sessionId: identity.sessionId,
        },
        pending,
        committed: false,
      };
      this.assertCurrent(record);
      const value = copyAIJson(
        {
          type: 'proposal',
          proposalId: record.state.id,
          status: 'pending',
          owner: tool.owner,
          ...edit.preview,
        },
        65_536
      );
      const changed = () => this.recheck(record);
      const abort = () => this.finish(record, 'rejected');
      const disposers = [
        this.host.updates.subscribe(changed),
        this.host.binding.changes.subscribe(changed),
        this.host.binding.viewChanged.subscribe(changed),
        this.host.ai.changes.subscribe(changed),
      ];
      owner.lifetime.signal.addEventListener('abort', changed, { once: true });
      identity.signal.addEventListener('abort', abort, { once: true });
      signal.addEventListener('abort', abort, { once: true });
      pending.cleanup = () => {
        disposers.forEach(dispose => dispose());
        owner.lifetime.signal.removeEventListener('abort', changed);
        identity.signal.removeEventListener('abort', abort);
        signal.removeEventListener('abort', abort);
      };
      for (const [key, previous] of this.records) {
        if (
          !this.active(previous) &&
          (this.records.size >= 64 || previous.state.expiresAt <= Date.now())
        ) {
          previous.panel?.dispose();
          this.records.delete(key);
        }
      }
      this.records.set(record.state.id, record);
      this.monitor ??= setInterval(() => {
        for (const current of this.records.values()) this.recheck(current);
      }, 250);
      return {
        value,
        commit: () => {
          this.assertCurrent(record);
          signal.removeEventListener('abort', abort);
          record.committed = true;
          this.changes.emit();
        },
        dispose: abort,
      };
    } catch (error) {
      edit.dispose();
      throw error;
    }
  }

  review(id: string) {
    const record = this.records.get(id);
    if (!record?.committed || record.panel) return;
    this.recheck(record);
    if (record.state.status !== 'pending' || !record.pending) return;
    record.state.status = 'reviewing';
    try {
      const state = this.state(id);
      const edit = record.pending?.edit;
      if (!state || !edit || state.status !== 'reviewing') return;
      record.panel = this.present(
        state,
        copyAIJson(edit.preview, 60_000) as AIEditPreview,
        {
          confirm: () => this.confirm(record),
          reject: () => {
            this.finish(record, 'rejected');
            record.panel = undefined;
          },
          subscribe: callback =>
            this.changes.subscribe(() => {
              const current = this.state(id);
              if (current) callback(current);
            }),
        }
      );
      this.changes.emit();
    } catch {
      this.finish(record, 'failed');
    }
  }

  private async confirm(record: RecordState) {
    if (record.state.status !== 'reviewing' || !record.pending) return;
    record.state.status = 'applying';
    this.changes.emit();
    const controller = record.pending.controller;
    const timeout = setTimeout(
      () => controller.abort(new AIError('timeout')),
      5_000
    );
    const signal = controller.signal;
    try {
      this.assertCurrent(record);
      const validation = async () => {
        await this.assertCurrent(record).owner.source.checkSession?.();
        await this.assertCurrent(record).edit.validate(signal);
        this.assertCurrent(record);
      };
      await new Promise<void>((resolve, reject) => {
        const interrupted = () =>
          reject(signal.reason ?? new AIError('stale_proposal'));
        signal.addEventListener('abort', interrupted, { once: true });
        void validation()
          .then(resolve, reject)
          .finally(() => signal.removeEventListener('abort', interrupted));
      });
      this.assertCurrent(record).edit.apply();
      this.finish(record, 'applied');
    } catch (error) {
      const code = safeAIError(error, 'tool_failed').code;
      this.finish(
        record,
        [
          'stale_proposal',
          'stale_context',
          'conflict',
          'permission_denied',
          'tool_unavailable',
        ].includes(code)
          ? 'stale'
          : 'failed'
      );
    } finally {
      clearTimeout(timeout);
    }
  }
}
