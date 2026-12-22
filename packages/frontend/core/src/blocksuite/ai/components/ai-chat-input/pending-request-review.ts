import type { AIDraftState } from '@affine/core/modules/ai-button/services/ai-draft';
import { I18n } from '@affine/i18n';

export function reviewPendingRequest(
  payload: AIDraftState,
  target: string,
  discard: boolean,
  signal: AbortSignal
): Promise<boolean> {
  signal.throwIfAborted();
  return new Promise(resolve => {
    const previousFocus = document.activeElement;
    const dialog = document.createElement('dialog');
    dialog.className = 'ai-pending-request-review';
    const heading = document.createElement('h2');
    heading.id = `pending-request-${crypto.randomUUID()}`;
    heading.tabIndex = -1;
    heading.textContent = I18n['com.affine.ai.chat-panel.pending-review']();
    dialog.setAttribute('aria-labelledby', heading.id);
    const explanation = document.createElement('p');
    explanation.id = `${heading.id}-description`;
    explanation.textContent = discard
      ? I18n['com.affine.ai.chat-panel.pending-discard-explanation']()
      : I18n['com.affine.ai.chat-panel.pending-explanation']();
    dialog.setAttribute('aria-describedby', explanation.id);
    const owner = document.createElement('p');
    owner.dir = 'auto';
    owner.textContent = target;
    const style = document.createElement('style');
    style.textContent =
      '.ai-pending-request-review{box-sizing:border-box;width:min(760px,calc(100vw - 32px));max-height:calc(100dvh - 32px);overflow:hidden;border:1px solid GrayText;border-radius:12px;padding:20px;background:var(--affine-background-primary-color,Canvas);color:var(--affine-text-primary-color,CanvasText);font:inherit}.ai-pending-request-review[open]{display:flex;flex-direction:column}.ai-pending-request-review .pending-request-body{min-height:0;overflow:auto}.ai-pending-request-review::backdrop{background:rgba(0,0,0,.4)}.ai-pending-request-review label{display:block}.ai-pending-request-review textarea{box-sizing:border-box;display:block;width:100%;height:90px;font:inherit;resize:vertical}.ai-pending-request-review img{max-width:100%;max-height:200px;object-fit:contain}.ai-pending-request-review button{min-width:44px;min-height:44px;margin-inline-end:8px;font:inherit}.ai-pending-request-review footer{flex:none;padding-top:12px}.ai-pending-request-review figcaption{overflow-wrap:anywhere}';
    const body = document.createElement('div');
    body.className = 'pending-request-body';
    body.append(heading, explanation, owner);
    dialog.append(style, body);
    const fields = [
      ['input', I18n['com.affine.ai.chat-panel.draft-field-input']()],
      ['quote', I18n['com.affine.ai.chat-panel.draft-field-quote']()],
      ['markdown', I18n['com.affine.ai.chat-panel.draft-field-markdown']()],
      ['snapshot', I18n['com.affine.ai.chat-panel.draft-field-snapshot']()],
      [
        'combinedElementsMarkdown',
        I18n['com.affine.ai.chat-panel.draft-field-elements'](),
      ],
      ['html', I18n['com.affine.ai.chat-panel.draft-field-html']()],
      ['docs', I18n['com.affine.ai.chat-panel.draft-field-docs']()],
      [
        'attachments',
        I18n['com.affine.ai.chat-panel.draft-field-references'](),
      ],
    ] as const;
    for (const [field, title] of fields) {
      const label = document.createElement('label');
      label.textContent = title;
      const value = payload[field];
      const textarea = document.createElement('textarea');
      textarea.readOnly = true;
      textarea.dir = 'auto';
      textarea.value =
        typeof value === 'string'
          ? value
          : value == null
            ? ''
            : JSON.stringify(value, null, 2);
      label.append(textarea);
      body.append(label);
    }
    const urls: string[] = [];
    try {
      for (const image of payload.images) {
        const figure = document.createElement('figure');
        const preview = document.createElement('img');
        const url = URL.createObjectURL(image);
        urls.push(url);
        preview.src = url;
        preview.alt = image.name;
        const caption = document.createElement('figcaption');
        caption.dir = 'auto';
        caption.textContent = `${image.name} — ${image.size} bytes`;
        figure.append(preview, caption);
        body.append(figure);
      }
    } catch (error) {
      for (const url of urls) URL.revokeObjectURL(url);
      throw error;
    }
    let finished = false;
    const finish = (accepted: boolean) => {
      if (finished) return;
      finished = true;
      signal.removeEventListener('abort', cancel);
      dialog.removeEventListener('cancel', cancel);
      dialog.removeEventListener('close', cancel);
      for (const url of urls) URL.revokeObjectURL(url);
      if (dialog.open) dialog.close();
      dialog.remove();
      if (previousFocus instanceof HTMLElement && previousFocus.isConnected)
        previousFocus.focus();
      resolve(accepted && !signal.aborted);
    };
    const cancel = () => finish(false);
    const actions = document.createElement('footer');
    const accept = document.createElement('button');
    accept.type = 'button';
    accept.textContent = discard
      ? I18n['com.affine.ai.chat-panel.pending-discard']()
      : I18n['com.affine.ai.chat-panel.pending-send']();
    accept.addEventListener('click', () => finish(true));
    const close = document.createElement('button');
    close.type = 'button';
    close.textContent = I18n['com.affine.ai.chat-panel.draft-cancel']();
    close.addEventListener('click', cancel);
    actions.append(accept, close);
    dialog.append(actions);
    signal.addEventListener('abort', cancel, { once: true });
    dialog.addEventListener('cancel', cancel);
    dialog.addEventListener('close', cancel);
    try {
      signal.throwIfAborted();
      document.body.append(dialog);
      dialog.showModal();
      heading.focus();
    } catch {
      cancel();
    }
  });
}
