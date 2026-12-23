import type { EditorHost } from '@blocksuite/affine/std';
import { BehaviorSubject, Subject } from 'rxjs';

import type { AIChatParams, AISendParams, AIUserInfo } from './ai-provider';
import { AIChatRequestChannel } from './chat-request-channel';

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
  requestAISettings: new Subject<{ reason: 'off' | 'no-provider' }>(),
  userInfo,
  previewPanelOpenChange: new Subject<boolean>(),
};

export function captureChatRequest(request: AIChatParams) {
  return (
    AIAppEvents.requestOpenWithChat.capture(request) ??
    AIAppEvents.requestSendWithChat.capture(request)
  );
}
