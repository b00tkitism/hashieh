import { withDraftAbort } from '@affine/core/modules/ai-button/services/ai-draft-async';
import type { EditorHost } from '@blocksuite/affine/std';

import { AIAppEvents } from './ai-app-events';
import type { AIChatParams } from './ai-provider';
import type { AIChatRequestChannel } from './chat-request-channel';

const channels: readonly Pick<
  AIChatRequestChannel<AIChatParams>,
  | 'subscribe'
  | 'value'
  | 'capture'
  | 'adopt'
  | 'transfer'
  | 'isTransferring'
  | 'cancel'
>[] = [AIAppEvents.requestOpenWithChat, AIAppEvents.requestSendWithChat];

export function bindChatRequestTarget(
  getHost: () => EditorHost | undefined,
  open: () => void,
  ready?: Promise<unknown>
) {
  let active = true;
  const opened = new WeakSet<AIChatParams>();
  const handlers = channels.map(channel => (request: AIChatParams | null) => {
    const host = getHost();
    if (!active || !host || !request || !channel.capture(request)) return;
    if (channel.isTransferring(request)) {
      channel.adopt(request, host);
      return;
    }
    if (
      request.host === host &&
      // The hidden composer can consume an open request synchronously,
      // before the active editor listener runs. Its receipt clears value
      // but capture above still checks the exact request, host and account.
      (channel.value === request || request.addToDraft) &&
      !opened.has(request)
    ) {
      opened.add(request);
      open();
    }
  });
  const subscriptions = channels.map((channel, index) =>
    channel.subscribe(handlers[index])
  );
  ready
    ?.then(() => {
      if (active)
        channels.forEach((channel, index) => handlers[index](channel.value));
    })
    .catch(() => {
      if (active) console.warn('AI chat editor could not be initialized.');
    });
  return () => {
    active = false;
    subscriptions.forEach(subscription => subscription.unsubscribe());
  };
}

export function forwardChatRequests(
  getHost: () => EditorHost | undefined,
  openDocument: () => void
) {
  const pending = new Set<AbortController>();
  const subscriptions = channels.map(channel =>
    channel.subscribe(request => {
      const host = getHost();
      if (
        !host ||
        !request ||
        request.host !== host ||
        channel.value !== request ||
        channel.isTransferring(request)
      )
        return;
      const scope = channel.capture(request);
      if (!scope) return;
      const controller = new AbortController();
      const abort = () => controller.abort();
      pending.add(controller);
      scope.signal.addEventListener('abort', abort, { once: true });
      let transferred = false;
      (async () => {
        let context = request.context;
        if (!context) {
          if (request.fromAnswer) context = {};
          else {
            const { extractSelectedContent } = await withDraftAbort(
              import('../utils/extract'),
              controller.signal
            );
            controller.signal.throwIfAborted();
            context = await withDraftAbort(
              extractSelectedContent(host, controller.signal),
              controller.signal
            );
          }
        }
        if (controller.signal.aborted || !scope.isCurrent()) return;
        transferred = channel.transfer(request, context);
        if (transferred) openDocument();
      })()
        .catch(() => {
          if (!controller.signal.aborted && scope.isCurrent()) {
            channel.cancel(scope);
            console.warn('AI chat could not be opened from this preview.');
          }
        })
        .finally(() => {
          scope.signal.removeEventListener('abort', abort);
          pending.delete(controller);
          if (controller.signal.aborted && !transferred) channel.cancel(scope);
          controller.abort();
        });
    })
  );
  return () => {
    subscriptions.forEach(subscription => subscription.unsubscribe());
    for (const controller of pending) controller.abort();
  };
}
