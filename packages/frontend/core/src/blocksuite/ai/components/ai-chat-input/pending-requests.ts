import type { AIDraftState } from '@affine/core/modules/ai-button/services/ai-draft';
import { exportDraftRecovery } from '@affine/core/modules/ai-button/services/ai-draft-recovery';
import type { AIPendingInbox } from '@affine/core/modules/ai-button/services/ai-pending-inbox';
import {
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
  onPersisted: () => Promise<void>;
};

export type PendingBinding = {
  inbox: AIPendingInbox;
  scope: unknown;
  host: unknown;
  isCurrent: () => boolean;
  send: (request: PendingSend) => Promise<void>;
};

export class PendingRequestsController implements ReactiveController {
  private binding?: PendingBinding;
  private controller = new AbortController();
  private unwatch?: () => void;
  private items: AIPendingSummary[] = [];
  private sequence = 0;
  private busy = false;
  private sending?: string;
  private failed = false;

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
  }

  reportFailure() {
    this.failed = true;
    this.host.requestUpdate();
  }

  async refresh(clearFailure = true) {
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

  private async act(
    item: AIPendingSummary,
    action: 'send' | 'discard' | 'export'
  ) {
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
    this.host.requestUpdate();
    try {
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
      if (request.status !== 'pending') throw new AIPendingConflictError();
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
      let accepted = false;
      this.sending = item.id;
      this.host.requestUpdate();
      try {
        if (!isCurrent()) return;
        await binding.send({
          payload: request.payload,
          signal,
          onAccepted: () => {
            accepted = true;
          },
          onPersisted: async () => {
            await binding.inbox.acknowledge(claim);
          },
        });
        if (!accepted) throw new Error('Pending request was not accepted');
      } finally {
        if (this.binding === binding) this.sending = undefined;
        if (!accepted && binding.inbox.isCurrent())
          await binding.inbox.releaseUnsent(claim);
      }
    } catch {
      if (isCurrent()) this.reportFailure();
    } finally {
      controller.abort();
      if (this.binding === binding) {
        this.busy = false;
        this.host.requestUpdate();
        await this.refresh(false);
      }
    }
  }

  private renderStatus(item: AIPendingSummary) {
    if (item.id === this.sending)
      return html`<p role="status">
        ${I18n['com.affine.ai.chat-panel.pending-sending']()}
      </p>`;
    const uncertain =
      item.status === 'uncertain'
        ? html`<p role="status">
            ${I18n['com.affine.ai.chat-panel.pending-uncertain']()}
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
    const reviewable = idle && item.status === 'pending';
    const action = (
      kind: 'send' | 'discard' | 'export',
      label: string,
      visible: boolean
    ) =>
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
        reviewable && !EXPORT_ONLY.has(item.failure)
      )}
      ${action(
        'discard',
        I18n['com.affine.ai.chat-panel.pending-discard'](),
        reviewable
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
    if (!items.length && !retryable && !elsewhere) return nothing;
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
