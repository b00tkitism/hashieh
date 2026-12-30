import { I18n } from '@affine/i18n';

import type { ChatChoice } from './ai-conversation-state';
import { Lifetime } from './lifetime';
import { ui } from './ui';

function button(title: string, choose: () => void) {
  const item = document.createElement('button');
  item.type = 'button';
  item.className = 'ext-button';
  item.style.cssText =
    'display:grid;gap:4px;padding:12px;min-height:44px;height:auto;text-align:start;white-space:normal;overflow-wrap:anywhere';
  item.textContent = title;
  item.onclick = event => {
    if (
      event.isTrusted &&
      item.isConnected &&
      !item.disabled &&
      item.closest('dialog[open]')
    )
      choose();
  };
  return item;
}

export const selectChatText: ChatChoice = async (text, owner, signal) => {
  const lifetime = new Lifetime();
  try {
    return await new Promise<'all' | number | null>(resolve => {
      const shown = ui(lifetime).openPanel(
        I18n['com.affine.plugins.conversation-choose'](),
        (body, panel) => {
          body.style.cssText =
            'display:flex;flex-direction:column;gap:12px;overflow:auto;overflow-wrap:anywhere';
          const title = document.createElement('bdi');
          title.textContent =
            owner.name.replace(/[\p{Cc}\p{Bidi_Control}]/gu, ' ') +
            ' · ' +
            owner.id;
          const description = document.createElement('p');
          description.textContent =
            I18n['com.affine.plugins.conversation-select']();
          const choices = document.createElement('div');
          choices.style.cssText =
            'display:grid;gap:8px;overflow:auto;overscroll-behavior:contain';
          const select = (index: 'all' | number) => {
            resolve(index);
            panel.dispose();
          };
          choices.append(
            button(I18n['com.affine.plugins.conversation-all'](), () =>
              select('all')
            )
          );
          for (const [index, line] of text.lines.entries()) {
            const label =
              line.role === 'user'
                ? I18n['com.affine.plugins.conversation-user']()
                : I18n['com.affine.plugins.conversation-assistant']();
            const item = button(label, () => select(index));
            const sample = document.createElement('bdi');
            sample.textContent =
              line.text.length > 160
                ? line.text.slice(0, 160) + '…'
                : line.text;
            item.append(sample);
            choices.append(item);
          }
          const footer = document.createElement('div');
          footer.className = 'ext-footer';
          const cancel = button(I18n.Cancel(), panel.dispose);
          cancel.autofocus = true;
          footer.append(cancel);
          body.append(title, description, choices, footer);
          return { dispose: () => resolve(null) };
        },
        { width: 580 }
      );
      signal.addEventListener('abort', shown.dispose, {
        once: true,
        signal: shown.signal,
      });
      if (signal.aborted) shown.dispose();
      else shown.focus();
    });
  } finally {
    lifetime.dispose();
  }
};
