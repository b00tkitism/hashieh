import { withDraftAbort } from '@affine/core/modules/ai-button/services/ai-draft-async';

import { extractSelectedContent } from '../utils/extract';
import { AIAppEvents } from './ai-app-events';
import type { AIChatParams, AISendParams } from './ai-provider';
import { captureChatRequestTargets } from './chat-request-target';
import { retainPendingChatRequest } from './pending-chat-requests';

type SelectedChatRequest =
  | { kind: 'open'; params: AIChatParams }
  | { kind: 'send' | 'auto'; params: AISendParams };

/**
 * Resolves to true once the request no longer depends on its producer. On false
 * nothing was kept, so the producer must keep the user's original input.
 */
export async function requestSelectedChat(
  request: SelectedChatRequest,
  isOriginCurrent: () => boolean = () => true
): Promise<boolean> {
  if (!isOriginCurrent()) return false;
  const kind = request.kind;
  const target = captureChatRequestTargets(request.params.host);
  let prepared: ReturnType<typeof AIAppEvents.requestOpenWithChat.prepare>;
  try {
    if (!target.isCurrent()) return false;
    prepared = AIAppEvents.requestOpenWithChat.prepare(request.params);
    if (!prepared) return false;
    const isCurrent = () =>
      prepared?.isCurrent() && target.isCurrent() && isOriginCurrent();
    if (!isCurrent()) return false;
    const signal = AbortSignal.any([prepared.signal, target.signal]);
    const context = await withDraftAbort(
      extractSelectedContent(prepared.request.host, signal),
      signal
    );
    if (!isCurrent()) return false;
    const params = { ...prepared.request, context: context ?? {} };
    if (kind === 'open')
      return !!AIAppEvents.requestOpenWithChat.publish(params);
    if (
      kind === 'auto' &&
      (context?.attachments?.length || context?.docs?.length)
    ) {
      const opened = AIAppEvents.requestOpenWithChat.publish({
        ...params,
        autoSelect: true,
      });
      // Nothing is saved for review, so a chat has to show the question first.
      return (
        !!opened && (await AIAppEvents.requestOpenWithChat.received(opened))
      );
    }
    const input = prepared.request.input;
    if (typeof input !== 'string')
      throw new Error('Chat input is unavailable.');
    const published = AIAppEvents.requestSendWithChat.publish({
      ...params,
      input,
    });
    if (!published) return false;
    return await retainPendingChatRequest(published).captured.then(
      () => true,
      () => {
        // The producer still owns this request, so no later view may keep it.
        if (AIAppEvents.requestSendWithChat.value === published)
          AIAppEvents.requestSendWithChat.next(null);
        return false;
      }
    );
  } catch {
    if (prepared?.isCurrent() && target.isCurrent() && isOriginCurrent())
      console.warn('AI chat selection could not be prepared.');
    return false;
  } finally {
    target.dispose();
    prepared?.cancel();
  }
}
