import type { AIDraftState } from '@affine/core/modules/ai-button/services/ai-draft';
import { exportDraftRecovery } from '@affine/core/modules/ai-button/services/ai-draft-recovery';
import type { AIPendingInbox } from '@affine/core/modules/ai-button/services/ai-pending-inbox';
import {
  type AIPendingClaim,
  AIPendingConflictError,
  type AIPendingSummary,
} from '@affine/core/modules/ai-button/services/ai-pending-storage';
import {
  type AIQuestionFacts,
  type AIQuestionNotice,
  isQuestionSendable,
  questionNotice,
} from '@affine/core/modules/ai-button/services/ai-question-state';
import { I18n, i18nTime } from '@affine/i18n';
import { unsafeCSSVarV2 } from '@blocksuite/affine/shared/theme';
import { downloadBlob } from '@blocksuite/affine/shared/utils';
import {
  css,
  html,
  nothing,
  type ReactiveController,
  type ReactiveControllerHost,
} from 'lit';
import { repeat } from 'lit/directives/repeat.js';

import { QuestionMovedError } from '../../provider/error';
import { pendingActivity } from '../../provider/pending-activity';
import type {
  AIAnswerState,
  AICreatedMessage,
  AIWithdrawOutcome,
} from '../../runtime/request/copilot-client';

/** Another tab was faster. This one must not ask again. */
function asMoved(error: unknown): never {
  throw error instanceof AIPendingConflictError
    ? new QuestionMovedError()
    : error;
}

export type PendingSend = {
  payload: AIDraftState;
  signal: AbortSignal;
  /** The chat took the question. It shows it for as long as `isShown`. */
  onAccepted: (isShown: () => boolean) => void;
  onBeforeStream: (message: AICreatedMessage) => Promise<void>;
  onDelivered: () => Promise<void>;
};

export type PendingBinding = {
  inbox: AIPendingInbox;
  scope: unknown;
  host: unknown;
  isCurrent: () => boolean;
  canSend: () => boolean;
  /** Whether the chat answers another question now. */
  isAnswering: () => boolean;
  send: (request: PendingSend) => Promise<void>;
  withdraw: (
    message: AICreatedMessage,
    signal: AbortSignal
  ) => Promise<AIWithdrawOutcome>;
  /** Undefined if the server cannot tell. */
  getAnswer: (
    message: AICreatedMessage,
    signal: AbortSignal
  ) => Promise<AIAnswerState | undefined>;
  /** The server has the question, which the chat may not show yet. */
  onArrived: (sessionId: string, input: string) => void;
  /** Shows the chat that has the question. */
  open: (sessionId: string) => void;
  /** Shows a new chat instead of this one, which does not exist any more. */
  leave: (sessionId: string) => Promise<void>;
  confirmDelete: () => Promise<boolean>;
  focus: () => void;
};

const DELIVERY_CHECK_MILLISECONDS = 15_000;
const ARRIVAL_POLL = 5_000;

const isSendable = (item: AIPendingSummary) => isQuestionSendable(item.failure);

const NOTICE_TEXTS = {
  preparing: 'com.affine.ai.chat-panel.pending-preparing',
  waiting: 'com.affine.ai.chat-panel.pending-waiting',
  picture: 'com.affine.ai.chat-panel.pending-picture',
  unsendable: 'com.affine.ai.chat-panel.pending-unsendable',
  uncertain: 'com.affine.ai.chat-panel.pending-uncertain',
  partial: 'com.affine.ai.chat-panel.pending-partial',
  unanswered: 'com.affine.ai.chat-panel.pending-unanswered',
} as const satisfies Record<AIQuestionNotice, string>;

export const pendingRequestStyles = css`
  .chat-pending {
    display: flex;
    flex-direction: column;
    gap: 8px;
    max-height: 240px;
    overflow-y: auto;
    font-size: var(--affine-font-sm);
    line-height: 22px;
    color: ${unsafeCSSVarV2('text/primary')};
    overflow-wrap: anywhere;
  }
  .chat-pending:not(:empty) {
    margin-bottom: 8px;
  }
  .chat-pending p {
    margin: 0;
  }
  .chat-pending-notice {
    display: flex;
    flex-direction: column;
    gap: 4px;
    padding: 8px 12px;
    border: 1px solid ${unsafeCSSVarV2('layer/insideBorder/border')};
    border-radius: 8px;
    background: ${unsafeCSSVarV2('layer/background/secondary')};
  }
  .chat-pending-words {
    display: -webkit-box;
    -webkit-box-orient: vertical;
    -webkit-line-clamp: 3;
    overflow: hidden;
    white-space: pre-wrap;
    font-weight: 500;
  }
  .chat-pending-actions {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    margin-top: 4px;
  }
  .chat-pending button {
    min-width: 44px;
    min-height: 44px;
    padding: 4px 12px;
    border: 1px solid ${unsafeCSSVarV2('button/innerBlackBorder')};
    border-radius: 8px;
    background: ${unsafeCSSVarV2('button/secondary')};
    color: ${unsafeCSSVarV2('text/primary')};
    font: inherit;
    font-size: var(--affine-font-xs);
    font-weight: 500;
    cursor: pointer;
  }
  .chat-pending button:disabled {
    cursor: default;
    opacity: 0.6;
  }
  .chat-pending :is(button, summary):focus-visible {
    outline: 2px solid ${unsafeCSSVarV2('button/primary')};
    outline-offset: 1px;
  }
  .chat-pending details {
    font-size: var(--affine-font-xs);
    color: ${unsafeCSSVarV2('text/secondary')};
  }
  .chat-pending summary {
    width: fit-content;
    cursor: pointer;
  }
  .chat-pending-full {
    white-space: pre-wrap;
  }
`;

/**
 * Sends what a person asked from outside the chat. The question is stored
 * before, and is only shown here when it could not be delivered.
 */
export class PendingRequestsController implements ReactiveController {
  private binding?: PendingBinding;
  private controller = new AbortController();
  private unwatch?: () => void;
  private items: AIPendingSummary[] = [];
  private sequence = 0;
  private loading?: Promise<void>;
  private isSending = false;
  /** Its buttons wait for the server or for a decision. */
  private acting?: string;
  /** What the server says about the questions it was given. */
  private readonly arrivals = new Map<string, AIQuestionFacts['server']>();
  private failed = false;
  private outcome?: Exclude<AIWithdrawOutcome, 'withdrawn' | 'missing'>;
  private readonly details = new Map<string, AIDraftState>();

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
        this.refresh(false).catch(console.warn);
      };
      const unwatch = [
        next.inbox.watch(refresh),
        pendingActivity.watch(() => this.host.requestUpdate()),
      ];
      this.unwatch = () => unwatch.forEach(stop => stop());
      refresh();
    }
  }

  /** Runs after every change of the chat, which may be ready to send now. */
  hostUpdated() {
    const { binding } = this;
    if (!binding?.isCurrent() || this.isSending) return;
    const held = this.list().filter(item =>
      pendingActivity.hold(item.id, this, binding.host)
    );
    for (const item of held)
      if (!isSendable(item)) pendingActivity.end(item.id);
    const next = held.find(isSendable);
    if (next && binding.canSend())
      this.send(binding, next.id).catch(console.warn);
    for (const item of this.list()) {
      const { delivery, id } = item;
      if (
        delivery &&
        !this.arrivals.has(id) &&
        !pendingActivity.state(id) &&
        !pendingActivity.isElsewhere(id)
      )
        this.followArrival(binding, item, delivery).catch(console.warn);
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
    this.details.clear();
    this.isSending = false;
    this.acting = undefined;
    this.failed = false;
    this.outcome = undefined;
    this.arrivals.clear();
    pendingActivity.release(this);
  }

  /** Only for what a person pressed. The rest goes on without storage. */
  private reportFailure() {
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
      pendingActivity.recheck(items.map(item => item.id));
      if (clearFailure) this.failed = false;
      this.host.requestUpdate();
    } catch (error) {
      if (sequence !== this.sequence || this.binding !== binding) return;
      if (clearFailure && binding.isCurrent()) this.reportFailure();
      else console.warn('Stored AI questions could not be read.', error);
    }
  }

  private list() {
    const retained = this.binding?.inbox.retained() ?? [];
    const unsaved = new Set(retained.map(item => item.id));
    return [
      ...this.items.filter(item => !unsaved.has(item.id)),
      ...retained,
    ].sort((left, right) => left.createdAt - right.createdAt);
  }

  private async send(binding: PendingBinding, id: string) {
    const { inbox } = binding;
    const signal = AbortSignal.any([this.controller.signal, inbox.signal]);
    const isCurrent = () =>
      this.binding === binding && binding.isCurrent() && !signal.aborted;
    // Before anything that updates the host, and so looks for the next one.
    this.isSending = true;
    if (!pendingActivity.start(id, this)) {
      this.isSending = false;
      return;
    }
    this.outcome = undefined;
    try {
      const request = await inbox.read(id, signal);
      if (!request || request.delivery || !isCurrent()) return;
      const claim = await inbox.claim(id, request.revision, signal);
      await this.deliver(binding, claim, request.payload, signal, isCurrent);
    } catch {
      // It is still in the inbox, which shows it again.
    } finally {
      // The old list can still offer a request that was just sent.
      if (this.binding === binding) await this.refresh(false);
      pendingActivity.end(id);
      if (this.binding === binding) {
        this.isSending = false;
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
    let delivered = false;
    let delivery: AICreatedMessage | undefined;
    let returned: Promise<unknown> | undefined;
    try {
      if (!isCurrent()) return;
      await binding.send({
        payload,
        signal,
        onAccepted: isShown => pendingActivity.show(id, isShown),
        onBeforeStream: async message => {
          const waiting = returned;
          returned = undefined;
          if (
            await waiting?.then(
              () => true,
              () => false
            )
          ) {
            const item = await inbox.read(id);
            if (!item) throw new QuestionMovedError();
            claim = await inbox.claim(id, item.revision).catch(asMoved);
          }
          claim = await inbox.handOver(claim, message).catch(asMoved);
          delivery = message;
        },
        onDelivered: async () => {
          delivered = true;
          await inbox.acknowledge(claim);
        },
      });
    } finally {
      if (!delivered && inbox.isCurrent()) {
        returned = delivery
          ? this.check(binding, id, delivery).then(outcome => {
              if (outcome !== 'withdrawn' && outcome !== 'missing')
                throw new AIPendingConflictError();
            })
          : inbox.releaseUnsent(claim);
        await returned.catch(() => {});
      }
    }
  }

  /**
   * Asks the server until it is known that the question arrived. It is part of
   * the chat then, which shows how its answer goes.
   */
  private async followArrival(
    binding: PendingBinding,
    { id, input }: AIPendingSummary,
    delivery: AICreatedMessage
  ) {
    const { signal } = this.controller;
    const set = (state: AIQuestionFacts['server']) => {
      if (this.arrivals.get(id) === state) return;
      this.arrivals.set(id, state);
      this.host.requestUpdate();
    };
    this.arrivals.set(id, 'asked');
    for (;;) {
      const answer = await binding
        .getAnswer(delivery, signal)
        .catch(() => 'silent' as const);
      if (signal.aborted) return;
      const isStillStored = this.list().some(
        item =>
          item.id === id && item.delivery?.messageId === delivery.messageId
      );
      if (!isStillStored || pendingActivity.state(id)) {
        this.arrivals.delete(id);
        this.host.requestUpdate();
        return;
      }
      if (!answer) return set('silent');
      if (answer === 'silent') set('silent');
      else if (answer.accepted) {
        await binding.inbox.settle(id, delivery, 'accepted', signal);
        this.arrivals.delete(id);
        binding.onArrived(delivery.sessionId, input);
        return;
      } else {
        const isRunning =
          answer.state === 'running' && answer.messageId === delivery.messageId;
        set(isRunning ? 'running' : 'absent');
      }
      await new Promise(resolve => setTimeout(resolve, ARRIVAL_POLL));
      if (signal.aborted) return;
    }
  }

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
    // With its chat the question is gone from the server, too.
    if (outcome !== 'unsupported')
      await binding.inbox.settle(
        id,
        delivery,
        outcome === 'missing' ? 'withdrawn' : outcome
      );
    return outcome;
  }

  /** One action of a person at a time. */
  private async act(
    item: AIPendingSummary,
    run: (binding: PendingBinding, signal: AbortSignal) => Promise<void>
  ) {
    const { binding } = this;
    if (!binding?.isCurrent() || this.acting) return;
    const signal = AbortSignal.any([
      this.controller.signal,
      binding.inbox.signal,
    ]);
    this.acting = item.id;
    this.outcome = undefined;
    this.host.requestUpdate();
    try {
      await run(binding, signal);
      if (this.binding === binding) this.failed = false;
    } catch {
      if (this.binding === binding && !signal.aborted) this.reportFailure();
    } finally {
      if (this.binding === binding) {
        await this.refresh(false);
        this.acting = undefined;
        this.host.requestUpdate();
      }
    }
  }

  private readonly sendAgain = (item: AIPendingSummary) =>
    this.act(item, async (binding, signal) => {
      const { delivery, id } = item;
      if (delivery) {
        // Only the server knows. A question that arrived is never sent twice.
        const outcome = await this.check(binding, id, delivery);
        if (this.binding !== binding || signal.aborted) return;
        if (outcome === 'missing') await binding.leave(delivery.sessionId);
        else if (outcome !== 'withdrawn') {
          this.outcome = outcome;
          if (outcome === 'accepted') binding.open(delivery.sessionId);
          return;
        }
      }
      pendingActivity.announce(id, binding.host);
    });

  private readonly remove = (item: AIPendingSummary) =>
    this.act(item, async (binding, signal) => {
      if (!(await binding.confirmDelete())) return;
      signal.throwIfAborted();
      // It may have been sent while the person decided.
      if (pendingActivity.state(item.id) === 'sending') return;
      await binding.inbox.discard(item.id, item.revision, signal);
      pendingActivity.end(item.id);
      binding.focus();
    });

  private readonly download = (item: AIPendingSummary) =>
    this.act(item, async (binding, signal) => {
      const request = await binding.inbox.read(item.id, signal);
      if (!request) throw new AIPendingConflictError();
      const file = await exportDraftRecovery(request.payload, [], signal);
      signal.throwIfAborted();
      await downloadBlob(file, 'ai-question.json');
    });

  private readonly showDetails = async (item: AIPendingSummary) => {
    const { binding } = this;
    if (!binding || this.details.has(item.id)) return;
    const request = await binding.inbox
      .read(item.id, this.controller.signal)
      .catch(() => undefined);
    if (!request || this.binding !== binding) return;
    this.details.set(item.id, request.payload);
    this.host.requestUpdate();
  };

  private describe(item: AIPendingSummary) {
    const { id, failure, isPartial, delivery } = item;
    return questionNotice({
      activity:
        pendingActivity.state(id) ??
        (pendingActivity.isShown(id) ? 'shown' : undefined),
      isBusy:
        pendingActivity.isHeld(id, this) &&
        this.binding?.isAnswering() === true,
      isSlow: pendingActivity.isSlow(id),
      isElsewhere: pendingActivity.isElsewhere(id),
      failure,
      server: delivery && (this.arrivals.get(id) ?? 'asked'),
      isPartial,
    });
  }

  private renderDetails(item: AIPendingSummary) {
    const payload = this.details.get(item.id);
    const text = payload?.quote || payload?.markdown;
    const files = item.images + item.attachments;
    return html`<details @toggle=${() => this.showDetails(item)}>
      <summary>${I18n['com.affine.ai.chat-panel.pending-details']()}</summary>
      <p>${i18nTime(item.createdAt, { absolute: { accuracy: 'minute' } })}</p>
      ${
        payload
          ? html`<p class="chat-pending-full" dir="auto">${payload.input}</p>`
          : nothing
      }
      ${
        text
          ? html`<p>${I18n['com.affine.ai.chat-panel.pending-selection']()}</p>
              <p class="chat-pending-full" dir="auto">${text}</p>`
          : nothing
      }
      ${
        files || item.documents
          ? html`<p>
              ${I18n['com.affine.ai.chat-panel.pending-sources']({
                docs: String(item.documents),
                files: String(files),
              })}
            </p>`
          : nothing
      }
      <button
        type="button"
        ?disabled=${!!this.acting}
        @click=${() => this.download(item)}
      >
        ${I18n['com.affine.ai.chat-panel.pending-save-file']()}
      </button>
    </details>`;
  }

  private renderItem(item: AIPendingSummary, notice: AIQuestionNotice) {
    const isPreparing = notice === 'preparing';
    const isWaiting = notice === 'waiting' || isPreparing;
    const sentence = I18n[NOTICE_TEXTS[notice]]();
    const unsaved =
      !item.saved && !item.saving && isSendable(item) && !isWaiting;
    return html`<div
      class="chat-pending-notice"
      role="group"
      aria-label=${sentence}
      data-pending-id=${item.id}
    >
      <p dir="auto">${sentence}</p>
      <p class="chat-pending-words" dir="auto">${item.input}</p>
      ${
        unsaved
          ? html`<p dir="auto">
              ${I18n['com.affine.ai.chat-panel.pending-unsaved']()}
            </p>`
          : nothing
      }
      ${
        isPreparing
          ? nothing
          : html`<div class="chat-pending-actions">
              ${
                isSendable(item) && !isWaiting
                  ? html`<button
                      type="button"
                      data-testid="pending-send"
                      ?disabled=${!!this.acting}
                      @click=${() => this.sendAgain(item)}
                    >
                      ${I18n['com.affine.ai.chat-panel.pending-send']()}
                    </button>`
                  : nothing
              }
              <button
                type="button"
                data-testid="pending-delete"
                ?disabled=${!!this.acting}
                @click=${() => this.remove(item)}
              >
                ${I18n['com.affine.ai.chat-panel.pending-discard']()}
              </button>
            </div>`
      }
      ${isWaiting ? nothing : this.renderDetails(item)}
    </div>`;
  }

  render() {
    const inbox = this.binding?.inbox;
    if (!inbox) return nothing;
    const items = this.list().flatMap(item => {
      const notice = this.describe(item);
      return notice ? [{ item, notice }] : [];
    });
    const elsewhere = inbox.retainedElsewhere();
    const notices = [
      this.outcome &&
        (this.outcome === 'accepted'
          ? I18n['com.affine.ai.chat-panel.pending-delivered']()
          : I18n['com.affine.ai.chat-panel.pending-unverifiable']()),
      elsewhere &&
        I18n['com.affine.ai.chat-panel.pending-elsewhere']({
          count: String(elsewhere),
        }),
    ].filter(text => !!text);
    // Always there, so that a screen reader reads out what appears in it.
    return html`<section
      class="chat-pending"
      aria-live="polite"
      data-testid="pending-ai-requests"
    >
      ${notices.map(text => html`<p class="chat-pending-notice" dir="auto">${text}</p>`)}${
        this.failed
          ? html`<div class="chat-pending-notice">
              <p dir="auto">
                ${I18n['com.affine.ai.chat-panel.pending-operation-failed']()}
              </p>
              <div class="chat-pending-actions">
                <button type="button" @click=${() => this.refresh()}>
                  ${I18n['com.affine.ai.chat-panel.pending-retry']()}
                </button>
              </div>
            </div>`
          : nothing
      }${repeat(
        items,
        ({ item }) => item.id,
        ({ item, notice }) => this.renderItem(item, notice)
      )}
    </section>`;
  }
}
