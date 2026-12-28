import { I18n } from '@affine/i18n';

import { changesView, element, exactChanges } from './ai-changes';
import { diagramPreview } from './ai-diagram';
import type { AIDocumentPreview } from './ai-document';
import type { AIEditPreview } from './ai-edits';
import type { AIProposalState, AIReview } from './ai-proposals';
import { Lifetime } from './lifetime';
import { ui } from './ui';

function documentsOf(preview: AIEditPreview): AIDocumentPreview[] {
  const { document, changes = [], diagram, documents = [] } = preview;
  return document
    ? [{ document, changes, ...(diagram && { diagram }) }]
    : documents;
}

function actionDetails(details: NonNullable<AIEditPreview['details']>) {
  const list = element('dl');
  for (const { label, value } of details) {
    const description = element('dd');
    const text = element('p', value);
    text.className = 'ext-ai-text';
    description.append(text);
    list.append(element('dt', label), description);
  }
  return list;
}

const style = `
.ext-ai-details { display: grid; gap: 14px; align-content: start; grid-template-columns: minmax(0, 1fr); overflow-wrap: anywhere }
.ext-ai-details :is(p, h3, h4, h5, ul, dl, dd, pre, figure) { margin: 0 }
.ext-ai-details h3 { font: inherit; font-weight: 600 }
.ext-ai-details fieldset { min-width: 0; margin: 0; padding: 10px 14px 12px; display: grid; gap: 8px; border: 1px solid var(--ext-line); border-radius: 10px }
.ext-ai-details :is(legend, strong) { font-weight: 600 }
.ext-ai-details legend { padding: 0 6px; margin-inline-start: -6px }
.ext-ai-details ul { padding-inline-start: 18px }
.ext-ai-details dl { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: 6px 12px }
.ext-ai-details :is(dt, small, figcaption, .ext-ai-owner) { color: var(--ext-muted) }
.ext-ai-details li > small { display: block }
.ext-ai-text { white-space: pre-wrap }
.ext-ai-details :is(del, ins) { color: inherit; border-radius: 3px; padding: 0 2px; box-decoration-break: clone; -webkit-box-decoration-break: clone }
.ext-ai-details del { background: color-mix(in srgb, var(--affine-v2-status-error, #c64a4a) 18%, transparent); text-decoration: line-through }
.ext-ai-details ins { background: color-mix(in srgb, var(--affine-v2-status-success, #2f8f5b) 22%, transparent); text-decoration: none }
.ext-ai-exact summary { cursor: pointer; color: var(--ext-muted) }
.ext-ai-exact > div { display: grid; gap: 6px; padding-block-start: 8px }
.ext-ai-exact :is(h4, h5) { font: inherit; font-weight: 600 }
.ext-ai-exact pre { white-space: pre-wrap; overflow-wrap: anywhere; font: 12px/1.6 var(--affine-font-code-family, monospace) }
@media (pointer: coarse) { .ext-ai-exact summary { min-height: 44px; align-content: center } }
`;

/** What only someone who knows plugins can read. It is closed at first. */
function exactDetails(owner: string, documents: AIDocumentPreview[]) {
  const box = element('details');
  box.className = 'ext-ai-exact';
  const content = element('div');
  const id = element('bdi', owner);
  id.dir = 'ltr';
  content.append(id, ...documents.flatMap(exactChanges));
  box.append(
    element('summary', I18n['com.affine.plugins.ai.details']()),
    content
  );
  return box;
}

export const presentAIReview: AIReview = (initial, preview, controls) => {
  const lifetime = new Lifetime();
  const documents = documentsOf(preview);
  const isAction = !documents.length;
  const name = isAction
    ? I18n['com.affine.plugins.ai.review-action']()
    : I18n['com.affine.plugins.ai.review']();
  const panel = ui(lifetime).openPanel(
    name,
    body => {
      body.style.display = 'flex';
      body.style.flexDirection = 'column';
      body.style.overflow = 'hidden';
      body.style.gap = '14px';
      const details = element('div');
      details.className = 'ext-ai-details';
      details.tabIndex = 0;
      details.setAttribute('role', 'region');
      details.setAttribute('aria-label', name);
      details.style.overflow = 'auto';
      details.style.minHeight = '0';
      details.style.flex = '1 1 auto';
      const owner = element(
        'p',
        I18n['com.affine.plugins.ai.owner']({ name: initial.owner.name })
      );
      owner.className = 'ext-ai-owner';
      const status = element('p');
      status.setAttribute('role', 'status');
      status.setAttribute('aria-live', 'polite');
      status.style.flexShrink = '0';
      const actions = element('div');
      actions.className = 'ext-footer';
      actions.style.flexShrink = '0';
      const button = (text: string, onClick: () => Promise<void>) => {
        const result = element('button');
        result.textContent = text;
        result.className = 'ext-button';
        result.style.minHeight = '44px';
        result.onclick = event => {
          // Only a person can agree. Code of a page or a plugin cannot.
          if (event.isTrusted && !result.disabled) {
            void onClick().catch(() => {
              result.disabled = true;
              status.textContent =
                I18n['com.affine.plugins.ai.status.failed']();
            });
          }
        };
        return result;
      };
      const reject = element('button');
      reject.setAttribute('autofocus', '');
      reject.className = 'ext-button';
      reject.style.minHeight = '44px';
      reject.onclick = () => {
        lifetime.dispose();
      };
      const apply = button(
        isAction
          ? I18n['com.affine.plugins.ai.confirm']()
          : I18n['com.affine.plugins.ai.apply'](),
        controls.confirm
      );
      apply.className = 'ext-accept';
      const undo = button(I18n['com.affine.plugins.ai.undo'](), async () =>
        controls.undo?.()
      );
      const render = ({ status: current, notice }: AIProposalState) => {
        const isOpen = ['pending', 'reviewing', 'applying'].includes(current);
        const canUndo =
          ['applied', 'failed'].includes(current) && !!controls.canUndo?.();
        const text = notice
          ? I18n[`com.affine.plugins.ai.notice.${notice}`]()
          : isAction
            ? I18n[`com.affine.plugins.ai.action.${current}`]()
            : current === 'applied' && canUndo
              ? I18n['com.affine.plugins.ai.status.applied-undo']()
              : I18n[`com.affine.plugins.ai.status.${current}`]();
        // A live region repeats what is set again.
        if (status.textContent !== text) {
          status.textContent = text;
        }
        apply.disabled = current !== 'reviewing';
        reject.disabled = current === 'applying';
        reject.textContent = isOpen
          ? isAction
            ? I18n['com.affine.plugins.ai.reject-action']()
            : I18n['com.affine.plugins.ai.reject']()
          : I18n['com.affine.plugins.close']();
        if (undo.isConnected && !canUndo) {
          const hadFocus = document.activeElement === undo;
          undo.remove();
          if (hadFocus) {
            reject.focus();
          }
        } else if (!undo.isConnected && canUndo) {
          actions.append(undo);
        }
      };
      actions.append(reject, apply);
      render(initial);
      const off = controls.subscribe(render);
      const summary = element('p', preview.summary);
      details.append(owner, summary);
      for (const item of documents) {
        details.append(element('h3', item.document.title));
        if (item.diagram) {
          details.append(diagramPreview(item.diagram));
        }
        details.append(...changesView(item));
      }
      if (preview.details) {
        details.append(actionDetails(preview.details));
      }
      const { id, version } = initial.owner;
      details.append(exactDetails(`${id} · ${version}`, documents));
      body.append(element('style', style), status, details, actions);
      return {
        dispose() {
          off();
          controls.reject();
          lifetime.dispose();
        },
      };
    },
    { width: 720 }
  );
  panel.focus();
  return { dispose: () => lifetime.dispose() };
};
