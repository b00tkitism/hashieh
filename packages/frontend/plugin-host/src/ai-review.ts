import { I18n } from '@affine/i18n';

import { diagramPreview } from './ai-diagram';
import type { AIChange, AIDocumentPreview } from './ai-document';
import type { AIEditPreview } from './ai-edits';
import type { AIProposalState, AIReview } from './ai-proposals';
import { Lifetime } from './lifetime';
import { ui } from './ui';

const verbs: Record<string, 'add' | 'change' | 'move' | 'remove'> = {
  'block.insert': 'add',
  'canvas.frame': 'add',
  'block.update': 'change',
  'canvas.update': 'change',
  'doc.meta': 'change',
  'block.move': 'move',
  'block.delete': 'remove',
  'canvas.remove': 'remove',
};

function element<K extends keyof HTMLElementTagNameMap>(
  name: K,
  text?: string
) {
  const result = document.createElement(name);
  if (text !== undefined) {
    result.textContent = text;
    result.dir = 'auto';
  }
  return result;
}

const asText = (value: unknown) =>
  typeof value === 'string' ? value : JSON.stringify(value, null, 2);

function content(value: unknown) {
  const result = element('pre', asText(value));
  result.style.whiteSpace = 'pre-wrap';
  result.style.overflowWrap = 'anywhere';
  return result;
}

function changeField({ type, target, label, before, after }: AIChange) {
  const field = element('fieldset');
  const verb = type && verbs[type];
  const name = label ?? target;
  field.append(
    element(
      'legend',
      verb ? `${I18n[`com.affine.plugins.ai.${verb}`]()}: ${name}` : name
    )
  );
  // Nothing was there before, or nothing is there afterwards.
  const parts = [
    ...(verb === 'add'
      ? []
      : [[I18n['com.affine.plugins.ai.before'](), before] as const]),
    ...(verb === 'remove'
      ? []
      : [[I18n['com.affine.plugins.ai.after'](), after] as const]),
  ];
  for (const [heading, value] of parts) {
    const title = element('h4');
    title.textContent = heading;
    field.append(title, content(value));
  }
  return field;
}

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
    description.append(content(value));
    list.append(element('dt', label), description);
  }
  return list;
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
      const details = element('div');
      details.className = 'ext-ai-details';
      details.tabIndex = 0;
      details.setAttribute('role', 'region');
      details.setAttribute('aria-label', name);
      details.style.overflow = 'auto';
      details.style.minHeight = '0';
      details.style.flex = '1 1 auto';
      const identity = element('p');
      const ownerName = element('bdi');
      ownerName.textContent = initial.owner.name;
      const ownerId = element('bdi');
      ownerId.dir = 'ltr';
      ownerId.textContent = `${initial.owner.id} · ${initial.owner.version}`;
      identity.append(ownerName, ' (', ownerId, ')');
      const status = element('p');
      status.setAttribute('role', 'status');
      status.setAttribute('aria-live', 'polite');
      status.style.flexShrink = '0';
      const actions = element('div');
      actions.className = 'ext-options';
      actions.style.flexShrink = '0';
      const button = (text: string, onClick: () => Promise<void>) => {
        const result = element('button');
        result.textContent = text;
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
        const text = notice
          ? I18n[`com.affine.plugins.ai.notice.${notice}`]()
          : isAction
            ? I18n[`com.affine.plugins.ai.action.${current}`]()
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
        const canUndo =
          ['applied', 'failed'].includes(current) && !!controls.canUndo?.();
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
      details.append(identity);
      for (const [
        index,
        { document, changes, diagram },
      ] of documents.entries()) {
        const isOnly = documents.length === 1;
        const title = element(
          isOnly ? 'p' : 'h3',
          `${document.title} (${document.id})`
        );
        if (isOnly) {
          details.append(title, summary);
        } else if (index === 0) {
          details.append(summary, title);
        } else {
          details.append(title);
        }
        if (diagram) {
          details.append(diagramPreview(diagram));
        }
        details.append(...changes.map(changeField));
      }
      if (isAction) {
        details.append(summary);
      }
      if (preview.details) {
        details.append(actionDetails(preview.details));
      }
      body.append(status, details, actions);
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
