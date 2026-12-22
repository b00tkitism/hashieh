import type { AIDraftState } from '@affine/core/modules/ai-button/services/ai-draft';
import { exportDraftRecovery } from '@affine/core/modules/ai-button/services/ai-draft-recovery';
import type { AIPendingInbox } from '@affine/core/modules/ai-button/services/ai-pending-inbox';
import {
  type AIPendingClaim,
  AIPendingConflictError,
  type AIPendingFailure,
  type AIPendingSummary,
} from '@affine/core/modules/ai-button/services/ai-pending-storage';
import { I18n } from '@affine/i18n';
import { downloadBlob } from '@blocksuite/affine/shared/utils';
import {
  html,
  nothing,
  type ReactiveController,
  type ReactiveControllerHost,
} from 'lit';
import { repeat } from 'lit/directives/repeat.js';

import type {
  AICreatedMessage,
  AIWithdrawOutcome,
} from '../../runtime/request/copilot-client';
import { reviewPendingRequest } from './pending-request-review';

const FAILURE_KEYS = {
  storage: 'com.affine.ai.chat-panel.pending-unsaved',
  full: 'com.affine.ai.chat-panel.pending-unsaved-full',
  expired: 'com.affine.ai.chat-panel.pending-unsaved-expired',
  conflict: 'com.affine.ai.chat-panel.pending-unsaved-conflict',
  source: 'com.affine.ai.chat-panel.pending-unsaved-source',
} as const satisfies Record<AIPendingFailure, string>;

/** These copies cannot be sent without risking a duplicate or a lost image. */
const EXPORT_ONLY = new Set<AIPendingFailure | undefined>([
  'expired',
  'conflict',
  'source',
]);

export type PendingSend = {
  payload: AIDraftState;
  signal: AbortSignal;
  onAccepted: () => void;
  onBeforeStream: (message: AICreatedMessage) => Promise<void>;
  onDelivered: () => Promise<void>;
};

export type PendingBinding = {
  inbox: AIPendingInbox;
  scope: unknown;
  host: unknown;
  isCurrent: () => boolean;
  send: (request: PendingSend) => Promise<void>;
  withdraw: (
    message: AICreatedMessage,
    signal: AbortSignal
  ) => Promise<AIWithdrawOutcome>;
};

const DELIVERY_CHECK_MILLISECONDS = 15_000;

type PendingAction = 'send' | 'check' | 'discard' | 'export';

/** Only a request that was handed over can already be in the chat. */
function isSendable(item: AIPendingSummary) {
  return !item.delivery && !EXPORT_ONLY.has(item.failure);
}

export class PendingRequestsController implements ReactiveController {
  private binding?: PendingBinding;
  private controller = new AbortController();
  private unwatch?: () => void;
  private items: AIPendingSummary[] = [];
  private sequence = 0;
  private loading?: Promise<void>;
  private busy = false;
  private sending?: string;
  private failed = false;
  private outcome?: Exclude<AIWithdrawOutcome, 'withdrawn'>;

  constructor(
    private readonly host: ReactiveControllerHost,
    private readonly getBinding: () => PendingBinding | undefined
  ) {
    host.addController(this);
  }

  hostUpdate() {
    const next = this.getBinding();
    if (
      next?.inbox === this.binding?.inbox &&
      next?.scope === this.binding?.scope &&
      next?.host === this.binding?.host
    )
      return;
    this.reset();
    this.binding = next;
    if (next) {
      const refresh = () => {
        // Copies held in memory stay visible even if storage never answers.
        this.host.requestUpdate();
        this.refresh(false).catch(() => this.reportFailure());
      };
      this.unwatch = next.inbox.watch(refresh);
      refresh();
    }
  }

  hostDisconnected() {
    this.reset();
  }

  private reset() {
    this.sequence++;
    this.unwatch?.();
    this.unwatch = undefined;
    this.controller.abort();
    this.controller = new AbortController();
    this.binding = undefined;
    this.items = [];
    this.busy = false;
    this.sending = undefined;
    this.failed = false;
    this.outcome = undefined;
  }

  reportFailure() {
    this.failed = true;
    this.host.requestUpdate();
  }

  /** Resolves once the newest list is shown, even if this read was replaced. */
  async refresh(clearFailure = true) {
    const binding = this.binding;
    let loading: Promise<void> | undefined;
    this.loading = loading = this.load(clearFailure);
    await loading;
    while (this.binding === binding && this.loading !== loading) {
      loading = this.loading;
      await loading;
    }
  }

  private async load(clearFailure: boolean) {
    const binding = this.binding;
    if (!binding?.isCurrent()) return;
    const sequence = ++this.sequence;
    try {
      const items = await binding.inbox.list(this.controller.signal);
      if (
        sequence !== this.sequence ||
        this.binding !== binding ||
        !binding.isCurrent()
      )
        return;
      this.items = items;
      if (clearFailure) this.failed = false;
      this.host.requestUpdate();
    } catch {
      if (
        sequence === this.sequence &&
        this.binding === binding &&
        binding.isCurrent()
      )
        this.reportFailure();
    }
  }

  /** Saves every copy held in memory, then reads the inbox again. */
  private async retry() {
    const binding = this.binding;
    if (!binding?.isCurrent() || this.busy) return;
    const { signal } = this.controller;
    this.busy = true;
    this.host.requestUpdate();
    try {
      for (const item of binding.inbox.retained())
        await binding.inbox.save(item.id, signal).catch(() => {});
    } finally {
      if (this.binding === binding) {
        this.busy = false;
        this.host.requestUpdate();
        await this.refresh();
      }
    }
  }

  private async act(item: AIPendingSummary, action: PendingAction) {
    const binding = this.binding;
    if (!binding?.isCurrent() || this.busy) return;
    const controller = new AbortController();
    const signal = AbortSignal.any([
      controller.signal,
      this.controller.signal,
      binding.inbox.signal,
    ]);
    const isCurrent = () =>
      this.binding === binding && binding.isCurrent() && !signal.aborted;
    this.busy = true;
    this.outcome = undefined;
    this.host.requestUpdate();
    try {
      if (action === 'check') {
        if (item.delivery) await this.check(binding, item.id, item.delivery);
        if (isCurrent()) this.failed = false;
        return;
      }
      const request = await binding.inbox.read(item.id, signal);
      if (!isCurrent()) return;
      if (!request || request.revision !== item.revision)
        throw new AIPendingConflictError();
      if (action === 'export') {
        const file = await exportDraftRecovery(request.payload, [], signal);
        if (isCurrent())
          await downloadBlob(file, 'affine-pending-ai-request.json');
        return;
      }
      if (action === 'send' && !isSendable(request))
        throw new AIPendingConflictError();
      const owner = binding.inbox.owner;
      const target = `${owner.baseUrl} · ${owner.accountId ?? I18n['com.affine.ai.chat-panel.draft-signed-out']()} · ${owner.workspaceId} · ${owner.docId ?? I18n['com.affine.ai.chat-panel.draft-workspace-chat']()}`;
      if (
        !(await reviewPendingRequest(
          request.payload,
          target,
          action === 'discard',
          signal
        )) ||
        !isCurrent()
      )
        return;
      if (action === 'discard') {
        await binding.inbox.discard(item.id, item.revision, signal);
        return;
      }
      const claim = await binding.inbox.claim(item.id, item.revision, signal);
      await this.deliver(binding, claim, request.payload, signal, isCurrent);
    } catch {
      if (isCurrent()) this.reportFailure();
    } finally {
      controller.abort();
      // The old list can still offer a request that was just sent.
      if (this.binding === binding) await this.refresh(false);
      if (this.binding === binding) {
        this.busy = false;
        this.sending = undefined;
        this.host.requestUpdate();
      }
    }
  }

  /**
   * Sends a claimed request. Chat offers its own Retry after a failed answer,
   * so the callbacks also have to work once the request is back in the inbox.
   */
  private async deliver(
    binding: PendingBinding,
    claim: AIPendingClaim,
    payload: AIDraftState,
    signal: AbortSignal,
    isCurrent: () => boolean
  ) {
    const { inbox } = binding;
    const { id } = claim;
    let accepted = false;
    let delivered = false;
    let delivery: AICreatedMessage | undefined;
    let returned: Promise<boolean> | undefined;
    this.sending = id;
    this.host.requestUpdate();
    try {
      if (!isCurrent()) return;
      await binding.send({
        payload,
        signal,
        onAccepted: () => {
          accepted = true;
        },
        onBeforeStream: async message => {
          if (await returned?.catch(() => false)) {
            const item = await inbox.read(id);
            if (!item) throw new AIPendingConflictError();
            claim = await inbox.claim(id, item.revision);
          }
          returned = undefined;
          claim = await inbox.handOver(claim, message);
          delivery = message;
        },
        onDelivered: async () => {
          delivered = true;
          await inbox.acknowledge(claim);
        },
      });
      if (!accepted) throw new Error('Pending request was not accepted');
    } finally {
      if (!delivered && inbox.isCurrent()) {
        returned = delivery
          ? this.check(binding, id, delivery)
          : inbox.releaseUnsent(claim).then(() => true);
        await returned;
      }
    }
  }

  /** Returns whether the request is waiting in the inbox again. */
  private async check(
    binding: PendingBinding,
    id: string,
    delivery: AICreatedMessage
  ) {
    const outcome = await binding.withdraw(
      delivery,
      AbortSignal.any([
        binding.inbox.signal,
        AbortSignal.timeout(DELIVERY_CHECK_MILLISECONDS),
      ])
    );
    if (outcome !== 'unsupported')
      await binding.inbox.settle(id, delivery, outcome);
    if (this.binding === binding && outcome !== 'withdrawn')
      this.outcome = outcome;
    return outcome === 'withdrawn';
  }

  private renderStatus(item: AIPendingSummary) {
    if (item.id === this.sending)
      return html`<p role="status">
        ${I18n['com.affine.ai.chat-panel.pending-sending']()}
      </p>`;
    const uncertain =
      item.status === 'uncertain'
        ? html`<p role="status">
            ${
              item.delivery
                ? I18n['com.affine.ai.chat-panel.pending-uncertain']()
                : I18n['com.affine.ai.chat-panel.pending-interrupted']()
            }
          </p>`
        : nothing;
    if (item.saved) return uncertain;
    if (item.saving)
      return html`${uncertain}
        <p role="status">
          ${I18n['com.affine.ai.chat-panel.pending-saving']()}
        </p>`;
    return html`${uncertain}
      <p role="alert">${I18n[FAILURE_KEYS[item.failure ?? 'storage']]()}</p>`;
  }

  private renderItem(item: AIPendingSummary) {
    const idle = !item.saving && item.id !== this.sending;
    const action = (kind: PendingAction, label: string, visible: boolean) =>
      visible
        ? html`<button
            type="button"
            ?disabled=${this.busy}
            @click=${() => this.act(item, kind)}
          >
            ${label}
          </button>`
        : nothing;
    return html`<div
      role="group"
      aria-label=${item.input.slice(0, 120)}
      data-pending-id=${item.id}
      data-saved=${item.saved}
    >
      <p dir="auto">${item.input.slice(0, 120)}</p>
      ${this.renderStatus(item)}
      ${action(
        'send',
        I18n['com.affine.ai.chat-panel.pending-review'](),
        idle && isSendable(item)
      )}
      ${action(
        'check',
        I18n['com.affine.ai.chat-panel.pending-check'](),
        idle && !!item.delivery
      )}
      ${action(
        'discard',
        I18n['com.affine.ai.chat-panel.pending-discard'](),
        idle
      )}
      ${action(
        'export',
        I18n['com.affine.ai.chat-panel.pending-export'](),
        true
      )}
    </div>`;
  }

  render() {
    const inbox = this.binding?.inbox;
    if (!inbox) return nothing;
    const retained = inbox.retained();
    const unsaved = new Set(retained.map(item => item.id));
    const items = [
      ...this.items.filter(item => !unsaved.has(item.id)),
      ...retained,
    ].sort((left, right) => left.createdAt - right.createdAt);
    const elsewhere = inbox.retainedElsewhere();
    const retryable = this.failed || retained.some(item => !item.saving);
    if (!items.length && !retryable && !elsewhere && !this.outcome)
      return nothing;
    return html`<section
      class="chat-draft-notice"
      data-testid="pending-ai-requests"
    >
      ${
        this.failed
          ? html`<p role="alert">
              ${I18n['com.affine.ai.chat-panel.pending-operation-failed']()}
            </p>`
          : nothing
      }
      ${
        this.outcome
          ? html`<p role="status">
              ${
                this.outcome === 'accepted'
                  ? I18n['com.affine.ai.chat-panel.pending-delivered']()
                  : I18n['com.affine.ai.chat-panel.pending-unverifiable']()
              }
            </p>`
          : nothing
      }
      ${
        retryable
          ? html`<button
              type="button"
              ?disabled=${this.busy}
              @click=${() => this.retry()}
            >
              ${I18n['com.affine.ai.chat-panel.pending-retry']()}
            </button>`
          : nothing
      }
      ${
        elsewhere
          ? html`<p role="status">
              ${I18n['com.affine.ai.chat-panel.pending-elsewhere']({
                count: String(elsewhere),
              })}
            </p>`
          : nothing
      }
      ${this.busy ? html`<p role="status">${I18n['com.affine.ai.chat-panel.pending-busy']()}</p>` : nothing}
      ${
        items.length
          ? html`<details ?open=${retained.some(item => !item.saving)}>
              <summary>
                ${I18n['com.affine.ai.chat-panel.pending-title']({ count: String(items.length) })}
              </summary>
              ${repeat(
                items,
                item => item.id,
                item => this.renderItem(item)
              )}
            </details>`
          : nothing
      }
    </section>`;
  }
}
