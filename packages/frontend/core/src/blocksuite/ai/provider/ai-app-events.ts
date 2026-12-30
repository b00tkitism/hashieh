import type { EditorHost } from '@blocksuite/affine/std';
import { signal } from '@preact/signals-core';
import { BehaviorSubject, Subject } from 'rxjs';

import type { AIChatParams, AISendParams, AIUserInfo } from './ai-provider';
import { AIChatRequestChannel } from './chat-request-channel';

/**
 * Who sees a failure: only a `manager` can add a key to the workspace, and
 * nobody can in one that is only on this device.
 */
export const aiRole = signal<'manager' | 'member' | 'local'>('member');

const userInfo = new BehaviorSubject<AIUserInfo | null>(null);
const requestOpenWithChat: AIChatRequestChannel<AIChatParams> =
  new AIChatRequestChannel(userInfo, () => requestSendWithChat.next(null));
const requestSendWithChat: AIChatRequestChannel<AISendParams> =
  new AIChatRequestChannel(userInfo, () => requestOpenWithChat.next(null));

export const AIAppEvents = {
  requestOpenWithChat,
  requestSendWithChat,
  requestInsertTemplate: new Subject<{
    template: string;
    mode: 'page' | 'edgeless';
  }>(),
  requestLogin: new Subject<{ host?: EditorHost | null }>(),
  requestUpgradePlan: new Subject<{ host?: EditorHost | null }>(),
  /** AI is off for the whole server, or the workspace needs a working key. */
  requestAISettings: new Subject<{ reason: 'off' | 'provider' }>(),
  userInfo,
  /** The chat whose preview was opened or closed. */
  previewPanelOpenChange: new Subject<HTMLElement>(),
};

export function captureChatRequest(request: AIChatParams) {
  return (
    AIAppEvents.requestOpenWithChat.capture(request) ??
    AIAppEvents.requestSendWithChat.capture(request)
  );
}
