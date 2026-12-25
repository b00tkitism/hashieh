import { withDraftAbort } from '@affine/core/modules/ai-button/services/ai-draft-async';

import { extractSelectedContent, getSelectedWords } from '../utils/extract';
import { AIAppEvents } from './ai-app-events';
import type { AIChatParams, AISendParams } from './ai-provider';
import { captureChatRequestTargets } from './chat-request-target';
import { keepQuestion } from './pending-chat-requests';

/** A picture that does not load must not keep a question for longer. */
const PREPARATION_MILLISECONDS = 30_000;

/** Opens the chat with the selection of the editor in its input. */
export async function openSelectedChat(params: AIChatParams) {
  const target = captureChatRequestTargets(params.host);
  const channel = AIAppEvents.requestOpenWithChat;
  let prepared: ReturnType<typeof channel.prepare>;
  try {
    if (!target.isCurrent()) return;
    prepared = channel.prepare(params);
    if (!prepared || !target.isCurrent()) return;
    const isCurrent = () => prepared?.isCurrent() && target.isCurrent();
    const signal = AbortSignal.any([prepared.signal, target.signal]);
    const context = await withDraftAbort(
      extractSelectedContent(prepared.request.host, signal),
      signal
    );
    if (isCurrent())
      channel.publish({ ...prepared.request, context: context ?? {} });
  } catch {
    if (prepared?.isCurrent() && target.isCurrent())
      console.warn('AI chat selection could not be prepared.');
  } finally {
    target.dispose();
    prepared?.cancel();
  }
}

/**
 * Asks about the selection of the editor. The question is stored first, so
 * nothing after that can lose it. Throws if it could not be stored. `auto` lets
 * a person check attachments in the input of the chat before they are sent.
 */
export function askAboutSelection(
  kind: 'send' | 'auto',
  { host, input }: AISendParams
): Promise<void> {
  const question = keepQuestion(host, input, getSelectedWords(host));
  const signal = AbortSignal.timeout(PREPARATION_MILLISECONDS);
  // Reads the selection now. Later changes of the doc do not matter.
  const extracting = extractSelectedContent(host, signal);
  // Opens the chat, which finds the question once it is ready.
  const open = () =>
    AIAppEvents.requestSendWithChat.publish({ host, input, context: {} });
  if (kind === 'send') open();
  return (async () => {
    try {
      const context = (await withDraftAbort(extracting, signal)) ?? {};
      question.fill(context);
      if (
        kind === 'auto' &&
        (context.attachments?.length || context.docs?.length)
      ) {
        const channel = AIAppEvents.requestOpenWithChat;
        const params = { host, input, context, autoSelect: true };
        const opened = channel.publish(params);
        if (opened && (await channel.received(opened))) question.discard();
        else question.leave();
        return;
      }
      question.send();
    } catch {
      console.warn('AI chat selection could not be prepared.');
      question.leave();
    }
    if (kind === 'auto') open();
  })();
}
