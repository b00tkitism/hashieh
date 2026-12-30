import type {
  DraftRecoveryReview,
  DraftRecoverySummary,
} from '@affine/core/modules/ai-button/services/ai-draft-recovery';
import { I18n } from '@affine/i18n';

import type { LibrarySource } from '../ai-chat-chips/type';
import type { DescribeSource } from '../ai-chat-composer/source-descriptions';

/** The real source comes first, then how the file called it, then its id. */
function describeLine(
  kind: string,
  source: LibrarySource & { savedName: string },
  describe: DescribeSource
) {
  const { name, state } = describe(source);
  const { id, savedName } = source;
  const stateText =
    state === 'unavailable'
      ? I18n['com.affine.ai.chat-panel.draft-image-unavailable']()
      : state === 'unchecked'
        ? I18n['com.affine.ai.chat-panel.draft-source-unchecked']()
        : undefined;
  return [
    `${kind}: ${name ?? stateText}`,
    name === undefined ? undefined : stateText,
    savedName && savedName !== name
      ? I18n['com.affine.ai.chat-panel.draft-source-saved-name']({
          name: savedName,
        })
      : undefined,
    id,
  ]
    .filter(Boolean)
    .join(' — ');
}

export function pickDraftRecovery(signal: AbortSignal): Promise<File | null> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.json,application/json';
    input.hidden = true;
    const cleanup = () => {
      input.removeEventListener('change', change);
      input.removeEventListener('cancel', cancel);
      signal.removeEventListener('abort', abort);
      input.remove();
    };
    const change = () => {
      const file = input.files?.[0] ?? null;
      cleanup();
      resolve(file);
    };
    const cancel = () => {
      cleanup();
      resolve(null);
    };
    const abort = () => {
      cleanup();
      reject(signal.reason);
    };
    input.addEventListener('change', change);
    input.addEventListener('cancel', cancel);
    signal.addEventListener('abort', abort, { once: true });
    document.body.append(input);
    try {
      input.click();
    } catch (error) {
      cleanup();
      reject(error);
    }
  });
}

export function reviewDraftRecovery(
  review: DraftRecoveryReview,
  target: string,
  signal: AbortSignal,
  visible?: DraftRecoverySummary,
  describe?: DescribeSource
): Promise<boolean> {
  signal.throwIfAborted();
  return new Promise(resolve => {
    const previousFocus = document.activeElement;
    const dialog = document.createElement('dialog');
    dialog.className = 'ai-draft-recovery-review';
    dialog.dataset.testid = 'ai-draft-recovery-review';
    const heading = document.createElement('h2');
    heading.id = `ai-draft-review-${crypto.randomUUID()}`;
    heading.tabIndex = -1;
    heading.textContent =
      I18n['com.affine.ai.chat-panel.draft-import-review']();
    dialog.setAttribute('aria-labelledby', heading.id);
    const message = document.createElement('p');
    message.id = `${heading.id}-description`;
    message.textContent =
      I18n['com.affine.ai.chat-panel.draft-import-explanation']();
    dialog.setAttribute('aria-describedby', message.id);
    const owner = document.createElement('p');
    owner.dir = 'auto';
    owner.textContent = target;
    const style = document.createElement('style');
    style.textContent = `.ai-draft-recovery-review{box-sizing:border-box;width:min(760px,calc(100vw - 32px));max-height:calc(100dvh - 32px);overflow:auto;border:1px solid GrayText;border-radius:12px;padding:20px;background:var(--affine-background-primary-color,Canvas);color:var(--affine-text-primary-color,CanvasText);font:inherit}.ai-draft-recovery-review::backdrop{background:rgba(0,0,0,.4)}.ai-draft-recovery-review .draft-review-columns{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,280px),1fr));gap:16px}.ai-draft-recovery-review label{display:block}.ai-draft-recovery-review textarea{box-sizing:border-box;display:block;width:100%;height:100px;margin:6px 0 12px;font:inherit;resize:vertical}.ai-draft-recovery-review li{overflow-wrap:anywhere}.ai-draft-recovery-review button{min-width:44px;min-height:44px;margin-inline-end:8px;font:inherit}.ai-draft-recovery-review .draft-review-actions{position:sticky;bottom:0;background:inherit;padding-top:12px}`;
    const columns = document.createElement('div');
    columns.className = 'draft-review-columns';
    const section = (summary: DraftRecoverySummary, title: string) => {
      const container = document.createElement('section');
      const label = document.createElement('h3');
      label.textContent = title;
      container.append(label);
      for (const [field, name] of [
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
      ] as const) {
        const value = summary[field];
        if (value === undefined) continue;
        const label = document.createElement('label');
        label.textContent = `${title}: ${name}`;
        const textarea = document.createElement('textarea');
        textarea.readOnly = true;
        textarea.dir = 'auto';
        textarea.value =
          typeof value === 'string' || value === null
            ? (value ?? '')
            : JSON.stringify(value, null, 2);
        label.append(textarea);
        container.append(label);
      }
      const images = document.createElement('ul');
      images.setAttribute(
        'aria-label',
        I18n['com.affine.ai.chat-panel.draft-field-images']()
      );
      for (const image of summary.images) {
        const item = document.createElement('li');
        item.dir = 'auto';
        item.textContent = `${image.name} — ${image.size} bytes${image.missing ? ` — ${I18n['com.affine.ai.chat-panel.draft-image-unavailable']()}` : ''}`;
        images.append(item);
      }
      container.append(images);
      if (describe && summary.docs?.length) {
        const docs = document.createElement('ul');
        docs.setAttribute(
          'aria-label',
          I18n['com.affine.ai.chat-panel.draft-field-docs']()
        );
        for (const id of summary.docs) {
          const item = document.createElement('li');
          item.dir = 'auto';
          item.textContent = describeLine(
            I18n['com.affine.ai.chat-panel.draft-source-doc'](),
            { kind: 'doc', id, savedName: '' },
            describe
          );
          docs.append(item);
        }
        container.append(docs);
      }
      if (summary.sources?.length) {
        const sources = document.createElement('ul');
        const label = I18n['com.affine.ai.chat-panel.draft-field-sources']();
        sources.setAttribute('aria-label', label);
        const kinds = {
          doc: I18n['com.affine.ai.chat-panel.draft-source-doc'](),
          tag: I18n['com.affine.ai.chat-panel.draft-source-tag'](),
          collection:
            I18n['com.affine.ai.chat-panel.draft-source-collection'](),
          file: I18n['com.affine.ai.chat-panel.draft-source-file'](),
        };
        for (const source of summary.sources) {
          const item = document.createElement('li');
          item.dir = 'auto';
          sources.append(item);
          const { kind, id, name } = source;
          if (describe && kind !== 'file' && id) {
            item.textContent = describeLine(
              kinds[kind],
              { kind, id, savedName: name },
              describe
            );
            continue;
          }
          item.textContent = [
            `${kinds[source.kind]}: ${source.name || source.id}`,
            source.size === undefined ? '' : `${source.size} bytes`,
            source.missing
              ? I18n['com.affine.ai.chat-panel.draft-image-unavailable']()
              : '',
          ]
            .filter(Boolean)
            .join(' — ');
        }
        const heading = document.createElement('p');
        heading.textContent = label;
        container.append(heading, sources);
      }
      return container;
    };
    if (visible && JSON.stringify(visible) !== JSON.stringify(review.before))
      columns.append(
        section(
          visible,
          I18n['com.affine.ai.chat-panel.draft-review-visible']()
        )
      );
    columns.append(
      section(
        review.before,
        I18n['com.affine.ai.chat-panel.draft-review-before']()
      ),
      section(
        review.after,
        I18n['com.affine.ai.chat-panel.draft-review-after']()
      )
    );
    const actions = document.createElement('div');
    actions.className = 'draft-review-actions';
    let finished = false;
    const finish = (accepted: boolean) => {
      if (finished) return;
      finished = true;
      signal.removeEventListener('abort', abort);
      dialog.removeEventListener('cancel', cancel);
      dialog.removeEventListener('close', close);
      if (dialog.open) dialog.close();
      dialog.remove();
      if (previousFocus instanceof HTMLElement && previousFocus.isConnected)
        previousFocus.focus();
      resolve(accepted && !signal.aborted);
    };
    const abort = () => finish(false);
    const cancel = (event: Event) => {
      event.preventDefault();
      finish(false);
    };
    const close = () => finish(false);
    for (const [label, accepted] of [
      [I18n['com.affine.ai.chat-panel.draft-cancel'](), false],
      [I18n['com.affine.ai.chat-panel.draft-import-apply'](), true],
    ] as const) {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = label;
      button.addEventListener('click', () => finish(accepted), { once: true });
      actions.append(button);
    }
    dialog.append(style, heading, message, owner, columns, actions);
    signal.addEventListener('abort', abort, { once: true });
    dialog.addEventListener('cancel', cancel);
    dialog.addEventListener('close', close);
    document.body.append(dialog);
    try {
      dialog.showModal();
      heading.focus();
    } catch {
      finish(false);
    }
  });
}
