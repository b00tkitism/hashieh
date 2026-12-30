import { I18n } from '@affine/i18n';

import type { AffineAIPanelWidget } from '../widgets/ai-panel/ai-panel';
import type { AffineAIPanelWidgetConfig } from '../widgets/ai-panel/type';
import type { AISendParams } from './ai-provider';
import { RequestNotKeptError } from './error';
import { askAboutSelection } from './selected-chat-request';

/** Moves a panel's question to AI chat, unless it could not be stored. */
export function continuePanelInChat(
  panel: Pick<AffineAIPanelWidget, 'hide'>,
  kind: 'send' | 'auto',
  params: AISendParams,
  finish: Parameters<
    NonNullable<AffineAIPanelWidgetConfig['generateAnswer']>
  >[0]['finish']
) {
  try {
    askAboutSelection(kind, params).catch(console.error);
  } catch {
    finish(
      'error',
      new RequestNotKeptError(
        I18n['com.affine.ai.chat-panel.pending-refused'](),
        params.input ?? ''
      )
    );
    return;
  }
  finish('success');
  panel.hide();
}
