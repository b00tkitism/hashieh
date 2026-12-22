import { withDraftAbort } from '@affine/core/modules/ai-button/services/ai-draft-async';

import { extractSelectedContent } from '../utils/extract';
import { AIAppEvents } from './ai-app-events';
import type { AIChatParams, AISendParams } from './ai-provider';
import { captureChatRequestTargets } from './chat-request-target';

type SelectedChatRequest =
  | { kind: 'open'; params: AIChatParams }
  | { kind: 'send' | 'auto'; params: AISendParams };

export async function requestSelectedChat(
  request: SelectedChatRequest,
  isOriginCurrent: () => boolean = () => true
) {
  if (!isOriginCurrent()) return;
  const kind = request.kind;
  const target = captureChatRequestTargets(request.params.host);
  let prepared: ReturnType<typeof AIAppEvents.requestOpenWithChat.prepare>;
  try {
    if (!target.isCurrent()) return;
    prepared = AIAppEvents.requestOpenWithChat.prepare(request.params);
    if (!prepared) return;
    const isCurrent = () =>
      prepared?.isCurrent() && target.isCurrent() && isOriginCurrent();
    if (!isCurrent()) return;
    const signal = AbortSignal.any([prepared.signal, target.signal]);
    const context = await withDraftAbort(
      extractSelectedContent(prepared.request.host, signal),
      signal
    );
    if (!isCurrent()) return;
    const params = { ...prepared.request, context: context ?? {} };
    if (kind === 'open') AIAppEvents.requestOpenWithChat.next(params);
    else if (
      kind === 'auto' &&
      (context?.attachments?.length || context?.docs?.length)
    ) {
      AIAppEvents.requestOpenWithChat.next({ ...params, autoSelect: true });
    } else {
      const input = prepared.request.input;
      if (typeof input !== 'string')
        throw new Error('Chat input is unavailable.');
      AIAppEvents.requestSendWithChat.next({ ...params, input });
    }
  } catch {
    if (prepared?.isCurrent() && target.isCurrent() && isOriginCurrent())
      console.warn('AI chat selection could not be prepared.');
  } finally {
    target.dispose();
    prepared?.cancel();
  }
}
