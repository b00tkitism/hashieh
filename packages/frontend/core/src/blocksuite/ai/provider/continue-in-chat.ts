import { I18n } from '@affine/i18n';

import type { AffineAIPanelWidget } from '../widgets/ai-panel/ai-panel';
import type { AffineAIPanelWidgetConfig } from '../widgets/ai-panel/type';
import type { AISendParams } from './ai-provider';
import { RequestNotKeptError } from './error';
import { requestSelectedChat } from './selected-chat-request';

type Generation = Pick<
  Parameters<NonNullable<AffineAIPanelWidgetConfig['generateAnswer']>>[0],
  'finish' | 'signal'
>;

/**
 * Moves a panel's question to AI chat. The panel keeps the typed text, and can
 * retry it, until the request no longer depends on the panel.
 */
export async function continuePanelInChat(
  panel: Pick<AffineAIPanelWidget, 'hide'>,
  kind: 'send' | 'auto',
  params: AISendParams,
  { finish, signal }: Generation,
  isOriginCurrent: () => boolean = () => true
) {
  const kept = await requestSelectedChat(
    { kind, params },
    () => !signal.aborted && isOriginCurrent()
  ).catch(() => false);
  // Stopping or hiding the panel already ended this generation.
  if (signal.aborted) return;
  if (!kept) {
    finish(
      'error',
      new RequestNotKeptError(
        I18n['com.affine.ai.chat-panel.pending-refused']()
      )
    );
    return;
  }
  finish('success');
  panel.hide();
}
