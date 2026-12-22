import type { AIDraftState } from '@affine/core/modules/ai-button/services/ai-draft';
import { exportDraftRecovery } from '@affine/core/modules/ai-button/services/ai-draft-recovery';
import type { AIPendingInbox } from '@affine/core/modules/ai-button/services/ai-pending-inbox';
import {
  AIPendingConflictError,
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
        this.refresh().catch(() => this.reportFailure());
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

  render() {
    if (!this.binding || (!this.items.length && !this.failed)) return nothing;
    return html`<section
      class="chat-draft-notice"
      data-testid="pending-ai-requests"
    >
      ${
        this.failed
          ? html`<p role="alert">
                ${I18n['com.affine.ai.chat-panel.pending-operation-failed']()}
              </p>
              <button type="button" @click=${() => this.refresh()}>
                ${I18n['com.affine.ai.chat-panel.pending-retry']()}
              </button>`
          : nothing
      }
      ${this.busy ? html`<p role="status">${I18n['com.affine.ai.chat-panel.pending-busy']()}</p>` : nothing}
      <details>
        <summary>
          ${I18n['com.affine.ai.chat-panel.pending-title']({ count: String(this.items.length) })}
        </summary>
        ${repeat(
          this.items,
          item => item.id,
          item => html`<div
            role="group"
            aria-label=${item.input.slice(0, 120)}
            data-pending-id=${item.id}
          >
            <p dir="auto">${item.input.slice(0, 120)}</p>
            ${item.status === 'uncertain' ? html`<p role="status">${I18n['com.affine.ai.chat-panel.pending-uncertain']()}</p>` : html`<button type="button" ?disabled=${this.busy} @click=${() => this.act(item, 'send')}>${I18n['com.affine.ai.chat-panel.pending-review']()}</button><button type="button" ?disabled=${this.busy} @click=${() => this.act(item, 'discard')}>${I18n['com.affine.ai.chat-panel.pending-discard']()}</button>`}
            <button
              type="button"
              ?disabled=${this.busy}
              @click=${() => this.act(item, 'export')}
            >
              ${I18n['com.affine.ai.chat-panel.pending-export']()}
            </button>
          </div>`
        )}
      </details>
    </section>`;
  }
}
